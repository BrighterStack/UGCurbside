-- Fixes from the security review:
--  * orders are addressed by an unguessable token, so the web role cannot walk order ids;
--  * one person guessing can no longer lock a guest out of their own order;
--  * rate-limit checks are serialised, so parallel requests cannot overshoot them;
--  * the global pairing cap (a pairing kill switch) is gone;
--  * functions added by later migrations are not callable by everyone by default.

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

ALTER TABLE orders ADD COLUMN public_token uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX orders_public_token ON orders (public_token);

DROP FUNCTION web_match_order(text, text, text, text);
DROP FUNCTION web_check_in(bigint, text, text);
DROP FUNCTION web_order_status(bigint);

-- Match one order by restaurant + order number + phone last 4.
-- result: 'ok', 'not_found' (also used for a locked order) or 'rate_limited'.
--
-- Limits on failed tries:
--   5 per device (IP) per 10 minutes;
--   once an order number has 10 failures in an hour it is locked for every device that has
--   already failed on it, while a device that has not failed on it still gets a try, so a
--   stranger guessing cannot lock the real guest out;
--   100 per order number per hour from everyone together, after which nobody gets in.
CREATE FUNCTION web_match_order(p_slug text, p_order_number text, p_last4 text, p_ip_hash text)
RETURNS TABLE (result text, order_token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_loc    smallint;
  v_token  uuid;
  v_all    integer;
  v_mine   integer;
BEGIN
  SELECT l.id INTO v_loc FROM locations l WHERE l.slug = p_slug;
  IF v_loc IS NULL THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
    RETURN;
  END IF;

  -- Serialise tries from one device and tries on one order, so the counts below are exact.
  PERFORM pg_advisory_xact_lock(hashtext('ip:' || p_ip_hash));
  PERFORM pg_advisory_xact_lock(hashtext('order:' || v_loc || ':' || p_order_number));

  IF (SELECT count(*) FROM attempts a
      WHERE a.ip_hash = p_ip_hash AND NOT a.success AND a.at > now() - interval '10 minutes') >= 5 THEN
    RETURN QUERY SELECT 'rate_limited'::text, NULL::uuid;
    RETURN;
  END IF;

  SELECT count(*), count(*) FILTER (WHERE a.ip_hash = p_ip_hash) INTO v_all, v_mine
  FROM attempts a
  WHERE a.location_id = v_loc AND a.order_number = p_order_number
    AND NOT a.success AND a.at > now() - interval '1 hour';

  IF v_all >= 100 OR (v_all >= 10 AND v_mine >= 1) THEN
    -- Locked. The try still counts against the device.
    INSERT INTO attempts (ip_hash, location_id, order_number, success) VALUES (p_ip_hash, v_loc, p_order_number, false);
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
    RETURN;
  END IF;

  SELECT o.public_token INTO v_token FROM orders o
  WHERE o.location_id = v_loc
    AND o.business_date = current_business_date(v_loc)
    AND o.order_number = p_order_number
    AND o.phone_last4 = p_last4
    AND o.status <> 'picked_up'
  ORDER BY o.updated_at DESC
  LIMIT 1;

  INSERT INTO attempts (ip_hash, location_id, order_number, success)
  VALUES (p_ip_hash, v_loc, p_order_number, v_token IS NOT NULL);

  IF v_token IS NULL THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
  ELSE
    RETURN QUERY SELECT 'ok'::text, v_token;
  END IF;
END
$$;

-- Record (or update) the arrival for an order already matched.
CREATE FUNCTION web_check_in(p_order_token uuid, p_spot text, p_car text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id  bigint;
  v_loc smallint;
BEGIN
  SELECT o.id, o.location_id INTO v_id, v_loc FROM orders o
  WHERE o.public_token = p_order_token
    AND o.business_date = current_business_date(o.location_id)
    AND o.status IN ('preparing', 'ready');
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

-- What the guest page shows for one order. No rows once the order is no longer today's.
CREATE FUNCTION web_order_status(p_order_token uuid)
RETURNS TABLE (slug text, order_number text, status text, order_car text, expected_pickup_at timestamptz,
               spot text, car text, checked_in_at timestamptz, taken_out_at timestamptz, last_sync_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT l.slug, o.order_number, o.status, o.car, o.expected_pickup_at,
         a.spot, a.car, a.checked_in_at, a.taken_out_at, w.last_sync_at
  FROM orders o
  JOIN locations l ON l.id = o.location_id
  LEFT JOIN arrivals a ON a.order_id = o.id
  LEFT JOIN worker_status w ON w.location_id = o.location_id
  WHERE o.public_token = p_order_token AND o.business_date = current_business_date(o.location_id)
$$;

-- Pairing: 5 failed tries per device per 10 minutes. The code space (31^8, 15-minute life)
-- needs no global cap, and a global cap would let anyone switch pairing off.
CREATE OR REPLACE FUNCTION web_pair_device(p_code_hash text, p_token_hash text, p_ip_hash text)
RETURNS TABLE (result text, slug text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_device integer;
  v_loc    smallint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('pair:' || p_ip_hash));

  IF (SELECT count(*) FROM pair_attempts a
      WHERE a.ip_hash = p_ip_hash AND NOT a.success AND a.at > now() - interval '10 minutes') >= 5 THEN
    RETURN QUERY SELECT 'rate_limited'::text, NULL::text;
    RETURN;
  END IF;

  UPDATE devices d
  SET token_hash = p_token_hash, pairing_code_hash = NULL, pairing_expires_at = NULL, last_seen_at = now()
  WHERE d.pairing_code_hash = p_code_hash AND d.pairing_expires_at > now() AND d.revoked_at IS NULL
  RETURNING d.id, d.location_id INTO v_device, v_loc;

  INSERT INTO pair_attempts (ip_hash, success) VALUES (p_ip_hash, v_device IS NOT NULL);
  IF v_device IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::text;
    RETURN;
  END IF;
  INSERT INTO device_events (device_id, event) VALUES (v_device, 'paired');
  RETURN QUERY SELECT 'ok'::text, l.slug FROM locations l WHERE l.id = v_loc;
END
$$;

REVOKE ALL ON FUNCTION
  web_match_order(text, text, text, text), web_check_in(uuid, text, text), web_order_status(uuid)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  web_match_order(text, text, text, text), web_check_in(uuid, text, text), web_order_status(uuid)
TO pickup_web;
