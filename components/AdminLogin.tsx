"use client";

import { useState } from "react";

export default function AdminLogin({ ready }: { ready: boolean }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function signIn(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const body = await res.json();
      if (body.ok) {
        window.location.assign("/admin");
        return;
      }
      setError(body.error ?? "Sign-in isn't working right now.");
    } catch {
      setError("Sign-in isn't working right now.");
    }
    setPassword("");
    setBusy(false);
  }

  return (
    <main className="admin narrow">
      <section>
        <h1>Curbside settings</h1>
        <p className="hint">Sign in with your BunOS account. Only people on this app&apos;s admin list can get in.</p>
        {!ready && <p className="notice bad" role="alert">Sign-in is not set up yet: the BunOS address and public key are missing on the web service.</p>}
        <form onSubmit={signIn}>
          <div className="grid">
            <label>Email<input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label>Password<input type="password" autoComplete="current-password" required maxLength={1024} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
          </div>
          {error && <p className="notice bad" role="alert">{error}</p>}
          <button className="btn wide" disabled={busy || !ready}>{busy ? "Signing in…" : "Sign in"}</button>
        </form>
      </section>
    </main>
  );
}
