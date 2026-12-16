-- Background work (Dec 16, 2026): the worker, the stop alert and the nightly backup.

-- One row per run of a background job: import, track, send (the worker) and backup.
-- The stop alert reads it: a job that stopped running, or keeps failing, is reported.
-- Rows older than 30 days are deleted by the worker.
CREATE TABLE job_runs (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job         text NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,          -- null while it runs
  ok          boolean,              -- null while it runs
  summary     text,                 -- one line, e.g. "checked 40: 3 changed, 37 unchanged, 0 errors"
  error       text                  -- why it failed
);
CREATE INDEX job_runs_job_started ON job_runs (job, started_at DESC);

-- A Pace file that can't be imported is now recorded too, with its error and no checksum, so the
-- dashboard and the stop alert can report it (the file itself goes to the failed/ folder).
-- Its content isn't marked as imported: a corrected copy of the same file can still come in.
ALTER TABLE import_files ALTER COLUMN sha256 DROP NOT NULL;
