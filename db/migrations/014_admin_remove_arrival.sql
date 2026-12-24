-- An admin can remove a guest's check-in from the Orders page: the order never became ready, the
-- guest left, or it was a test. The check-in is deleted outright, so it is not in today's numbers,
-- not in the nightly counts, and its handoff time (if any) is dropped. A handoff time that was
-- already sent to BunOS stays there.

-- The Orders page needs the check-in's id to name the one to remove.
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
            'updatedAt', o.updated_at, 'spot', a.spot, 'car', COALESCE(a.car, o.car), 'arrivalId', a.id,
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

CREATE FUNCTION web_admin_remove_arrival(p_arrival_id bigint, p_by text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_number text;
  v_slug   text;
BEGIN
  DELETE FROM arrivals a USING orders o, locations l
  WHERE a.id = p_arrival_id AND o.id = a.order_id AND l.id = a.location_id
  RETURNING o.order_number, l.slug INTO v_number, v_slug;
  IF v_number IS NULL THEN
    RETURN false;
  END IF;
  DELETE FROM handoffs h WHERE h.arrival_id = p_arrival_id;
  INSERT INTO admin_events (who, what) VALUES (p_by, 'removed the check-in for order #' || v_number || ' at ' || v_slug);
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION web_admin_remove_arrival(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION web_admin_remove_arrival(bigint, text) TO pickup_web;
