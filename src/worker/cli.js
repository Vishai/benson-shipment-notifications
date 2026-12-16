// The worker: import the Pace files, check FedEx and send the emails, every WORKER_EVERY_MINUTES.
//   npm run worker      runs until stopped (Ctrl+C, or systemctl stop on the server)
// On the server it runs as a systemd service (deploy/shipments-worker.service), which restarts
// it if it stops. Emails are sent only with EMAIL_MODE=live; otherwise they stay queued.
// Settings are read once at start: restart the worker after changing .env.
import { config, requireSetting } from "../config.js";
import { describeDatabase, openDb } from "../db/index.js";
import { createFedexClient } from "../tracking/fedexClient.js";
import { createSendGridClient } from "../email/sendgrid.js";
import { importJob, sendJob, trackJob } from "../jobs.js";
import { startWorker } from "./worker.js";

const log = message => console.log(`[${new Date().toISOString()}] ${message}`);

let fedex, mailer = null, from = null;
try {
  fedex = createFedexClient({
    baseUrl: config.fedex.baseUrl,
    apiKey: requireSetting(config.fedex.apiKey, "FEDEX_API_KEY"),
    secretKey: requireSetting(config.fedex.secretKey, "FEDEX_SECRET_KEY"),
  });
  if (config.email.mode === "live") {
    mailer = createSendGridClient({ apiKey: requireSetting(config.email.sendgridApiKey, "SENDGRID_API_KEY") });
    from = { email: requireSetting(config.email.from, "EMAIL_FROM"), name: config.email.fromName };
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

let db;
try {
  db = await openDb(config.databaseUrl);
} catch (err) {
  console.error(`Can't open the database (${describeDatabase(config.databaseUrl)}): ${err.message}`);
  process.exit(1);
}

const jobs = [
  { name: "import", run: () => importJob(db, config) },
  { name: "track", run: () => trackJob(db, fedex, config) },
];
if (mailer) jobs.push({ name: "send", run: () => sendJob(db, mailer, config, { mode: "live", from }) });

log(`Worker started: every ${config.worker.everyMinutes} min. Database ${describeDatabase(config.databaseUrl)}, `
  + `Pace files from ${config.importDir}, FedEx ${config.fedex.baseUrl}.`);
log(mailer
  ? `Emails: sending (EMAIL_MODE=live)${config.email.redirectTo ? `, all redirected to ${config.email.redirectTo} (test)` : ""}.`
  : "Emails: not sending (EMAIL_MODE=off); they stay queued.");

const worker = await startWorker(db, jobs, { everyMinutes: config.worker.everyMinutes, log });

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log("Stopping after the current job…");
    worker.stop();
  });
}

await worker.done;
await db.close().catch(() => {});
log("Worker stopped.");
process.exit(worker.lockLost ? 1 : 0);
