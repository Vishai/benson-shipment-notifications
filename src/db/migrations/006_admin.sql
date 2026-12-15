-- Admin console (Dec 15): users, login sessions, a log of admin changes, and resending.

-- People who can sign in to the admin console. One role: every user can do everything.
CREATE TABLE admin_users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash  TEXT NOT NULL,           -- scrypt$N$r$p$salt$hash (never the password itself)
  active         INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  last_login_at  TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Signed-in browsers. Only a SHA-256 of the cookie value is stored, so a copy of the database
-- can't be used to sign in. csrf_token goes into every form and must come back with each change.
CREATE TABLE admin_sessions (
  id             INTEGER PRIMARY KEY,
  token_hash     TEXT NOT NULL UNIQUE,
  user_id        INTEGER NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
  csrf_token     TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at     TEXT NOT NULL
);
CREATE INDEX admin_sessions_user ON admin_sessions (user_id);

-- Who changed what in the admin console (accounts, contacts, codes, resends, sign-ins).
-- username is copied so the entry still reads correctly if the user is removed.
CREATE TABLE admin_log (
  id             INTEGER PRIMARY KEY,
  at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  user_id        INTEGER REFERENCES admin_users (id) ON DELETE SET NULL,
  username       TEXT,
  action         TEXT NOT NULL,
  details        TEXT
);
CREATE INDEX admin_log_at ON admin_log (at);

-- Set when an admin resends a failed notification. The sender's "waited too long" check counts
-- from here instead of from created_at, so a resent message isn't dropped as too old.
ALTER TABLE notifications ADD COLUMN requeued_at TEXT;

-- The activity screen lists notifications newest first and filters by status.
CREATE INDEX notifications_status_id ON notifications (status, id);
