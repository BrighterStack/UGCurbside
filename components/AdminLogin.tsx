"use client";

import { useState } from "react";

export default function AdminLogin({ ready, googleFailed }: { ready: boolean; googleFailed: boolean }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(
    googleFailed ? "Google sign-in did not work, or that Google account is not an admin here." : null,
  );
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
        {ready && (
          <>
            <a className="btn ghost google" href="/api/admin/google">
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z" />
                <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.83.86-3.04.86-2.34 0-4.33-1.58-5.04-3.7H.96v2.33A9 9 0 0 0 9 18z" />
                <path fill="#FBBC05" d="M3.96 10.72a5.41 5.41 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3-2.33z" />
                <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.59C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.95l3 2.33C4.67 5.16 6.66 3.58 9 3.58z" />
              </svg>
              Continue with Google
            </a>
            <p className="or"><span>or</span></p>
          </>
        )}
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
