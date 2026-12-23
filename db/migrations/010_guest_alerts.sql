-- Two alerts about a guest who is waiting, sent to BunOS (which notifies owners and managers):
--   guest_waiting_no_tablet    a guest has checked in and no tablet at that restaurant is on
--   guest_waiting_after_ready  a guest has waited more than 4 minutes with the order ready
-- Each is sent once per arrival, and only while the guest is still waiting.

ALTER TABLE arrivals
  ADD COLUMN alerted_no_tablet_at timestamptz,
  ADD COLUMN alerted_after_ready_at timestamptz;

-- For the worker: the alerts that are due now. No car and nothing personal, only the order number.
CREATE FUNCTION worker_guest_alerts() RETURNS TABLE (
  arrival_id bigint, kind text, slug text, name text, order_number text, minutes integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.id, 'guest_waiting_after_ready', l.slug, l.name, o.order_number,
         floor(extract(epoch FROM now() - GREATEST(a.checked_in_at, o.ready_at)) / 60)::int
  FROM arrivals a JOIN orders o ON o.id = a.order_id JOIN locations l ON l.id = a.location_id
  WHERE a.taken_out_at IS NULL AND a.alerted_after_ready_at IS NULL
    AND o.status = 'ready' AND o.ready_at IS NOT NULL
    AND o.business_date = current_business_date(a.location_id)
    AND GREATEST(a.checked_in_at, o.ready_at) < now() - interval '4 minutes'
  UNION ALL
  -- A tablet page asks for the board every 3 seconds, so one not seen for a minute is off or away.
  SELECT a.id, 'guest_waiting_no_tablet', l.slug, l.name, o.order_number,
         floor(extract(epoch FROM now() - a.checked_in_at) / 60)::int
  FROM arrivals a JOIN orders o ON o.id = a.order_id JOIN locations l ON l.id = a.location_id
  WHERE a.taken_out_at IS NULL AND a.alerted_no_tablet_at IS NULL
    AND o.status IN ('preparing', 'ready')
    AND o.business_date = current_business_date(a.location_id)
    AND a.checked_in_at < now() - interval '1 minute'
    AND NOT EXISTS (SELECT 1 FROM devices d
                    WHERE d.location_id = a.location_id AND d.revoked_at IS NULL
                      AND d.last_seen_at > now() - interval '1 minute')
  ORDER BY 1
$$;

CREATE FUNCTION worker_guest_alert_sent(p_arrival_id bigint, p_kind text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE arrivals SET
    alerted_no_tablet_at = CASE WHEN p_kind = 'guest_waiting_no_tablet' THEN COALESCE(alerted_no_tablet_at, now()) ELSE alerted_no_tablet_at END,
    alerted_after_ready_at = CASE WHEN p_kind = 'guest_waiting_after_ready' THEN COALESCE(alerted_after_ready_at, now()) ELSE alerted_after_ready_at END
  WHERE id = p_arrival_id
$$;

REVOKE ALL ON FUNCTION worker_guest_alerts(), worker_guest_alert_sent(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_guest_alerts(), worker_guest_alert_sent(bigint, text) TO pickup_worker;
