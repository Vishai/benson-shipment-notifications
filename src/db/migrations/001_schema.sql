-- PostgreSQL schema (Dec 15, 2026). Replaces the SQLite migrations 001-006 used during
-- development; no database with real data had been created, so there is nothing to carry over.
-- From here on, change the schema only by adding a new migration file (002_..., 003_...).
--
-- Times the app records itself are timestamptz. Times that come from FedEx or Pace are kept as
-- the text they arrived in: FedEx times carry the shipper's local offset, which the emails show
-- as is, and Pace's lastModified has no time zone and is compared as text.
--
-- A "shipment" is one Pace JobShipment (one delivery to one recipient). A "package" is one FedEx
-- tracking number within a shipment (Pace puts one on the JobShipment; the table allows several).

-- Each Pace export file processed, so the same file is never imported twice.
CREATE TABLE import_files (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  file_name       text NOT NULL,
  sha256          text NOT NULL UNIQUE,
  shipments_count integer NOT NULL DEFAULT 0,
  error           text,
  imported_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE shipments (
  id                     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pace_shipment_id       bigint NOT NULL UNIQUE,  -- JobShipment/id
  job                    text NOT NULL,           -- JobShipment/job
  customer_code          text,                    -- Job/customer
  dsf_order_id           text,                    -- Job/dsfOrderID
  dsf_shipping_detail_id text,                    -- JobShipment/dsfShippingDetailID
  ship_via_id            bigint,                  -- JobShipment/shipVia
  ship_via_description   text,                    -- ShipVia/description, e.g. "FedEx Ground"
  recipient_name         text,                    -- JobShipment/name
  contact_first_name     text,
  contact_last_name      text,
  email                  text,
  phone                  text,
  mobile_phone           text,                    -- for texts (Bilt)
  address1               text,
  address2               text,
  city                   text,
  state                  text,
  zip                    text,
  ship_date              text,                    -- JobShipment/date, as given by Pace
  promise_date           text,                    -- JobShipment/promiseDate, as given by Pace
  shipped                boolean NOT NULL DEFAULT false,
  deleted                boolean NOT NULL DEFAULT false,  -- shipmentDeleted
  pace_last_modified     text,                    -- as given by Pace, e.g. "2026-12-02 16:34:45.0"
  import_file_id         integer REFERENCES import_files (id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shipments_customer_code ON shipments (customer_code);
CREATE INDEX shipments_job ON shipments (job);

CREATE TABLE packages (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id        integer NOT NULL REFERENCES shipments (id) ON DELETE CASCADE,
  tracking_number    text NOT NULL,     -- stored without spaces
  pace_carton_id     bigint,
  status_code        text,              -- latest FedEx status code, e.g. "IT", "OD", "DL"
  status_description text,
  status_at          text,              -- time of that status scan, from FedEx
  estimated_delivery text,              -- from FedEx
  delivered_at       text,              -- from FedEx (or the time the delivery was seen)
  active             boolean NOT NULL DEFAULT true,  -- false = no longer tracked
  last_checked_at    timestamptz,
  check_error        text,              -- last tracking error, if any
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shipment_id, tracking_number)
);
CREATE INDEX packages_tracking_number ON packages (tracking_number);
CREATE INDEX packages_to_check ON packages (last_checked_at) WHERE active AND delivered_at IS NULL;

-- Every status change seen from FedEx (only changes, not every check).
CREATE TABLE tracking_events (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  package_id         integer NOT NULL REFERENCES packages (id) ON DELETE CASCADE,
  status_code        text NOT NULL,
  status_description text,
  event_at           text,              -- from FedEx
  location           text,
  recorded_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tracking_events_package ON tracking_events (package_id, recorded_at);

-- Accounts hold the notification rules (the job post's "rules by FedEx account"). A shipment's
-- account comes from its Pace customer code (account_customer_codes); unmapped codes use the
-- default account.
CREATE TABLE accounts (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name           text NOT NULL,
  is_default     boolean NOT NULL DEFAULT false,
  email_enabled  boolean NOT NULL DEFAULT true,   -- email the shipment recipient
  sms_enabled    boolean NOT NULL DEFAULT false,  -- text the shipment recipient
  email_events   text,  -- comma list of events; NULL = app default (NOTIFY_EMAIL_EVENTS)
  sms_events     text,  -- comma list of events; NULL = app default (NOTIFY_SMS_EVENTS)
  notes          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX accounts_name ON accounts (lower(name));           -- names unique, any case
CREATE UNIQUE INDEX accounts_single_default ON accounts (is_default) WHERE is_default;

CREATE TABLE account_customer_codes (
  customer_code  text PRIMARY KEY,
  account_id     integer NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_customer_codes_account ON account_customer_codes (account_id);

-- People who get notifications for every shipment of their account, whoever the recipient is.
-- Ids are never reused (identity), because notifications keep 'contact:<id>' after a contact is
-- deleted, and a new contact must not inherit someone else's history.
CREATE TABLE static_contacts (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id     integer NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  name           text NOT NULL,
  email          text,
  mobile_phone   text,
  email_enabled  boolean NOT NULL DEFAULT true,
  sms_enabled    boolean NOT NULL DEFAULT false,  -- texts need the person's consent
  email_events   text,  -- NULL = the account's email events
  sms_events     text,  -- NULL = the account's SMS events
  active         boolean NOT NULL DEFAULT true,
  notes          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX static_contacts_account ON static_contacts (account_id);

-- Notifications. The UNIQUE constraint is the duplicate guard: one message per shipment, event,
-- channel and audience ('recipient', or 'contact:<static contact id>'), ever. Event names are
-- checked in code (src/notifications/events.js).
CREATE TABLE notifications (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id         integer NOT NULL REFERENCES shipments (id) ON DELETE CASCADE,
  event               text NOT NULL,
  channel             text NOT NULL CHECK (channel IN ('email', 'sms')),
  audience            text NOT NULL DEFAULT 'recipient',
  contact_id          integer REFERENCES static_contacts (id) ON DELETE SET NULL,
  recipient           text NOT NULL,  -- the email address or phone number known when queued ('' if none)
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  attempts            integer NOT NULL DEFAULT 0,
  provider_message_id text,
  error               text,           -- failure message, or the reason it was skipped
  created_at          timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz,
  -- Set while a sender is working on the row, so two senders can't both send it. A claim older
  -- than the sender's lease (10 minutes) counts as abandoned (crash).
  claimed_at          timestamptz,
  -- The address(es) the message actually went to: the sender uses the current address, and a
  -- test redirect is recorded here.
  sent_to             text,
  last_attempt_at     timestamptz,
  -- Set when an admin resends a failed notification: the "waited too long" check counts from here.
  requeued_at         timestamptz,
  UNIQUE (shipment_id, event, channel, audience)
);
CREATE INDEX notifications_shipment ON notifications (shipment_id);
CREATE INDEX notifications_queue ON notifications (channel, status, id);
CREATE INDEX notifications_status_id ON notifications (status, id);

-- Admin console: people who can sign in. One role: every user can do everything.
CREATE TABLE admin_users (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username       text NOT NULL,
  password_hash  text NOT NULL,  -- scrypt$N$r$p$salt$hash (never the password itself)
  active         boolean NOT NULL DEFAULT true,
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX admin_users_username ON admin_users (lower(username));  -- unique, any case

-- Signed-in browsers. Only a SHA-256 of the cookie value is stored, so a copy of the database
-- can't be used to sign in. csrf_token goes into every form and must come back with each change.
CREATE TABLE admin_sessions (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash     text NOT NULL UNIQUE,
  user_id        integer NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
  csrf_token     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL
);
CREATE INDEX admin_sessions_user ON admin_sessions (user_id);

-- Who changed what in the admin console (accounts, contacts, codes, resends, sign-ins).
-- username is copied so the entry still reads correctly if the user is removed.
CREATE TABLE admin_log (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at             timestamptz NOT NULL DEFAULT now(),
  user_id        integer REFERENCES admin_users (id) ON DELETE SET NULL,
  username       text,
  action         text NOT NULL,
  details        text
);
CREATE INDEX admin_log_at ON admin_log (at);

-- The two accounts in the agreed scope. More can be added in the admin console.
INSERT INTO accounts (name, is_default, email_enabled, sms_enabled, notes) VALUES
  ('Main', true, true, false, 'Benson''s own shipments: email to the recipient. Used for every customer code not mapped to another account.'),
  ('Bilt', false, true, true, 'Email and text to the recipient, plus static contacts. Map the Bilt customer codes to this account.');
