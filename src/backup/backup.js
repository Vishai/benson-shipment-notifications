// Nightly database backup, with a restore test.
//
// 1. pg_dump writes a compressed copy (custom format, restored with pg_restore) to BACKUP_DIR,
//    under a temporary name, renamed only when complete.
// 2. The copy is restored into a separate, empty check database (<database>_restore_check on the
//    same server), and its contents are compared with the live database: every shipment, package,
//    status change, notification and imported file there when the backup started must be in it.
//    The check database is emptied again afterwards, so the data isn't kept twice.
// 3. Copies older than BACKUP_KEEP_DAYS are deleted (the newest 3 are always kept).
//
// The password goes to pg_dump and pg_restore in an environment variable, never on the command
// line (where other users of the machine could see it).
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

/** Tables that only grow (rows are never deleted), so a restored copy must hold at least as many rows. */
export const CHECKED_TABLES = ["shipments", "packages", "tracking_events", "notifications", "import_files"];
const KEEP_AT_LEAST = 3;
const TOOL_TIMEOUT_MS = 60 * 60_000;

/** The connection settings pg_dump and pg_restore read from the environment. */
export function pgEnv(databaseUrl, { database } = {}) {
  const u = new URL(databaseUrl);
  const env = {
    PGHOST: u.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: u.port || "5432",
    PGDATABASE: database ?? databaseName(databaseUrl),
    PGAPPNAME: "shipment-notifications-backup",
    PGCONNECT_TIMEOUT: "15",
  };
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  const sslmode = u.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

export const databaseName = url => decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
export const checkDatabaseName = name => `${name}_restore_check`;

/** e.g. shipments-2026-12-16-023000.dump (UTC), so names sort by time. */
export function backupFileName(dbName, at = new Date()) {
  const t = new Date(at).toISOString();
  return `${dbName}-${t.slice(0, 10)}-${t.slice(11, 19).replace(/:/g, "")}.dump`;
}

/**
 * Make a backup and test it.
 * @param {object} options
 *   db           the live database (for the row counts)
 *   databaseUrl  DATABASE_URL
 *   dir          BACKUP_DIR
 *   keepDays     BACKUP_KEEP_DAYS
 *   pgBin        folder of pg_dump / pg_restore, or null for the PATH
 *   schema       only this schema (tests); default the whole database
 *   exec         runs a tool (tests replace it)
 * @returns {Promise<{ ok: boolean, summary: string, error?: string, file?: string }>}
 */
export async function runBackup({ db, databaseUrl, dir, keepDays, pgBin = null, schema = null, now = new Date(), exec = runTool }) {
  const dbName = databaseName(databaseUrl);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const before = await contents(db);

  // 1. Dump, under a temporary name.
  const name = backupFileName(dbName, now);
  const file = join(dir, name);
  const partial = join(dir, `.${name}.partial`);
  try {
    await exec(tool(pgBin, "pg_dump"), [
      "--format=custom", "--no-password", `--file=${partial}`, ...(schema ? [`--schema=${schema}`] : []),
    ], pgEnv(databaseUrl));
    try { chmodSync(partial, 0o600); } catch { /* not supported here (Windows) */ }
    renameSync(partial, file);
  } catch (err) {
    if (existsSync(partial)) unlinkSync(partial);
    return { ok: false, summary: "backup failed", error: `pg_dump failed: ${err.message}` };
  }
  const size = statSync(file).size;

  // 3 (first, so a failing restore test doesn't let old copies pile up): delete old copies.
  const removed = pruneBackups(dir, dbName, keepDays, { now: new Date(now).getTime() });
  const kept = `${name} (${formatSize(size)})${removed.length ? `, ${removed.length} old backup(s) deleted` : ""}`;

  // 2. Restore test.
  let restored;
  try {
    restored = await restoreCheck({ db, databaseUrl, file, pgBin, schema, exec });
  } catch (err) {
    return { ok: false, file, summary: `${kept}; restore test failed`, error: `Backup saved as ${name}, but the restore test failed: ${err.message}` };
  }
  const missing = compareContents(before, restored);
  if (missing.length) {
    return { ok: false, file, summary: `${kept}; restore test failed`, error: `Backup saved as ${name}, but the restored copy is incomplete: ${missing.join("; ")}` };
  }
  return {
    ok: true, file,
    summary: `${kept}; restore tested: ${CHECKED_TABLES.map(t => `${restored.counts[t]} ${t.replace(/_/g, " ")}`).join(", ")}`,
  };
}

/** Restore the file into the empty check database, read what's in it, and empty it again. */
async function restoreCheck({ db, databaseUrl, file, pgBin, schema, exec }) {
  const checkName = checkDatabaseName(databaseName(databaseUrl));
  const checkUrl = withDatabase(databaseUrl, checkName);
  const check = await connectCheck(db, checkUrl, checkName);
  // Emptying the wrong database would be a disaster: make sure this is the check database.
  const connectedTo = (await check.query("SELECT current_database() AS name")).rows[0].name;
  if (connectedTo !== checkName || connectedTo === databaseName(databaseUrl)) {
    await check.end().catch(() => {});
    throw new Error(`connected to ${connectedTo} instead of the check database ${checkName}; nothing was changed`);
  }
  try {
    await emptyDatabase(check);
    await exec(tool(pgBin, "pg_restore"), [
      "--no-password", "--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction",
      `--dbname=${checkName}`, file,
    ], pgEnv(databaseUrl, { database: checkName }));
    if (schema) await check.query(`SET search_path TO ${pg.escapeIdentifier(schema)}`);
    return await contents(check);
  } finally {
    await emptyDatabase(check).catch(() => {});
    await check.end().catch(() => {});
  }
}

/** Connect to the check database, creating it if it doesn't exist (needs the CREATEDB right). */
async function connectCheck(db, checkUrl, checkName) {
  const connect = async () => {
    const c = new pg.Client({ connectionString: checkUrl, application_name: "shipment-notifications-backup" });
    c.on("error", () => {});
    try {
      await c.connect();
    } catch (err) {
      await c.end().catch(() => {}); // a failed connection can still hold the socket open
      throw err;
    }
    return c;
  };
  try {
    return await connect();
  } catch (err) {
    if (err.code !== "3D000") throw new Error(`can't connect to the check database ${checkName}: ${err.message}`);
  }
  try {
    await db.query(`CREATE DATABASE ${pg.escapeIdentifier(checkName)} ENCODING 'UTF8' TEMPLATE template0`);
  } catch (err) {
    throw new Error(`the check database ${checkName} doesn't exist and couldn't be created (${err.message}). `
      + `Create it once as the postgres user: createdb --owner=<app user> --encoding=UTF8 --template=template0 ${checkName}`);
  }
  return connect();
}

/** Drop every table (and schema other than public) in the check database: like a new database. */
async function emptyDatabase(client) {
  const { rows: schemas } = await client.query(
    `SELECT nspname FROM pg_namespace
      WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg\\_%'`);
  for (const { nspname } of schemas) await client.query(`DROP SCHEMA ${pg.escapeIdentifier(nspname)} CASCADE`);
  const { rows: tables } = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  for (const { tablename } of tables) await client.query(`DROP TABLE IF EXISTS public.${pg.escapeIdentifier(tablename)} CASCADE`);
}

/** Row counts of the checked tables, and the migrations applied. Works on a Db or a pg.Client. */
async function contents(q) {
  const run = async sql => (q.all ? q.all(sql) : (await q.query(sql)).rows);
  const [row] = await run(`SELECT ${CHECKED_TABLES.map(t => `(SELECT count(*) FROM ${t})::int AS ${t}`).join(", ")}`);
  const migrations = (await run("SELECT name FROM schema_migrations ORDER BY name")).map(r => r.name);
  return { counts: row, migrations };
}

/** What the restored copy lacks compared with the live database when the backup started. */
export function compareContents(before, restored) {
  const missing = [];
  for (const t of CHECKED_TABLES) {
    if ((restored.counts[t] ?? 0) < before.counts[t]) {
      missing.push(`${t}: ${restored.counts[t] ?? 0} rows, expected at least ${before.counts[t]}`);
    }
  }
  const a = before.migrations.join(","), b = restored.migrations.join(",");
  if (a !== b) missing.push(`schema version differs (live: ${a || "none"}; restored: ${b || "none"})`);
  return missing;
}

/**
 * Delete this database's backups older than keepDays, always keeping the newest KEEP_AT_LEAST.
 * Other files in the folder are left alone.
 * @returns {string[]} the deleted file names
 */
export function pruneBackups(dir, dbName, keepDays, { now = Date.now() } = {}) {
  const pattern = new RegExp(`^${dbName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{4}-\\d{2}-\\d{2}-\\d{6}\\.dump$`);
  const files = readdirSync(dir).filter(f => pattern.test(f)).sort().reverse(); // newest first
  const removed = [];
  for (const f of files.slice(KEEP_AT_LEAST)) {
    if (now - statSync(join(dir, f)).mtimeMs > keepDays * 86_400_000) {
      unlinkSync(join(dir, f));
      removed.push(f);
    }
  }
  return removed;
}

function withDatabase(url, name) {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(name)}`;
  return u.toString();
}

function tool(pgBin, name) {
  if (!pgBin) return name;
  return join(pgBin, process.platform === "win32" ? `${name}.exe` : name);
}

function formatSize(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1e3))} KB`;
}

/** Run a PostgreSQL tool; resolves when it succeeds, rejects with its error output otherwise. */
export function runTool(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    // Own timer, not spawn's `timeout` option: that one is only cleared when the program exits,
    // so a program that never started (not installed) would keep Node waiting for the full hour.
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, TOOL_TIMEOUT_MS);
    let stderr = "";
    child.stderr?.on("data", d => { stderr = (stderr + d).slice(-4000); });
    child.on("error", err => {
      clearTimeout(timer);
      reject(err.code === "ENOENT"
        ? new Error(`${command} not found. Install the PostgreSQL client tools (sudo apt install postgresql-client-16) or set BACKUP_PG_BIN.`)
        : err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      const why = stderr.trim().split(/\r?\n/).slice(-5).join(" ")
        || (timedOut ? `still running after ${TOOL_TIMEOUT_MS / 60_000} minutes, stopped` : signal ? `stopped by ${signal}` : `exit code ${code}`);
      reject(new Error(why));
    });
  });
}
