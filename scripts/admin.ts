// Setup script, run by hand as the database owner (DATABASE_URL).
//
//   npm run admin -- location list
//   npm run admin -- location set bun --toast-guid <guid> --phone "(555) 555-0100" [--name ..] [--timezone ..] [--closeout-hour 4]
//   npm run admin -- tablet pair bun "Front pass"     prints a one-time pairing code, good for 15 minutes
//   npm run admin -- tablet list
//   npm run admin -- tablet revoke <id>               cuts off a lost tablet
//   npm run admin -- tablet log                       who was paired and revoked, and when
//   npm run admin -- stats
//   npm run admin -- admin add <email>                lets that BunOS account open the settings page
//   npm run admin -- admin list | admin remove <email>
// Everything above except "admin add" can also be done on the settings page (/admin).
import { createHash, randomInt } from "node:crypto";
import { Client } from "pg";

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const [group, action, ...rest] = process.argv.slice(2);
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    if (group === "location" && action === "list") {
      console.table((await db.query("SELECT slug, name, toast_restaurant_guid, phone, timezone, closeout_hour FROM locations ORDER BY id")).rows);
    } else if (group === "location" && action === "set" && rest[0]) {
      const res = await db.query(
        `UPDATE locations SET
           name = COALESCE($2, name),
           toast_restaurant_guid = COALESCE($3, toast_restaurant_guid),
           phone = COALESCE($4, phone),
           timezone = COALESCE($5, timezone),
           closeout_hour = COALESCE($6, closeout_hour)
         WHERE slug = $1 RETURNING slug, name, toast_restaurant_guid, phone, timezone, closeout_hour`,
        [rest[0], flag(rest, "name") ?? null, flag(rest, "toast-guid") ?? null, flag(rest, "phone") ?? null,
         flag(rest, "timezone") ?? null, flag(rest, "closeout-hour") ?? null],
      );
      if (!res.rowCount) throw new Error(`no location "${rest[0]}"`);
      console.table(res.rows);
    } else if (group === "tablet" && action === "pair" && rest[0]) {
      const code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
      const hash = createHash("sha256").update(code).digest("hex");
      const res = await db.query(
        `INSERT INTO devices (location_id, name, pairing_code_hash, pairing_expires_at)
         SELECT id, $2, $3, now() + interval '15 minutes' FROM locations WHERE slug = $1 RETURNING id`,
        [rest[0], rest[1] ?? "Tablet", hash],
      );
      if (!res.rowCount) throw new Error(`no location "${rest[0]}"`);
      await db.query("INSERT INTO device_events (device_id, event) VALUES ($1, 'created')", [res.rows[0].id]);
      console.log(`Pairing code for ${rest[0]} (tablet #${res.rows[0].id}), good for 15 minutes:\n\n    ${code}\n\nOpen /tablet on the tablet and enter it.`);
    } else if (group === "tablet" && action === "list") {
      console.table((await db.query(
        `SELECT d.id, l.slug, d.name, d.token_hash IS NOT NULL AS paired, d.last_seen_at, d.revoked_at
         FROM devices d JOIN locations l ON l.id = d.location_id ORDER BY d.id`,
      )).rows);
    } else if (group === "tablet" && action === "revoke" && rest[0]) {
      const res = await db.query("UPDATE devices SET revoked_at = now(), pairing_code_hash = NULL WHERE id = $1 AND revoked_at IS NULL", [rest[0]]);
      if (res.rowCount) await db.query("INSERT INTO device_events (device_id, event) VALUES ($1, 'revoked')", [rest[0]]);
      console.log(res.rowCount ? `tablet #${rest[0]} revoked` : "nothing to revoke");
    } else if (group === "tablet" && action === "log") {
      console.table((await db.query(
        `SELECT e.at, e.event, d.id AS tablet, d.name, l.slug
         FROM device_events e JOIN devices d ON d.id = e.device_id JOIN locations l ON l.id = d.location_id
         ORDER BY e.at DESC LIMIT 100`,
      )).rows);
    } else if (group === "admin" && action === "add" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rest[0] ?? "")) {
      const res = await db.query("INSERT INTO admins (email, added_by) VALUES (lower($1), 'setup script') ON CONFLICT DO NOTHING", [rest[0]]);
      if (res.rowCount) await db.query("INSERT INTO admin_events (who, what) VALUES ('setup script', 'added admin ' || lower($1))", [rest[0]]);
      console.log(res.rowCount ? "admin added" : "already an admin");
    } else if (group === "admin" && action === "list") {
      console.table((await db.query("SELECT email, added_at, added_by FROM admins ORDER BY added_at")).rows);
    } else if (group === "admin" && action === "remove" && rest[0]) {
      const res = await db.query("DELETE FROM admins WHERE email = lower($1)", [rest[0]]);
      if (res.rowCount) await db.query("INSERT INTO admin_events (who, what) VALUES ('setup script', 'removed admin ' || lower($1))", [rest[0]]);
      console.log(res.rowCount ? "admin removed" : "no such admin");
    } else if (group === "stats") {
      console.table((await db.query(
        `SELECT l.slug, s.date::text, s.arrivals, s.median_wait_seconds
         FROM daily_stats s JOIN locations l ON l.id = s.location_id ORDER BY s.date DESC, l.id LIMIT 60`,
      )).rows);
    } else {
      console.log("usage: location list | location set <slug> [--toast-guid ..] [--phone ..] [--name ..] [--timezone ..] [--closeout-hour ..] | tablet pair <slug> [name] | tablet list | tablet revoke <id> | tablet log | stats | admin add <email> | admin list | admin remove <email>");
      process.exitCode = 1;
    }
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
