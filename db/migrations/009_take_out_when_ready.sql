-- "Taking it out" only once Toast says the order is ready (or it was cancelled and the card is
-- being cleared). One exception: if orders have stopped updating from Toast for over 2 minutes,
-- "ready" can no longer be trusted, so staff are not locked out of handing over food.
CREATE OR REPLACE FUNCTION web_tablet_take_out(p_token_hash text, p_arrival_id bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_order bigint;
BEGIN
  UPDATE arrivals a
  SET taken_out_at = COALESCE(a.taken_out_at, now()),
      acknowledged_at = COALESCE(a.acknowledged_at, now())
  FROM devices d, orders o
  WHERE d.token_hash = p_token_hash AND d.revoked_at IS NULL
    AND a.location_id = d.location_id AND a.id = p_arrival_id
    AND o.id = a.order_id
    AND (a.taken_out_at IS NOT NULL            -- a second tap is harmless
         OR o.status IN ('ready', 'voided')
         OR NOT EXISTS (SELECT 1 FROM worker_status w
                        WHERE w.location_id = a.location_id AND w.last_sync_at > now() - interval '2 minutes'))
  RETURNING a.order_id INTO v_order;
  IF v_order IS NULL THEN
    RETURN false;
  END IF;
  UPDATE orders o SET status = 'picked_up', updated_at = now()
  WHERE o.id = v_order AND o.status <> 'voided';
  RETURN true;
END
$$;
