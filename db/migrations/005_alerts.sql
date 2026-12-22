-- Alerts when orders cannot be pulled from Toast, and a visible Toast connection check.
--
--  * worker_health: what the worker last found (Toast sign-in, each restaurant's pull, the last
--    alert it sent). The settings page shows it; it never holds order data or keys.
--  * settings: the BunOS alerts address and key, saved on the settings page. Like the Toast keys,
--    the key can be written by the web role but read only by the worker.

CREATE TABLE worker_health (
  key    text PRIMARY KEY,
  ok     boolean NOT NULL,
  detail text NOT NULL DEFAULT '',
  at     timestamptz NOT NULL DEFAULT now(),
  -- When the current state (working or failing) began.
  since  timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON worker_health FROM pickup_web, pickup_worker;

CREATE FUNCTION worker_report(p_key text, p_ok boolean, p_detail text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO worker_health (key, ok, detail) VALUES (left(p_key, 60), p_ok, left(p_detail, 300))
  ON CONFLICT (key) DO UPDATE SET
    since = CASE WHEN worker_health.ok = EXCLUDED.ok THEN worker_health.since ELSE now() END,
    ok = EXCLUDED.ok, detail = EXCLUDED.detail, at = now()
$$;

-- Everything the worker reads from the settings page: Toast keys and where alerts go.
DROP FUNCTION worker_toast_settings();
CREATE FUNCTION worker_settings() RETURNS TABLE (name text, value text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.name, s.value FROM settings s
  WHERE s.name IN ('toast_client_id', 'toast_client_secret', 'toast_api_host', 'bunos_alert_url', 'bunos_alert_key')
$$;

-- True once for each time an admin pressed "Send a test alert".
CREATE FUNCTION worker_take_alert_test() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM settings WHERE name = 'alert_test_requested';
  RETURN FOUND;
END
$$;

CREATE FUNCTION web_admin_health() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT COALESCE(jsonb_object_agg(h.key, jsonb_build_object('ok', h.ok, 'detail', h.detail, 'at', h.at, 'since', h.since)), '{}'::jsonb)
  FROM worker_health h
$$;

-- Same as before, with the alert settings added to the names that may be saved.
CREATE OR REPLACE FUNCTION web_admin_set_setting(p_name text, p_value text, p_by text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_name NOT IN ('require_phone_last4', 'toast_client_id', 'toast_client_secret', 'toast_api_host',
                    'turnstile_site_key', 'turnstile_secret_key', 'status_token_hash',
                    'bunos_alert_url', 'bunos_alert_key', 'alert_test_requested') THEN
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

-- The settings page shows the alerts address (not a secret) next to the other plain values.
CREATE FUNCTION web_admin_plain_setting(p_name text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT value FROM settings WHERE name = p_name AND p_name IN ('bunos_alert_url')
$$;

REVOKE ALL ON FUNCTION worker_report(text, boolean, text), worker_settings(), worker_take_alert_test(),
  web_admin_health(), web_admin_plain_setting(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_report(text, boolean, text), worker_settings(), worker_take_alert_test() TO pickup_worker;
GRANT EXECUTE ON FUNCTION web_admin_health(), web_admin_plain_setting(text) TO pickup_web;

-- The admin orders page: today's curbside orders and arrivals at every restaurant, plus the
-- last two weeks' counts. Only what is already stored: no names, items, prices or phone numbers.
CREATE FUNCTION web_admin_orders() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'now', now(),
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
        SELECT jsonb_build_object('date', s.date::text, 'slug', l.slug, 'arrivals', s.arrivals, 'medianWaitSeconds', s.median_wait_seconds) AS d
        FROM daily_stats s JOIN locations l ON l.id = s.location_id
        WHERE s.date > current_date - 14 ORDER BY s.date DESC, l.id) x), '[]'::jsonb))
$$;
REVOKE ALL ON FUNCTION web_admin_orders() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION web_admin_orders() TO pickup_web;
