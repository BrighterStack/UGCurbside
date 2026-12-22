"use client";

import { useCallback, useEffect, useState } from "react";
import { BrandMark } from "./GuestFlow";

type Setting = { value: string | null; updatedAt: string; updatedBy: string | null };
type Location = {
  slug: string; name: string; phone: string | null; toastGuid: string | null; timezone: string; closeoutHour: number;
  accent: string; logoVersion: number; hasLogo: boolean; toastLastSyncAt: string | null;
};
type Tablet = { id: number; slug: string; name: string; paired: boolean; lastSeenAt: string | null; revokedAt: string | null; codeExpiresAt: string | null };
type Overview = {
  settings: Record<string, Setting>;
  locations: Location[];
  tablets: Tablet[];
  admins: { email: string; addedAt: string }[];
  events: { at: string; who: string; what: string }[];
  health: Record<string, { ok: boolean; detail: string; at: string; since: string }>;
  now: string;
};

const KEYS: { name: string; label: string; hint: string; secret: boolean }[] = [
  { name: "toast_client_id", label: "Toast client ID", hint: "From Toast's API access page. Used only by the sync worker.", secret: true },
  { name: "toast_client_secret", label: "Toast client secret", hint: "Used only by the sync worker. This page can save it but never read it back.", secret: true },
  { name: "toast_api_host", label: "Toast address", hint: "Leave empty for https://ws-api.toasttab.com", secret: false },
  { name: "turnstile_site_key", label: "Turnstile site key", hint: "Optional. Cloudflare's public key for a bot check on the guest page. The check runs only when both Turnstile keys are set.", secret: false },
  { name: "turnstile_secret_key", label: "Turnstile secret key", hint: "Optional. With both keys set, guests must pass Cloudflare's bot check before an order is looked up.", secret: true },
];

const ALERT_KEYS: typeof KEYS = [
  { name: "bunos_alert_url", label: "BunOS alerts address", hint: "The https address BunOS gives for incoming alerts.", secret: false },
  { name: "bunos_alert_key", label: "BunOS alerts key", hint: "The key BunOS makes for this purpose. Used only by the worker.", secret: true },
];

const DATA_KEYS: typeof KEYS = [
  { name: "bunos_data_url", label: "BunOS handoff address", hint: "The https address BunOS gives for incoming handoff times.", secret: false },
  { name: "bunos_data_key", label: "BunOS handoff key", hint: "The key BunOS makes for this purpose. Used only by the worker.", secret: true },
];

const when = (at: string | null) => (at ? new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "never");
const ago = (at: string | null, now: string) => {
  if (!at) return "never";
  const s = Math.max(0, Math.round((new Date(now).getTime() - new Date(at).getTime()) / 1000));
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : when(at);
};
const inkOn = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? "#111111" : "#ffffff";
};

export default function AdminSettings({ admin }: { admin: string }) {
  const [data, setData] = useState<Overview | null>(null);
  const [canSaveKeys, setCanSaveKeys] = useState(true);
  const [flash, setFlash] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [once, setOnce] = useState<{ kind: "code" | "token" | "panel"; value: string; note: string } | null>(null);

  const send = useCallback(async (payload: Record<string, unknown>) => {
    const res = await fetch("/api/admin/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    if (res.status === 401) {
      window.location.assign("/admin/login");
      return null;
    }
    return (await res.json()) as { ok: boolean; error?: string; overview?: Overview; canSaveKeys?: boolean; code?: string; token?: string };
  }, []);

  const load = useCallback(async () => {
    const body = await send({ action: "overview" }).catch(() => null);
    if (body?.overview) {
      setData(body.overview);
      setCanSaveKeys(body.canSaveKeys !== false);
    } else if (body !== null || !data) setFlash({ ok: false, text: "The settings could not be loaded. Try again." });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [send]);

  // Kept fresh, so a Toast problem or a test alert's result shows up without reloading.
  useEffect(() => {
    load();
    const timer = setInterval(load, 20_000);
    return () => clearInterval(timer);
  }, [load]);

  /** Runs one change, says how it went, and reloads the page's data. */
  async function act(payload: Record<string, unknown>, done: string) {
    setBusy(true);
    setFlash(null);
    try {
      const body = await send(payload);
      if (!body) return null;
      setFlash(body.ok ? { ok: true, text: done } : { ok: false, text: body.error ?? "That could not be saved." });
      if (body.ok) await load();
      return body.ok ? body : null;
    } catch {
      setFlash({ ok: false, text: "That could not be saved. Check your connection and try again." });
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    await fetch("/api/admin/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
    window.location.assign("/admin/login");
  }

  if (!data) {
    return (
      <main className="admin">
        <header><h1>Curbside settings</h1></header>
        {flash ? <p className="notice bad" role="alert">{flash.text}</p> : <div className="guest"><div className="skeleton" aria-label="Loading" /></div>}
      </main>
    );
  }

  const phoneCheck = data.settings.require_phone_last4?.value === "true";

  return (
    <main className="admin">
      <header>
        <div>
          <h1>Curbside settings</h1>
          <p className="who">Signed in as {admin}</p>
        </div>
        <nav className="row">
          <a className="btn ghost" href="/admin/orders">Orders</a>
          <button className="btn ghost" onClick={signOut}>Sign out</button>
        </nav>
      </header>

      {flash && <p className={`notice flash ${flash.ok ? "good" : "bad"}`} role="status">{flash.text}</p>}

      <section>
        <h2>Guest check-in</h2>
        <p className="hint">
          Guests always type their order number. Turn this on to also ask for the last 4 digits of the phone number on the order.
          With it off, anyone who knows or guesses a waiting order&apos;s number can check in for it; orders already picked up or cancelled can never be found.
        </p>
        <label className="switch">
          <input type="checkbox" checked={phoneCheck} disabled={busy}
            onChange={(e) => act({ action: "set_phone_check", on: e.target.checked }, e.target.checked ? "Guests are now asked for the last 4 digits." : "Guests are no longer asked for the last 4 digits.")} />
          Ask for the last 4 digits of the phone number
          <span className={`pill ${phoneCheck ? "on" : ""}`}>{phoneCheck ? "On" : "Off"}</span>
        </label>
      </section>

      <section>
        <h2>Restaurants</h2>
        <p className="hint">The name, phone, colour and logo guests see, and the Toast restaurant each one syncs from.</p>
        {data.locations.map((l) => <LocationForm key={`${l.slug}-${l.logoVersion}`} location={l} now={data.now} busy={busy} act={act} />)}
      </section>

      <section>
        <h2>API keys</h2>
        <p className="hint">
          Saved keys are encrypted and are never shown again: paste a new value to replace one. A change is picked up within about 30 seconds, with no redeploy.
        </p>
        {!canSaveKeys && <p className="notice bad">Keys cannot be saved yet: the SETTINGS_KEY variable is missing on the web service.</p>}
        <Health title="Toast connection" entry={data.health.toast} now={data.now} waiting="The sync worker has not reported yet." />
        {data.health["toast:options"] && <Health title="Order types (delivery and dine-in)" entry={data.health["toast:options"]} now={data.now} waiting="" />}
        {KEYS.map((k) => <KeyRow key={k.name} spec={k} setting={data.settings[k.name]} busy={busy} act={act} />)}
        <div className="item">
          <div className="row spread">
            <div>
              <h3>Status page token <span className={`pill ${data.settings.status_token_hash ? "on" : "off"}`}>{data.settings.status_token_hash ? "Set" : "Not set"}</span></h3>
              <p className="meta">BunOS sends this to read /api/status for outage alerts. Making a new one stops the old one working.</p>
            </div>
            <button className="btn ghost" disabled={busy} onClick={async () => {
              const body = await act({ action: "new_status_token" }, "New status page token made.");
              if (body?.token) setOnce({ kind: "token", value: body.token, note: "Copy this into BunOS now. It will not be shown again." });
            }}>Make a new token</button>
          </div>
          {once?.kind === "token" && <p className="once">{once.note}<code className="long">{once.value}</code></p>}
        </div>
        <div className="item">
          <div className="row spread">
            <div>
              <h3>LED panel token <span className={`pill ${data.settings.panel_token_hash ? "on" : "off"}`}>{data.settings.panel_token_hash ? "Set" : "Not set"}</span></h3>
              <p className="meta">
                The LED panel sends this to read /api/panel: how many guests are waiting and how many of their orders are ready. Counts only, never order numbers or cars.
                The address is closed until a token is made. Making a new one stops the old one working.
              </p>
            </div>
            <div className="row">
              <button className="btn ghost" disabled={busy} onClick={async () => {
                const body = await act({ action: "new_panel_token" }, "New LED panel token made.");
                if (body?.token) setOnce({ kind: "panel", value: body.token, note: "Put this in the LED panel now. It will not be shown again." });
              }}>Make a new token</button>
              {data.settings.panel_token_hash && <button className="btn ghost" disabled={busy} onClick={() => act({ action: "remove_panel_token" }, "LED panel token removed. The panel address is closed.")}>Remove</button>}
            </div>
          </div>
          {once?.kind === "panel" && <p className="once">{once.note}<code className="long">{once.value}</code></p>}
        </div>
      </section>

      <section>
        <h2>Alerts</h2>
        <p className="hint">
          If orders cannot be pulled from Toast for a restaurant for 2 minutes, the worker sends an alert to BunOS, which delivers the message.
          It reminds every 30 minutes while the problem lasts and says when it is fixed. Until the address and key below are set, problems show here and on the tablet, but nobody is messaged.
        </p>
        {data.locations.filter((l) => l.toastGuid).map((l) => (
          <Health key={l.slug} title={`${l.name}: pulling orders`} entry={data.health[`toast:${l.slug}`]} now={data.now} waiting="No pull has been tried yet." />
        ))}
        {data.locations.every((l) => !l.toastGuid) && <p className="notice bad">No restaurant has a Toast restaurant ID yet, so nothing is being pulled and nothing can alert.</p>}
        {ALERT_KEYS.map((k) => <KeyRow key={k.name} spec={k} setting={data.settings[k.name]} busy={busy} act={act} />)}
        <div className="item">
          <div className="row spread">
            <div>
              <h3>Last alert</h3>
              <p className="meta">{data.health.alert ? `${data.health.alert.detail} · ${ago(data.health.alert.at, data.now)}` : "None sent yet."}</p>
            </div>
            <button className="btn ghost" disabled={busy} onClick={() => act({ action: "test_alert" }, "Test alert asked for. The worker sends it within 30 seconds; the result appears under Last alert.")}>Send a test alert</button>
          </div>
        </div>
      </section>

      <section>
        <h2>Handoff times to BunOS</h2>
        <p className="hint">
          Each time staff tap &ldquo;Taking it out&rdquo;, the time from when the guest had arrived and the order was ready until that tap is recorded,
          and the worker sends it to BunOS within 30 seconds. If BunOS cannot be reached, it is kept for up to 7 days and sent when it can be.
          Until the address and key below are set, times are still recorded and shown on the Orders page, but nothing is sent.
        </p>
        {data.health["bunos:data"] && <Health title="Sending to BunOS" entry={data.health["bunos:data"]} now={data.now} waiting="" />}
        {DATA_KEYS.map((k) => <KeyRow key={k.name} spec={k} setting={data.settings[k.name]} busy={busy} act={act} />)}
      </section>

      <section>
        <h2>Tablets</h2>
        <p className="hint">Make a one-time code, then open /tablet on the tablet and type it in. A code works once and lasts 15 minutes.</p>
        <PairForm locations={data.locations} busy={busy} onPair={async (slug, name) => {
          const body = await act({ action: "pair_tablet", slug, name }, "Pairing code made.");
          if (body?.code) setOnce({ kind: "code", value: body.code, note: "Type this code on the tablet at /tablet. It will not be shown again." });
        }} />
        {once?.kind === "code" && <p className="once">{once.note}<code>{once.value}</code></p>}
        {data.tablets.length > 0 && (
          <table>
            <thead><tr><th>Tablet</th><th>Restaurant</th><th>State</th><th>Last seen</th><th /></tr></thead>
            <tbody>
              {data.tablets.map((t) => (
                <tr key={t.id}>
                  <td>#{t.id} {t.name}</td>
                  <td>{data.locations.find((l) => l.slug === t.slug)?.name ?? t.slug}</td>
                  <td>
                    {t.revokedAt ? <span className="pill off">Revoked</span>
                      : t.paired ? <span className="pill on">Paired</span>
                      : <span className="pill">{t.codeExpiresAt && new Date(t.codeExpiresAt) > new Date(data.now) ? "Waiting for code" : "Code expired"}</span>}
                  </td>
                  <td>{ago(t.lastSeenAt, data.now)}</td>
                  <td>{!t.revokedAt && (
                    <button className="btn danger" disabled={busy} onClick={() => {
                      if (window.confirm(`Revoke tablet #${t.id} (${t.name})? It stops working at once.`)) act({ action: "revoke_tablet", id: t.id }, `Tablet #${t.id} revoked.`);
                    }}>Revoke</button>
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h2>Admins</h2>
        <p className="hint">People who can open this page. Each signs in with their own BunOS account; the email here must match it.</p>
        <table>
          <tbody>
            {data.admins.map((a) => (
              <tr key={a.email}>
                <td>{a.email}{a.email === admin && <span className="meta"> (you)</span>}</td>
                <td className="meta">added {when(a.addedAt)}</td>
                <td>{a.email !== admin && (
                  <button className="btn danger" disabled={busy} onClick={() => {
                    if (window.confirm(`Remove ${a.email} as an admin?`)) act({ action: "remove_admin", email: a.email }, "Admin removed.");
                  }}>Remove</button>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <AddAdmin busy={busy} onAdd={(email) => act({ action: "add_admin", email }, "Admin added.")} />
      </section>

      <section>
        <h2>Recent changes</h2>
        <ul className="log">
          {data.events.length === 0 && <li className="meta">Nothing yet.</li>}
          {data.events.map((e, i) => <li key={i}><time>{when(e.at)}</time>{e.who} {e.what}</li>)}
        </ul>
      </section>
    </main>
  );
}

function Health({ title, entry, now, waiting }: { title: string; entry: Overview["health"][string] | undefined; now: string; waiting: string }) {
  // A report older than 2 minutes means the worker itself has stopped.
  const stale = entry ? new Date(now).getTime() - new Date(entry.at).getTime() > 120_000 : false;
  return (
    <div className="item">
      <h3>{title} <span className={`pill ${!entry ? "" : entry.ok && !stale ? "on" : "off"}`}>{!entry ? "Unknown" : stale ? "Worker not reporting" : entry.ok ? "Working" : "Not working"}</span></h3>
      <p className="meta">{entry ? `${entry.detail} · checked ${ago(entry.at, now)}${entry.ok ? "" : ` · failing since ${when(entry.since)}`}` : waiting}</p>
    </div>
  );
}

type Act = (payload: Record<string, unknown>, done: string) => Promise<unknown>;

function LocationForm({ location, now, busy, act }: { location: Location; now: string; busy: boolean; act: Act }) {
  const [form, setForm] = useState({
    name: location.name, phone: location.phone ?? "", toastGuid: location.toastGuid ?? "",
    timezone: location.timezone, closeoutHour: String(location.closeoutHour), accent: location.accent,
  });
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const brand = {
    slug: location.slug, name: form.name || location.name, phone: null, accent: form.accent, ink: inkOn(form.accent),
    logo: location.hasLogo ? `/api/logo/${location.slug}?v=${location.logoVersion}` : null,
  };

  async function upload(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 300_000) {
      await act({ action: "set_logo", slug: location.slug, data: "" }, "");
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    await act({ action: "set_logo", slug: location.slug, data: btoa(binary) }, `Logo for ${location.name} saved.`);
  }

  return (
    <div className="item">
      <div className="brandrow">
        <div className="preview" style={{ background: form.accent, color: brand.ink, flex: 1 }}>
          <BrandMark brand={brand} size={48} />
          <span>{brand.name}<br /><span style={{ fontWeight: 500, opacity: 0.85 }}>Curbside pickup</span></span>
        </div>
      </div>
      <div className="row" style={{ marginBottom: 14 }}>
        <label className="btn ghost" style={{ fontWeight: 700 }}>
          {location.hasLogo ? "Replace logo" : "Upload logo"}
          <input type="file" accept="image/png,image/jpeg,image/webp" hidden disabled={busy} onChange={upload} />
        </label>
        {location.hasLogo && <button className="btn ghost" disabled={busy} onClick={() => act({ action: "set_logo", slug: location.slug, data: null }, "Logo removed.")}>Remove logo</button>}
        <span className="meta">Square PNG, JPEG or WebP, under 300 KB. Link: /{location.slug}</span>
      </div>
      <form onSubmit={(e) => {
        e.preventDefault();
        act({ action: "set_location", slug: location.slug, ...form, closeoutHour: Number(form.closeoutHour) }, `${form.name} saved.`);
      }} style={{ display: "block" }}>
        <div className="grid">
          <label>Name<input type="text" required maxLength={60} value={form.name} onChange={set("name")} /></label>
          <label>Phone guests call<input type="text" maxLength={30} value={form.phone} onChange={set("phone")} placeholder="(555) 555-0100" /></label>
          <label>Colour<input type="color" value={form.accent} onChange={set("accent")} /></label>
          <label>Toast restaurant ID<input type="text" maxLength={36} value={form.toastGuid} onChange={set("toastGuid")} placeholder="Not set: this restaurant does not sync" /></label>
          <label>Time zone<input type="text" required maxLength={60} value={form.timezone} onChange={set("timezone")} /></label>
          <label>Toast closeout hour (0–23)<input type="number" required min={0} max={23} value={form.closeoutHour} onChange={set("closeoutHour")} /></label>
        </div>
        <div className="row spread">
          <span className="meta">Toast last synced: {ago(location.toastLastSyncAt, now)}</span>
          <button className="btn" disabled={busy}>Save {location.name}</button>
        </div>
      </form>
    </div>
  );
}

function KeyRow({ spec, setting, busy, act }: { spec: (typeof KEYS)[number]; setting: Setting | undefined; busy: boolean; act: Act }) {
  const [value, setValue] = useState("");
  return (
    <div className="item">
      <h3>{spec.label} <span className={`pill ${setting ? "on" : ""}`}>{setting ? "Set" : "Not set"}</span></h3>
      <p className="meta">
        {spec.hint}
        {setting && <> Last changed {when(setting.updatedAt)}{setting.updatedBy ? ` by ${setting.updatedBy}` : ""}.</>}
        {setting?.value && !spec.secret && <> Now: {setting.value}</>}
      </p>
      <form onSubmit={async (e) => {
        e.preventDefault();
        if (await act({ action: "set_key", name: spec.name, value }, `${spec.label} saved.`)) setValue("");
      }}>
        <input type={spec.secret ? "password" : "text"} autoComplete="off" spellCheck={false} aria-label={spec.label}
          placeholder={setting ? "Paste a new value to replace it" : "Paste the value"} value={value} onChange={(e) => setValue(e.target.value)} />
        <button className="btn" disabled={busy || !value.trim()}>Save</button>
        {setting && (
          <button type="button" className="btn danger" disabled={busy} onClick={() => {
            if (window.confirm(`Remove the ${spec.label}?`)) act({ action: "clear_key", name: spec.name }, `${spec.label} removed.`);
          }}>Remove</button>
        )}
      </form>
    </div>
  );
}

function PairForm({ locations, busy, onPair }: { locations: Location[]; busy: boolean; onPair: (slug: string, name: string) => void }) {
  const [slug, setSlug] = useState(locations[0]?.slug ?? "");
  const [name, setName] = useState("");
  return (
    <form className="grid" onSubmit={(e) => { e.preventDefault(); onPair(slug, name); setName(""); }} style={{ alignItems: "end" }}>
      <label>Restaurant
        <select value={slug} onChange={(e) => setSlug(e.target.value)}>
          {locations.map((l) => <option key={l.slug} value={l.slug}>{l.name}</option>)}
        </select>
      </label>
      <label>Tablet name<input type="text" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} placeholder="Front pass" /></label>
      <button className="btn" disabled={busy}>Make pairing code</button>
    </form>
  );
}

function AddAdmin({ busy, onAdd }: { busy: boolean; onAdd: (email: string) => Promise<unknown> }) {
  const [email, setEmail] = useState("");
  return (
    <form className="row" style={{ marginTop: 14 }} onSubmit={async (e) => { e.preventDefault(); if (await onAdd(email)) setEmail(""); }}>
      <input type="email" required placeholder="name@example.com" aria-label="New admin's email" value={email} onChange={(e) => setEmail(e.target.value)} style={{ flex: "1 1 240px", marginTop: 0 }} />
      <button className="btn" disabled={busy}>Add admin</button>
    </form>
  );
}
