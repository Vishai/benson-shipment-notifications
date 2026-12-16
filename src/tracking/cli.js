// Check FedEx for every package that is due, and queue the notifications the changes call for.
//   npm run track                 one run
//   npm run track -- --every 60   keep running, one run every 60 minutes
import { config, requireSetting } from "../config.js";
import { openDb } from "../db/index.js";
import { createFedexClient } from "./fedexClient.js";
import { runTrackingCheck } from "./checker.js";
import { describePlanned, planCompletedDelivery, planNotifications } from "../notifications/planner.js";

const everyIdx = process.argv.indexOf("--every");
const everyMinutes = everyIdx > -1 ? Number(process.argv[everyIdx + 1]) : 0;
if (everyIdx > -1 && !(everyMinutes > 0)) {
  console.error("--every needs a number of minutes, e.g. --every 60");
  process.exit(1);
}

const client = createFedexClient({
  baseUrl: config.fedex.baseUrl,
  apiKey: requireSetting(config.fedex.apiKey, "FEDEX_API_KEY"),
  secretKey: requireSetting(config.fedex.secretKey, "FEDEX_SECRET_KEY"),
});
const db = await openDb(config.databaseUrl);

async function once() {
  const started = new Date();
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
  console.log(`[${started.toISOString()}] checked ${s.checked}: ${s.changes.length} changed, `
    + `${s.unchanged} unchanged, ${s.errors.length} errors`
    + (s.skipped ? `, ${s.skipped} no longer tracked` : "")
    + (s.stopped ? `, ${s.stopped} stopped (not delivered after ${config.tracking.maxAgeDays} days)` : ""));
  for (const c of s.changes) {
    console.log(`  ${c.trackingNumber}: ${c.from ?? "new"} -> ${c.to} ${c.status.description ?? ""}`
      + (c.status.location ? ` (${c.status.location})` : ""));
  }
  for (const e of s.errors) console.log(`  ${e.trackingNumber}: ${e.error}`);
  if (s.aborted) console.log(`  run stopped early: ${s.aborted}`);

  const queued = planned.filter(p => p.status === "pending").length;
  if (planned.length) console.log(`  notifications: ${queued} queued, ${planned.length - queued} skipped`);
  for (const p of planned) console.log(`    ${describePlanned(p)}`);
  return s;
}

if (everyMinutes) {
  console.log(`Checking every ${everyMinutes} minutes (${config.fedex.baseUrl}). Ctrl+C to stop.`);
  const loop = async () => {
    try { await once(); } catch (err) { console.error("Run failed:", err.message); }
    setTimeout(loop, everyMinutes * 60_000);
  };
  loop();
} else {
  try {
    const s = await once();
    process.exitCode = s.aborted ? 1 : 0;
  } finally {
    await db.close();
  }
}
