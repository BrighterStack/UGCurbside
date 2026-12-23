-- Guest-waiting alerts, second pass:
--  * The no-tablet alert goes at once: no minute's wait after the guest checks in, and a tablet
--    counts as off when it has not asked for the board for 20 seconds (it asks every 3).
--  * Both alerts repeat every 5 minutes while the guest is still waiting (and, for no-tablet,
--    while no tablet is on), up to 6 reminders, so a forgotten check-in cannot page people all day.
-- alerted_*_at now means "last sent"; the new counters say how many have gone.

ALTER TABLE arrivals
  ADD COLUMN alerts_no_tablet smallint NOT NULL DEFAULT 0,
  ADD COLUMN alerts_after_ready smallint NOT NULL DEFAULT 0;
UPDATE arrivals SET alerts_no_tablet = 1 WHERE alerted_no_tablet_at IS NOT NULL;
UPDATE arrivals SET alerts_after_ready = 1 WHERE alerted_after_ready_at IS NOT NULL;

DROP FUNCTION worker_guest_alerts();
DROP FUNCTION worker_guest_alert_sent(bigint, text);

-- For the worker: the alerts that are due now. repeat is 0 for the first, then 1, 2, ... for
-- reminders. No car and nothing personal, only the order number.
CREATE FUNCTION worker_guest_alerts() RETURNS TABLE (
  arrival_id bigint, kind text, slug text, name text, order_number text, minutes integer, repeat integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.id, 'guest_waiting_after_ready', l.slug, l.name, o.order_number,
         floor(extract(epoch FROM now() - GREATEST(a.checked_in_at, o.ready_at)) / 60)::int,
         a.alerts_after_ready::int
  FROM arrivals a JOIN orders o ON o.id = a.order_id JOIN locations l ON l.id = a.location_id
  WHERE a.taken_out_at IS NULL
    AND o.status = 'ready' AND o.ready_at IS NOT NULL
    AND o.business_date = current_business_date(a.location_id)
    AND GREATEST(a.checked_in_at, o.ready_at) < now() - interval '4 minutes'
    AND (a.alerts_after_ready = 0
         OR (a.alerts_after_ready <= 6 AND a.alerted_after_ready_at < now() - interval '5 minutes'))
  UNION ALL
  -- A tablet page asks for the board every 3 seconds, so one not seen for 20 seconds is off or away.
  SELECT a.id, 'guest_waiting_no_tablet', l.slug, l.name, o.order_number,
         floor(extract(epoch FROM now() - a.checked_in_at) / 60)::int,
         a.alerts_no_tablet::int
  FROM arrivals a JOIN orders o ON o.id = a.order_id JOIN locations l ON l.id = a.location_id
  WHERE a.taken_out_at IS NULL
    AND o.status IN ('preparing', 'ready')
    AND o.business_date = current_business_date(a.location_id)
    AND NOT EXISTS (SELECT 1 FROM devices d
                    WHERE d.location_id = a.location_id AND d.revoked_at IS NULL
                      AND d.last_seen_at > now() - interval '20 seconds')
    AND (a.alerts_no_tablet = 0
         OR (a.alerts_no_tablet <= 6 AND a.alerted_no_tablet_at < now() - interval '5 minutes'))
  ORDER BY 1
$$;

CREATE FUNCTION worker_guest_alert_sent(p_arrival_id bigint, p_kind text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE arrivals SET
    alerted_no_tablet_at = CASE WHEN p_kind = 'guest_waiting_no_tablet' THEN now() ELSE alerted_no_tablet_at END,
    alerts_no_tablet = alerts_no_tablet + CASE WHEN p_kind = 'guest_waiting_no_tablet' THEN 1 ELSE 0 END,
    alerted_after_ready_at = CASE WHEN p_kind = 'guest_waiting_after_ready' THEN now() ELSE alerted_after_ready_at END,
    alerts_after_ready = alerts_after_ready + CASE WHEN p_kind = 'guest_waiting_after_ready' THEN 1 ELSE 0 END
  WHERE id = p_arrival_id
$$;

REVOKE ALL ON FUNCTION worker_guest_alerts(), worker_guest_alert_sent(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_guest_alerts(), worker_guest_alert_sent(bigint, text) TO pickup_worker;
