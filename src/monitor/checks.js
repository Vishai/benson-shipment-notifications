// What the stop alert checks (npm run monitor, every 15 minutes on the server). Each problem has
// a key (so the same problem isn't emailed every time), a kind ("app" problems go to
// ALERT_EMAIL_TO; "infra" ones, about the server, also to ALERT_INFRA_EMAIL_TO), a title and a
// detail line saying what to look at.
import { statfsSync } from "node:fs";

const MINUTE = 60_000, HOUR = 3_600_000;
const STUCK_MINUTES = 60;          // a single job run taking longer than this is stuck
const DISK_MIN_FREE_PERCENT = 10;  // less free space than this on the data or backup disk

/** Keys the admin dashboard shows too (the others it already reports in its own words). */
export const DASHBOARD_PROBLEM_KEYS = new Set(["worker", "import-failing", "track-failing", "send-failing", "backup", "disk"]);

/**
 * @param {object} settings
 *   workerEveryMinutes, trackMinIntervalMinutes, emailMode ("live"|"off"),
 *   noImportHours (0 = off), backupHours (0 = off)
 * @param {{ now?: number, diskPaths?: string[], statfs?: Function }} [options]
 * @returns {Promise<Array<{ key: string, kind: "app"|"infra", title: string, detail: string }>>}
 */
export async function findProblems(db, settings, { now = Date.now(), diskPaths = [], statfs = statfsSync } = {}) {
  const problems = [];
  const add = (key, kind, title, detail) => problems.push({ key, kind, title, detail });
  const runs = await jobRunStats(db);
  const ago = t => describeAgo(now - Date.parse(t));
  const every = settings.workerEveryMinutes ?? 5;

  // ---- the worker is running ----
  const workerRuns = ["import", "track", "send"].map(j => runs[j]).filter(Boolean);
  const lastStart = maxTime(workerRuns.map(r => r.lastStarted));
  const stuck = workerRuns.find(r => r.latest.finished_at == null && now - Date.parse(r.latest.started_at) > STUCK_MINUTES * MINUTE);
  if (!lastStart) {
    add("worker", "app", "The worker has never run",
      "Nothing imports Pace files, checks FedEx or sends emails. Start it: sudo systemctl start shipments-worker");
  } else if (stuck) {
    add("worker", "app", `The worker seems stuck: a ${stuck.job} run started ${ago(stuck.latest.started_at)} and hasn't finished`,
      "Look at its log: journalctl -u shipments-worker -n 100. Restart it: sudo systemctl restart shipments-worker");
  } else if (now - Date.parse(lastStart) > Math.max(15, 3 * every) * MINUTE) {
    add("worker", "app", `The worker has stopped: its last run started ${ago(lastStart)}`,
      "Nothing imports Pace files, checks FedEx or sends emails. Check: sudo systemctl status shipments-worker");
  }

  // ---- each job keeps working ----
  // A job is failing when its latest run failed and it hasn't worked for a while (one failed
  // run, e.g. FedEx down for a few minutes, isn't worth an email).
  const failing = (job, windowMinutes) => {
    const r = runs[job];
    if (!r || r.latest.ok !== false) return null;
    const since = r.lastOk ?? r.firstStarted;
    return now - Date.parse(since) > windowMinutes * MINUTE ? r : null;
  };
  const shortWindow = Math.max(30, 3 * every);
  let r;
  if ((r = failing("import", shortWindow))) {
    add("import-failing", "app", "Importing Pace files is failing",
      `${sinceText(r, ago)}. Last error: ${r.latest.error ?? "unknown"}`);
  }
  if ((r = failing("track", Math.max(120, 3 * (settings.trackMinIntervalMinutes ?? 60))))) {
    add("track-failing", "app", "FedEx checks are failing",
      `${sinceText(r, ago)}. Last error: ${r.latest.error ?? "unknown"}`);
  }
  if (settings.emailMode === "live" && (r = failing("send", shortWindow))) {
    add("send-failing", "app", "Sending emails is failing",
      `${sinceText(r, ago)}. Customers aren't getting updates. Last error: ${r.latest.error ?? "unknown"}`);
  }

  // ---- Pace files keep coming in, and import cleanly ----
  const [lastGoodImport, failedFiles, failedEmails] = await Promise.all([
    db.value("SELECT max(imported_at) FROM import_files WHERE error IS NULL"),
    db.all(
      `SELECT file_name, error, imported_at FROM import_files
        WHERE error IS NOT NULL AND imported_at >= $1 ORDER BY id DESC LIMIT 6`,
      [new Date(now - 24 * HOUR).toISOString()]),
    db.value(
      "SELECT count(*) FROM notifications WHERE status = 'failed' AND last_attempt_at >= $1",
      [new Date(now - 24 * HOUR).toISOString()]),
  ]);
  if (settings.noImportHours > 0 && lastStart) {
    const importStart = runs.import?.firstStarted;
    if (lastGoodImport && now - Date.parse(lastGoodImport) > settings.noImportHours * HOUR) {
      add("no-new-files", "app", `No new Pace file for ${ago(lastGoodImport).replace(" ago", "")}`,
        "Check that Pace is still sending its shipment exports to the server.");
    } else if (!lastGoodImport && importStart && now - Date.parse(importStart) > settings.noImportHours * HOUR) {
      add("no-new-files", "app", "No Pace file has arrived yet",
        `The worker has been waiting for files since ${ago(importStart)}. Check that Pace sends its shipment exports to the server.`);
    }
  }
  if (failedFiles.length) {
    const names = failedFiles.slice(0, 5).map(f => `${f.file_name} (${f.error})`).join("; ");
    add("import-files-failed", "app", `${failedFiles.length > 5 ? "More than 5" : failedFiles.length} Pace file(s) couldn't be imported in the last 24 hours`,
      `They are in the failed folder; their shipments weren't updated. ${names}`);
  }

  // ---- emails ----
  if (failedEmails > 0) {
    add("emails-failed", "app", `${failedEmails} email(s) failed in the last 24 hours`,
      "See Activity in the admin console, filtered on Failed, to see why and resend them.");
  }

  // ---- backups (server) ----
  if (settings.backupHours > 0) {
    const b = runs.backup;
    if (!b?.lastOk) {
      add("backup", "infra", "No database backup has worked yet",
        b ? `Last attempt ${ago(b.latest.started_at)}: ${b.latest.error ?? "unknown error"}`
          : "Check the backup timer: systemctl status shipments-backup.timer");
    } else if (now - Date.parse(b.lastOk) > settings.backupHours * HOUR) {
      add("backup", "infra", `The last good database backup was ${ago(b.lastOk)}`,
        b.latest.ok === false ? `Last attempt failed: ${b.latest.error ?? "unknown error"}`
          : "Check the backup timer: systemctl status shipments-backup.timer");
    }
  }

  // ---- disk space (server) ----
  const seen = new Set();
  for (const path of diskPaths) {
    let s;
    try { s = statfs(path); } catch { continue; } // folder not there (yet): nothing to measure
    const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
    const id = `${s.blocks}:${s.bsize}:${s.type}`;
    if (!total || seen.has(id)) continue;
    seen.add(id);
    const percent = (free / total) * 100;
    if (percent < DISK_MIN_FREE_PERCENT) {
      add("disk", "infra", `Disk nearly full: ${formatBytes(free)} free (${percent.toFixed(0)}%)`,
        `On the disk holding ${path}. When it fills up, imports, backups and the database stop.`);
    }
  }
  return problems;
}

/** Per job: the latest run, the last good run, and the first and last start. */
async function jobRunStats(db) {
  const rows = await db.all(
    `SELECT job,
            max(finished_at) FILTER (WHERE ok) AS "lastOk",
            min(started_at) AS "firstStarted",
            max(started_at) AS "lastStarted"
       FROM job_runs GROUP BY job`);
  const latest = await db.all(
    `SELECT DISTINCT ON (job) job, started_at, finished_at, ok, error
       FROM job_runs ORDER BY job, started_at DESC, id DESC`);
  const out = {};
  for (const r of rows) out[r.job] = { ...r };
  for (const l of latest) out[l.job].latest = l;
  return out;
}

function sinceText(r, ago) {
  return r.lastOk ? `It last worked ${ago(r.lastOk)}` : `It hasn't worked since the worker started ${ago(r.firstStarted)}`;
}

const maxTime = times => times.filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;

/** "12 minutes ago", "5 hours ago", "3 days ago". */
export function describeAgo(ms) {
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function formatBytes(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  return `${Math.round(n / 1e6)} MB`;
}
