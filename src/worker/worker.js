// The worker: runs the regular jobs (import the Pace files, check FedEx, send the emails) one
// after another, every few minutes, and records every run in job_runs. The stop alert
// (npm run monitor) reads those records: a worker that stops, or a job that keeps failing, is
// reported.
//
// Only one worker runs per database: a second one waits until the first stops (a session lock).
import * as repo from "../db/repo.js";

const WORKER_LOCK = 4_204_203;
const KEEP_RUNS_DAYS = 30;
const DAY_MS = 24 * 3_600_000;

/**
 * Run one job and record it. The job's own failure (it throws, or returns ok: false) is recorded
 * and returned, not thrown. Throws only if the run can't be recorded (database unreachable).
 * @param {() => Promise<{ ok: boolean, summary: string, error?: string, lines?: string[], quiet?: boolean }>} fn
 */
export async function runJob(db, name, fn, { now = () => new Date() } = {}) {
  const id = await repo.startJobRun(db, name, { at: now() });
  let outcome;
  try {
    outcome = await fn();
  } catch (err) {
    outcome = { ok: false, summary: "failed", error: err.message, lines: [], quiet: false };
  }
  await repo.finishJobRun(db, id, {
    ok: outcome.ok,
    summary: outcome.summary,
    error: outcome.ok ? null : (outcome.error ?? outcome.summary),
  }, { at: now() });
  return outcome;
}

/**
 * Run each job once, in order. One job failing doesn't stop the others.
 * @param {Array<{ name: string, run: Function }>} jobs
 * @returns {Promise<Record<string, object>>} each job's outcome
 */
export async function runCycle(db, jobs, { log = console.log, now = () => new Date(), shouldStop = () => false } = {}) {
  const outcomes = {};
  for (const job of jobs) {
    if (shouldStop()) break;
    let o;
    try {
      o = await runJob(db, job.name, job.run, { now });
    } catch (err) {
      o = { ok: false, error: `couldn't record the run: ${err.message}`, lines: [] };
    }
    outcomes[job.name] = o;
    if (!o.ok) log(`${job.name}: FAILED: ${o.error ?? o.summary}`);
    else if (!o.quiet) log(`${job.name}: ${o.summary}`);
    if (!o.ok || !o.quiet) for (const line of o.lines ?? []) log(line);
  }
  return outcomes;
}

/**
 * Start the worker: a cycle now, then one every `everyMinutes` (counted from the start of the
 * previous cycle; a cycle that takes longer is followed by the next one straight away).
 * @returns {Promise<{ stop: () => Promise<void>, done: Promise<void>, lockLost: boolean }>}
 *   stop(): finish the job that is running, then stop (no new job starts)
 */
export async function startWorker(db, jobs, { everyMinutes, log = console.log, now = () => new Date() }) {
  let stopping = false, timer = null, wake = null;
  const handle = { lockLost: false, done: null, stop: null };
  const stop = () => {
    stopping = true;
    clearTimeout(timer);
    wake?.();
    return handle.done;
  };

  const lock = await holdWorkerLock(db, log, () => {
    log("Lost the database connection that keeps other workers out; stopping so the service restarts cleanly.");
    handle.lockLost = true;
    stop();
  });
  try {
    const closed = await repo.closeUnfinishedJobRuns(db, jobs.map(j => j.name), { at: now() });
    if (closed) log(`${closed} run(s) left unfinished by the previous worker marked as failed.`);
  } catch (err) {
    await lock.release();
    throw err;
  }

  let lastPrune = 0;
  handle.done = (async () => {
    try {
      while (!stopping) {
        const started = Date.now();
        await runCycle(db, jobs, { log, now, shouldStop: () => stopping });
        if (Date.now() - lastPrune > DAY_MS) {
          try {
            const removed = await repo.pruneJobRuns(db, KEEP_RUNS_DAYS, { at: now() });
            if (removed) log(`Deleted ${removed} job run record(s) older than ${KEEP_RUNS_DAYS} days.`);
            lastPrune = Date.now();
          } catch (err) {
            log(`Couldn't delete old job run records: ${err.message}`);
          }
        }
        if (stopping) break;
        const wait = Math.max(0, everyMinutes * 60_000 - (Date.now() - started));
        await new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, wait); });
      }
    } finally {
      await lock.release();
    }
  })();
  handle.stop = stop;
  return handle;
}

/**
 * Take the worker lock on a connection kept for the worker's lifetime. If another worker holds
 * it, wait. The lock is per schema, so tests running side by side don't block each other.
 */
async function holdWorkerLock(db, log, onLost) {
  const client = await db.pool.connect();
  let released = false, broken = false;
  // If this connection drops (database restart), the lock is gone with it.
  client.on("error", () => {
    broken = true;
    if (!released) onLost();
  });
  try {
    const { rows } = await client.query(
      "SELECT pg_try_advisory_lock($1, hashtext(current_schema())) AS ok", [WORKER_LOCK]);
    if (!rows[0].ok) {
      log("Another worker is already running on this database. Waiting until it stops…");
      await client.query("SELECT pg_advisory_lock($1, hashtext(current_schema()))", [WORKER_LOCK]);
      log("The other worker stopped. Starting.");
    }
  } catch (err) {
    released = true;
    client.release(err);
    throw err;
  }
  return {
    async release() {
      if (released) return;
      released = true;
      if (broken) return client.release(true); // dropped connection: discard it
      await client.query("SELECT pg_advisory_unlock($1, hashtext(current_schema()))", [WORKER_LOCK]).catch(() => {});
      client.release();
    },
  };
}
