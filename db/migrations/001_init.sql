-- Curbside pickup database.
-- Holds only today's curbside orders and arrivals, plus daily counts.
-- The web app connects as pickup_web, which can only call the web_* functions below.

CREATE TABLE locations (
  id                    smallserial PRIMARY KEY,
  slug                  text NOT NULL UNIQUE,
  name                  text NOT NULL,
  toast_restaurant_guid text,
  phone                 text,
  timezone              text NOT NULL DEFAULT 'America/New_York',
  -- Hour of the day (local) at which Toast's business day rolls over.
  closeout_hour         smallint NOT NULL DEFAULT 4 CHECK (closeout_hour BETWEEN 0 AND 23)
);

CREATE TABLE orders (
  id                 bigserial PRIMARY KEY,
  location_id        smallint NOT NULL REFERENCES locations(id),
  toast_order_guid   text NOT NULL,
  order_number       text NOT NULL,
  business_date      integer NOT NULL,
  phone_last4        text,
  car                text,
  expected_pickup_at timestamptz,
  ready_at           timestamptz,
  status             text NOT NULL CHECK (status IN ('preparing', 'ready', 'picked_up', 'voided')),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (location_id, toast_order_guid)
);
CREATE INDEX orders_lookup ON orders (location_id, business_date, order_number);

CREATE TABLE arrivals (
  id              bigserial PRIMARY KEY,
  order_id        bigint NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  location_id     smallint NOT NULL REFERENCES locations(id),
  spot            text NOT NULL,
  car             text NOT NULL,
  checked_in_at   timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  taken_out_at    timestamptz
);
CREATE INDEX arrivals_open ON arrivals (location_id) WHERE taken_out_at IS NULL;

CREATE TABLE devices (
  id                 serial PRIMARY KEY,
  location_id        smallint NOT NULL REFERENCES locations(id),
  name               text NOT NULL,
  token_hash         text UNIQUE,
  pairing_code_hash  text UNIQUE,
  pairing_expires_at timestamptz,
  last_seen_at       timestamptz,
  revoked_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE attempts (
  id           bigserial PRIMARY KEY,
  ip_hash      text NOT NULL,
  location_id  smallint NOT NULL REFERENCES locations(id),
  order_number text NOT NULL,
  at           timestamptz NOT NULL DEFAULT now(),
  success      boolean NOT NULL
);
CREATE INDEX attempts_by_ip ON attempts (ip_hash, at);
CREATE INDEX attempts_by_order ON attempts (location_id, order_number, at);

CREATE TABLE daily_stats (
  location_id         smallint NOT NULL REFERENCES locations(id),
  date                date NOT NULL,
  arrivals            integer NOT NULL,
  median_wait_seconds integer,
  PRIMARY KEY (location_id, date)
);

CREATE TABLE worker_status (
  location_id  smallint PRIMARY KEY REFERENCES locations(id),
  last_sync_at timestamptz NOT NULL
);

INSERT INTO locations (slug, name) VALUES ('bun', 'Bun Burger'), ('bao', 'Bao');

-- Toast's business date (yyyymmdd) that is current at a location right now.
CREATE FUNCTION current_business_date(p_location_id smallint) RETURNS integer
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT to_char((now() AT TIME ZONE l.timezone) - make_interval(hours => l.closeout_hour), 'YYYYMMDD')::integer
  FROM locations l WHERE l.id = p_location_id
$$;

-- Roll yesterday's arrivals into daily_stats, then delete everything that is not today's.
CREATE FUNCTION nightly_cleanup() RETURNS void
LANGUAGE sql SET search_path = public, pg_temp AS $$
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

  DELETE FROM orders WHERE business_date < current_business_date(location_id);
  DELETE FROM attempts WHERE at < now() - interval '24 hours';
$$;

------------------------------------------------------------------------------
-- Functions the web app may call. Each runs with the owner's rights, so the
-- web role itself needs no access to orders, arrivals, devices or attempts.
------------------------------------------------------------------------------

-- Match one order by restaurant + order number + phone last 4.
-- result: 'ok', 'not_found' (also used for a locked order) or 'rate_limited'.
CREATE FUNCTION web_match_order(p_slug text, p_order_number text, p_last4 text, p_ip_hash text)
RETURNS TABLE (result text, order_id bigint, car text, status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_loc   smallint;
  v_order orders%ROWTYPE;
BEGIN
  SELECT l.id INTO v_loc FROM locations l WHERE l.slug = p_slug;
  IF v_loc IS NULL THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::bigint, NULL::text, NULL::text;
    RETURN;
  END IF;

  -- About 5 failed tries per device per 10 minutes.
  IF (SELECT count(*) FROM attempts a
      WHERE a.ip_hash = p_ip_hash AND NOT a.success AND a.at > now() - interval '10 minutes') >= 5 THEN
    RETURN QUERY SELECT 'rate_limited'::text, NULL::bigint, NULL::text, NULL::text;
    RETURN;
  END IF;

  -- About 10 failed tries per order number per hour, after which that order locks.
  IF (SELECT count(*) FROM attempts a
      WHERE a.location_id = v_loc AND a.order_number = p_order_number
        AND NOT a.success AND a.at > now() - interval '1 hour') >= 10 THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::bigint, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT o.* INTO v_order FROM orders o
  WHERE o.location_id = v_loc
    AND o.business_date = current_business_date(v_loc)
    AND o.order_number = p_order_number
    AND o.phone_last4 = p_last4
    AND o.status <> 'picked_up'
  ORDER BY o.updated_at DESC
  LIMIT 1;

  INSERT INTO attempts (ip_hash, location_id, order_number, success)
  VALUES (p_ip_hash, v_loc, p_order_number, v_order.id IS NOT NULL);

  IF v_order.id IS NULL THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::bigint, NULL::text, NULL::text;
  ELSE
    RETURN QUERY SELECT 'ok'::text, v_order.id, v_order.car, v_order.status;
  END IF;
END
$$;

-- Record (or update) the arrival for an order already matched.
CREATE FUNCTION web_check_in(p_order_id bigint, p_spot text, p_car text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_loc smallint;
BEGIN
  SELECT o.location_id INTO v_loc FROM orders o
  WHERE o.id = p_order_id
    AND o.business_date = current_business_date(o.location_id)
    AND o.status IN ('preparing', 'ready');
  IF v_loc IS NULL THEN
    RETURN false;
  END IF;

  INSERT INTO arrivals (order_id, location_id, spot, car)
  VALUES (p_order_id, v_loc, p_spot, p_car)
  ON CONFLICT (order_id) DO UPDATE
    SET spot = EXCLUDED.spot, car = EXCLUDED.car
    WHERE arrivals.taken_out_at IS NULL;
  RETURN true;
END
$$;

-- What the guest page shows for one order. No rows once the order is no longer today's.
CREATE FUNCTION web_order_status(p_order_id bigint)
RETURNS TABLE (slug text, order_number text, status text, order_car text, expected_pickup_at timestamptz,
               spot text, car text, checked_in_at timestamptz, taken_out_at timestamptz, last_sync_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT l.slug, o.order_number, o.status, o.car, o.expected_pickup_at,
         a.spot, a.car, a.checked_in_at, a.taken_out_at, w.last_sync_at
  FROM orders o
  JOIN locations l ON l.id = o.location_id
  LEFT JOIN arrivals a ON a.order_id = o.id
  LEFT JOIN worker_status w ON w.location_id = o.location_id
  WHERE o.id = p_order_id AND o.business_date = current_business_date(o.location_id)
$$;

-- Turn a one-time pairing code into a signed-in tablet. Returns the restaurant's slug, or NULL.
CREATE FUNCTION web_pair_device(p_code_hash text, p_token_hash text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_loc smallint;
BEGIN
  UPDATE devices d
  SET token_hash = p_token_hash, pairing_code_hash = NULL, pairing_expires_at = NULL, last_seen_at = now()
  WHERE d.pairing_code_hash = p_code_hash AND d.pairing_expires_at > now() AND d.revoked_at IS NULL
  RETURNING d.location_id INTO v_loc;
  RETURN (SELECT l.slug FROM locations l WHERE l.id = v_loc);
END
$$;

-- Everything the tablet page needs, for the tablet holding this token. NULL if the token is not valid.
CREATE FUNCTION web_tablet_board(p_token_hash text) RETURNS jsonb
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
               'voided', o.status = 'voided'
             ) ORDER BY a.checked_in_at)
      FROM arrivals a JOIN orders o ON o.id = a.order_id
      WHERE a.location_id = v_loc AND a.taken_out_at IS NULL
        AND o.business_date = current_business_date(v_loc)
    ), '[]'::jsonb)
  );
END
$$;

-- Staff tapped the card: stop the chime.
CREATE FUNCTION web_tablet_ack(p_token_hash text, p_arrival_id bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE arrivals a SET acknowledged_at = COALESCE(a.acknowledged_at, now())
  FROM devices d
  WHERE d.token_hash = p_token_hash AND d.revoked_at IS NULL
    AND a.location_id = d.location_id AND a.id = p_arrival_id;
  RETURN FOUND;
END
$$;

-- Staff tapped "Taking it out": close the card and tell the guest.
CREATE FUNCTION web_tablet_take_out(p_token_hash text, p_arrival_id bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_order bigint;
BEGIN
  UPDATE arrivals a
  SET taken_out_at = COALESCE(a.taken_out_at, now()),
      acknowledged_at = COALESCE(a.acknowledged_at, now())
  FROM devices d
  WHERE d.token_hash = p_token_hash AND d.revoked_at IS NULL
    AND a.location_id = d.location_id AND a.id = p_arrival_id
  RETURNING a.order_id INTO v_order;
  IF v_order IS NULL THEN
    RETURN false;
  END IF;
  UPDATE orders o SET status = 'picked_up', updated_at = now()
  WHERE o.id = v_order AND o.status <> 'voided';
  RETURN true;
END
$$;

-- Status page: per restaurant, when its tablet was last seen and when Toast last synced. No order data.
CREATE FUNCTION web_status() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'slug', l.slug,
           'name', l.name,
           'tabletLastSeenAt', (SELECT max(d.last_seen_at) FROM devices d
                                WHERE d.location_id = l.id AND d.revoked_at IS NULL),
           'toastLastSyncAt', (SELECT w.last_sync_at FROM worker_status w WHERE w.location_id = l.id)
         ) ORDER BY l.id), '[]'::jsonb)
  FROM locations l
$$;

-- The web role: no table access beyond the public columns of locations.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pickup_web') THEN
    CREATE ROLE pickup_web NOLOGIN;
  END IF;
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM pickup_web;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO pickup_web;
GRANT SELECT (id, slug, name, phone) ON locations TO pickup_web;
GRANT EXECUTE ON FUNCTION
  web_match_order(text, text, text, text),
  web_check_in(bigint, text, text),
  web_order_status(bigint),
  web_pair_device(text, text),
  web_tablet_board(text),
  web_tablet_ack(text, bigint),
  web_tablet_take_out(text, bigint),
  web_status()
TO pickup_web;
