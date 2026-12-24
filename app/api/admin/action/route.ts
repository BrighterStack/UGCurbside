import { createHash, randomBytes, randomInt } from "node:crypto";
import { NextResponse } from "next/server";
import { normalizeEmail } from "@/lib/bunos";
import { canSeal, seal } from "@/lib/secret-box";
import { currentAdmin, db, logError, sameOrigin, sha256, SLUG } from "@/lib/server";

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const SECRET_SETTINGS = ["toast_client_id", "toast_client_secret", "turnstile_secret_key", "bunos_alert_key", "bunos_data_key"];
const PLAIN_SETTINGS = ["toast_api_host", "turnstile_site_key"];
const fail = (error: string, status = 400) => NextResponse.json({ ok: false, error }, { status });
const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** The image type, read from the file's first bytes rather than from what the browser claims. */
function imageType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

// Every change on the settings page comes through here. Admins only; values are never echoed back or logged.
export async function POST(request: Request) {
  if (!sameOrigin(request) || !request.headers.get("origin")) return fail("Request refused.", 403);
  try {
    const admin = await currentAdmin();
    if (!admin) return fail("Please sign in again.", 401);
    const body = await request.json().catch(() => null);
    const action = text(body?.action, 40);
    const call = async (sql: string, params: unknown[]) => (await db().query(`SELECT ${sql} AS r`, params)).rows[0].r;

    if (action === "overview") {
      const [overview, health, alertUrl, dataUrl] = await Promise.all([
        call("web_admin_overview()", []), call("web_admin_health()", []),
        call("web_admin_plain_setting('bunos_alert_url')", []), call("web_admin_plain_setting('bunos_data_url')", []),
      ]);
      if (overview.settings.bunos_alert_url) overview.settings.bunos_alert_url.value = alertUrl;
      if (overview.settings.bunos_data_url) overview.settings.bunos_data_url.value = dataUrl;
      return NextResponse.json({ ok: true, overview: { ...overview, health }, canSaveKeys: canSeal() }, { headers: { "Cache-Control": "no-store" } });
    }

    if (action === "orders") {
      return NextResponse.json({ ok: true, orders: await call("web_admin_orders()", []) }, { headers: { "Cache-Control": "no-store" } });
    }

    if (action === "remove_arrival") {
      const id = Number(body?.id);
      if (!Number.isSafeInteger(id) || id <= 0) return fail("Unknown check-in.");
      // False when it was already gone (removed by someone else, or wiped overnight): the page just reloads.
      await call("web_admin_remove_arrival($1, $2)", [id, admin]);
      return NextResponse.json({ ok: true });
    }

    if (action === "set_phone_check") {
      await call("web_admin_set_setting('require_phone_last4', $1, $2)", [body?.on === true ? "true" : "false", admin]);
      return NextResponse.json({ ok: true });
    }

    if (action === "set_key") {
      const name = text(body?.name, 40);
      const value = text(body?.value, 2000);
      if (!value) return fail("Type or paste the value first.");
      if (SECRET_SETTINGS.includes(name)) {
        if (!canSeal()) return fail("Keys cannot be saved until SETTINGS_KEY is set on the web service.");
        await call("web_admin_set_setting($1, $2, $3)", [name, seal(value), admin]);
      } else if (name === "toast_api_host") {
        if (!/^https:\/\/[a-z0-9.-]+\.toasttab\.com$/i.test(value)) return fail("The Toast address must look like https://ws-api.toasttab.com");
        await call("web_admin_set_setting($1, $2, $3)", [name, value, admin]);
      } else if (name === "bunos_alert_url" || name === "bunos_data_url") {
        // Only an https address on the open internet: the worker must never be pointed at a private one.
        let host = "";
        try { const u = new URL(value); host = u.protocol === "https:" && !u.username && !u.port ? u.hostname : ""; } catch { /* not an address */ }
        if (!host || !host.includes(".") || /^[\d.]+$/.test(host) || host.includes(":") || /(^|\.)(internal|local|localhost)$/i.test(host)) {
          return fail("The address must be a public https address, like https://bunos.example.com/api/alerts");
        }
        await call("web_admin_set_setting($1, $2, $3)", [name, value, admin]);
      } else if (PLAIN_SETTINGS.includes(name)) {
        await call("web_admin_set_setting($1, $2, $3)", [name, value, admin]);
      } else return fail("Unknown setting.");
      return NextResponse.json({ ok: true });
    }

    if (action === "clear_key") {
      const name = text(body?.name, 40);
      if (![...SECRET_SETTINGS, ...PLAIN_SETTINGS, "status_token_hash", "bunos_alert_url", "bunos_data_url"].includes(name)) return fail("Unknown setting.");
      await call("web_admin_set_setting($1, NULL, $2)", [name, admin]);
      return NextResponse.json({ ok: true });
    }

    // A new status page token: shown once here, and only its hash is kept.
    if (action === "new_status_token") {
      const token = randomBytes(32).toString("base64url");
      await call("web_admin_set_setting('status_token_hash', $1, $2)", [sha256(token), admin]);
      return NextResponse.json({ ok: true, token });
    }

    // A new LED panel token: shown once, only its hash is kept, and the old one stops working.
    if (action === "new_panel_token") {
      const token = randomBytes(32).toString("base64url");
      await call("web_admin_set_setting('panel_token_hash', $1, $2)", [sha256(token), admin]);
      return NextResponse.json({ ok: true, token });
    }
    if (action === "remove_panel_token") {
      await call("web_admin_set_setting('panel_token_hash', NULL, $1)", [admin]);
      return NextResponse.json({ ok: true });
    }

    // The worker sends the test on its next pass (within 30 seconds) and records how it went.
    if (action === "test_alert") {
      await call("web_admin_set_setting('alert_test_requested', 'yes', $1)", [admin]);
      return NextResponse.json({ ok: true });
    }

    if (action === "set_location") {
      const slug = text(body?.slug, 32);
      const name = text(body?.name, 60);
      const toastGuid = text(body?.toastGuid, 36).toLowerCase();
      const accent = text(body?.accent, 7).toLowerCase();
      const closeoutHour = Number(body?.closeoutHour);
      if (!SLUG.test(slug) || !name) return fail("The restaurant needs a name.");
      if (toastGuid && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(toastGuid)) return fail("The Toast restaurant ID should look like 1a2b3c4d-0000-0000-0000-123456789abc.");
      if (!/^#[0-9a-f]{6}$/.test(accent)) return fail("Pick a colour.");
      if (!Number.isInteger(closeoutHour) || closeoutHour < 0 || closeoutHour > 23) return fail("The closeout hour must be between 0 and 23.");
      const saved = await call("web_admin_set_location($1, $2, $3, $4, $5, $6, $7, $8)",
        [slug, name, text(body?.phone, 30), toastGuid, text(body?.timezone, 60), closeoutHour, accent, admin]);
      return saved ? NextResponse.json({ ok: true }) : fail("That time zone is not one we know. Use a name like America/New_York.");
    }

    if (action === "set_logo") {
      const slug = text(body?.slug, 32);
      if (!SLUG.test(slug)) return fail("Unknown restaurant.");
      if (body?.data === null) {
        await call("web_admin_set_logo($1, NULL, NULL, $2)", [slug, admin]);
        return NextResponse.json({ ok: true });
      }
      const bytes = typeof body?.data === "string" && body.data.length < 420_000 ? Buffer.from(body.data, "base64") : null;
      const mime = bytes && imageType(bytes);
      if (!bytes || !mime || bytes.length > 300_000) return fail("The logo must be a PNG, JPEG or WebP image under 300 KB.");
      await call("web_admin_set_logo($1, $2, $3, $4)", [slug, mime, bytes, admin]);
      return NextResponse.json({ ok: true });
    }

    // The code is shown once, here. Only its hash is stored.
    if (action === "pair_tablet") {
      const slug = text(body?.slug, 32);
      if (!SLUG.test(slug)) return fail("Unknown restaurant.");
      const code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
      const id = await call("web_admin_pair_tablet($1, $2, $3, $4)", [slug, text(body?.name, 40) || "Tablet", createHash("sha256").update(code).digest("hex"), admin]);
      return id ? NextResponse.json({ ok: true, code }) : fail("Unknown restaurant.");
    }

    if (action === "revoke_tablet") {
      const id = Number(body?.id);
      if (!Number.isInteger(id)) return fail("Unknown tablet.");
      await call("web_admin_revoke_tablet($1, $2)", [id, admin]);
      return NextResponse.json({ ok: true });
    }

    if (action === "add_admin" || action === "remove_admin") {
      const email = normalizeEmail(body?.email);
      if (!email) return fail("That does not look like an email address.");
      const done = await call("web_admin_set_admin($1, $2, $3)", [email, action === "add_admin", admin]);
      return done ? NextResponse.json({ ok: true }) : fail(action === "add_admin" ? "That person is already an admin." : "You cannot remove yourself or the last admin.");
    }

    return fail("Unknown action.");
  } catch (err) {
    logError("admin/action", err);
    return fail("That could not be saved. Try again.", 503);
  }
}
