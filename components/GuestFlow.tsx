"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type GuestState = "matched" | "preparing" | "late" | "ready" | "on_its_way" | "cancelled";
type Status = {
  state: GuestState; slug: string; orderNumber: string; car: string | null; stale: boolean;
  preparing: boolean; tooEarly: boolean; checkInFrom: string | null; unpaid: boolean;
};
type Step = "loading" | "find" | "arrive" | "status";
export type Brand = { slug: string; name: string; phone: string | null; accent: string; ink: string; logo: string | null };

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
// "On its way" is still watched: staff can undo it, and the page clears itself 10 minutes later.
const DONE: GuestState[] = ["cancelled"];
/** The four steps in order, and whether each is done. The first one not done is the current one. */
function stepsOf(status: Status): { label: string; done: boolean }[] {
  const s = status.state;
  return [
    { label: "Being prepared", done: status.preparing },
    { label: "Checked in", done: s !== "matched" && s !== "cancelled" },
    { label: "Ready", done: s === "ready" || s === "on_its_way" },
    { label: "On its way", done: s === "on_its_way" },
  ];
}

/** The restaurant's uploaded logo, or a drawn mark in its colour until one is uploaded. */
export function BrandMark({ brand, size = 64 }: { brand: Brand; size?: number }) {
  if (brand.logo) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img className="mark" src={brand.logo} alt={brand.name} width={size} height={size} />;
  }
  const bao = brand.slug === "bao";
  return (
    <svg className="mark drawn" width={size} height={size} viewBox="0 0 64 64" role="img" aria-label={brand.name}>
      <rect width="64" height="64" rx="18" fill={brand.ink} />
      {bao ? (
        <g fill="none" stroke={brand.accent} strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 42c0-13 9-23 20-23s20 10 20 23z" fill={brand.accent} fillOpacity="0.14" />
          <path d="M32 19c-3 5-3 9 0 13M23 24c-1 4 0 7 3 10M41 24c1 4 0 7-3 10" />
          <path d="M10 48h44" />
        </g>
      ) : (
        <g fill="none" stroke={brand.accent} strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M13 29c0-9 8-15 19-15s19 6 19 15z" fill={brand.accent} fillOpacity="0.14" />
          <path d="M11 36h42M14 43h36" />
          <path d="M15 43v2a6 6 0 0 0 6 6h22a6 6 0 0 0 6-6v-2" />
          <path d="M25 21h.01M32 19h.01M39 21h.01" />
        </g>
      )}
    </svg>
  );
}

function Progress({ status }: { status: Status }) {
  const steps = stepsOf(status);
  const current = steps.findIndex((step) => !step.done);
  return (
    <ol className="steps" aria-label="Order progress">
      {steps.map((step, i) => (
        <li key={step.label} className={step.done ? "done" : i === current ? "now" : ""} aria-current={i === current ? "step" : undefined}>
          <span className="dot" aria-hidden="true">{step.done ? "✓" : ""}</span>
          {step.label}
        </li>
      ))}
    </ol>
  );
}

/**
 * slug: the restaurant this link is for, or null for the one link that covers every restaurant.
 * Until the order is found on that link, the page wears no restaurant's colours.
 */
export default function GuestFlow(props: { slug: string | null; brands: Brand[]; requireLast4: boolean; turnstileSiteKey: string | null }) {
  const { slug, brands, requireLast4, turnstileSiteKey } = props;
  const [step, setStep] = useState<Step>("loading");
  const [status, setStatus] = useState<Status | null>(null);
  const [down, setDown] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [orderNumber, setOrderNumber] = useState("");
  const [last4, setLast4] = useState("");
  const [car, setCar] = useState("");
  const [color, setColor] = useState("");
  const [botToken, setBotToken] = useState<string | null>(null);
  const widgetEl = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);
  const failures = useRef(0);
  const [choosing, setChoosing] = useState(false);

  const brand = brands.find((b) => b.slug === (status?.slug ?? slug)) ?? null;
  const phone = brand?.phone ?? null;
  const callUs = phone ? <a href={`tel:${phone.replace(/[^\d+]/g, "")}`}>{phone}</a> : <>the restaurant</>;

  const filled = useRef(false);
  const fillCar = useCallback((whole: string) => {
    const [first, ...rest] = whole.trim().split(" ");
    filled.current = true;
    setColor(rest.length ? first : "");
    setCar(rest.length ? rest.join(" ") : first);
  }, []);

  const apply = useCallback((next: Status | null) => {
    setStatus(next);
    if (!next) setStep("find");
    else if (next.state === "matched") {
      // The car on the order is one line, color first: split it once, if the guest has typed nothing yet.
      if (!filled.current && next.car) fillCar(next.car);
      setStep("arrive");
    } else setStep("status");
  }, [fillCar]);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/guest/status`, { cache: "no-store" });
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
  }, []);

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
  // Also before check-in: "Being prepared" turns green and check-in opens as the due time nears.
  const waiting = (step === "status" || step === "arrive") && status !== null && !DONE.includes(status.state);
  useEffect(() => {
    if (!waiting) return;
    const update = async () => {
      const next = await refresh();
      if (next) setStatus(next);
      else if (next === null) apply(null);
    };
    const timer = setInterval(update, POLL_MS);
    // Phones pause a page that is in the background or behind a locked screen. Catch up the moment
    // the guest looks at it again, or the connection comes back, instead of waiting for the next turn.
    const onReturn = () => { if (document.visibilityState === "visible") update(); };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    window.addEventListener("online", onReturn);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
      window.removeEventListener("online", onReturn);
    };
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
  }, [step, choosing, turnstileSiteKey]);

  async function post(path: string, payload: object) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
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

  async function findOrder(event: React.FormEvent | null, at: string | null = slug) {
    event?.preventDefault();
    const body = await post("/api/guest/match", { slug: at, orderNumber, last4, turnstileToken: botToken });
    if (!body) return;
    setChoosing(false);
    if (body.ok && body.status) {
      apply(body.status);
      return;
    }
    if (widgetId.current) window.turnstile?.reset(widgetId.current);
    setBotToken(null);
    if (body.reason === "choose") setChoosing(true);
    else if (body.reason === "rate_limited") setError("rate_limited");
    else if (body.reason === "bot") setError("bot");
    else setError("not_found");
  }

  async function checkIn(event: React.FormEvent) {
    event.preventDefault();
    const body = await post("/api/guest/check-in", { car, color });
    if (!body) return;
    if (body.reason === "session") apply(null);
    else if (body.status) apply(body.status);
  }

  async function startOver() {
    await fetch(`/api/guest/status`, { method: "DELETE" }).catch(() => {});
    setOrderNumber("");
    setLast4("");
    setCar("");
    setColor("");
    filled.current = false;
    setError(null);
    setChoosing(false);
    apply(null);
  }

  const ready = !busy && (!turnstileSiteKey || !!botToken);
  const dress = brand ? ({ "--accent": brand.accent, "--accent-ink": brand.ink } as React.CSSProperties) : undefined;

  return (
    <main className={`guest${brand ? " branded" : ""}`} style={dress}>
      <header className="hero">
        {brand ? (
          <BrandMark brand={brand} />
        ) : (
          <div className="marks">{brands.map((b) => <BrandMark key={b.slug} brand={{ ...b, ink: b.accent, accent: b.ink }} size={48} />)}</div>
        )}
        <div>
          <p className="restaurant">{brand ? brand.name : brands.map((b) => b.name).join(" · ")}</p>
          <h1>Curbside pickup</h1>
        </div>
        {status && <p className="order">Order #{status.orderNumber}</p>}
      </header>

      {down && (
        <p className="notice bad" role="alert">
          Curbside check-in isn&apos;t working right now{step === "status" ? ", so this page may be out of date" : " and we have not been told you're here"}.
          Please call us at {callUs}.
        </p>
      )}

      {step === "loading" && <div className="skeleton" aria-label="Loading" />}

      {step === "find" && choosing && (
        <section>
          <p className="lead">Which restaurant is order #{orderNumber.replace(/^#/, "")} from?</p>
          <div className="choices">
            {brands.map((b) => (
              <button key={b.slug} type="button" className="choice" disabled={!ready} onClick={() => findOrder(null, b.slug)}
                style={{ "--accent": b.accent, "--accent-ink": b.ink } as React.CSSProperties}>
                <BrandMark brand={b} size={44} />
                {b.name}
              </button>
            ))}
          </div>
          {turnstileSiteKey && <div ref={widgetEl} className="turnstile" />}
          <button type="button" className="link" onClick={() => setChoosing(false)}>Back</button>
        </section>
      )}

      {step === "find" && !choosing && (
        <form onSubmit={findOrder}>
          <p className="lead">Let us know you&apos;re here and we&apos;ll bring your order out to your car.</p>
          <label>
            Order Number
            <input inputMode="numeric" autoComplete="off" required maxLength={12} value={orderNumber}
              onChange={(e) => setOrderNumber(e.target.value)} placeholder="From your text" />
          </label>
          {requireLast4 && (
            <label>
              Last 4 digits of your phone number
              <input inputMode="numeric" autoComplete="off" required pattern="\d{4}" maxLength={4} value={last4}
                onChange={(e) => setLast4(e.target.value.replace(/\D/g, ""))} placeholder="The phone on the order" />
            </label>
          )}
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
          <button className="button" disabled={!ready}>
            {busy ? "Looking…" : "Find my order"}
          </button>
          <p className="small">No order number? Call us at {callUs}.</p>
        </form>
      )}

      {step === "arrive" && status && status.unpaid && (
        <section aria-live="polite">
          <p className="big">Please pay first</p>
          <p>
            This order hasn&apos;t been paid yet. Call us at {callUs} to pay, and this page will let you check in as soon as it goes through.
          </p>
          <button type="button" className="link" onClick={startOver}>Not your order?</button>
        </section>
      )}

      {step === "arrive" && status && !status.unpaid && status.tooEarly && (
        <section aria-live="polite">
          <p className="big">Too early</p>
          <p>
            {status.checkInFrom && <>You can check in from {new Date(status.checkInFrom).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. </>}
            Call us at {callUs} if you need help.
          </p>
          <button type="button" className="link" onClick={startOver}>Not your order?</button>
        </section>
      )}

      {step === "arrive" && status && !status.unpaid && !status.tooEarly && (
        <form onSubmit={checkIn}>
          <p className="lead">Found it. Tell us what you&apos;re driving and we&apos;ll bring it out.</p>
          <label>
            Car
            <input required maxLength={48} value={car} onChange={(e) => { filled.current = true; setCar(e.target.value); }} placeholder="Example: Honda Civic" />
          </label>
          <label>
            Color
            <input required maxLength={30} value={color} onChange={(e) => { filled.current = true; setColor(e.target.value); }} placeholder="Example: Blue" />
          </label>
          <button className="button" disabled={busy}>{busy ? "Sending…" : "I’m here"}</button>
          <button type="button" className="link" onClick={startOver}>Not your order?</button>
        </form>
      )}

      {step === "status" && status && (
        <section aria-live="polite">
          {status.state === "cancelled" && (
            <>
              <p className="notice bad">This order was cancelled. Please call us at {callUs}.</p>
              <button type="button" className="button" onClick={startOver}>Check in another order</button>
            </>
          )}
          {status.state === "on_its_way" && (
            <>
              <p className="big">It&apos;s on its way out.</p>
              <Progress status={status} />
              <p>Thanks for choosing {brand?.name ?? "us"}. We hope you enjoy!</p>
              <button type="button" className="link" onClick={startOver}>Check in another order</button>
            </>
          )}
          {status.state !== "cancelled" && status.state !== "on_its_way" && (
            <>
              <p className="big">{status.state === "ready" ? "Your order is ready" : "We know you’re here"}</p>
              <p className="where"><span>{status.car}</span></p>
              <Progress status={status} />
              {status.state === "preparing" && (
                <p>Your order is being prepared. We&apos;ll bring it out to your car as soon as it&apos;s ready. No need to come inside.</p>
              )}
              {status.state === "late" && (
                <p>Taking a little longer than expected. We haven&apos;t forgotten you, and it&apos;ll be out as soon as it&apos;s ready.</p>
              )}
              {status.state === "ready" && <p className="notice good">We&apos;ll bring it out to your car shortly. No need to come inside.</p>}
              {status.stale && !down && (
                <p className="small">Updates are running slow right now. If you&apos;ve been waiting a while, call us at {callUs}.</p>
              )}
              {!down && <p className="live"><span aria-hidden="true" />This page updates on its own</p>}
              <button type="button" className="link" onClick={() => { if (!filled.current && status.car) fillCar(status.car); setStep("arrive"); }}>
                Change car
              </button>
            </>
          )}
        </section>
      )}

      {/* A restaurant's own page already gives its number in the card. The one shared link has no
          single number to give there, so it lists them here. */}
      {!brand && <footer>
        {brands.map((b) => <span key={b.slug}>{b.name}{b.phone && <> · <a href={`tel:${b.phone.replace(/[^\d+]/g, "")}`}>{b.phone}</a></>}</span>)}
      </footer>}
    </main>
  );
}
