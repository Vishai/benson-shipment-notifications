// Send the queued shipment emails.
//   npm run send                    one run (EMAIL_MODE=live); with EMAIL_MODE=off, only says how many are waiting
//   npm run send -- --dry-run       show what would be sent and to whom; sends nothing, changes nothing
//   npm run send -- --sandbox       send through SendGrid's sandbox: checks the API key and settings,
//                                   delivers nothing, changes nothing (use with --limit 1)
//   npm run send -- --every 5       keep running, one run every 5 minutes (EMAIL_MODE=live)
//   --limit <n>                     at most n emails this run
// On the server the worker (npm run worker) sends every few minutes.
import { parseArgs } from "node:util";
import { config, requireSetting } from "../config.js";
import { openDb } from "../db/index.js";
import * as repo from "../db/repo.js";
import { createSendGridClient } from "./sendgrid.js";
import { sendJob } from "../jobs.js";

let args;
try {
  args = parseArgs({
    options: {
      "dry-run": { type: "boolean" }, sandbox: { type: "boolean" },
      every: { type: "string" }, limit: { type: "string" },
    },
  }).values;
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const everyMinutes = args.every != null ? Number(args.every) : 0;
const limit = args.limit != null ? Number(args.limit) : config.email.maxPerRun;
if (args.every != null && !(everyMinutes > 0)) fail("--every needs a number of minutes, e.g. --every 5");
if (!(Number.isInteger(limit) && limit > 0)) fail("--limit needs a whole number above 0");
if (args["dry-run"] && args.sandbox) fail("Use either --dry-run or --sandbox, not both");

const mode = args["dry-run"] ? "dry-run" : args.sandbox ? "sandbox" : config.email.mode === "live" ? "live" : "off";
if (everyMinutes && mode !== "live") fail("--every is only for sending (EMAIL_MODE=live)");

const db = await openDb(config.databaseUrl);

if (mode === "off") {
  const waiting = await repo.countNotifications(db, "email", "pending");
  console.log(`Email sending is off (EMAIL_MODE=off). ${waiting} email(s) waiting. `
    + "Run with --dry-run to see them; set EMAIL_MODE=live to send.");
  await db.close();
  process.exit(0);
}

let mailer = null, from = null;
try {
  if (mode !== "dry-run") {
    mailer = createSendGridClient({
      apiKey: requireSetting(config.email.sendgridApiKey, "SENDGRID_API_KEY"),
      sandbox: mode === "sandbox",
    });
    from = { email: requireSetting(config.email.from, "EMAIL_FROM"), name: config.email.fromName };
  }
} catch (err) {
  await db.close();
  fail(err.message);
}

async function once() {
  const started = new Date();
  const r = await sendJob(db, mailer, config, { mode, from, limit });
  console.log(`[${started.toISOString()}] ${r.summary}`);
  for (const line of r.lines) console.log(line);
  return r;
}

if (everyMinutes) {
  console.log(`Sending every ${everyMinutes} minutes. Ctrl+C to stop.`);
  const loop = async () => {
    try { await once(); } catch (err) { console.error("Run failed:", err.message); }
    setTimeout(loop, everyMinutes * 60_000);
  };
  loop();
} else {
  try {
    const r = await once();
    process.exitCode = r.ok ? 0 : 1;
  } finally {
    await db.close();
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
