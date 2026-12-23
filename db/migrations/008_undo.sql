-- Undo for "Taking it out". Staff tap the wrong card sometimes; for 5 minutes the tablet can put
-- the guest back on the board. A handoff time is held for 6 minutes before it goes to BunOS, so an
-- undone tap never reaches it.

ALTER TABLE handoffs ADD COLUMN arrival_id bigint;

CREATE OR REPLACE FUNCTION record_handoff() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO handoffs (arrival_id, location_id, order_number, business_date, arrived_at, ready_at, taken_out_at, wait_seconds, handoff_seconds)
  SELECT NEW.id, o.location_id, o.order_number, o.business_date, NEW.checked_in_at,
         -- "ready" after the handover is not a ready time
         CASE WHEN o.ready_at <= NEW.taken_out_at THEN o.ready_at END,
         NEW.taken_out_at,
         GREATEST(0, extract(epoch FROM NEW.taken_out_at - NEW.checked_in_at))::int,
         CASE WHEN o.ready_at <= NEW.taken_out_at
              THEN GREATEST(0, extract(epoch FROM NEW.taken_out_at - GREATEST(NEW.checked_in_at, o.ready_at)))::int END
  FROM orders o WHERE o.id = NEW.order_id AND o.status <> 'voided';   -- clearing a cancelled order is not a handoff
  RETURN NEW;
END
$$;

-- Held back until the undo window has closed.
CREATE OR REPLACE FUNCTION worker_handoffs_pending() RETURNS TABLE (
  id bigint, slug text, name text, order_number text, business_date integer,
  arrived_at timestamptz, ready_at timestamptz, taken_out_at timestamptz, wait_seconds integer, handoff_seconds integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT h.id, l.slug, l.name, h.order_number, h.business_date, h.arrived_at, h.ready_at, h.taken_out_at, h.wait_seconds, h.handoff_seconds
  FROM handoffs h JOIN locations l ON l.id = h.location_id
  WHERE h.sent_at IS NULL AND h.taken_out_at <= now() - interval '6 minutes' ORDER BY h.id LIMIT 25
$$;

-- Staff tapped "Undo": the guest is waiting again. Only within 5 minutes of the tap.
CREATE FUNCTION web_tablet_undo_take_out(p_token_hash text, p_arrival_id bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_order bigint;
BEGIN
  UPDATE arrivals a SET taken_out_at = NULL
  FROM devices d
  WHERE d.token_hash = p_token_hash AND d.revoked_at IS NULL
    AND a.location_id = d.location_id AND a.id = p_arrival_id
    AND a.taken_out_at > now() - interval '5 minutes'
  RETURNING a.order_id INTO v_order;
  IF v_order IS NULL THEN
    RETURN false;
  END IF;
  DELETE FROM handoffs h WHERE h.arrival_id = p_arrival_id AND h.sent_at IS NULL;
  -- Back to what Toast last said; the next sync corrects it if that has changed.
  UPDATE orders o SET status = CASE WHEN o.ready_at IS NOT NULL THEN 'ready' ELSE 'preparing' END, updated_at = now()
  WHERE o.id = v_order AND o.status = 'picked_up';
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION web_tablet_undo_take_out(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION web_tablet_undo_take_out(text, bigint) TO pickup_web;

-- The board also lists what was taken out in the last 5 minutes, so it can be undone.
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
               'voided', o.status = 'voided'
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
               'takenOutAt', a.taken_out_at
             ) ORDER BY a.taken_out_at DESC)
      FROM arrivals a JOIN orders o ON o.id = a.order_id
      WHERE a.location_id = v_loc AND a.taken_out_at > now() - interval '5 minutes'
        AND o.business_date = current_business_date(v_loc)
    ), '[]'::jsonb)
  );
END
$$;
