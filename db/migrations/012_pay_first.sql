-- An order that is not paid yet cannot be checked in for curbside: the guest is told to pay first.
-- Only yes or no is kept, never an amount. Orders already stored count as paid until the next sync.

ALTER TABLE orders ADD COLUMN paid boolean NOT NULL DEFAULT true;

DROP FUNCTION web_order_status(uuid);
CREATE FUNCTION web_order_status(p_order_token uuid)
RETURNS TABLE (slug text, order_number text, status text, order_car text, expected_pickup_at timestamptz,
               spot text, car text, checked_in_at timestamptz, taken_out_at timestamptz, last_sync_at timestamptz,
               paid boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT l.slug, o.order_number, o.status, o.car, o.expected_pickup_at,
         a.spot, a.car, a.checked_in_at, a.taken_out_at, w.last_sync_at, o.paid
  FROM orders o
  JOIN locations l ON l.id = o.location_id
  LEFT JOIN arrivals a ON a.order_id = o.id
  LEFT JOIN worker_status w ON w.location_id = o.location_id
  WHERE o.public_token = p_order_token AND o.business_date = current_business_date(o.location_id)
$$;
REVOKE ALL ON FUNCTION web_order_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION web_order_status(uuid) TO pickup_web;

-- Check-in is refused for an unpaid order, with no exceptions.
CREATE OR REPLACE FUNCTION web_check_in(p_order_token uuid, p_spot text, p_car text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id  bigint;
  v_loc smallint;
BEGIN
  SELECT o.id, o.location_id INTO v_id, v_loc FROM orders o
  WHERE o.public_token = p_order_token
    AND o.business_date = current_business_date(o.location_id)
    AND o.status IN ('preparing', 'ready')
    AND o.paid;
  IF v_id IS NULL THEN
    RETURN false;
  END IF;

  INSERT INTO arrivals (order_id, location_id, spot, car)
  VALUES (v_id, v_loc, left(p_spot, 12), left(p_car, 80))
  ON CONFLICT (order_id) DO UPDATE
    SET spot = EXCLUDED.spot, car = EXCLUDED.car
    WHERE arrivals.taken_out_at IS NULL;
  RETURN true;
END
$$;
