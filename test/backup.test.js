import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import * as repo from "../src/db/repo.js";
import {
  backupFileName, checkDatabaseName, compareContents, pgEnv, pruneBackups, runBackup, runTool,
} from "../src/backup/backup.js";
import { testDb } from "./helpers/db.js";

const DAY = 86_400_000;
const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), "backups-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("pg_dump gets the connection from environment variables: the password is never an argument", () => {
  const env = pgEnv("postgres://ship%40ments:p%40ss%3Aw%2Frd@db.local/shipments?sslmode=require");
  assert.deepEqual(env, {
    PGHOST: "db.local", PGPORT: "5432", PGDATABASE: "shipments", PGUSER: "ship@ments", PGPASSWORD: "p@ss:w/rd",
    PGSSLMODE: "require", PGAPPNAME: "shipment-notifications-backup", PGCONNECT_TIMEOUT: "15",
  });
  assert.equal(pgEnv("postgres://u:p@127.0.0.1:5433/shipments", { database: "other" }).PGDATABASE, "other");
  assert.equal(checkDatabaseName("shipments"), "shipments_restore_check");
});

test("backup files are named by UTC time, so they sort in order", () => {
  assert.equal(backupFileName("shipments", "2026-12-16T02:30:05.123Z"), "shipments-2026-12-16-023005.dump");
});

test("old backups are deleted after BACKUP_KEEP_DAYS, but the newest 3 are always kept", t => {
  const dir = tempDir(t);
  const now = Date.parse("2026-12-31T03:00:00Z");
  const make = (name, daysOld) => {
    writeFileSync(join(dir, name), "x");
    const at = new Date(now - daysOld * DAY);
    utimesSync(join(dir, name), at, at);
  };
  make("shipments-2026-12-01-023000.dump", 30);
  make("shipments-2026-12-10-023000.dump", 21);
  make("shipments-2026-12-20-023000.dump", 11);
  make("shipments-2026-12-29-023000.dump", 2);
  make("shipments-2026-12-30-023000.dump", 1);
  make("other-2026-12-01-023000.dump", 30);      // another database's backup: not ours to delete
  make("notes-2026-12-01.txt", 30);               // anything else: left alone

  assert.deepEqual(pruneBackups(dir, "shipments", 14, { now }).sort(),
    ["shipments-2026-12-01-023000.dump", "shipments-2026-12-10-023000.dump"]);
  assert.deepEqual(readdirSync(dir).sort(), [
    "notes-2026-12-01.txt", "other-2026-12-01-023000.dump",
    "shipments-2026-12-20-023000.dump", "shipments-2026-12-29-023000.dump", "shipments-2026-12-30-023000.dump",
  ]);

  // All old, e.g. after weeks of failed backups: the newest 3 still stay.
  assert.deepEqual(pruneBackups(dir, "shipments", 1, { now: now + 60 * DAY }), []);
});

test("the restore test spots a copy with fewer rows, or another schema version", () => {
  const before = { counts: { shipments: 10, packages: 12, tracking_events: 30, notifications: 8, import_files: 4 }, migrations: ["001", "002"] };
  assert.deepEqual(compareContents(before, { counts: { ...before.counts, shipments: 11 }, migrations: ["001", "002"] }), [],
    "more rows is fine: they arrived while the backup ran");
  assert.deepEqual(compareContents(before, { counts: { ...before.counts, packages: 11 }, migrations: ["001"] }), [
    "packages: 11 rows, expected at least 12",
    "schema version differs (live: 001,002; restored: 001)",
  ]);
});

test("a failed pg_dump is reported with its message, leaves no partial file and deletes no old backups", async t => {
  const db = await testDb(t);
  const dir = tempDir(t);
  writeFileSync(join(dir, "shipments-2026-01-01-000000.dump"), "old");
  utimesSync(join(dir, "shipments-2026-01-01-000000.dump"), new Date(2026, 0, 1), new Date(2026, 0, 1));
  const calls = [];
  const exec = async (command, args, env) => {
    calls.push({ command, args, env });
    writeFileSync(args.find(a => a.startsWith("--file=")).slice(7), "half a dump");
    throw new Error('connection to server at "127.0.0.1", port 5432 failed: FATAL: password authentication failed for user "app"');
  };
  const r = await runBackup({
    db, databaseUrl: "postgres://app:secret@127.0.0.1:5432/shipments", dir, keepDays: 1, exec,
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /^pg_dump failed: connection to server .* password authentication failed/);
  assert.deepEqual(readdirSync(dir), ["shipments-2026-01-01-000000.dump"], "partial file removed, old copy kept");
  assert.equal(calls.length, 1, "no restore attempted");
  assert.equal(calls[0].command, "pg_dump");
  assert.ok(!calls[0].args.join(" ").includes("secret"), "password not on the command line");
  assert.equal(calls[0].env.PGPASSWORD, "secret");
});

test("a missing pg_dump gets a clear message", async () => {
  await assert.rejects(runTool("pg_dump_not_installed_here", ["--version"], {}),
    /pg_dump_not_installed_here not found\. Install the PostgreSQL client tools \(sudo apt install postgresql-client-16\) or set BACKUP_PG_BIN/);
});

test("a backup whose restore test fails is kept, and the run is reported as failed", async t => {
  const db = await testDb(t);
  const dir = tempDir(t);
  const exec = async (command, args) => {
    if (command === "pg_dump") return writeFileSync(args.find(a => a.startsWith("--file=")).slice(7), "dump");
    throw new Error("pg_restore: error: input file does not appear to be a valid archive");
  };
  const r = await runBackup({
    db, databaseUrl: process.env.TEST_DATABASE_URL, dir, keepDays: 14, schema: db.schema, exec,
    now: new Date("2026-12-16T02:30:00Z"),
  });
  assert.equal(r.ok, false);
  const name = `${new URL(process.env.TEST_DATABASE_URL).pathname.slice(1)}-2026-12-16-023000.dump`;
  assert.equal(r.error, `Backup saved as ${name}, but the restore test failed: pg_restore: error: input file does not appear to be a valid archive`);
  assert.deepEqual(readdirSync(dir), [name]);
});

// ---- with the real PostgreSQL tools (the server has them; set TEST_PG_BIN to their folder) ----

const pgBin = process.env.TEST_PG_BIN || null;
const haveTools = spawnSync(pgBin ? join(pgBin, process.platform === "win32" ? "pg_dump.exe" : "pg_dump") : "pg_dump",
  ["--version"], { encoding: "utf8" }).status === 0;

test("real backup: pg_dump, restore into the check database, compare, empty it again", { skip: !haveTools && "pg_dump not found (set TEST_PG_BIN)" }, async t => {
  const db = await testDb(t);
  const dir = tempDir(t);
  // Some data, including text that needs UTF-8 and a failed import (no checksum).
  const id = await repo.upsertShipment(db, { pace_shipment_id: 42, job: "J42", recipient_name: "Zoë’s Café → 東京 🚚" });
  await db.run("INSERT INTO packages (shipment_id, tracking_number) VALUES ($1, '123456789012')", [id]);
  await repo.recordImportFailure(db, { fileName: "cut.xml", error: "cut off" });

  const r = await runBackup({ db, databaseUrl: process.env.TEST_DATABASE_URL, dir, keepDays: 14, pgBin, schema: db.schema });
  assert.equal(r.ok, true, r.error);
  assert.ok(existsSync(r.file));
  assert.match(r.summary, /restore tested: 1 shipments, 1 packages, 0 tracking events, 0 notifications, 1 import files/);
  assert.deepEqual(readdirSync(dir).filter(f => f.endsWith(".partial")), []);

  // The check database is left empty: the data isn't kept twice.
  const checkUrl = new URL(process.env.TEST_DATABASE_URL);
  checkUrl.pathname = `/${checkDatabaseName(checkUrl.pathname.slice(1))}`;
  const check = new pg.Client({ connectionString: checkUrl.toString() });
  await check.connect();
  t.after(() => check.end());
  const left = await check.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')");
  assert.equal(left.rows[0].n, 0);
});
