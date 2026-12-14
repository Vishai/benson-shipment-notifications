// Import Pace export files.
//   npm run import                 every .xml in the inbox folder (IMPORT_DIR, default data/inbox),
//                                  moving each to processed/ or failed/; files changed in the
//                                  last IMPORT_SETTLE_SECONDS are left for the next run
//   npm run import -- <file.xml>   one file, left where it is
import { statSync, mkdirSync } from "node:fs";
import { config } from "../config.js";
import { openDb } from "../db/index.js";
import { importFile, importFolder } from "./importer.js";
import { describePlanned, planCompletedDelivery } from "../notifications/planner.js";

const target = process.argv[2] || config.importDir;
if (!process.argv[2]) mkdirSync(target, { recursive: true });

const db = openDb(config.databaseFile);
const options = {
  // A voided label's number is stopped; if the shipment's other numbers are delivered, it is now.
  onPackagesStopped: shipmentId => planCompletedDelivery(db, shipmentId, config.notifications),
};
const results = statSync(target).isDirectory()
  ? importFolder(db, target, { ...options, settleSeconds: config.importSettleSeconds })
  : [importFile(db, target, options)];
db.close();

if (results.length === 0) console.log(`No .xml files in ${target}`);
let failed = 0;
for (const r of results) {
  if (r.error) { failed++; console.log(`FAILED   ${r.fileName}: ${r.error}`); continue; }
  if (r.waiting) {
    console.log(`waiting  ${r.fileName} (changed in the last ${config.importSettleSeconds} s, may still be being written)`);
    continue;
  }
  if (r.duplicate) { console.log(`skipped  ${r.fileName} (already imported)`); continue; }
  console.log(`imported ${r.fileName}: ${r.shipments} shipments, ${r.packages} tracking numbers`
    + (r.deleted ? `, ${r.deleted} deleted` : "")
    + (r.notFedEx ? `, ${r.notFedEx} not FedEx` : "")
    + (r.noTracking ? `, ${r.noTracking} without tracking number yet` : "")
    + (r.stoppedPackages ? `, ${r.stoppedPackages} old tracking numbers no longer tracked` : "")
    + (r.outdated ? `, ${r.outdated} older than what we have (ignored)` : ""));
  for (const w of r.warnings) console.log(`  warning: ${w}`);
  for (const p of r.planned) console.log(`  notification ${describePlanned(p)}`);
}
process.exitCode = failed ? 1 : 0;
