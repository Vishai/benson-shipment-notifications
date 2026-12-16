// Imports Pace export files into the database.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { isFedex, parsePaceXml } from "./parsePaceXml.js";
import * as repo from "../db/repo.js";

/**
 * Import one export file's contents. The whole file is saved in one transaction:
 * either every shipment in it is saved, or none is.
 * @param {{ onPackagesStopped?: (tx: object, shipmentId: number) => Promise<object[]|void> }} [options]
 *   onPackagesStopped: called, inside the same transaction (use its `tx`), for each shipment that
 *   had tracking numbers stopped (the notification planner: if the numbers left are all
 *   delivered, the shipment's "delivered" message is due now). What it returns goes into
 *   result.planned.
 * @returns {Promise<{ fileName: string, duplicate: boolean, shipments: number, packages: number,
 *             stoppedPackages: number, deleted: number, notFedEx: number, noTracking: number,
 *             outdated: number, warnings: string[], planned: object[] }>}
 *   stoppedPackages: tracking numbers no longer on their shipment, no longer tracked
 */
export async function importXml(db, xml, fileName, { onPackagesStopped = null } = {}) {
  const sha256 = createHash("sha256").update(xml).digest("hex");
  const result = {
    fileName, duplicate: false, shipments: 0, packages: 0, stoppedPackages: 0,
    deleted: 0, notFedEx: 0, noTracking: 0, outdated: 0, warnings: [], planned: [],
  };
  if (await repo.isFileImported(db, sha256)) return { ...result, duplicate: true };

  const { shipments } = parsePaceXml(xml);
  const warn = (s, message) => result.warnings.push(`Shipment ${s.pace_shipment_id}: ${message}`);

  // One transaction holding the write lock: a tracking run writing at the same time waits.
  const duplicate = await db.tx(async tx => {
    if (await repo.isFileImported(tx, sha256)) return true; // imported by another process meanwhile
    const fileId = await repo.recordImportFile(tx, { fileName, sha256, shipmentsCount: shipments.length });
    for (const s of shipments) {
      const existing = await repo.getShipmentByPaceId(tx, s.pace_shipment_id);
      // Files can arrive out of order: never let an older version overwrite a newer one.
      // A record without lastModified can't be shown to be newer, so it doesn't replace one that has it.
      if (existing?.pace_last_modified) {
        if (!s.pace_last_modified) {
          result.outdated++;
          warn(s, `no lastModified in this file; kept the version from ${existing.pace_last_modified}`);
          continue;
        }
        if (s.pace_last_modified < existing.pace_last_modified) { result.outdated++; continue; }
      }

      const { tracking_numbers, is_fedex: _, job_found, ship_via_found, ...fields } = s;
      // A Job or ShipVia missing from this file means "not sent", not "now empty": keep what we have.
      if (!job_found) {
        if (existing && existing.job === fields.job) {
          fields.customer_code = existing.customer_code;
          fields.dsf_order_id = existing.dsf_order_id;
        } else {
          warn(s, `job ${fields.job} not in file, so no customer code (default account)`);
        }
      }
      if (!ship_via_found && existing && existing.ship_via_id === fields.ship_via_id) {
        fields.ship_via_description = existing.ship_via_description;
      }
      const fedex = isFedex(fields.ship_via_description, tracking_numbers);
      if (!fields.ship_via_description) {
        warn(s, `carrier unknown (shipVia ${fields.ship_via_id ?? "empty"} `
          + `${ship_via_found ? "has no description" : "not in file"}), `
          + (fedex ? "assuming FedEx" : "tracking number looks like UPS, not tracked"));
      }

      const shipmentId = await repo.upsertShipment(tx, { ...fields, import_file_id: fileId });
      result.shipments++;

      if (s.deleted) result.deleted++;
      // The export is the truth for which numbers to track: numbers no longer on the shipment
      // (voided label, carrier changed to non-FedEx, number removed) stop being tracked.
      const track = fedex ? tracking_numbers : [];
      const { packageIds, stopped } = await repo.syncPackages(tx, shipmentId, track);
      result.packages += packageIds.length;
      result.stoppedPackages += stopped;
      if (stopped && onPackagesStopped) result.planned.push(...((await onPackagesStopped(tx, shipmentId)) ?? []));
      if (!fedex) result.notFedEx++;
      else if (tracking_numbers.length === 0) result.noTracking++;
    }
    return false;
  });
  if (duplicate) return { ...result, warnings: [], planned: [], duplicate: true };
  return result;
}

/** Import one file from disk. Options as for importXml. */
export async function importFile(db, path, options = {}) {
  return importXml(db, readFileSync(path), basename(path), options);
}

/**
 * Import every .xml file in a folder, oldest first, then move each one to
 * processed/ or, if it could not be imported, failed/ inside that folder.
 * A file changed less than settleSeconds ago may still be being written: it is left for the
 * next run (result `waiting: true`).
 * @param {{ settleSeconds?: number, now?: number, onPackagesStopped?: Function }} [options]
 * @returns {Promise<Array<object>>} one result per file; failed files have an `error`
 */
export async function importFolder(db, dir, { settleSeconds = 30, now = Date.now(), ...options } = {}) {
  const files = readdirSync(dir)
    .filter(f => f.toLowerCase().endsWith(".xml"))
    .map(f => ({ f, path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => a.mtime - b.mtime || a.f.localeCompare(b.f));

  const results = [];
  for (const { f, path, mtime } of files) {
    if (now - mtime < settleSeconds * 1000) { results.push({ fileName: f, waiting: true }); continue; }
    let result;
    try {
      result = await importFile(db, path, options);
      moveTo(path, join(dir, "processed"));
    } catch (err) {
      result = { fileName: f, error: err.message };
      moveTo(path, join(dir, "failed"));
      // Recorded for the dashboard and the stop alert. If the database itself is the problem,
      // this fails too: the file is still in failed/, and the run's error says why.
      await repo.recordImportFailure(db, { fileName: f, error: err.message }).catch(() => {});
    }
    results.push(result);
  }
  return results;
}

function moveTo(path, folder) {
  mkdirSync(folder, { recursive: true });
  let target = join(folder, basename(path));
  if (existsSync(target)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    target = join(folder, `${stamp}_${basename(path)}`);
  }
  renameSync(path, target);
}
