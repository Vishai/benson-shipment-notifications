// PostgreSQL: connection pool, transactions and migrations.
//
// Every function in the app takes a `db` (from openDb) and awaits it. Inside db.tx(fn) the
// callback gets `tx`, which has the same methods but runs everything on one connection, in one
// transaction. Pass `tx` (not `db`) to anything called inside the transaction.
import pg from "pg";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "migrations");

// Counts (COUNT(*) is bigint) as plain numbers: every count in this app is far below 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, v => Number(v));
// Times the app records (timestamptz) as ISO strings, e.g. "2026-12-15T18:23:55.000Z".
const parseTimestamptz = pg.types.getTypeParser(pg.types.builtins.TIMESTAMPTZ);
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, v => parseTimestamptz(v).toISOString());

// One lock shared by every write transaction (db.tx): writers take turns, as with SQLite's
// IMMEDIATE transactions before. An import, a tracking update and the notifications it plans
// never interleave, so a read that decides a write can't be overtaken. Reads never wait.
// Volume is low (a few writes a minute), so taking turns costs nothing noticeable.
const WRITE_LOCK = 4_204_201;
const MIGRATION_LOCK = 4_204_202;

/** Query helpers shared by the pool (db) and a transaction (tx). */
class Queryable {
  /** @returns {Promise<object[]>} every row */
  async all(text, params = []) { return (await this.query(text, params)).rows; }
  /** @returns {Promise<object|null>} the first row, or null */
  async one(text, params = []) { return (await this.query(text, params)).rows[0] ?? null; }
  /** @returns {Promise<any>} the first column of the first row, or null (e.g. a count) */
  async value(text, params = []) {
    return (await this.query({ text, values: params, rowMode: "array" })).rows[0]?.[0] ?? null;
  }
  /** @returns {Promise<any[]>} the first column of every row */
  async column(text, params = []) {
    return (await this.query({ text, values: params, rowMode: "array" })).rows.map(r => r[0]);
  }
  /** @returns {Promise<number>} how many rows were changed */
  async run(text, params = []) { return (await this.query(text, params)).rowCount; }
}

const toQuery = (text, params) => (typeof text === "string" ? { text, values: params } : text);

export class Db extends Queryable {
  constructor(pool) {
    super();
    this.pool = pool;
  }

  query(text, params = []) { return this.pool.query(toQuery(text, params)); }

  /**
   * Run fn(tx) in one transaction holding the shared write lock. Commits when fn returns,
   * rolls back (and rethrows) when it throws.
   */
  async tx(fn) {
    const client = await this.pool.connect();
    const tx = new Tx(client);
    let broken = null;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [WRITE_LOCK]);
      const result = await fn(tx);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(e => { broken = e; });
      throw err;
    } finally {
      tx.finished = true;
      client.release(broken ?? undefined); // a connection that can't roll back is thrown away
    }
  }

  close() { return this.pool.end(); }
}

class Tx extends Queryable {
  constructor(client) {
    super();
    this.client = client;
    this.finished = false;
  }

  query(text, params = []) {
    if (this.finished) throw new Error("This transaction has already finished (a tx was used after db.tx returned)");
    return this.client.query(toQuery(text, params));
  }

  /** Already in a transaction: run fn in it (no nested transaction). */
  tx(fn) { return fn(this); }
}

/**
 * Connect to PostgreSQL and bring the schema up to date.
 * @param {string} url e.g. postgres://user:password@127.0.0.1:5432/shipments (DATABASE_URL)
 * @param {{ migrate?: boolean, schema?: string, max?: number }} [options]
 *   migrate: run pending migrations first (default true)
 *   schema: use this schema instead of "public" (tests: one schema per test)
 *   max: most connections at once
 * @returns {Promise<Db>}
 */
export async function openDb(url, { migrate: runMigrations = true, schema = null, max = 5 } = {}) {
  if (!url) throw new Error("Missing setting DATABASE_URL. Add it to .env (see .env.example).");
  if (schema != null && !/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`Bad schema name "${schema}"`);
  const pool = new pg.Pool({
    connectionString: url,
    max,
    application_name: "shipment-notifications",
    options: schema ? `-c search_path=${schema}` : undefined,
  });
  // An idle connection dropped by the server (restart, network) must not crash the app.
  pool.on("error", err => console.error(`Database connection lost: ${err.message}`));
  const db = new Db(pool);
  try {
    // Pace data can hold any character (names, "→", emoji): a database in another encoding
    // (e.g. WIN1252, a Windows default) would refuse some imports at random. Refuse it up front.
    const encoding = await db.value("SHOW server_encoding");
    if (encoding !== "UTF8") {
      throw new Error(`The database uses ${encoding} encoding; it must be UTF8. `
        + "Create it with: CREATE DATABASE shipments ENCODING 'UTF8' TEMPLATE template0;");
    }
    if (runMigrations) await migrate(db);
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
  return db;
}

/** The database's address without the password, for log lines. */
export function describeDatabase(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? ":" + u.port : ""}${u.pathname}`;
  } catch {
    return "(unreadable DATABASE_URL)";
  }
}

/**
 * Apply the migrations that haven't run yet, in file-name order, each in its own transaction.
 * A session lock makes a second process wait instead of applying the same migration twice.
 * @param {{ dir?: string }} [options] dir: folder of .sql files (tests); default src/db/migrations
 * @returns {Promise<string[]>} names of the migrations applied
 */
export async function migrate(db, { dir = MIGRATIONS_DIR } = {}) {
  const client = await db.pool.connect();
  const applied = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const done = new Set((await client.query("SELECT name FROM schema_migrations")).rows.map(r => r.name));
    for (const name of readdirSync(dir).filter(f => f.endsWith(".sql")).sort()) {
      if (done.has(name)) continue;
      const sql = readFileSync(join(dir, name), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`Migration ${name} failed, nothing from it was applied: ${err.message}`);
      }
      applied.push(name);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => {});
    client.release();
  }
  return applied;
}
