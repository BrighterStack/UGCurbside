"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type Arrival = {
  id: number;
  orderNumber: string;
  car: string;
  checkedInAt: string;
  acknowledged: boolean;
  ready: boolean;
  voided: boolean;
};
/** Taken out in the last 5 minutes: can still be undone. */
type Recent = { id: number; orderNumber: string; car: string; takenOutAt: string };
type Board = { location: { slug: string; name: string }; serverTime: string; lastSyncAt: string | null; arrivals: Arrival[]; recent?: Recent[] };
type Mode = "loading" | "unpaired" | "idle" | "running";

const POLL_MS = 3000;
const CHIME_MS = 4000;

/**
 * A waiting guest shows on the board straight away, but the tablet only chimes once there is
 * something to do: the order is ready to take out, or it was cancelled and someone has to tell them.
 */
const needsAlert = (a: { acknowledged: boolean; ready: boolean; voided: boolean }) => !a.acknowledged && (a.ready || a.voided);
const UNREACHABLE_AFTER_MS = 10_000;
const SYNC_STALE_AFTER_MS = 2 * 60_000;

export default function Tablet() {
  const [mode, setMode] = useState<Mode>("loading");
  const [board, setBoard] = useState<Board | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const firstLoad = useRef(true);
  const [staysAwake, setStaysAwake] = useState(true);
  const [code, setCode] = useState("");
  const [pairError, setPairError] = useState(false);
  const [, setTick] = useState(0);
  const audio = useRef<AudioContext | null>(null);
  const lastOk = useRef(Date.now());
  const clockOffset = useRef(0);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/tablet/board${firstLoad.current ? "?refresh=1" : ""}`, { cache: "no-store" });
      if (res.status === 401) {
        // A tablet that was running must not fall silently back to the pairing form.
        setSignedOut(true);
        setMode((current) => (current === "running" ? "running" : "unpaired"));
        return;
      }
      const body = await res.json();
      if (!res.ok || !body.ok) throw new Error("board failed");
      lastOk.current = Date.now();
      clockOffset.current = new Date(body.serverTime).getTime() - Date.now();
      firstLoad.current = false;
      setBoard(body);
      setUnreachable(false);
      setSignedOut(false);
      setMode((current) => (current === "running" ? "running" : "idle"));
    } catch {
      if (Date.now() - lastOk.current > UNREACHABLE_AFTER_MS) setUnreachable(true);
      setMode((current) => (current === "loading" ? "idle" : current));
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(() => {
      load();
      setTick((t) => t + 1);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const beep = useCallback((notes: number[]) => {
    const ctx = audio.current;
    if (!ctx) return;
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    notes.forEach((frequency, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = ctx.currentTime + i * 0.28;
      osc.type = "square";
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.6, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.25);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.27);
    });
  }, []);

  const now = Date.now() + clockOffset.current;
  const syncStale = !!board && (!board.lastSyncAt || now - new Date(board.lastSyncAt).getTime() > SYNC_STALE_AFTER_MS);
  const problem = signedOut ? "signedout" : unreachable ? "server" : syncStale ? "sync" : null;
  // Orders staff can act on (ready, or cancelled) come first; within each group the longest wait leads,
  // which is the order the server sends.
  const actionable = (a: Arrival) => a.ready || a.voided;
  const waiting = [...(board?.arrivals ?? [])].sort((a, b) => Number(actionable(b)) - Number(actionable(a)));
  const ringing = mode === "running" && !!board?.arrivals.some(needsAlert);

  // The chime repeats until someone taps the card. A failure sounds too: a silent tablet is worse than paper.
  useEffect(() => {
    if (mode !== "running" || (!ringing && !problem)) return;
    const play = () => beep(ringing ? [880, 1175, 1568] : [330, 220]);
    play();
    const timer = setInterval(play, ringing ? CHIME_MS : 15_000);
    return () => clearInterval(timer);
  }, [mode, ringing, problem, beep]);

  // Keep the screen awake while the board is running.
  useEffect(() => {
    if (mode !== "running") return;
    if (!("wakeLock" in navigator)) {
      setStaysAwake(false);
      return;
    }
    let lock: WakeLockSentinel | null = null;
    const acquire = () => {
      if (document.visibilityState === "visible") {
        navigator.wakeLock.request("screen")
          .then((l) => { lock = l; setStaysAwake(true); })
          // Refused (battery saver, browser policy): say so, because a sleeping screen is a silent tablet.
          .catch(() => setStaysAwake(false));
      }
    };
    acquire();
    document.addEventListener("visibilitychange", acquire);
    return () => {
      document.removeEventListener("visibilitychange", acquire);
      lock?.release().catch(() => {});
    };
  }, [mode]);

  function start() {
    // Browsers block sound until the screen is tapped; this tap unlocks it.
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audio.current = new Ctx();
    setMode("running");
    setTimeout(() => beep([880, 1175]), 50);
  }

  async function act(path: "ack" | "take-out" | "undo", id: number) {
    setBoard((current) => current && {
      ...current,
      arrivals: path === "ack"
        ? current.arrivals.map((a) => (a.id === id ? { ...a, acknowledged: true } : a))
        : current.arrivals.filter((a) => a.id !== id),
      recent: path === "undo" ? current.recent?.filter((r) => r.id !== id) : current.recent,
    });
    try {
      const res = await fetch(`/api/tablet/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!res.ok) throw new Error("failed");
    } catch {
      // The next poll puts the card back if the server never heard about it.
    }
    load();
  }

  async function pair(event: React.FormEvent) {
    event.preventDefault();
    setPairError(false);
    try {
      const res = await fetch("/api/tablet/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      if (!res.ok) throw new Error("failed");
      setSignedOut(false);
      setMode("loading");
      load();
    } catch {
      setPairError(true);
    }
  }

  if (mode === "loading") return <main className="tablet center"><p>Loading…</p></main>;

  if (mode === "unpaired") {
    return (
      <main className="tablet center">
        <form onSubmit={pair} className="pair">
          <h1>Set up this tablet</h1>
          <p>Enter the pairing code from the setup script.</p>
          <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength={12}
            autoCapitalize="characters" autoComplete="off" autoCorrect="off" spellCheck={false} aria-label="Pairing code" />
          {pairError && <p className="notice bad" role="alert">That code didn&apos;t work. Codes last 15 minutes and work once.</p>}
          <button className="button">Pair</button>
        </form>
      </main>
    );
  }

  if (mode === "idle") {
    return (
      <main className="tablet center">
        <button className="start" onClick={start}>
          Tap to start
          <span>{board ? `${board.location.name} curbside` : "Curbside arrivals"}</span>
        </button>
      </main>
    );
  }

  return (
    <main className={`tablet${problem ? " alarm" : ""}`}>
      <header>
        <h1>{board?.location.name ?? "Curbside"} · curbside</h1>
        <p>
          {board && !signedOut ? `${board.arrivals.length} waiting` : ""}
          <time>{new Date(now).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>
        </p>
      </header>

      {!staysAwake && (
        <p className="caution" role="status">
          This screen may go to sleep. In the tablet&apos;s Settings, set Display &rarr; Screen timeout to never, and keep it plugged in.
        </p>
      )}

      {problem && (
        <div className="warning" role="alert">
          {problem === "signedout" ? (
            <>
              <strong>This tablet was signed out</strong>
              Arrivals are not showing. Tell a manager: it needs a new pairing code. Watch the lot until then.
              <button className="button" onClick={() => { setBoard(null); setMode("unpaired"); }}>Enter a pairing code</button>
            </>
          ) : problem === "server" ? (
            <>
              <strong>Can&apos;t reach the server</strong>
              New arrivals will not show here. Check the Wi-Fi, and watch the lot until this clears.
            </>
          ) : (
            <>
              <strong>Orders have stopped updating from Toast</strong>
              Guests may not be able to check in, and &ldquo;Ready&rdquo; may be wrong. Watch the lot until this clears.
            </>
          )}
        </div>
      )}

      {/* More than six waiting: smaller cards, so the whole lot fits on one screen. */}
      <div className={`cards${waiting.length > 6 ? " busy" : ""}`}>
        {!signedOut && waiting.map((a) => {
          const minutes = Math.max(0, Math.floor((now - new Date(a.checkedInAt).getTime()) / 60_000));
          return (
            <article key={a.id} className={`card${needsAlert(a) ? " ringing" : ""}${!a.ready && !a.voided ? " preparing" : ""}${minutes >= 10 ? " overdue" : minutes >= 5 ? " slow" : ""}`} onClick={() => needsAlert(a) && act("ack", a.id)}>
              <div className="top">
                <span className="number">#{a.orderNumber}</span>
                {a.voided ? <span className="badge cancelled">Cancelled</span> : a.ready ? <span className="badge">Ready</span> : <span className="badge preparing">Not ready yet</span>}
              </div>
              <p className="spot">{a.car}</p>
              <p className="wait">{minutes === 0 ? "Just arrived" : `Waiting ${minutes} min`}</p>
              {/* Not before the order is ready. If Toast has stopped updating, "ready" can't be trusted, so the button stays usable. */}
              <button className="button" disabled={!a.ready && !a.voided && !syncStale} onClick={(e) => { e.stopPropagation(); act("take-out", a.id); }}>
                {a.voided ? "Clear" : a.ready || syncStale ? "Taking it out" : "Wait until it’s ready"}
              </button>
            </article>
          );
        })}
        {board && board.arrivals.length === 0 && !problem && (
          <p className="empty">No one waiting<span>Guests appear here when they arrive. It chimes when their order is ready.</span></p>
        )}
      </div>

      {!signedOut && board && (board.recent?.length ?? 0) > 0 && (
        <section className="recent" aria-label="Just taken out">
          <h2>Just taken out</h2>
          {board.recent!.map((r) => {
            const ago = Math.max(0, Math.floor((now - new Date(r.takenOutAt).getTime()) / 60_000));
            return (
              <div key={r.id} className="row">
                <span className="number">#{r.orderNumber}</span>
                <span className="car">{r.car}</span>
                <span className="ago">{ago === 0 ? "just now" : `${ago} min ago`}</span>
                <button className="undo" onClick={() => act("undo", r.id)}>Undo</button>
              </div>
            );
          })}
          <p className="hint">Tapped the wrong one? Undo puts the guest back on the board. It goes away after 5 minutes.</p>
        </section>
      )}
    </main>
  );
}
