-- Hardening: a least-privilege role for the worker, limits on pairing-code guessing,
-- and a record of tablets being paired and revoked.

CREATE TABLE pair_attempts (
  id      bigserial PRIMARY KEY,
  ip_hash text NOT NULL,
  at      timestamptz NOT NULL DEFAULT now(),
  success boolean NOT NULL
);
CREATE INDEX pair_attempts_by_ip ON pair_attempts (ip_hash, at);
CREATE INDEX pair_attempts_by_time ON pair_attempts (at);

-- Kept always: who was given access to arrivals, and when it was taken away.
CREATE TABLE device_events (
  id        bigserial PRIMARY KEY,
  device_id integer NOT NULL REFERENCES devices(id),
  event     text NOT NULL CHECK (event IN ('created', 'paired', 'revoked')),
  at        timestamptz NOT NULL DEFAULT now()
);

-- Pairing now counts failed tries: 5 per device per 10 minutes, 50 from anywhere per hour.
DROP FUNCTION web_pair_device(text, text);
CREATE FUNCTION web_pair_device(p_code_hash text, p_token_hash text, p_ip_hash text)
RETURNS TABLE (result text, slug text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_device integer;
  v_loc    smallint;
BEGIN
  IF (SELECT count(*) FROM pair_attempts a
      WHERE a.ip_hash = p_ip_hash AND NOT a.success AND a.at > now() - interval '10 minutes') >= 5
     OR (SELECT count(*) FROM pair_attempts a
         WHERE NOT a.success AND a.at > now() - interval '1 hour') >= 50 THEN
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
REVOKE ALL ON FUNCTION web_pair_device(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION web_pair_device(text, text, text) TO pickup_web;

-- Runs with the owner's rights so the worker role can call it without delete rights of its own.
CREATE OR REPLACE FUNCTION nightly_cleanup() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
  DELETE FROM pair_attempts WHERE at < now() - interval '24 hours';
$$;

-- The worker role: can write orders and its own sync time, and nothing else.
-- It cannot read arrivals, devices or attempts, and cannot change the schema.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pickup_worker') THEN
    CREATE ROLE pickup_worker NOLOGIN;
  END IF;
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM pickup_worker;
REVOKE ALL ON FUNCTION nightly_cleanup(), current_business_date(smallint) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO pickup_worker;
GRANT SELECT ON locations TO pickup_worker;
GRANT SELECT, INSERT, UPDATE ON orders, worker_status TO pickup_worker;
GRANT USAGE ON SEQUENCE orders_id_seq TO pickup_worker;
GRANT EXECUTE ON FUNCTION nightly_cleanup(), current_business_date(smallint) TO pickup_worker;
