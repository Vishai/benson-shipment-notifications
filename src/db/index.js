import Database from "better-sqlite3";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "migrations");

/**
 * Open the database and bring its schema up to date.
 * @param {string} file Path to the SQLite file, or ":memory:" for tests.
 * @param {{ migrate?: boolean }} [options] migrate defaults to true.
 */
export function openDb(file, { migrate: runMigrations = true } = {}) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  if (runMigrations) migrate(db);
  return db;
}

/**
 * Apply any migrations that have not run yet, in file-name order, each in its own transaction.
 *
 * Foreign keys are switched off while a migration runs (SQLite's procedure for schema changes),
 * so a migration can rebuild a table that others reference (create new, copy, drop, rename)
 * without the drop deleting or emptying the rows that point to it. Before committing, every
 * foreign key is checked; a migration that breaks one is rolled back.
 * @param {{ dir?: string }} [options] dir: folder of .sql files (tests); default src/db/migrations
 * @returns {string[]} names of the migrations applied
 */
export function migrate(db, { dir = MIGRATIONS_DIR } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name       TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`);
  const isApplied = name => !!db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(name);
  const foreignKeys = db.pragma("foreign_keys", { simple: true }) === 1;
  const applied = [];
  for (const name of readdirSync(dir).filter(f => f.endsWith(".sql")).sort()) {
    if (isApplied(name)) continue;
    const sql = readFileSync(join(dir, name), "utf8");
    if (foreignKeys) db.pragma("foreign_keys = OFF"); // has no effect inside a transaction
    try {
      const ran = db.transaction(() => {
        if (isApplied(name)) return false; // another process applied it while we waited
        db.exec(sql);
        if (foreignKeys) {
          const broken = db.pragma("foreign_key_check");
          if (broken.length) {
            throw new Error(`Migration ${name} breaks ${broken.length} foreign key(s), e.g. `
              + `${broken[0].table} row ${broken[0].rowid} → ${broken[0].parent}. Nothing was changed.`);
          }
        }
        db.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(name);
        return true;
      }).immediate();
      if (ran) applied.push(name);
    } finally {
      if (foreignKeys) db.pragma("foreign_keys = ON");
    }
  }
  return applied;
}
