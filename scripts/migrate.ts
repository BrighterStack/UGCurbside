// Applies db/migrations/*.sql in order, as the database owner (DATABASE_URL).
// If WEB_DB_PASSWORD / WORKER_DB_PASSWORD are set, also lets the pickup_web / pickup_worker roles log in with them.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    await db.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const dir = join(process.cwd(), "db", "migrations");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      const done = await db.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
      if (done.rowCount) continue;
      await db.query("BEGIN");
      try {
        await db.query(readFileSync(join(dir, file), "utf8"));
        await db.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await db.query("COMMIT");
        console.log(`applied ${file}`);
      } catch (err) {
        await db.query("ROLLBACK");
        throw err;
      }
    }
    for (const [role, variable] of [["pickup_web", "WEB_DB_PASSWORD"], ["pickup_worker", "WORKER_DB_PASSWORD"]]) {
      const password = process.env[variable];
      if (!password) continue;
      const quoted = (await db.query("SELECT quote_literal($1) AS q", [password])).rows[0].q;
      await db.query(`ALTER ROLE ${role} LOGIN PASSWORD ${quoted}`);
      console.log(`${role} can log in`);
    }
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
