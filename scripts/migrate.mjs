// Brings the database up to date. Safe to run as often as you like: on the
// server it runs by itself every time the site starts or is updated.
//
//   ADMIN_DATABASE_URL=postgres://postgres:...@host:5432/souq \
//   APP_DB_PASSWORD=... node scripts/migrate.mjs
//
// What it does, in order:
//   1. db/platform.sql: roles, accounts and sessions tables (safe to repeat)
//   2. every file in db/migrations not applied yet, in name order, each in
//      its own transaction, recorded in ops.schema_migrations
//   3. the app's own login role "souq_app" (password APP_DB_PASSWORD), which
//      can only switch into the anon, authenticated and service_role roles
//
// ADMIN_DATABASE_URL must be the database owner (the "postgres" user). The
// site itself never uses it; it connects as souq_app through DATABASE_URL.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const url = process.env.ADMIN_DATABASE_URL;
if (!url) {
  console.error("ADMIN_DATABASE_URL is not set (the database owner connection, e.g. postgres://postgres:...@db:5432/souq)");
  process.exit(1);
}
const appRole = process.env.APP_DB_USER ?? "souq_app";
const appPassword = process.env.APP_DB_PASSWORD ?? "";
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(appRole)) {
  console.error("APP_DB_USER may only contain lower-case letters, digits and _");
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });

async function waitForDatabase() {
  for (let attempt = 1; ; attempt++) {
    try {
      await client.connect();
      return;
    } catch (error) {
      if (attempt >= 30) throw error;
      console.log(`Waiting for the database (${error.code ?? error.message})...`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

const sha = (text) => createHash("sha256").update(text).digest("hex");

await waitForDatabase();
try {
  // Only one migration run at a time, even if two containers start together.
  await client.query("select pg_advisory_lock(727274)");

  await client.query(await readFile(path.join(root, "db", "platform.sql"), "utf8"));

  await client.query(`
    create schema if not exists ops;
    revoke all on schema ops from public;
    create table if not exists ops.schema_migrations (
      name text primary key,
      checksum text not null,
      applied_at timestamptz not null default now()
    );`);

  const applied = new Map(
    (await client.query("select name, checksum from ops.schema_migrations")).rows.map((row) => [row.name, row.checksum]),
  );
  const dir = path.join(root, "db", "migrations");
  const files = (await readdir(dir)).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();

  let count = 0;
  for (const name of files) {
    const sql = await readFile(path.join(dir, name), "utf8");
    if (applied.has(name)) {
      if (applied.get(name) !== sha(sql)) console.warn(`Note: ${name} changed after it was applied. Put changes in a new migration file.`);
      continue;
    }
    process.stdout.write(`Applying ${name} ... `);
    await client.query("begin");
    try {
      await client.query(sql);
      await client.query("insert into ops.schema_migrations (name, checksum) values ($1, $2)", [name, sha(sql)]);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      console.log("FAILED");
      throw error;
    }
    console.log("done");
    count++;
  }
  console.log(count ? `${count} migration(s) applied.` : "Database already up to date.");

  // The site's own login. It owns nothing and can only act as one of the visitor roles.
  if (appPassword) {
    const exists = (await client.query("select 1 from pg_roles where rolname = $1", [appRole])).rowCount;
    const literal = (await client.query("select quote_literal($1) as q", [appPassword])).rows[0].q;
    await client.query(
      `${exists ? "alter" : "create"} role ${appRole} with login noinherit nosuperuser nocreatedb nocreaterole nobypassrls password ${literal}`,
    );
    await client.query(`grant anon, authenticated, service_role to ${appRole}`);
    const db = (await client.query("select current_database() as name")).rows[0].name;
    await client.query(`grant connect on database "${db.replace(/"/g, '""')}" to ${appRole}`);
    console.log(`Login role ${appRole} is ready.`);
  }
} finally {
  await client.end();
}
