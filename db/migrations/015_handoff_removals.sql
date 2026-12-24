-- When an admin removes a check-in whose handoff time already went to BunOS, BunOS has to drop its
-- copy too, or its reports keep a handoff that never happened. The removal is queued here and the
-- worker sends it until BunOS takes it. Only the order number and date: nothing personal.

CREATE TABLE handoff_removals (
  handoff_id    bigint PRIMARY KEY,   -- the id BunOS knows it by: curbside-handoff-<handoff_id>
  location_id   smallint NOT NULL REFERENCES locations(id),
  order_number  text NOT NULL,
  business_date integer NOT NULL,
  removed_at    timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON handoff_removals FROM pickup_web, pickup_worker;

CREATE OR REPLACE FUNCTION web_admin_remove_arrival(p_arrival_id bigint, p_by text) RETURNS boolean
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
  -- Already at BunOS: queue the take-back. Not yet sent: it simply never goes.
  INSERT INTO handoff_removals (handoff_id, location_id, order_number, business_date)
  SELECT h.id, h.location_id, h.order_number, h.business_date FROM handoffs h
  WHERE h.arrival_id = p_arrival_id AND h.sent_at IS NOT NULL
  ON CONFLICT DO NOTHING;
  DELETE FROM handoffs h WHERE h.arrival_id = p_arrival_id;
  INSERT INTO admin_events (who, what) VALUES (p_by, 'removed the check-in for order #' || v_number || ' at ' || v_slug);
  RETURN true;
END;
$$;

CREATE FUNCTION worker_handoff_removals_pending() RETURNS TABLE (
  handoff_id bigint, slug text, name text, order_number text, business_date integer, removed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.handoff_id, l.slug, l.name, r.order_number, r.business_date, r.removed_at
  FROM handoff_removals r JOIN locations l ON l.id = r.location_id
  WHERE r.removed_at > now() - interval '7 days' ORDER BY r.removed_at LIMIT 25
$$;

-- BunOS took it: nothing left to keep. Ones it never took are dropped after 7 days, like unsent handoffs.
CREATE FUNCTION worker_handoff_removal_sent(p_handoff_id bigint) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  DELETE FROM handoff_removals WHERE handoff_id = p_handoff_id OR removed_at < now() - interval '7 days'
$$;

REVOKE ALL ON FUNCTION worker_handoff_removals_pending(), worker_handoff_removal_sent(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_handoff_removals_pending(), worker_handoff_removal_sent(bigint) TO pickup_worker;
