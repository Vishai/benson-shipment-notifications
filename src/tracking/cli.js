// Check FedEx for every package that is due, and queue the notifications the changes call for.
//   npm run track                 one run
//   npm run track -- --every 60   keep running, one run every 60 minutes
// On the server the worker (npm run worker) does this every few minutes.
import { config, requireSetting } from "../config.js";
import { openDb } from "../db/index.js";
import { createFedexClient } from "./fedexClient.js";
import { trackJob } from "../jobs.js";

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
  const r = await trackJob(db, client, config);
  console.log(`[${started.toISOString()}] ${r.summary}`);
  for (const line of r.lines) console.log(line);
  return r;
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
    const r = await once();
    process.exitCode = r.ok ? 0 : 1;
  } finally {
    await db.close();
  }
}
