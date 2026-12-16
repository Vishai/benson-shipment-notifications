// Back up the database and test the copy by restoring it (see backup.js).
//   npm run backup     one backup; the server runs it every night (deploy/shipments-backup.timer)
// Needs pg_dump and pg_restore (PostgreSQL client tools, same major version as the server, or newer).
// Each run is recorded (job "backup"); the stop alert reports a missing or failed backup.
import { config } from "../config.js";
import { describeDatabase, openDb } from "../db/index.js";
import { runJob } from "../worker/worker.js";
import { runBackup } from "./backup.js";

let db;
try {
  db = await openDb(config.databaseUrl, { max: 2 });
} catch (err) {
  console.error(`Can't open the database (${describeDatabase(config.databaseUrl)}): ${err.message}`);
  process.exit(1);
}

let outcome;
try {
  outcome = await runJob(db, "backup", () => runBackup({
    db,
    databaseUrl: config.databaseUrl,
    dir: config.backup.dir,
    keepDays: config.backup.keepDays,
    pgBin: config.backup.pgBin,
  }));
} catch (err) {
  outcome = { ok: false, error: `couldn't record the backup run: ${err.message}` };
} finally {
  await db.close().catch(() => {});
}

if (outcome.ok) console.log(`Backup done: ${outcome.summary}. Folder: ${config.backup.dir}`);
else console.error(`Backup FAILED: ${outcome.error ?? outcome.summary}`);
process.exitCode = outcome.ok ? 0 : 1;
