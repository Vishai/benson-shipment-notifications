-- Initial schema.
-- A "shipment" is one Pace JobShipment (one delivery to one recipient).
-- A "package" is one FedEx tracking number within a shipment. Today Pace puts a single
-- tracking number on the JobShipment; the table allows several in case multi-box
-- shipments turn out to carry one per carton.

-- Customer code rules: which brand a customer belongs to and which channels to use.
CREATE TABLE customer_rules (
  customer_code   TEXT PRIMARY KEY,
  brand           TEXT NOT NULL CHECK (brand IN ('main', 'bilt')),
  email_enabled   INTEGER NOT NULL DEFAULT 1 CHECK (email_enabled IN (0, 1)),
  sms_enabled     INTEGER NOT NULL DEFAULT 0 CHECK (sms_enabled IN (0, 1)),
  notes           TEXT,
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Each Pace export file processed, so the same file is never imported twice.
CREATE TABLE import_files (
  id              INTEGER PRIMARY KEY,
  file_name       TEXT NOT NULL,
  sha256          TEXT NOT NULL UNIQUE,
  shipments_count INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  imported_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE shipments (
  id                    INTEGER PRIMARY KEY,
  pace_shipment_id      INTEGER NOT NULL UNIQUE,  -- JobShipment/id
  job                   TEXT NOT NULL,            -- JobShipment/job
  customer_code         TEXT,                     -- Job/customer
  dsf_order_id          TEXT,                     -- Job/dsfOrderID
  dsf_shipping_detail_id TEXT,                    -- JobShipment/dsfShippingDetailID
  ship_via_id           INTEGER,                  -- JobShipment/shipVia
  ship_via_description  TEXT,                     -- ShipVia/description, e.g. "FedEx Ground"
  recipient_name        TEXT,                     -- JobShipment/name
  contact_first_name    TEXT,
  contact_last_name     TEXT,
  email                 TEXT,
  phone                 TEXT,
  address1              TEXT,
  address2              TEXT,
  city                  TEXT,
  state                 TEXT,
  zip                   TEXT,
  ship_date             TEXT,                     -- JobShipment/date
  promise_date          TEXT,                     -- JobShipment/promiseDate
  shipped               INTEGER NOT NULL DEFAULT 0 CHECK (shipped IN (0, 1)),
  deleted               INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),  -- shipmentDeleted
  pace_last_modified    TEXT,                     -- as given by Pace, e.g. "2026-12-02 16:34:45.0"
  import_file_id        INTEGER REFERENCES import_files (id),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX shipments_customer_code ON shipments (customer_code);
CREATE INDEX shipments_job ON shipments (job);

CREATE TABLE packages (
  id                   INTEGER PRIMARY KEY,
  shipment_id          INTEGER NOT NULL REFERENCES shipments (id) ON DELETE CASCADE,
  tracking_number      TEXT NOT NULL,
  pace_carton_id       INTEGER,
  status_code          TEXT,     -- latest FedEx status code, e.g. "IT", "OD", "DL"
  status_description   TEXT,
  status_at            TEXT,     -- time of that status scan, from FedEx
  estimated_delivery   TEXT,
  delivered_at         TEXT,
  active               INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),  -- 0 = stop tracking
  last_checked_at      TEXT,
  check_error          TEXT,     -- last tracking error, if any
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (shipment_id, tracking_number)
);
CREATE INDEX packages_tracking_number ON packages (tracking_number);
CREATE INDEX packages_to_check ON packages (active, delivered_at, last_checked_at);

-- Every status change seen from FedEx (only changes, not every poll).
CREATE TABLE tracking_events (
  id                  INTEGER PRIMARY KEY,
  package_id          INTEGER NOT NULL REFERENCES packages (id) ON DELETE CASCADE,
  status_code         TEXT NOT NULL,
  status_description  TEXT,
  event_at            TEXT,
  location            TEXT,
  recorded_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX tracking_events_package ON tracking_events (package_id, recorded_at);

-- Notifications. The UNIQUE constraint is the duplicate guard: one message per
-- shipment, per event, per channel, ever.
CREATE TABLE notifications (
  id                   INTEGER PRIMARY KEY,
  shipment_id          INTEGER NOT NULL REFERENCES shipments (id) ON DELETE CASCADE,
  event                TEXT NOT NULL CHECK (event IN ('in_transit', 'out_for_delivery', 'delivered', 'exception')),
  channel              TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
  recipient            TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  attempts             INTEGER NOT NULL DEFAULT 0,
  provider_message_id  TEXT,
  error                TEXT,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  sent_at              TEXT,
  UNIQUE (shipment_id, event, channel)
);
CREATE INDEX notifications_status ON notifications (status);
