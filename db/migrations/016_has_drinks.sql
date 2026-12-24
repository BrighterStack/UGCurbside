-- Whether the order has a drink, so whoever takes the bag out knows to grab it. A yes/no only:
-- what the guest ordered is still not stored.
ALTER TABLE orders ADD COLUMN has_drinks boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION web_tablet_board(p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_loc smallint;
BEGIN
  UPDATE devices d SET last_seen_at = now()
  WHERE d.token_hash = p_token_hash AND d.revoked_at IS NULL
  RETURNING d.location_id INTO v_loc;
  IF v_loc IS NULL THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'location', (SELECT jsonb_build_object('slug', l.slug, 'name', l.name) FROM locations l WHERE l.id = v_loc),
    'serverTime', now(),
    'lastSyncAt', (SELECT w.last_sync_at FROM worker_status w WHERE w.location_id = v_loc),
    'arrivals', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', a.id,
               'orderNumber', o.order_number,
               'car', a.car,
               'spot', a.spot,
               'checkedInAt', a.checked_in_at,
               'acknowledged', a.acknowledged_at IS NOT NULL,
               'ready', o.status = 'ready',
               'voided', o.status = 'voided',
               'drinks', o.has_drinks
             ) ORDER BY a.checked_in_at)
      FROM arrivals a JOIN orders o ON o.id = a.order_id
      WHERE a.location_id = v_loc AND a.taken_out_at IS NULL
        AND o.business_date = current_business_date(v_loc)
    ), '[]'::jsonb),
    'recent', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', a.id,
               'orderNumber', o.order_number,
               'car', a.car,
               'takenOutAt', a.taken_out_at,
               'drinks', o.has_drinks
             ) ORDER BY a.taken_out_at DESC)
      FROM arrivals a JOIN orders o ON o.id = a.order_id
      WHERE a.location_id = v_loc AND a.taken_out_at > now() - interval '5 minutes'
        AND o.business_date = current_business_date(v_loc)
    ), '[]'::jsonb)
  );
END
$$;
