-- Handoff time: how long a guest who has arrived waits for an order that is ready, until staff
-- confirm it was taken out. Counted from whichever came later, the guest arriving or the order
-- becoming ready, to the tap on "Taking it out".
--
--  * handoffs: one row per order taken out, written the moment it happens. The worker sends each
--    to BunOS and marks it sent. Rows are kept 7 days so a BunOS outage loses nothing, then wiped.
--    An order number and three times; no names, cars or phones.
--  * daily_stats: the day's typical handoff time, kept after the nightly wipe.

CREATE TABLE handoffs (
  id              bigserial PRIMARY KEY,
  location_id     smallint NOT NULL REFERENCES locations(id),
  order_number    text NOT NULL,
  business_date   integer NOT NULL,
  arrived_at      timestamptz NOT NULL,
  ready_at        timestamptz,           -- null if Toast never marked the order ready
  taken_out_at    timestamptz NOT NULL,
  wait_seconds    integer NOT NULL,      -- arrived -> taken out
  handoff_seconds integer,               -- later of (arrived, ready) -> taken out; null without ready_at
  sent_at         timestamptz
);
CREATE INDEX handoffs_unsent ON handoffs (id) WHERE sent_at IS NULL;
REVOKE ALL ON handoffs FROM pickup_web, pickup_worker;

CREATE FUNCTION record_handoff() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO handoffs (location_id, order_number, business_date, arrived_at, ready_at, taken_out_at, wait_seconds, handoff_seconds)
  SELECT o.location_id, o.order_number, o.business_date, NEW.checked_in_at,
         -- "ready" after the handover is not a ready time
         CASE WHEN o.ready_at <= NEW.taken_out_at THEN o.ready_at END,
         NEW.taken_out_at,
         GREATEST(0, extract(epoch FROM NEW.taken_out_at - NEW.checked_in_at))::int,
         CASE WHEN o.ready_at <= NEW.taken_out_at
              THEN GREATEST(0, extract(epoch FROM NEW.taken_out_at - GREATEST(NEW.checked_in_at, o.ready_at)))::int END
  FROM orders o WHERE o.id = NEW.order_id AND o.status <> 'voided';   -- clearing a cancelled order is not a handoff
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION record_handoff() FROM PUBLIC;
CREATE TRIGGER arrivals_handoff AFTER UPDATE OF taken_out_at ON arrivals
  FOR EACH ROW WHEN (OLD.taken_out_at IS NULL AND NEW.taken_out_at IS NOT NULL)
  EXECUTE FUNCTION record_handoff();

-- For the worker: what still has to go to BunOS, oldest first.
CREATE FUNCTION worker_handoffs_pending() RETURNS TABLE (
  id bigint, slug text, name text, order_number text, business_date integer,
  arrived_at timestamptz, ready_at timestamptz, taken_out_at timestamptz, wait_seconds integer, handoff_seconds integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT h.id, l.slug, l.name, h.order_number, h.business_date, h.arrived_at, h.ready_at, h.taken_out_at, h.wait_seconds, h.handoff_seconds
  FROM handoffs h JOIN locations l ON l.id = h.location_id
  WHERE h.sent_at IS NULL ORDER BY h.id LIMIT 25
$$;
CREATE FUNCTION worker_handoff_sent(p_id bigint) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE handoffs SET sent_at = now() WHERE id = p_id AND sent_at IS NULL
$$;

ALTER TABLE daily_stats ADD COLUMN handoffs integer, ADD COLUMN median_handoff_seconds integer;

CREATE OR REPLACE FUNCTION nightly_cleanup() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO daily_stats (location_id, date, arrivals, median_wait_seconds)
  SELECT o.location_id,
         to_date(o.business_date::text, 'YYYYMMDD'),
         count(*),
         round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM a.taken_out_at - a.checked_in_at))
               FILTER (WHERE a.taken_out_at IS NOT NULL))::integer
  FROM arrivals a JOIN orders o ON o.id = a.order_id
  WHERE o.business_date < current_business_date(o.location_id)
  GROUP BY 1, 2
  ON CONFLICT (location_id, date) DO UPDATE
    SET arrivals = EXCLUDED.arrivals, median_wait_seconds = EXCLUDED.median_wait_seconds;

  UPDATE daily_stats s
  SET handoffs = h.n, median_handoff_seconds = h.median
  FROM (SELECT location_id, to_date(business_date::text, 'YYYYMMDD') AS date,
               count(handoff_seconds)::int AS n,
               round(percentile_cont(0.5) WITHIN GROUP (ORDER BY handoff_seconds))::int AS median
        FROM handoffs GROUP BY 1, 2) h
  WHERE s.location_id = h.location_id AND s.date = h.date;

  DELETE FROM orders WHERE business_date < current_business_date(location_id);
  DELETE FROM handoffs WHERE taken_out_at < now() - interval '7 days';
  DELETE FROM attempts WHERE at < now() - interval '24 hours';
  DELETE FROM pair_attempts WHERE at < now() - interval '24 hours';
  DELETE FROM admin_attempts WHERE at < now() - interval '24 hours';
  DELETE FROM admin_events WHERE at < now() - interval '400 days';
$$;

-- Where handoffs go: BunOS's address for them and its key, saved on the settings page.
CREATE OR REPLACE FUNCTION worker_settings() RETURNS TABLE (name text, value text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.name, s.value FROM settings s
  WHERE s.name IN ('toast_client_id', 'toast_client_secret', 'toast_api_host', 'bunos_alert_url', 'bunos_alert_key',
                   'bunos_data_url', 'bunos_data_key')
$$;

CREATE OR REPLACE FUNCTION web_admin_plain_setting(p_name text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT value FROM settings WHERE name = p_name AND p_name IN ('bunos_alert_url', 'bunos_data_url')
$$;

CREATE OR REPLACE FUNCTION web_admin_set_setting(p_name text, p_value text, p_by text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_name NOT IN ('require_phone_last4', 'toast_client_id', 'toast_client_secret', 'toast_api_host',
                    'turnstile_site_key', 'turnstile_secret_key', 'status_token_hash',
                    'bunos_alert_url', 'bunos_alert_key', 'alert_test_requested', 'panel_token_hash',
                    'bunos_data_url', 'bunos_data_key') THEN
    RETURN false;
  END IF;
  IF p_value IS NULL THEN
    DELETE FROM settings WHERE name = p_name;
    INSERT INTO admin_events (who, what) VALUES (p_by, 'removed ' || p_name);
  ELSE
    INSERT INTO settings (name, value, updated_by) VALUES (p_name, left(p_value, 4000), p_by)
    ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by;
    INSERT INTO admin_events (who, what)
    VALUES (p_by, CASE WHEN p_name = 'require_phone_last4' THEN 'set ' || p_name || ' to ' || p_value
                       WHEN p_name = 'alert_test_requested' THEN 'asked for a test alert'
                       ELSE 'changed ' || p_name END);
  END IF;
  RETURN true;
END
$$;

-- The orders page: the same as before, plus each day's typical handoff time and how many
-- handoffs are still waiting to be sent to BunOS.
CREATE OR REPLACE FUNCTION web_admin_orders() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'now', now(),
    'handoffsUnsent', (SELECT count(*) FROM handoffs WHERE sent_at IS NULL),
    'locations', (SELECT jsonb_agg(jsonb_build_object(
        'slug', l.slug, 'name', l.name, 'accent', l.accent,
        'syncing', l.toast_restaurant_guid IS NOT NULL,
        'toastLastSyncAt', (SELECT w.last_sync_at FROM worker_status w WHERE w.location_id = l.id),
        'tabletLastSeenAt', (SELECT max(d.last_seen_at) FROM devices d WHERE d.location_id = l.id AND d.revoked_at IS NULL),
        'orders', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'number', o.order_number, 'status', o.status, 'expectedAt', o.expected_pickup_at, 'readyAt', o.ready_at,
            'updatedAt', o.updated_at, 'spot', a.spot, 'car', COALESCE(a.car, o.car),
            'checkedInAt', a.checked_in_at, 'seenAt', a.acknowledged_at, 'takenOutAt', a.taken_out_at)
            ORDER BY (a.checked_in_at IS NOT NULL AND a.taken_out_at IS NULL) DESC, COALESCE(a.checked_in_at, o.expected_pickup_at, o.updated_at) DESC)
          FROM orders o LEFT JOIN arrivals a ON a.order_id = o.id
          WHERE o.location_id = l.id AND o.business_date = current_business_date(l.id)), '[]'::jsonb)) ORDER BY l.id) FROM locations l),
    'days', COALESCE((SELECT jsonb_agg(d) FROM (
        SELECT jsonb_build_object('date', s.date::text, 'slug', l.slug, 'arrivals', s.arrivals, 'medianWaitSeconds', s.median_wait_seconds,
                                  'handoffs', s.handoffs, 'medianHandoffSeconds', s.median_handoff_seconds) AS d
        FROM daily_stats s JOIN locations l ON l.id = s.location_id
        WHERE s.date > current_date - 14 ORDER BY s.date DESC, l.id) x), '[]'::jsonb))
$$;

REVOKE ALL ON FUNCTION worker_handoffs_pending(), worker_handoff_sent(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_handoffs_pending(), worker_handoff_sent(bigint) TO pickup_worker;
