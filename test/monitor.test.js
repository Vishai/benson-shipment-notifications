import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as repo from "../src/db/repo.js";
import { findProblems, describeAgo } from "../src/monitor/checks.js";
import { alertEmail, alertRecipients, decideAlert, nextState, readState, writeState } from "../src/monitor/alerts.js";
import { testDb } from "./helpers/db.js";

const NOW = Date.parse("2026-12-16T15:00:00Z");
const MIN = 60_000, HOUR = 3_600_000;
const SETTINGS = { workerEveryMinutes: 5, trackMinIntervalMinutes: 60, emailMode: "live", noImportHours: 24, backupHours: 26 };

/** A finished job run `minutesAgo` before NOW. */
async function run(db, job, minutesAgo, { ok = true, error = null, finished = true } = {}) {
  const id = await repo.startJobRun(db, job, { at: new Date(NOW - minutesAgo * MIN) });
  if (finished) await repo.finishJobRun(db, id, { ok, summary: "x", error }, { at: new Date(NOW - minutesAgo * MIN + 1000) });
}
/** A healthy worker: every job ran in the last few minutes, a file came in, a backup worked. */
async function healthy(db) {
  for (const job of ["import", "track", "send"]) {
    await run(db, job, 600);
    await run(db, job, 3);
  }
  await run(db, "backup", 12 * 60);
  await db.run("INSERT INTO import_files (file_name, sha256, imported_at) VALUES ('a.xml', 'h1', $1)", [new Date(NOW - 2 * HOUR).toISOString()]);
}
const keys = ps => ps.map(p => p.key);
const check = (db, settings = {}, options = {}) => findProblems(db, { ...SETTINGS, ...settings }, { now: NOW, ...options });

test("a healthy setup has no problems", async t => {
  const db = await testDb(t);
  await healthy(db);
  assert.deepEqual(await check(db), []);
});

test("the worker: never ran, stopped, or stuck in one run", async t => {
  const db = await testDb(t);
  assert.deepEqual(keys(await check(db, { backupHours: 0 })), ["worker"]);
  assert.match((await check(db, { backupHours: 0 }))[0].title, /never run/);

  await run(db, "import", 40);
  await run(db, "track", 40);
  const [stopped] = await check(db, { backupHours: 0, noImportHours: 0 });
  assert.equal(stopped.key, "worker");
  assert.equal(stopped.title, "The worker has stopped: its last run started 40 minutes ago");

  await run(db, "track", 2);
  assert.deepEqual(await check(db, { backupHours: 0, noImportHours: 0 }), [], "running again");

  // An unfinished run that isn't the job's latest (a crash, followed by later runs) doesn't count.
  await run(db, "track", 75, { finished: false });
  assert.deepEqual(await check(db, { backupHours: 0, noImportHours: 0 }), []);
  await run(db, "send", 70, { finished: false });
  const [stuck] = await check(db, { backupHours: 0, noImportHours: 0 });
  assert.match(stuck.title, /The worker seems stuck: a send run started 70 minutes ago and hasn't finished/);
});

test("a job that keeps failing is reported; a single failed run is not", async t => {
  const db = await testDb(t);
  await healthy(db);
  await run(db, "track", 1, { ok: false, error: "FedEx login failed (HTTP 401)" });
  assert.deepEqual(await check(db), [], "FedEx down for a few minutes: not worth an email");

  // FedEx checks: no good run for over 2 hours (3 × the 60-minute package interval would be 3 hours).
  await db.run("DELETE FROM job_runs WHERE job = 'track'");
  await run(db, "track", 200);
  for (const m of [150, 100, 50, 1]) await run(db, "track", m, { ok: false, error: "FedEx login failed (HTTP 401)" });
  const [p] = await check(db);
  assert.equal(p.key, "track-failing");
  assert.equal(p.kind, "app");
  assert.match(p.detail, /It last worked 3 hours ago\. Last error: FedEx login failed \(HTTP 401\)/);

  // Sending: reported only when sending is on.
  await run(db, "send", 1, { ok: false, error: "SendGrid refused the API key (HTTP 401)" });
  await db.run("UPDATE job_runs SET finished_at = $1 WHERE job = 'send' AND ok", [new Date(NOW - 45 * MIN).toISOString()]);
  assert.deepEqual(keys(await check(db)), ["track-failing", "send-failing"]);
  assert.deepEqual(keys(await check(db, { emailMode: "off" })), ["track-failing"]);
});

test("Pace files: none for a day, none ever, and files that failed", async t => {
  const db = await testDb(t);
  await healthy(db);
  await db.run("UPDATE import_files SET imported_at = $1", [new Date(NOW - 30 * HOUR).toISOString()]);
  const [late] = await check(db);
  assert.equal(late.key, "no-new-files");
  assert.equal(late.title, "No new Pace file for 30 hours");
  assert.deepEqual(await check(db, { noImportHours: 0 }), [], "check off");

  await db.run("DELETE FROM import_files");
  assert.deepEqual(await check(db), [], "worker only started 10 hours ago: not yet");
  await db.run("UPDATE job_runs SET started_at = started_at - interval '20 hours' WHERE job = 'import' AND started_at < $1", [new Date(NOW - HOUR).toISOString()]);
  assert.equal((await check(db))[0].title, "No Pace file has arrived yet");

  await db.run("INSERT INTO import_files (file_name, sha256, imported_at) VALUES ('a.xml', 'h1', $1)", [new Date(NOW - HOUR).toISOString()]);
  await repo.recordImportFailure(db, { fileName: "cut.xml", error: "it ends before <import> is closed" });
  await db.run("UPDATE import_files SET imported_at = $1 WHERE error IS NOT NULL", [new Date(NOW - 2 * HOUR).toISOString()]);
  const [failed] = await check(db);
  assert.equal(failed.key, "import-files-failed");
  assert.equal(failed.title, "1 Pace file(s) couldn't be imported in the last 24 hours");
  assert.match(failed.detail, /cut\.xml \(it ends before <import> is closed\)/);
});

test("failed emails in the last day are reported", async t => {
  const db = await testDb(t);
  await healthy(db);
  const shipment = await repo.upsertShipment(db, { pace_shipment_id: 1, job: "J1", email: "a@example.com" });
  await db.run(
    `INSERT INTO notifications (shipment_id, event, channel, audience, recipient, status, error, last_attempt_at)
     VALUES ($1, 'delivered', 'email', 'recipient', 'a@example.com', 'failed', 'bounced', $2),
            ($1, 'in_transit', 'email', 'recipient', 'a@example.com', 'failed', 'old', $3)`,
    [shipment, new Date(NOW - HOUR).toISOString(), new Date(NOW - 30 * HOUR).toISOString()]);
  const [p] = await check(db);
  assert.equal(p.key, "emails-failed");
  assert.equal(p.title, "1 email(s) failed in the last 24 hours");
});

test("backups: never worked, too old, or check off; these are server (infra) problems", async t => {
  const db = await testDb(t);
  await healthy(db);
  await db.run("DELETE FROM job_runs WHERE job = 'backup'");
  const [never] = await check(db);
  assert.equal(never.key, "backup");
  assert.equal(never.kind, "infra");
  assert.equal(never.title, "No database backup has worked yet");

  await run(db, "backup", 30 * 60);
  await run(db, "backup", 6 * 60, { ok: false, error: "pg_dump failed: disk full" });
  const [old] = await check(db);
  assert.equal(old.title, "The last good database backup was 30 hours ago");
  assert.equal(old.detail, "Last attempt failed: pg_dump failed: disk full");
  assert.deepEqual(await check(db, { backupHours: 0 }), []);
});

test("disk nearly full is reported once per disk", async t => {
  const db = await testDb(t);
  await healthy(db);
  const statfs = path => (path === "missing" ? (() => { throw new Error("ENOENT"); })()
    : { type: 1, bsize: 4096, blocks: 16_000_000, bavail: path === "full" ? 800_000 : 8_000_000 });
  assert.deepEqual(await check(db, {}, { diskPaths: ["data", "missing"], statfs }), []);
  const ps = await check(db, {}, { diskPaths: ["full", "full", "missing"], statfs });
  assert.equal(ps.length, 1);
  assert.equal(ps[0].kind, "infra");
  assert.equal(ps[0].title, "Disk nearly full: 3.3 GB free (5%)");
});

test("an alert goes out when a problem appears, as a daily reminder, and when it's fixed; not every check", () => {
  const p = { key: "track-failing", kind: "app", title: "FedEx checks are failing", detail: "…" };
  let state = { problems: {} };
  let d = decideAlert([p], state, { now: NOW });
  assert.equal(d.send, true);
  assert.deepEqual(d.fresh.map(x => x.key), ["track-failing"]);
  state = nextState([p], state, { now: NOW, sent: true });

  d = decideAlert([p], state, { now: NOW + 15 * MIN });
  assert.equal(d.send, false, "same problem 15 minutes later: no email");
  state = nextState([p], state, { now: NOW + 15 * MIN, sent: false });
  assert.equal(state.problems["track-failing"].since, new Date(NOW).toISOString());

  d = decideAlert([p], state, { now: NOW + 24 * HOUR });
  assert.equal(d.send, true, "reminder after a day");
  assert.equal(d.reminder, true);

  d = decideAlert([], state, { now: NOW + 2 * HOUR });
  assert.equal(d.send, true, "fixed");
  assert.deepEqual(d.fixed.map(x => x.key), ["track-failing"]);
  // If the "fixed" email couldn't go out, it is tried again next time.
  const unsent = nextState([], state, { now: NOW + 2 * HOUR, sent: false });
  assert.equal(decideAlert([], unsent, { now: NOW + 2.25 * HOUR }).fixed.length, 1);
  const sent = nextState([], state, { now: NOW + 2 * HOUR, sent: true });
  assert.deepEqual(sent.problems, {});
  assert.equal(decideAlert([], sent, { now: NOW + 3 * HOUR }).send, false);

  // A new problem that couldn't be emailed (SendGrid down) is tried again at the next check.
  const failedSend = nextState([p], { problems: {} }, { now: NOW, sent: false });
  assert.equal(decideAlert([p], failedSend, { now: NOW + 15 * MIN }).send, true);
});

test("server problems also go to ALERT_INFRA_EMAIL_TO; addresses aren't repeated", () => {
  const app = { key: "track-failing", kind: "app", title: "t", detail: "d" };
  const infra = { key: "disk", kind: "infra", title: "t", detail: "d" };
  const to = ["brandon@example.com", "win@example.com"], infraTo = ["WIN@example.com", "it@example.com"];
  assert.deepEqual(alertRecipients(decideAlert([app], {}), { to, infraTo }), to);
  assert.deepEqual(alertRecipients(decideAlert([app, infra], {}), { to, infraTo }),
    ["brandon@example.com", "win@example.com", "it@example.com"]);
  // A fixed server problem is reported to the same people.
  const state = nextState([infra], {}, { now: NOW, sent: true });
  assert.deepEqual(alertRecipients(decideAlert([], state), { to, infraTo }), ["brandon@example.com", "win@example.com", "it@example.com"]);
});

test("the alert email says what's new, what's still broken and what's fixed", () => {
  const a = { key: "track-failing", kind: "app", title: "FedEx checks are failing", detail: "It last worked 3 hours ago." };
  const b = { key: "disk", kind: "infra", title: "Disk nearly full: 1.0 GB free (2%)", detail: "On the disk holding <data>." };
  const state = nextState([a], {}, { now: NOW - HOUR, sent: true });
  const mail = alertEmail(decideAlert([a, b], state, { now: NOW }), { host: "vm1", now: NOW });
  assert.equal(mail.subject, "[Shipment notifications] 2 problems: Disk nearly full: 1.0 GB free (2%); FedEx checks are failing");
  assert.match(mail.text, /NEW PROBLEMS\n\n- Disk nearly full: 1\.0 GB free \(2%\)\n  On the disk holding <data>\./);
  assert.match(mail.text, /STILL NOT FIXED\n\n- FedEx checks are failing/);
  assert.match(mail.text, /Sent by the shipment notification app on vm1/);
  assert.match(mail.html, /&lt;data&gt;/, "escaped in the HTML part");

  const fixed = alertEmail(decideAlert([], state, { now: NOW }), { host: "vm1", now: NOW });
  assert.equal(fixed.subject, "[Shipment notifications] Fixed: FedEx checks are failing");
  assert.match(fixed.text, /Everything the app checks is working again/);
});

test("the alert state file survives a missing or damaged file", t => {
  const dir = mkdtempSync(join(tmpdir(), "alert-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "sub", "alert-state.json");
  assert.deepEqual(readState(file), { problems: {} });
  writeState(file, { problems: { disk: { kind: "infra" } } });
  assert.deepEqual(readState(file).problems, { disk: { kind: "infra" } });
  writeFileSync(file, "{ half a fi");
  assert.deepEqual(readState(file), { problems: {} });
});

test("describeAgo", () => {
  assert.equal(describeAgo(MIN), "1 minute ago");
  assert.equal(describeAgo(90 * MIN), "90 minutes ago");
  assert.equal(describeAgo(30 * HOUR), "30 hours ago");
  assert.equal(describeAgo(72 * HOUR), "3 days ago");
});

test("npm run monitor: an unreachable database is reported, and only logged without ALERT_EMAIL_TO", t => {
  const dir = mkdtempSync(join(tmpdir(), "monitor-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = join(dir, "state.json");
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !/^(TRACK_|NOTIFY_|FEDEX_|DATABASE_|IMPORT_|EMAIL_|SENDGRID_|ADMIN_|WORKER_|ALERT_|BACKUP_)/.test(k)));
  const cli = (extra) => spawnSync(process.execPath, ["src/monitor/cli.js"], {
    // Port 1: nothing listens there, so the connection is refused at once.
    env: { ...env, DATABASE_URL: "postgres://app:secret@127.0.0.1:1/shipments", ALERT_STATE_FILE: stateFile, ...extra },
    encoding: "utf8",
  });

  const r = cli({});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PROBLEM database: The database can't be reached\. 127\.0\.0\.1:1\/shipments:/);
  assert.doesNotMatch(r.stdout + r.stderr, /secret/, "the password is never printed");
  assert.match(r.stdout, /No alert email sent: ALERT_EMAIL_TO is empty/);
  assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).problems.database.kind, "infra");

  // With recipients but no SendGrid key: it says so, and tries again next time.
  rmSync(stateFile);
  const r2 = cli({ ALERT_EMAIL_TO: "brandon@example.com" });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /Couldn't send the alert email: Missing setting SENDGRID_API_KEY/);
  assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).problems.database.lastSentAt, null);
});
