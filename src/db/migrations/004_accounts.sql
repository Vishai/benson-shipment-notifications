-- Accounts and static contacts (Dec 8), replacing customer_rules.
--
-- The job post asks for notification rules "by FedEx account", static contacts per account who
-- get every shipment's notifications, and new accounts without code changes. All of Benson's
-- shipments run on Benson's own FedEx account, so a shipment's account is found from its Pace
-- customer code (account_customer_codes). Unmapped customer codes use the default account (Main).

CREATE TABLE accounts (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL UNIQUE COLLATE NOCASE,
  is_default     INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  email_enabled  INTEGER NOT NULL DEFAULT 1 CHECK (email_enabled IN (0, 1)), -- email the shipment recipient
  sms_enabled    INTEGER NOT NULL DEFAULT 0 CHECK (sms_enabled IN (0, 1)),   -- text the shipment recipient
  email_events   TEXT,  -- comma list of events; NULL = app default (NOTIFY_EMAIL_EVENTS)
  sms_events     TEXT,  -- comma list of events; NULL = app default (NOTIFY_SMS_EVENTS)
  notes          TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
-- At most one default account.
CREATE UNIQUE INDEX accounts_single_default ON accounts (is_default) WHERE is_default = 1;

CREATE TABLE account_customer_codes (
  customer_code  TEXT PRIMARY KEY,
  account_id     INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX account_customer_codes_account ON account_customer_codes (account_id);

-- People who get notifications for every shipment of their account, whoever the recipient is.
-- AUTOINCREMENT: an id is never reused, because notifications keep 'contact:<id>' after a
-- contact is deleted, and a new contact must not inherit someone else's history.
CREATE TABLE static_contacts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id     INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  email          TEXT,
  mobile_phone   TEXT,
  email_enabled  INTEGER NOT NULL DEFAULT 1 CHECK (email_enabled IN (0, 1)),
  sms_enabled    INTEGER NOT NULL DEFAULT 0 CHECK (sms_enabled IN (0, 1)),
  email_events   TEXT,  -- NULL = the account's email events
  sms_events     TEXT,  -- NULL = the account's SMS events
  active         INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  notes          TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX static_contacts_account ON static_contacts (account_id);

-- The two accounts in the agreed scope. More can be added later (admin screen).
INSERT INTO accounts (name, is_default, email_enabled, sms_enabled, notes) VALUES
  ('Main', 1, 1, 0, 'Benson''s own shipments: email to the recipient. Used for every customer code not mapped to another account.'),
  ('Bilt', 0, 1, 1, 'Email and text to the recipient, plus static contacts. Map the Bilt customer codes to this account.');

-- Carry over customer codes from the old rules. Only the brand carries over, not per-customer
-- channels or event lists: fine while there is only development data (no database had any).
INSERT INTO account_customer_codes (customer_code, account_id)
  SELECT customer_code,
         (SELECT id FROM accounts WHERE name = CASE brand WHEN 'bilt' THEN 'Bilt' ELSE 'Main' END)
    FROM customer_rules;
DROP TABLE customer_rules;

-- Notifications: the duplicate guard is now one message per shipment, event, channel and
-- audience ('recipient', or 'contact:<static contact id>'), so static contacts get their own copy.
-- The event list is checked in code (src/notifications/events.js), so events can be added
-- without another table rebuild.
CREATE TABLE notifications_new (
  id                   INTEGER PRIMARY KEY,
  shipment_id          INTEGER NOT NULL REFERENCES shipments (id) ON DELETE CASCADE,
  event                TEXT NOT NULL,
  channel              TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
  audience             TEXT NOT NULL DEFAULT 'recipient',
  contact_id           INTEGER REFERENCES static_contacts (id) ON DELETE SET NULL,
  recipient            TEXT NOT NULL,  -- the email address or phone number used ('' if missing)
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  attempts             INTEGER NOT NULL DEFAULT 0,
  provider_message_id  TEXT,
  error                TEXT,           -- failure message, or the reason it was skipped
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  sent_at              TEXT,
  UNIQUE (shipment_id, event, channel, audience)
);
INSERT INTO notifications_new
  (id, shipment_id, event, channel, audience, recipient, status, attempts, provider_message_id, error, created_at, sent_at)
  SELECT id, shipment_id, event, channel, 'recipient', recipient, status, attempts, provider_message_id, error, created_at, sent_at
    FROM notifications;
DROP TABLE notifications;
ALTER TABLE notifications_new RENAME TO notifications;
CREATE INDEX notifications_status ON notifications (status);
CREATE INDEX notifications_shipment ON notifications (shipment_id);
