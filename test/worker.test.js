import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as repo from "../src/db/repo.js";
import { importJob } from "../src/jobs.js";
import { runCycle, runJob, startWorker } from "../src/worker/worker.js";
import { secondConnection, testDb } from "./helpers/db.js";

const FIXTURE = new URL("./fixtures/pace-export.xml", import.meta.url);
const runs = db => db.all("SELECT job, ok, summary, error, finished_at IS NOT NULL AS finished FROM job_runs ORDER BY id");
const sleep = ms => new Promise(r => setTimeout(r, ms));

function inbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "worker-inbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const settings = dir => ({
  importDir: dir, importSettleSeconds: 0,
  notifications: { emailEvents: [], smsEvents: [], maxEventAgeHours: 48 },
});

test("each job run is recorded: what it did, or why it failed", async t => {
  const db = await testDb(t);
  const ok = await runJob(db, "import", async () => ({ ok: true, summary: "2 file(s) imported" }));
  assert.equal(ok.ok, true);
  await runJob(db, "track", async () => ({ ok: false, summary: "checked 0", error: "FedEx login failed (HTTP 401)" }));
  const thrown = await runJob(db, "send", async () => { throw new Error("connection reset"); });
  assert.equal(thrown.ok, false, "a job that throws is a failed run, not a crash");

  assert.deepEqual(await runs(db), [
    { job: "import", ok: true, summary: "2 file(s) imported", error: null, finished: true },
    { job: "track", ok: false, summary: "checked 0", error: "FedEx login failed (HTTP 401)", finished: true },
    { job: "send", ok: false, summary: "failed", error: "connection reset", finished: true },
  ]);
});

test("one job failing doesn't stop the others; quiet runs aren't logged, failures are", async t => {
  const db = await testDb(t);
  const log = [];
  const order = [];
  const outcomes = await runCycle(db, [
    { name: "import", run: async () => { order.push("import"); throw new Error("inbox not readable"); } },
    { name: "track", run: async () => { order.push("track"); return { ok: true, summary: "checked 0", quiet: true }; } },
    { name: "send", run: async () => { order.push("send"); return { ok: true, summary: "1 sent", lines: ["  sent #1"] }; } },
  ], { log: m => log.push(m) });

  assert.deepEqual(order, ["import", "track", "send"]);
  assert.equal(outcomes.import.ok, false);
  assert.deepEqual(log, ["import: FAILED: inbox not readable", "send: 1 sent", "  sent #1"]);
  assert.equal((await runs(db)).length, 3, "quiet runs are still recorded (the stop alert needs them)");
});

test("the worker imports files dropped in the inbox, and stops cleanly between jobs", async t => {
  const db = await testDb(t);
  const dir = inbox(t);
  copyFileSync(FIXTURE, join(dir, "export.xml"));
  writeFileSync(join(dir, "broken.xml"), "<import><JobShipments>");
  // Written a minute ago: a file stamped a few ms past Date.now() would count as still being written.
  const past = new Date(Date.now() - 60_000);
  for (const f of ["export.xml", "broken.xml"]) utimesSync(join(dir, f), past, past);
  const log = [];
  const worker = await startWorker(db, [{ name: "import", run: () => importJob(db, settings(dir)) }],
    { everyMinutes: 1, log: m => log.push(m) });
  // The first cycle runs straight away.
  for (let i = 0; i < 100 && !(await runs(db)).some(r => r.finished); i++) await sleep(50);
  await worker.stop();

  assert.equal(await db.value("SELECT count(*) FROM shipments"), 5);
  assert.deepEqual(readdirSync(join(dir, "processed")), ["export.xml"]);
  assert.deepEqual(readdirSync(join(dir, "failed")), ["broken.xml"]);
  const [run] = await runs(db);
  assert.equal(run.ok, true, "a bad file doesn't make the run fail; it's reported on its own");
  assert.equal(run.summary, "1 file(s) imported (5 shipments), 1 failed");
  assert.match(log.join("\n"), /import: 1 file\(s\) imported \(5 shipments\), 1 failed/);
  assert.match(log.join("\n"), /FAILED +broken\.xml/);
  assert.equal(await db.value("SELECT count(*) FROM import_files WHERE error IS NOT NULL"), 1);
});

test("a second worker on the same database waits until the first one stops", async t => {
  const db = await testDb(t);
  const other = await secondConnection(t, db);
  const ran = [];
  const first = await startWorker(db, [{ name: "import", run: async () => { ran.push("first"); return { ok: true, summary: "", quiet: true }; } }],
    { everyMinutes: 60, log: () => {} });

  const log = [];
  let secondStarted = false;
  const secondPromise = startWorker(other, [{ name: "import", run: async () => { ran.push("second"); return { ok: true, summary: "", quiet: true }; } }],
    { everyMinutes: 60, log: m => log.push(m) }).then(w => { secondStarted = true; return w; });
  await sleep(500);
  assert.equal(secondStarted, false, "still waiting");
  assert.match(log.join("\n"), /Another worker is already running/);

  await first.stop();
  const second = await secondPromise;
  for (let i = 0; i < 100 && !ran.includes("second"); i++) await sleep(20);
  await second.stop();
  assert.deepEqual(ran, ["first", "second"]);
  assert.match(log.join("\n"), /The other worker stopped/);
});

test("runs left unfinished by a worker that died are closed as failed when the next one starts", async t => {
  const db = await testDb(t);
  await repo.startJobRun(db, "track", { at: new Date(Date.now() - 3_600_000) }); // never finished
  const log = [];
  const worker = await startWorker(db, [{ name: "track", run: async () => ({ ok: true, summary: "", quiet: true }) }],
    { everyMinutes: 60, log: m => log.push(m) });
  await worker.stop();
  const [row] = await runs(db);
  assert.equal(row.ok, false);
  assert.equal(row.error, "The worker stopped during this run.");
  assert.match(log.join("\n"), /1 run\(s\) left unfinished/);
});

test("job run records older than 30 days are deleted", async t => {
  const db = await testDb(t);
  const now = Date.parse("2026-12-16T12:00:00Z");
  const old = await repo.startJobRun(db, "import", { at: new Date(now - 31 * 86_400_000) });
  await repo.finishJobRun(db, old, { ok: true, summary: "old" });
  const recent = await repo.startJobRun(db, "import", { at: new Date(now - 29 * 86_400_000) });
  await repo.finishJobRun(db, recent, { ok: true, summary: "recent" });
  assert.equal(await repo.pruneJobRuns(db, 30, { at: new Date(now) }), 1);
  assert.deepEqual((await runs(db)).map(r => r.summary), ["recent"]);
});
