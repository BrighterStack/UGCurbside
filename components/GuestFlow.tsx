"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type GuestState = "matched" | "preparing" | "late" | "ready" | "on_its_way" | "cancelled";
type Status = { state: GuestState; orderNumber: string; car: string | null; spot: string | null; stale: boolean };
type Step = "loading" | "find" | "arrive" | "status";

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, options: { sitekey: string; callback: (token: string) => void; "expired-callback": () => void }) => string;
      reset: (id?: string) => void;
      remove: (id: string) => void;
    };
  }
}

const POLL_MS = 10_000;
const DONE: GuestState[] = ["on_its_way", "cancelled"];
const STEPS = ["Checked in", "Being prepared", "Ready", "On its way"];
const STEP_OF: Record<GuestState, number> = { matched: 0, preparing: 1, late: 1, ready: 2, on_its_way: 4, cancelled: 0 };

function Progress({ state }: { state: GuestState }) {
  const current = STEP_OF[state];
  return (
    <ol className="steps" aria-label="Order progress">
      {STEPS.map((label, i) => (
        <li key={label} className={i < current ? "done" : i === current ? "now" : ""} aria-current={i === current ? "step" : undefined}>
          <span className="dot" aria-hidden="true">{i < current ? "✓" : ""}</span>
          {label}
        </li>
      ))}
    </ol>
  );
}

export default function GuestFlow(props: { slug: string; name: string; phone: string | null; turnstileSiteKey: string | null }) {
  const { slug, name, phone, turnstileSiteKey } = props;
  const [step, setStep] = useState<Step>("loading");
  const [status, setStatus] = useState<Status | null>(null);
  const [down, setDown] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [orderNumber, setOrderNumber] = useState("");
  const [last4, setLast4] = useState("");
  const [car, setCar] = useState("");
  const [spot, setSpot] = useState("");
  const [botToken, setBotToken] = useState<string | null>(null);
  const widgetEl = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);
  const failures = useRef(0);

  const callUs = phone ? <a href={`tel:${phone.replace(/[^\d+]/g, "")}`}>{phone}</a> : <>the restaurant</>;

  const apply = useCallback((next: Status | null) => {
    setStatus(next);
    if (!next) setStep("find");
    else if (next.state === "matched") {
      setCar((current) => current || next.car || "");
      setStep("arrive");
    } else setStep("status");
  }, []);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/guest/status?slug=${encodeURIComponent(slug)}`, { cache: "no-store" });
      const body = await res.json();
      if (!res.ok || !body.ok) throw new Error("status failed");
      failures.current = 0;
      setDown(false);
      return body.status as Status | null;
    } catch {
      // One missed update is normal on a phone; two in a row means something is wrong.
      if (++failures.current >= 2) setDown(true);
      return undefined;
    }
  }, [slug]);

  // On open: pick up where this phone left off.
  useEffect(() => {
    let cancelled = false;
    refresh().then((next) => {
      if (cancelled) return;
      if (next === undefined) {
        setDown(true);
        setStep("find");
      } else apply(next);
    });
    return () => { cancelled = true; };
  }, [refresh, apply]);

  // While waiting: the page updates itself every ~10 seconds, and stops once the order is on its way.
  const waiting = step === "status" && status !== null && !DONE.includes(status.state);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(async () => {
      const next = await refresh();
      if (next) setStatus(next);
      else if (next === null) apply(null);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, refresh, apply]);

  // Bot check, shown with the order form.
  useEffect(() => {
    if (step !== "find" || !turnstileSiteKey) return;
    let stopped = false;
    const tryRender = () => {
      if (stopped || widgetId.current || !widgetEl.current) return;
      if (!window.turnstile) {
        setTimeout(tryRender, 200);
        return;
      }
      widgetId.current = window.turnstile.render(widgetEl.current, {
        sitekey: turnstileSiteKey,
        callback: setBotToken,
        "expired-callback": () => setBotToken(null),
      });
    };
    tryRender();
    return () => {
      stopped = true;
      if (widgetId.current) window.turnstile?.remove(widgetId.current);
      widgetId.current = null;
      setBotToken(null);
    };
  }, [step, turnstileSiteKey]);

  async function post(path: string, payload: object) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug, ...payload }),
      });
      const body = await res.json();
      if (body.reason === "down" || (!res.ok && !body.reason)) throw new Error("down");
      setDown(false);
      return body as { ok: boolean; reason?: string; status?: Status | null };
    } catch {
      setDown(true);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function findOrder(event: React.FormEvent) {
    event.preventDefault();
    const body = await post("/api/guest/match", { orderNumber, last4, turnstileToken: botToken });
    if (!body) return;
    if (body.ok && body.status) {
      apply(body.status);
      return;
    }
    if (widgetId.current) window.turnstile?.reset(widgetId.current);
    setBotToken(null);
    if (body.reason === "rate_limited") setError("rate_limited");
    else if (body.reason === "bot") setError("bot");
    else setError("not_found");
  }

  async function checkIn(event: React.FormEvent) {
    event.preventDefault();
    const body = await post("/api/guest/check-in", { spot, car });
    if (!body) return;
    if (body.reason === "session") apply(null);
    else if (body.status) apply(body.status);
  }

  async function startOver() {
    await fetch(`/api/guest/status?slug=${encodeURIComponent(slug)}`, { method: "DELETE" }).catch(() => {});
    setOrderNumber("");
    setLast4("");
    setCar("");
    setSpot("");
    setError(null);
    apply(null);
  }

  return (
    <main className="guest">
      <header>
        <p className="restaurant">{name}</p>
        <h1>Curbside pickup</h1>
        {status && <p className="order">Order #{status.orderNumber}</p>}
      </header>

      {down && (
        <p className="notice bad" role="alert">
          Curbside check-in isn&apos;t working right now{step === "status" ? ", so this page may be out of date" : " and we have not been told you're here"}.
          Please call us at {callUs}.
        </p>
      )}

      {step === "loading" && <div className="skeleton" aria-label="Loading" />}

      {step === "find" && (
        <form onSubmit={findOrder}>
          <p className="lead">Let us know you&apos;re here and we&apos;ll bring your order out to your car.</p>
          <label>
            Order number
            <input inputMode="numeric" autoComplete="off" required maxLength={12} value={orderNumber}
              onChange={(e) => setOrderNumber(e.target.value)} placeholder="From your text" />
          </label>
          <label>
            Last 4 digits of your phone number
            <input inputMode="numeric" autoComplete="off" required pattern="\d{4}" maxLength={4} value={last4}
              onChange={(e) => setLast4(e.target.value.replace(/\D/g, ""))} placeholder="The phone on the order" />
          </label>
          {turnstileSiteKey && <div ref={widgetEl} className="turnstile" />}
          {error === "not_found" && (
            <p className="notice bad" role="alert">
              We couldn&apos;t find that order. Check the number in your text, or call us at {callUs}.
              If you only just ordered, give us a minute and try again.
            </p>
          )}
          {error === "rate_limited" && (
            <p className="notice bad" role="alert">Too many tries. Please wait a few minutes, or call us at {callUs}.</p>
          )}
          {error === "bot" && <p className="notice bad" role="alert">Please complete the check above and try again.</p>}
          <button className="button" disabled={busy || (!!turnstileSiteKey && !botToken)}>
            {busy ? "Looking…" : "Find my order"}
          </button>
          <p className="small">No order number? Call us at {callUs}.</p>
        </form>
      )}

      {step === "arrive" && status && (
        <form onSubmit={checkIn}>
          <p className="lead">Found it. Tell us where you&apos;re parked and we&apos;ll bring it out.</p>
          <label>
            Your car
            <input required maxLength={80} value={car} onChange={(e) => setCar(e.target.value)} placeholder="Color and make, like Blue Honda" />
          </label>
          <label>
            Parking spot number
            <input required inputMode="numeric" maxLength={12} value={spot} onChange={(e) => setSpot(e.target.value.replace(/[^A-Za-z0-9 -]/g, ""))} />
          </label>
          <button className="button" disabled={busy}>{busy ? "Sending…" : "I’m here"}</button>
          <button type="button" className="link" onClick={startOver}>Not your order?</button>
        </form>
      )}

      {step === "status" && status && (
        <section aria-live="polite">
          {status.state === "cancelled" && (
            <p className="notice bad">This order was cancelled. Please call us at {callUs}.</p>
          )}
          {status.state === "on_its_way" && (
            <>
              <p className="big">On its way to your car.</p>
              <Progress state={status.state} />
              <p>Thanks for ordering with {name}. Enjoy!</p>
            </>
          )}
          {status.state !== "cancelled" && status.state !== "on_its_way" && (
            <>
              <p className="big">We know you&apos;re here</p>
              <p className="where"><span>Spot {status.spot}</span><span>{status.car}</span></p>
              <Progress state={status.state} />
              {status.state === "preparing" && (
                <p>Your order is being prepared. We&apos;ll bring it out to your car as soon as it&apos;s ready. No need to come inside.</p>
              )}
              {status.state === "late" && (
                <p>Taking a little longer than expected. We haven&apos;t forgotten you, and it&apos;ll be out as soon as it&apos;s ready.</p>
              )}
              {status.state === "ready" && <p className="notice good">Your order is ready, and we&apos;re bringing it out now.</p>}
              {status.stale && !down && (
                <p className="small">Updates are running slow right now. If you&apos;ve been waiting a while, call us at {callUs}.</p>
              )}
              {!down && <p className="live"><span aria-hidden="true" />This page updates on its own</p>}
              <button type="button" className="link" onClick={() => { setCar(status.car ?? ""); setSpot(status.spot ?? ""); setStep("arrive"); }}>
                Change spot or car
              </button>
            </>
          )}
        </section>
      )}

      <footer>
        {name}{phone && <> · {callUs}</>}
      </footer>
    </main>
  );
}
