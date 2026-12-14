// One tracking run: check every package that is due, record what changed.
import * as repo from "../db/repo.js";
import { MAX_PER_REQUEST } from "./fedexClient.js";

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ track: (numbers: string[]) => Promise<object[]> }} client from createFedexClient
 * @param {{ limit?: number, minIntervalMinutes?: number, maxAgeDays?: number,
 *           onChange?: (change: object) => void,
 *           onPackagesStopped?: (shipmentId: number) => void }} [options]
 *   limit: most packages to check in one run
 *   minIntervalMinutes: skip packages checked more recently than this (0 = no gap)
 *   maxAgeDays: stop tracking packages not delivered after this many days
 *   onChange: called for each status change inside the same database transaction that records
 *     it (the notification planner), so a change is never saved without what follows from it
 *   onPackagesStopped: called for each shipment whose packages were stopped for age, in the
 *     same transaction (the planner: the numbers left may all be delivered now)
 * @returns {Promise<{ checked: number, unchanged: number, changes: object[], errors: object[],
 *                     stopped: number, skipped: number, aborted: string|null }>}
 *   changes: one entry per package whose status changed
 *   skipped: packages stopped while FedEx was being asked (e.g. a new export voided the label)
 */
export async function runTrackingCheck(db, client, {
  limit = 500, minIntervalMinutes = 60, maxAgeDays = 30, onChange = null, onPackagesStopped = null,
} = {}) {
  const summary = { checked: 0, unchanged: 0, changes: [], errors: [], stopped: 0, skipped: 0, aborted: null };
  stopStalePackages(db, maxAgeDays, onPackagesStopped, summary);

  const checkedBefore = minIntervalMinutes > 0
    ? new Date(Date.now() - minIntervalMinutes * 60_000).toISOString()
    : null; // 0 = no minimum gap
  const due = repo.packagesToCheck(db, limit, checkedBefore);

  for (let i = 0; i < due.length; i += MAX_PER_REQUEST) {
    const batch = due.slice(i, i + MAX_PER_REQUEST);
    let results;
    try {
      results = await client.track(batch.map(p => p.tracking_number));
    } catch (err) {
      // FedEx unreachable or login refused: note it on this batch and stop the run;
      // the next run picks these packages up again.
      for (const p of batch) repo.recordTrackingError(db, p.id, err.message);
      summary.aborted = err.message;
      break;
    }

    batch.forEach((pkg, j) => {
      const r = results[j];
      summary.checked++;
      if (r.error) {
        repo.recordTrackingError(db, pkg.id, r.error);
        summary.errors.push({ packageId: pkg.id, trackingNumber: pkg.tracking_number, error: r.error });
        return;
      }
      let change;
      try {
        // IMMEDIATE: take the write lock before reading, so an import writing at the same time
        // makes this wait (busy_timeout) instead of failing.
        change = db.transaction(() => {
          // Read again: the package may have been stopped while FedEx was being asked.
          const current = repo.getPackage(db, pkg.id);
          if (!current?.active) return null;
          const c = {
            packageId: pkg.id,
            shipmentId: pkg.shipment_id,
            trackingNumber: pkg.tracking_number,
            customerCode: pkg.customer_code,
            from: current.status_code,
            to: r.status.code,
            status: r.status,
          };
          if (!repo.recordTrackingStatus(db, pkg.id, r.status)) return false;
          if (onChange) onChange(c);
          return c;
        }).immediate();
      } catch (err) {
        // Rolled back: the change is seen again (and retried) on a later run. One bad
        // shipment doesn't hold up the others.
        const error = `could not record status ${r.status.code}: ${err.message}`;
        repo.recordTrackingError(db, pkg.id, error);
        summary.errors.push({ packageId: pkg.id, trackingNumber: pkg.tracking_number, error });
        return;
      }
      if (change === null) summary.skipped++;
      else if (!change) summary.unchanged++;
      else summary.changes.push(change);
    });
  }
  return summary;
}

/**
 * Stop tracking packages not delivered after maxAgeDays, one shipment at a time, each in one
 * transaction with onPackagesStopped. If that fails for a shipment, its packages stay tracked
 * (error saved on them) and are tried again next run.
 */
function stopStalePackages(db, maxAgeDays, onPackagesStopped, summary) {
  for (const [shipmentId, pkgs] of Map.groupBy(repo.stalePackages(db, maxAgeDays), p => p.shipment_id)) {
    try {
      summary.stopped += db.transaction(() => {
        const n = repo.stopTracking(db, pkgs.map(p => p.id));
        if (n && onPackagesStopped) onPackagesStopped(shipmentId);
        return n;
      }).immediate();
    } catch (err) {
      for (const p of pkgs) {
        const error = `could not stop tracking: ${err.message}`;
        repo.recordTrackingError(db, p.id, error);
        summary.errors.push({ packageId: p.id, trackingNumber: p.tracking_number, error });
      }
    }
  }
}
