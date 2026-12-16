// The three regular jobs: import the Pace files, check FedEx, send the emails.
// Used by the command-line scripts (npm run import / track / send: one run) and by the worker
// (npm run worker: all three every few minutes), so both behave the same way.
//
// Each returns { ok, summary, lines, quiet }:
//   ok       false when the run itself failed (FedEx or SendGrid unreachable, key refused, …)
//   summary  one line for the log and the job_runs table
//   lines    details for the log (one per file, change or email)
//   quiet    nothing happened (the worker doesn't log quiet runs)
import { mkdirSync } from "node:fs";
import { importFile, importFolder } from "./import/importer.js";
import { runTrackingCheck } from "./tracking/checker.js";
import { describeSendResult, runEmailSender } from "./email/sender.js";
import { describePlanned, planCompletedDelivery, planNotifications } from "./notifications/planner.js";

/**
 * Import the Pace export files in config.importDir (or one file, left where it is).
 * Files that can't be imported go to failed/ and are counted; that alone doesn't fail the run.
 */
export async function importJob(db, config, { file = null } = {}) {
  const options = {
    // A voided label's number is stopped; if the shipment's other numbers are delivered, it is now.
    onPackagesStopped: (tx, shipmentId) => planCompletedDelivery(tx, shipmentId, config.notifications),
  };
  let results;
  if (file) {
    results = [await importFile(db, file, options)];
  } else {
    mkdirSync(config.importDir, { recursive: true });
    results = await importFolder(db, config.importDir, { ...options, settleSeconds: config.importSettleSeconds });
  }

  const lines = [];
  const count = { imported: 0, failed: 0, waiting: 0, duplicate: 0, shipments: 0, queued: 0 };
  for (const r of results) {
    if (r.error) { count.failed++; lines.push(`FAILED   ${r.fileName}: ${r.error}`); continue; }
    if (r.waiting) {
      count.waiting++;
      lines.push(`waiting  ${r.fileName} (changed in the last ${config.importSettleSeconds} s, may still be being written)`);
      continue;
    }
    if (r.duplicate) { count.duplicate++; lines.push(`skipped  ${r.fileName} (already imported)`); continue; }
    count.imported++;
    count.shipments += r.shipments;
    count.queued += r.planned.filter(p => p.status === "pending").length;
    lines.push(`imported ${r.fileName}: ${r.shipments} shipments, ${r.packages} tracking numbers`
      + (r.deleted ? `, ${r.deleted} deleted` : "")
      + (r.notFedEx ? `, ${r.notFedEx} not FedEx` : "")
      + (r.noTracking ? `, ${r.noTracking} without tracking number yet` : "")
      + (r.stoppedPackages ? `, ${r.stoppedPackages} old tracking numbers no longer tracked` : "")
      + (r.outdated ? `, ${r.outdated} older than what we have (ignored)` : ""));
    for (const w of r.warnings) lines.push(`  warning: ${w}`);
    for (const p of r.planned) lines.push(`  notification ${describePlanned(p)}`);
  }

  const parts = [];
  if (count.imported) parts.push(`${count.imported} file(s) imported (${count.shipments} shipments)`);
  if (count.failed) parts.push(`${count.failed} failed`);
  if (count.duplicate) parts.push(`${count.duplicate} already imported`);
  if (count.waiting) parts.push(`${count.waiting} still being written`);
  if (count.queued) parts.push(`${count.queued} notification(s) queued`);
  return {
    ok: true,
    summary: parts.length ? parts.join(", ") : "no new files",
    lines,
    quiet: count.imported + count.failed + count.duplicate === 0,
    failed: count.failed,
    results,
  };
}

/** Check FedEx for every package that is due, and queue the notifications the changes call for. */
export async function trackJob(db, client, config) {
  const planned = [];
  const s = await runTrackingCheck(db, client, {
    limit: config.tracking.maxPerRun,
    minIntervalMinutes: config.tracking.minIntervalMinutes,
    maxAgeDays: config.tracking.maxAgeDays,
    // Planned in the same transaction (tx) as the status change it comes from.
    onChange: async (tx, change) => { planned.push(...await planNotifications(tx, [change], config.notifications)); },
    // A shipment whose last undelivered number was stopped may be delivered now.
    onPackagesStopped: async (tx, shipmentId) => {
      planned.push(...await planCompletedDelivery(tx, shipmentId, config.notifications));
    },
  });

  const lines = [];
  for (const c of s.changes) {
    lines.push(`  ${c.trackingNumber}: ${c.from ?? "new"} -> ${c.to} ${c.status.description ?? ""}`
      + (c.status.location ? ` (${c.status.location})` : ""));
  }
  for (const e of s.errors) lines.push(`  ${e.trackingNumber}: ${e.error}`);
  if (s.aborted) lines.push(`  run stopped early: ${s.aborted}`);
  const queued = planned.filter(p => p.status === "pending").length;
  if (planned.length) lines.push(`  notifications: ${queued} queued, ${planned.length - queued} skipped`);
  for (const p of planned) lines.push(`    ${describePlanned(p)}`);

  return {
    ok: !s.aborted,
    error: s.aborted ?? null,
    summary: `checked ${s.checked}: ${s.changes.length} changed, ${s.unchanged} unchanged, ${s.errors.length} errors`
      + (s.skipped ? `, ${s.skipped} no longer tracked` : "")
      + (s.stopped ? `, ${s.stopped} stopped (not delivered after ${config.tracking.maxAgeDays} days)` : "")
      + (queued ? `, ${queued} notification(s) queued` : ""),
    lines,
    quiet: s.checked === 0 && s.stopped === 0 && !s.aborted,
    stats: s,
  };
}

/**
 * Send the queued emails.
 * @param {{ mode: "live"|"dry-run"|"sandbox", from: object|null, limit?: number }} options
 */
export async function sendJob(db, mailer, config, { mode = "live", from, limit = config.email.maxPerRun }) {
  const s = await runEmailSender(db, mailer, {
    mode, from, limit,
    replyTo: config.email.replyTo,
    redirectTo: config.email.redirectTo,
    emailEvents: config.notifications.emailEvents,
    maxAttempts: config.email.maxAttempts,
    maxQueuedHours: config.email.maxQueuedHours,
    logoUrl: config.email.logoUrl,
    accountTeamEmail: config.email.accountTeamEmail,
  });
  const label = { live: "", "dry-run": " (dry run: nothing sent or changed)", sandbox: " (SendGrid sandbox: nothing delivered or changed)" }[mode];
  const lines = s.results.map(r => `  ${describeSendResult(r)}`);
  if (s.aborted) lines.push(`  run stopped early: ${s.aborted}`);
  return {
    ok: !s.aborted,
    error: s.aborted ?? null,
    summary: `emails${label}: ${s.considered} considered, ${s.sent} sent, `
      + `${s.skipped} skipped, ${s.failed} failed, ${s.retrying} to retry`
      + (config.email.redirectTo ? ` (all redirected to ${config.email.redirectTo})` : ""),
    lines,
    quiet: s.considered === 0 && !s.aborted,
    stats: s,
  };
}
