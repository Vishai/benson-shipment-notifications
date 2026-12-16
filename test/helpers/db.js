// A fresh PostgreSQL database for each test: its own schema in the test database (TEST_DATABASE_URL,
// set by test/run.mjs), migrated, and dropped when the test ends.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { openDb } from "../../src/db/index.js";

const URL = process.env.TEST_DATABASE_URL;
let adminPool = null;

async function admin(sql) {
  if (!URL) throw new Error("TEST_DATABASE_URL is not set: run the tests with `npm test`.");
  adminPool ??= new pg.Pool({ connectionString: URL, max: 2, allowExitOnIdle: true });
  await adminPool.query(sql);
}

/**
 * @param {import("node:test").TestContext} t the test (its schema is dropped when it ends)
 * @param {{ migrate?: boolean }} [options] migrate: false = empty schema (migration tests)
 * @returns {Promise<import("../../src/db/index.js").Db & { schema: string }>}
 */
export async function testDb(t, { migrate = true } = {}) {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  await admin(`CREATE SCHEMA ${schema}`);
  const db = await openDb(URL, { schema, migrate, max: 4 });
  db.schema = schema;
  db.pool.options.idleTimeoutMillis = 1000;
  t.after(async () => {
    await db.close().catch(() => {});
    await admin(`DROP SCHEMA ${schema} CASCADE`);
  });
  return db;
}

/** Another connection pool on the same test schema (e.g. a second process running at once). */
export async function secondConnection(t, db) {
  const other = await openDb(URL, { schema: db.schema, migrate: false, max: 4 });
  t.after(() => other.close().catch(() => {}));
  return other;
}
