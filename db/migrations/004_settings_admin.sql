-- Settings page, admin sign-in, one link for every restaurant, and restaurant branding.
--
--  * settings: switches and API keys, changed from the settings page instead of Railway variables.
--    The web role can WRITE the Toast keys but can never read them back; only the worker can.
--  * admins: who may open the settings page (they sign in with their BunOS account).
--  * matching: the phone's last 4 digits are now optional (off by default), the restaurant is
--    optional (one link for all), and an order that was picked up or cancelled never matches.
--  * locations: an accent colour and an uploaded logo per restaurant.

CREATE TABLE settings (
  name       text PRIMARY KEY,
  value      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
INSERT INTO settings (name, value) VALUES ('require_phone_last4', 'false');

CREATE TABLE admins (
  email    text PRIMARY KEY CHECK (email = lower(email)),
  added_at timestamptz NOT NULL DEFAULT now(),
  added_by text
);

-- Who changed what, and when. Never the values.
CREATE TABLE admin_events (
  id   bigserial PRIMARY KEY,
  at   timestamptz NOT NULL DEFAULT now(),
  who  text NOT NULL,
  what text NOT NULL
);

CREATE TABLE admin_attempts (
  id      bigserial PRIMARY KEY,
  ip_hash text NOT NULL,
  account text NOT NULL,
  at      timestamptz NOT NULL DEFAULT now(),
  success boolean NOT NULL
);
CREATE INDEX admin_attempts_by_ip ON admin_attempts (ip_hash, at);
CREATE INDEX admin_attempts_by_account ON admin_attempts (account, at);

ALTER TABLE locations
  ADD COLUMN accent text NOT NULL DEFAULT '#d9480f' CHECK (accent ~ '^#[0-9a-f]{6}$'),
  ADD COLUMN logo_version integer NOT NULL DEFAULT 0,
  ADD COLUMN has_logo boolean NOT NULL DEFAULT false;
UPDATE locations SET accent = '#c8102e' WHERE slug = 'bao';

CREATE TABLE location_logos (
  location_id smallint PRIMARY KEY REFERENCES locations(id),
  mime        text NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp')),
  bytes       bytea NOT NULL CHECK (octet_length(bytes) <= 300000)
);

REVOKE ALL ON settings, admins, admin_events, admin_attempts, location_logos FROM pickup_web, pickup_worker;
GRANT SELECT (accent, logo_version, has_logo) ON locations TO pickup_web;

-- A try on a page that covers every restaurant has no location.
ALTER TABLE attempts ALTER COLUMN location_id DROP NOT NULL;
CREATE INDEX attempts_by_number ON attempts (order_number, at);

------------------------------------------------------------------------------
-- Guest matching
------------------------------------------------------------------------------

DROP FUNCTION web_match_order(text, text, text, text);

-- Match one of today's orders that is still waiting to be picked up.
--   p_slug   the restaurant, or NULL to look in every restaurant (one link for all)
--   p_last4  checked only when the "require_phone_last4" setting is on
-- result: 'ok', 'not_found' (also a locked, picked-up or cancelled order), 'choose' (the same
-- number is waiting at more than one restaurant, so the guest must say which) or 'rate_limited'.
--
-- Limits, counted per order number across restaurants:
--   5 failed tries per device (IP) per 10 minutes;
--   30 matched orders per device per hour, so nobody can walk through the day's numbers;
--   once a number has 10 failures in an hour it is locked for every device that has already
--   failed on it; after 100 it is locked for everyone.
CREATE FUNCTION web_match_order(p_slug text, p_order_number text, p_last4 text, p_ip_hash text)
RETURNS TABLE (result text, order_token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_loc    smallint;
  v_need4  boolean;
  v_tokens uuid[];
  v_all    integer;
  v_mine   integer;
BEGIN
  IF p_slug IS NOT NULL THEN
    SELECT l.id INTO v_loc FROM locations l WHERE l.slug = p_slug;
    IF v_loc IS NULL THEN
      RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
      RETURN;
    END IF;
  END IF;

  -- Serialise tries from one device and tries on one number, so the counts below are exact.
  PERFORM pg_advisory_xact_lock(hashtext('ip:' || p_ip_hash));
  PERFORM pg_advisory_xact_lock(hashtext('order:' || p_order_number));

  IF (SELECT count(*) FROM attempts a
      WHERE a.ip_hash = p_ip_hash AND NOT a.success AND a.at > now() - interval '10 minutes') >= 5
     OR (SELECT count(*) FROM attempts a
         WHERE a.ip_hash = p_ip_hash AND a.success AND a.at > now() - interval '1 hour') >= 30 THEN
    RETURN QUERY SELECT 'rate_limited'::text, NULL::uuid;
    RETURN;
  END IF;

  SELECT count(*), count(*) FILTER (WHERE a.ip_hash = p_ip_hash) INTO v_all, v_mine
  FROM attempts a
  WHERE a.order_number = p_order_number AND NOT a.success AND a.at > now() - interval '1 hour';

  IF v_all >= 100 OR (v_all >= 10 AND v_mine >= 1) THEN
    INSERT INTO attempts (ip_hash, location_id, order_number, success) VALUES (p_ip_hash, v_loc, p_order_number, false);
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
    RETURN;
  END IF;

  SELECT COALESCE((SELECT s.value = 'true' FROM settings s WHERE s.name = 'require_phone_last4'), false) INTO v_need4;

  -- The newest waiting order with this number at each restaurant.
  SELECT array_agg(t.public_token) INTO v_tokens FROM (
    SELECT DISTINCT ON (o.location_id) o.public_token
    FROM orders o
    WHERE (v_loc IS NULL OR o.location_id = v_loc)
      AND o.business_date = current_business_date(o.location_id)
      AND o.order_number = p_order_number
      AND o.status IN ('preparing', 'ready')
      AND (NOT v_need4 OR o.phone_last4 = p_last4)
      AND NOT EXISTS (SELECT 1 FROM arrivals a WHERE a.order_id = o.id AND a.taken_out_at IS NOT NULL)
    ORDER BY o.location_id, o.updated_at DESC
  ) t;

  IF v_tokens IS NULL THEN
    INSERT INTO attempts (ip_hash, location_id, order_number, success) VALUES (p_ip_hash, v_loc, p_order_number, false);
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
  ELSIF array_length(v_tokens, 1) > 1 THEN
    -- Not a failure and not yet a match: the guest is asked which restaurant.
    RETURN QUERY SELECT 'choose'::text, NULL::uuid;
  ELSE
    INSERT INTO attempts (ip_hash, location_id, order_number, success) VALUES (p_ip_hash, v_loc, p_order_number, true);
    RETURN QUERY SELECT 'ok'::text, v_tokens[1];
  END IF;
END
$$;

-- What every visitor's page may know: whether the phone digits are asked for, and the bot check's public key.
CREATE FUNCTION web_public_config() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'requireLast4', COALESCE((SELECT value = 'true' FROM settings WHERE name = 'require_phone_last4'), false),
    'turnstileSiteKey', (SELECT value FROM settings WHERE name = 'turnstile_site_key'))
$$;

-- The two secrets the web app itself needs. Every other name returns nothing.
CREATE FUNCTION web_secret(p_name text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT value FROM settings WHERE name = p_name AND p_name IN ('turnstile_secret_key', 'status_token_hash')
$$;

CREATE FUNCTION web_logo(p_slug text) RETURNS TABLE (mime text, bytes bytea)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT g.mime, g.bytes FROM location_logos g JOIN locations l ON l.id = g.location_id WHERE l.slug = p_slug
$$;

------------------------------------------------------------------------------
-- Admin sign-in
------------------------------------------------------------------------------

CREATE FUNCTION web_is_admin(p_email text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM admins WHERE email = lower(p_email))
$$;

-- 10 failed sign-ins per device, and 10 per account, per 15 minutes.
CREATE FUNCTION web_admin_login_allowed(p_ip_hash text, p_account text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT (SELECT count(*) FROM admin_attempts WHERE ip_hash = p_ip_hash AND NOT success AND at > now() - interval '15 minutes') < 10
     AND (SELECT count(*) FROM admin_attempts WHERE account = p_account AND NOT success AND at > now() - interval '15 minutes') < 10
$$;

CREATE FUNCTION web_admin_login_record(p_ip_hash text, p_account text, p_success boolean, p_email text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO admin_attempts (ip_hash, account, success) VALUES (p_ip_hash, p_account, p_success);
  IF p_success THEN
    INSERT INTO admin_events (who, what) VALUES (lower(p_email), 'signed in');
  END IF;
END
$$;

------------------------------------------------------------------------------
-- Settings page. The web app calls these only for a signed-in admin.
------------------------------------------------------------------------------

-- Everything the settings page shows. Secret values are never included, only whether they are set.
CREATE FUNCTION web_admin_overview() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'settings', COALESCE((SELECT jsonb_object_agg(s.name, jsonb_build_object(
        'value', CASE WHEN s.name IN ('require_phone_last4', 'toast_api_host', 'turnstile_site_key') THEN s.value END,
        'updatedAt', s.updated_at, 'updatedBy', s.updated_by)) FROM settings s), '{}'::jsonb),
    'locations', (SELECT jsonb_agg(jsonb_build_object(
        'slug', l.slug, 'name', l.name, 'phone', l.phone, 'toastGuid', l.toast_restaurant_guid,
        'timezone', l.timezone, 'closeoutHour', l.closeout_hour, 'accent', l.accent,
        'logoVersion', l.logo_version,
        'hasLogo', l.has_logo,
        'toastLastSyncAt', (SELECT w.last_sync_at FROM worker_status w WHERE w.location_id = l.id)) ORDER BY l.id) FROM locations l),
    'tablets', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', d.id, 'slug', l.slug, 'name', d.name, 'paired', d.token_hash IS NOT NULL,
        'lastSeenAt', d.last_seen_at, 'revokedAt', d.revoked_at,
        'codeExpiresAt', CASE WHEN d.token_hash IS NULL THEN d.pairing_expires_at END) ORDER BY d.id DESC)
      FROM devices d JOIN locations l ON l.id = d.location_id
      WHERE d.revoked_at IS NULL OR d.revoked_at > now() - interval '30 days'), '[]'::jsonb),
    'admins', COALESCE((SELECT jsonb_agg(jsonb_build_object('email', a.email, 'addedAt', a.added_at) ORDER BY a.added_at) FROM admins a), '[]'::jsonb),
    'events', COALESCE((SELECT jsonb_agg(e) FROM (
        SELECT jsonb_build_object('at', at, 'who', who, 'what', what) AS e FROM admin_events ORDER BY id DESC LIMIT 25) x), '[]'::jsonb),
    'now', now())
$$;

-- Save or (with NULL) remove one setting. Unknown names are refused.
CREATE FUNCTION web_admin_set_setting(p_name text, p_value text, p_by text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_name NOT IN ('require_phone_last4', 'toast_client_id', 'toast_client_secret', 'toast_api_host',
                    'turnstile_site_key', 'turnstile_secret_key', 'status_token_hash') THEN
    RETURN false;
  END IF;
  IF p_value IS NULL THEN
    DELETE FROM settings WHERE name = p_name;
    INSERT INTO admin_events (who, what) VALUES (p_by, 'removed ' || p_name);
  ELSE
    INSERT INTO settings (name, value, updated_by) VALUES (p_name, left(p_value, 4000), p_by)
    ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by;
    INSERT INTO admin_events (who, what)
    VALUES (p_by, CASE WHEN p_name = 'require_phone_last4' THEN 'set ' || p_name || ' to ' || p_value ELSE 'changed ' || p_name END);
  END IF;
  RETURN true;
END
$$;

CREATE FUNCTION web_admin_set_location(p_slug text, p_name text, p_phone text, p_toast_guid text, p_timezone text,
                                       p_closeout_hour integer, p_accent text, p_by text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- An unknown time zone would break every query that works out today's business date.
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_timezone) THEN
    RETURN false;
  END IF;
  UPDATE locations SET name = left(p_name, 60), phone = NULLIF(left(p_phone, 30), ''),
         toast_restaurant_guid = NULLIF(p_toast_guid, ''), timezone = p_timezone,
         closeout_hour = p_closeout_hour, accent = p_accent
  WHERE slug = p_slug;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO admin_events (who, what) VALUES (p_by, 'changed restaurant ' || p_slug);
  RETURN true;
END
$$;

CREATE FUNCTION web_admin_set_logo(p_slug text, p_mime text, p_bytes bytea, p_by text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_loc smallint;
BEGIN
  UPDATE locations SET logo_version = logo_version + 1, has_logo = p_bytes IS NOT NULL WHERE slug = p_slug RETURNING id INTO v_loc;
  IF v_loc IS NULL THEN
    RETURN false;
  END IF;
  IF p_bytes IS NULL THEN
    DELETE FROM location_logos WHERE location_id = v_loc;
  ELSE
    INSERT INTO location_logos (location_id, mime, bytes) VALUES (v_loc, p_mime, p_bytes)
    ON CONFLICT (location_id) DO UPDATE SET mime = EXCLUDED.mime, bytes = EXCLUDED.bytes;
  END IF;
  INSERT INTO admin_events (who, what) VALUES (p_by, CASE WHEN p_bytes IS NULL THEN 'removed logo ' ELSE 'changed logo ' END || p_slug);
  RETURN true;
END
$$;

-- A one-time pairing code for a new tablet, good for 15 minutes. Returns the tablet's id.
CREATE FUNCTION web_admin_pair_tablet(p_slug text, p_name text, p_code_hash text, p_by text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id integer;
BEGIN
  INSERT INTO devices (location_id, name, pairing_code_hash, pairing_expires_at)
  SELECT l.id, left(p_name, 40), p_code_hash, now() + interval '15 minutes' FROM locations l WHERE l.slug = p_slug
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    INSERT INTO device_events (device_id, event) VALUES (v_id, 'created');
    INSERT INTO admin_events (who, what) VALUES (p_by, 'made a pairing code for tablet #' || v_id || ' at ' || p_slug);
  END IF;
  RETURN v_id;
END
$$;

CREATE FUNCTION web_admin_revoke_tablet(p_id integer, p_by text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE devices SET revoked_at = now(), pairing_code_hash = NULL WHERE id = p_id AND revoked_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO device_events (device_id, event) VALUES (p_id, 'revoked');
  INSERT INTO admin_events (who, what) VALUES (p_by, 'revoked tablet #' || p_id);
  RETURN true;
END
$$;

-- Add or remove an admin. The last admin, and the admin themselves, cannot be removed.
CREATE FUNCTION web_admin_set_admin(p_email text, p_add boolean, p_by text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_add THEN
    INSERT INTO admins (email, added_by) VALUES (lower(p_email), p_by) ON CONFLICT DO NOTHING;
  ELSE
    IF lower(p_email) = lower(p_by) OR (SELECT count(*) FROM admins) <= 1 THEN
      RETURN false;
    END IF;
    DELETE FROM admins WHERE email = lower(p_email);
  END IF;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO admin_events (who, what) VALUES (p_by, CASE WHEN p_add THEN 'added admin ' ELSE 'removed admin ' END || lower(p_email));
  RETURN true;
END
$$;

------------------------------------------------------------------------------
-- Worker
------------------------------------------------------------------------------

-- The Toast keys, as saved on the settings page (encrypted). Only the worker may call this.
CREATE FUNCTION worker_toast_settings() RETURNS TABLE (name text, value text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.name, s.value FROM settings s WHERE s.name IN ('toast_client_id', 'toast_client_secret', 'toast_api_host')
$$;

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
  DELETE FROM admin_attempts WHERE at < now() - interval '24 hours';
  DELETE FROM admin_events WHERE at < now() - interval '400 days';
$$;

REVOKE ALL ON FUNCTION
  web_match_order(text, text, text, text), web_public_config(), web_secret(text), web_logo(text),
  web_is_admin(text), web_admin_login_allowed(text, text), web_admin_login_record(text, text, boolean, text),
  web_admin_overview(), web_admin_set_setting(text, text, text),
  web_admin_set_location(text, text, text, text, text, integer, text, text),
  web_admin_set_logo(text, text, bytea, text), web_admin_pair_tablet(text, text, text, text),
  web_admin_revoke_tablet(integer, text), web_admin_set_admin(text, boolean, text), worker_toast_settings()
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  web_match_order(text, text, text, text), web_public_config(), web_secret(text), web_logo(text),
  web_is_admin(text), web_admin_login_allowed(text, text), web_admin_login_record(text, text, boolean, text),
  web_admin_overview(), web_admin_set_setting(text, text, text),
  web_admin_set_location(text, text, text, text, text, integer, text, text),
  web_admin_set_logo(text, text, bytea, text), web_admin_pair_tablet(text, text, text, text),
  web_admin_revoke_tablet(integer, text), web_admin_set_admin(text, boolean, text)
TO pickup_web;
GRANT EXECUTE ON FUNCTION worker_toast_settings() TO pickup_worker;
