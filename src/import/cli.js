// Import Pace export files.
//   npm run import                 every .xml in the inbox folder (IMPORT_DIR, default data/inbox),
//                                  moving each to processed/ or failed/; files changed in the
//                                  last IMPORT_SETTLE_SECONDS are left for the next run
//   npm run import -- <file.xml>   one file, left where it is
// On the server the worker (npm run worker) does this every few minutes.
import { statSync } from "node:fs";
import { config } from "../config.js";
import { openDb } from "../db/index.js";
import { importJob } from "../jobs.js";

const target = process.argv[2] || null;
const db = await openDb(config.databaseUrl);
let r;
try {
  const file = target && !statSync(target).isDirectory() ? target : null;
  r = await importJob(db, target && !file ? { ...config, importDir: target } : config, { file });
} finally {
  await db.close();
}

if (r.results.length === 0) console.log(`No .xml files in ${target || config.importDir}`);
for (const line of r.lines) console.log(line);
process.exitCode = r.failed ? 1 : 0;
