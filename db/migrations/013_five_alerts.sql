-- Guest-waiting alerts stop after 5 per guest per kind, counting the first: the first, then up to
-- 4 reminders 5 minutes apart. (It was the first plus 6.)
CREATE OR REPLACE FUNCTION worker_guest_alerts() RETURNS TABLE (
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
         OR (a.alerts_after_ready < 5 AND a.alerted_after_ready_at < now() - interval '5 minutes'))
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
         OR (a.alerts_no_tablet < 5 AND a.alerted_no_tablet_at < now() - interval '5 minutes'))
  ORDER BY 1
$$;
