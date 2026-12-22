-- The LED panel: a sign that lights up when guests are waiting. It asks /api/panel every few
-- seconds with its own token and gets back counts only: no order numbers, cars or phones.

CREATE FUNCTION web_panel() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_agg(jsonb_build_object(
      'slug', l.slug, 'name', l.name,
      -- guests who checked in and have not been handed their order
      'waiting', w.waiting,
      -- of those, the ones whose order is ready to take out
      'ready', w.ready,
      'longestWaitSeconds', w.longest, 'longestReadyWaitSeconds', w.longest_ready,
      -- true when Toast has not been pulled for 2 minutes, so "ready" may be out of date
      'stale', COALESCE((SELECT s.last_sync_at < now() - interval '2 minutes' FROM worker_status s WHERE s.location_id = l.id), true)
    ) ORDER BY l.id)
  FROM locations l
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS waiting,
           count(*) FILTER (WHERE o.status = 'ready')::int AS ready,
           COALESCE(extract(epoch FROM now() - min(a.checked_in_at))::int, 0) AS longest,
           COALESCE(extract(epoch FROM now() - min(a.checked_in_at) FILTER (WHERE o.status = 'ready'))::int, 0) AS longest_ready
    FROM arrivals a JOIN orders o ON o.id = a.order_id
    WHERE a.location_id = l.id AND a.taken_out_at IS NULL AND o.status IN ('preparing', 'ready')
      AND o.business_date = current_business_date(l.id)
  ) w
$$;
REVOKE ALL ON FUNCTION web_panel() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION web_panel() TO pickup_web;

-- The panel's token is kept like the status page's: only its hash, readable by the web role.
CREATE OR REPLACE FUNCTION web_secret(p_name text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT value FROM settings WHERE name = p_name AND p_name IN ('turnstile_secret_key', 'status_token_hash', 'panel_token_hash')
$$;

CREATE OR REPLACE FUNCTION web_admin_set_setting(p_name text, p_value text, p_by text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_name NOT IN ('require_phone_last4', 'toast_client_id', 'toast_client_secret', 'toast_api_host',
                    'turnstile_site_key', 'turnstile_secret_key', 'status_token_hash',
                    'bunos_alert_url', 'bunos_alert_key', 'alert_test_requested', 'panel_token_hash') THEN
    RETURN false;
  END IF;
  IF p_value IS NULL THEN
    DELETE FROM settings WHERE name = p_name;
    INSERT INTO admin_events (who, what) VALUES (p_by, 'removed ' || p_name);
  ELSE
    INSERT INTO settings (name, value, updated_by) VALUES (p_name, left(p_value, 4000), p_by)
    ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by;
    INSERT INTO admin_events (who, what)
    VALUES (p_by, CASE WHEN p_name = 'require_phone_last4' THEN 'set ' || p_name || ' to ' || p_value
                       WHEN p_name = 'alert_test_requested' THEN 'asked for a test alert'
                       ELSE 'changed ' || p_name END);
  END IF;
  RETURN true;
END
$$;
