// Data access used by the import, tracking and notification steps.
// All functions take an open database (from openDb) as the first argument.
import { EVENTS, parseEventList } from "../notifications/events.js";

const now = () => new Date().toISOString();
const bool = v => (v ? 1 : 0);

const SHIPMENT_FIELDS = [
  "job", "customer_code", "dsf_order_id", "dsf_shipping_detail_id", "ship_via_id",
  "ship_via_description", "recipient_name", "contact_first_name", "contact_last_name",
  "email", "phone", "mobile_phone", "address1", "address2", "city", "state", "zip", "ship_date",
  "promise_date", "shipped", "deleted", "pace_last_modified", "import_file_id",
];

// ---------- import files ----------

/** Has a file with this content already been imported? */
export function isFileImported(db, sha256) {
  return !!db.prepare("SELECT 1 FROM import_files WHERE sha256 = ?").get(sha256);
}

/** Record an imported file. Returns its id. */
export function recordImportFile(db, { fileName, sha256, shipmentsCount = 0, error = null }) {
  return db.prepare(
    "INSERT INTO import_files (file_name, sha256, shipments_count, error) VALUES (?, ?, ?, ?)"
  ).run(fileName, sha256, shipmentsCount, error).lastInsertRowid;
}

// ---------- shipments and packages ----------

/**
 * Insert a shipment, or update it if Pace sent it before.
 * @param {object} s fields named as in SHIPMENT_FIELDS, plus pace_shipment_id
 * @returns {number} the shipment's id
 */
export function upsertShipment(db, s) {
  if (s.pace_shipment_id == null) throw new Error("pace_shipment_id is required");
  if (s.job == null) throw new Error("job is required");
  const row = { pace_shipment_id: s.pace_shipment_id };
  for (const f of SHIPMENT_FIELDS) row[f] = s[f] ?? null;
  row.shipped = bool(s.shipped);
  row.deleted = bool(s.deleted);
  row.updated_at = now();

  const cols = ["pace_shipment_id", ...SHIPMENT_FIELDS, "updated_at"];
  const updates = [...SHIPMENT_FIELDS, "updated_at"].map(c => `${c} = excluded.${c}`).join(", ");
  return db.prepare(
    `INSERT INTO shipments (${cols.join(", ")}) VALUES (${cols.map(c => "@" + c).join(", ")})
     ON CONFLICT (pace_shipment_id) DO UPDATE SET ${updates}
     RETURNING id`
  ).get(row).id;
}

export function getShipmentByPaceId(db, paceShipmentId) {
  return db.prepare("SELECT * FROM shipments WHERE pace_shipment_id = ?").get(paceShipmentId);
}

export function getShipment(db, id) {
  return db.prepare("SELECT * FROM shipments WHERE id = ?").get(id);
}

/** Tracking numbers are stored without spaces ("7712 3456 7890" → "771234567890"). */
export const normalizeTrackingNumber = tn => String(tn ?? "").replace(/\s+/g, "");

/**
 * Add a tracking number to a shipment. If it is already there it is kept, and tracked again
 * if it had been stopped.
 * @returns {number} the package's id
 */
export function addPackage(db, shipmentId, trackingNumber, paceCartonId = null) {
  const tn = normalizeTrackingNumber(trackingNumber);
  if (!tn) throw new Error("tracking number is empty");
  return db.prepare(
    `INSERT INTO packages (shipment_id, tracking_number, pace_carton_id) VALUES (?, ?, ?)
     ON CONFLICT (shipment_id, tracking_number)
       DO UPDATE SET pace_carton_id = COALESCE(excluded.pace_carton_id, pace_carton_id),
                     active = 1, updated_at = ?
     RETURNING id`
  ).get(shipmentId, tn, paceCartonId, now()).id;
}

/**
 * Make a shipment's tracked numbers match the latest Pace export: add new numbers and stop
 * tracking numbers that are no longer on the shipment (label voided and reprinted, carrier
 * changed, tracking number removed). Stopped packages keep their history. Without this, a
 * voided label would keep being tracked and "delivered" would wait for it forever. (When the
 * numbers left are all delivered, the caller re-plans "delivered": see importer.js.)
 * @param {string[]} trackingNumbers the shipment's numbers in the export ([] = none to track)
 * @returns {{ packageIds: number[], stopped: number }}
 */
export function syncPackages(db, shipmentId, trackingNumbers) {
  const keep = [...new Set(trackingNumbers.map(normalizeTrackingNumber).filter(Boolean))];
  const packageIds = keep.map(tn => addPackage(db, shipmentId, tn));
  const notIn = keep.length ? `AND tracking_number NOT IN (${keep.map(() => "?").join(", ")})` : "";
  const stopped = db.prepare(
    `UPDATE packages SET active = 0, updated_at = ? WHERE shipment_id = ? AND active = 1 ${notIn}`
  ).run(now(), shipmentId, ...keep).changes;
  return { packageIds, stopped };
}

export function getPackages(db, shipmentId) {
  return db.prepare("SELECT * FROM packages WHERE shipment_id = ? ORDER BY id").all(shipmentId);
}

export function getPackage(db, id) {
  return db.prepare("SELECT * FROM packages WHERE id = ?").get(id);
}

/**
 * Packages that still need a FedEx check: active, not delivered, shipment not deleted,
 * never checked first, then oldest check first.
 * @param {string|null} checkedBefore ISO time: skip packages checked at or after this
 */
export function packagesToCheck(db, limit = 500, checkedBefore = null) {
  return db.prepare(
    `SELECT p.*, s.customer_code, s.pace_shipment_id
       FROM packages p JOIN shipments s ON s.id = p.shipment_id
      WHERE p.active = 1 AND p.delivered_at IS NULL AND s.deleted = 0
        AND (? IS NULL OR p.last_checked_at IS NULL OR p.last_checked_at < ?)
      ORDER BY p.last_checked_at IS NOT NULL, p.last_checked_at
      LIMIT ?`
  ).all(checkedBefore, checkedBefore, limit);
}

/**
 * Packages still not delivered long after they were added (lost, returned, or a bad tracking
 * number): due to be stopped with stopTracking.
 * @returns {Array<{ id: number, shipment_id: number, tracking_number: string }>}
 */
export function stalePackages(db, maxAgeDays) {
  const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
  return db.prepare(
    `SELECT id, shipment_id, tracking_number FROM packages
      WHERE active = 1 AND delivered_at IS NULL AND created_at < ? ORDER BY shipment_id, id`
  ).all(cutoff);
}

/** Stop tracking these packages (history is kept). @returns {number} how many were stopped */
export function stopTracking(db, packageIds) {
  if (!packageIds.length) return 0;
  return db.prepare(
    `UPDATE packages SET active = 0, updated_at = ?
      WHERE active = 1 AND id IN (${packageIds.map(() => "?").join(", ")})`
  ).run(now(), ...packageIds).changes;
}

/**
 * Save the result of a FedEx check. Adds a tracking_events row only when the status
 * code changed.
 * @param {{ code: string, description?: string, at?: string, location?: string,
 *           estimatedDelivery?: string, deliveredAt?: string }} status
 * @returns {boolean} true if the status changed
 */
export function recordTrackingStatus(db, packageId, status) {
  return db.transaction(() => {
    const pkg = db.prepare("SELECT status_code FROM packages WHERE id = ?").get(packageId);
    if (!pkg) throw new Error(`package ${packageId} not found`);
    const changed = pkg.status_code !== status.code;
    const t = now();
    // A delivered package must get a delivery time, even if FedEx left it out: the package is
    // then no longer checked, and "delivered" for the shipment can go out.
    const deliveredAt = status.deliveredAt ?? (status.code === "DL" ? (status.at ?? t) : null);
    db.prepare(
      `UPDATE packages SET status_code = ?, status_description = ?, status_at = ?,
              estimated_delivery = ?, delivered_at = COALESCE(?, delivered_at),
              last_checked_at = ?, check_error = NULL, updated_at = ?
        WHERE id = ?`
    ).run(status.code, status.description ?? null, status.at ?? null,
      status.estimatedDelivery ?? null, deliveredAt, t, t, packageId);
    if (changed) {
      db.prepare(
        `INSERT INTO tracking_events (package_id, status_code, status_description, event_at, location)
         VALUES (?, ?, ?, ?, ?)`
      ).run(packageId, status.code, status.description ?? null, status.at ?? null, status.location ?? null);
    }
    return changed;
  }).immediate();
}

/** Save a failed FedEx check so it shows in the admin screen. */
export function recordTrackingError(db, packageId, message) {
  const t = now();
  db.prepare("UPDATE packages SET last_checked_at = ?, check_error = ?, updated_at = ? WHERE id = ?")
    .run(t, String(message), t, packageId);
}

/** Active tracking numbers of a shipment that are not delivered yet. */
export function undeliveredPackageCount(db, shipmentId) {
  return db.prepare(
    "SELECT COUNT(*) FROM packages WHERE shipment_id = ? AND active = 1 AND delivered_at IS NULL"
  ).pluck().get(shipmentId);
}

// ---------- notifications ----------

/** The audience key of a static contact. The shipment's recipient is 'recipient'. */
export const contactAudience = contactId => `contact:${contactId}`;

/**
 * Reserve a notification before sending it. Returns the notification id, or null if one
 * already exists for this shipment, event, channel and audience (the duplicate guard).
 * @param {{ shipmentId: number, event: string, channel: 'email'|'sms',
 *           audience?: string, contactId?: number|null, recipient?: string|null }} n
 */
export function claimNotification(db, { shipmentId, event, channel, audience = "recipient", contactId = null, recipient }) {
  if (!EVENTS.includes(event)) throw new Error(`Unknown notification event: ${event}`);
  const row = db.prepare(
    `INSERT INTO notifications (shipment_id, event, channel, audience, contact_id, recipient)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (shipment_id, event, channel, audience) DO NOTHING
     RETURNING id`
  ).get(shipmentId, event, channel, audience, contactId, recipient ?? "");
  return row ? row.id : null;
}

/**
 * @param {string|null} providerMessageId e.g. SendGrid's X-Message-Id
 * @param {string|null} sentTo the address(es) actually used (may differ from `recipient`)
 */
export function markNotificationSent(db, id, providerMessageId = null, sentTo = null) {
  const t = now();
  db.prepare(
    `UPDATE notifications SET status = 'sent', attempts = attempts + 1, provider_message_id = ?,
            sent_to = ?, error = NULL, sent_at = ?, last_attempt_at = ?, claimed_at = NULL WHERE id = ?`
  ).run(providerMessageId, sentTo, t, t, id);
}

/** A send that won't be retried (e.g. the provider refused the address). */
export function markNotificationFailed(db, id, message) {
  db.prepare(
    `UPDATE notifications SET status = 'failed', attempts = attempts + 1, error = ?,
            last_attempt_at = ?, claimed_at = NULL WHERE id = ?`
  ).run(String(message), now(), id);
}

/** Record that a notification was deliberately not sent (e.g. no email address). */
export function markNotificationSkipped(db, id, reason) {
  db.prepare("UPDATE notifications SET status = 'skipped', error = ?, claimed_at = NULL WHERE id = ?")
    .run(String(reason), id);
}

// ---------- sending ----------
//
// A sender claims a pending notification (claimed_at) before sending it, so two senders running
// at once can't both send it. A claim older than the lease is treated as abandoned (a crash).

/** Pending notifications of a channel that no other sender is working on, oldest first. */
export function sendableNotifications(db, channel, { limit = 1000, leaseCutoff }) {
  return db.prepare(
    `SELECT * FROM notifications
      WHERE channel = ? AND status = 'pending' AND (claimed_at IS NULL OR claimed_at < ?)
      ORDER BY id LIMIT ?`
  ).all(channel, leaseCutoff, limit);
}

/** Claim a notification for sending. @returns the row, or null if it's taken or no longer pending */
export function claimForSending(db, id, { at = now(), leaseCutoff }) {
  return db.prepare(
    `UPDATE notifications SET claimed_at = ?
      WHERE id = ? AND status = 'pending' AND (claimed_at IS NULL OR claimed_at < ?)
      RETURNING *`
  ).get(at, id, leaseCutoff) ?? null;
}

/** Give a claimed notification back untouched (e.g. the run stopped before sending it). */
export function releaseNotification(db, id) {
  db.prepare("UPDATE notifications SET claimed_at = NULL WHERE id = ?").run(id);
}

/**
 * A send failed in a way worth retrying (rate limit, provider down). It stays pending for the
 * next run, unless this was attempt number maxAttempts: then it is marked failed.
 * @returns {{ status: string, attempts: number }}
 */
export function recordSendRetry(db, id, message, maxAttempts) {
  return db.prepare(
    `UPDATE notifications
        SET attempts = attempts + 1, error = ?, last_attempt_at = ?, claimed_at = NULL,
            status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE status END
      WHERE id = ? RETURNING status, attempts`
  ).get(String(message), now(), maxAttempts, id);
}

/**
 * Resend a failed notification (admin console): it goes back to the queue with a fresh attempt
 * count. The sender still re-checks everything before sending (shipment, account, superseded).
 * requeued_at restarts the "waited too long" clock.
 * @returns {boolean} false if it isn't failed (already resent, sent or skipped)
 */
export function requeueNotification(db, id) {
  return db.prepare(
    `UPDATE notifications
        SET status = 'pending', attempts = 0, error = NULL, claimed_at = NULL, requeued_at = ?
      WHERE id = ? AND status = 'failed'`
  ).run(now(), id).changes === 1;
}

export function getNotification(db, id) {
  return db.prepare("SELECT * FROM notifications WHERE id = ?").get(id);
}

/** Events and their status for one audience of a shipment on one channel. */
export function notificationStatuses(db, shipmentId, channel, audience = "recipient") {
  return db.prepare(
    "SELECT id, event, status FROM notifications WHERE shipment_id = ? AND channel = ? AND audience = ? ORDER BY id"
  ).all(shipmentId, channel, audience);
}

/** How many notifications of a channel have a status (e.g. pending emails). */
export function countNotifications(db, channel, status) {
  return db.prepare("SELECT COUNT(*) FROM notifications WHERE channel = ? AND status = ?").pluck().get(channel, status);
}

/** FedEx status changes of a shipment's tracked numbers, newest first. */
export function trackingEventsForShipment(db, shipmentId) {
  return db.prepare(
    `SELECT e.*, p.tracking_number FROM tracking_events e JOIN packages p ON p.id = e.package_id
      WHERE p.shipment_id = ? AND p.active = 1 ORDER BY e.id DESC`
  ).all(shipmentId);
}

/** Failed notifications that can be retried. */
export function failedNotifications(db, maxAttempts = 3) {
  return db.prepare(
    "SELECT * FROM notifications WHERE status = 'failed' AND attempts < ? ORDER BY id"
  ).all(maxAttempts);
}

/** Events already recorded (any status) for one audience of a shipment on one channel. */
export function notifiedEvents(db, shipmentId, channel, audience = "recipient") {
  return db.prepare(
    "SELECT event FROM notifications WHERE shipment_id = ? AND channel = ? AND audience = ?"
  ).pluck().all(shipmentId, channel, audience);
}

/** Notifications waiting to be sent, oldest first. */
export function pendingNotifications(db, channel = null, limit = 500) {
  return db.prepare(
    `SELECT * FROM notifications WHERE status = 'pending' AND (? IS NULL OR channel = ?)
      ORDER BY id LIMIT ?`
  ).all(channel, channel, limit);
}

/** Every notification of a shipment, in order (activity log). */
export function notificationsForShipment(db, shipmentId) {
  return db.prepare("SELECT * FROM notifications WHERE shipment_id = ? ORDER BY id").all(shipmentId);
}

// ---------- accounts, customer codes, static contacts ----------
//
// An account holds the notification rules (job post: "rules by FedEx account"): whether the
// shipment recipient gets email and/or texts, for which events, plus static contacts who get
// every shipment's notifications. Pace customer codes are mapped to accounts; unmapped codes
// use the default account (Main). Event lists are null when the app default applies.

const ACCOUNT_COLUMNS = {
  name: "name", isDefault: "is_default", emailEnabled: "email_enabled", smsEnabled: "sms_enabled",
  emailEvents: "email_events", smsEvents: "sms_events", notes: "notes",
};
const CONTACT_COLUMNS = {
  name: "name", email: "email", mobilePhone: "mobile_phone", emailEnabled: "email_enabled",
  smsEnabled: "sms_enabled", emailEvents: "email_events", smsEvents: "sms_events",
  active: "active", notes: "notes",
};
const BOOL_FIELDS = new Set(["isDefault", "emailEnabled", "smsEnabled", "active"]);
const EVENT_FIELDS = new Set(["emailEvents", "smsEvents"]);

/** Turn camelCase fields into column values. Unknown event names are rejected. */
function columnValues(fields, columns) {
  const values = {};
  for (const [key, column] of Object.entries(columns)) {
    if (fields[key] === undefined) continue;
    let v = fields[key];
    if (BOOL_FIELDS.has(key)) v = bool(v);
    else if (EVENT_FIELDS.has(key)) v = v == null ? null : parseEventList(v, { strict: true }).join(",");
    else if (typeof v === "string") v = v.trim() || null;
    values[column] = v;
  }
  return values;
}

function insertRow(db, table, values) {
  const cols = Object.keys(values);
  return db.prepare(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(c => "@" + c).join(", ")}) RETURNING id`
  ).get(values).id;
}

function updateRow(db, table, id, values) {
  const sets = [...Object.keys(values).map(c => `${c} = @${c}`), "updated_at = @updated_at"];
  const changes = db.prepare(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = @id`)
    .run({ ...values, updated_at: now(), id }).changes;
  if (!changes) throw new Error(`${table} ${id} not found`);
}

const eventsOrNull = v => (v == null ? null : parseEventList(v));

function accountFromRow(r) {
  return {
    id: r.id, name: r.name, isDefault: !!r.is_default,
    emailEnabled: !!r.email_enabled, smsEnabled: !!r.sms_enabled,
    emailEvents: eventsOrNull(r.email_events), smsEvents: eventsOrNull(r.sms_events), notes: r.notes,
  };
}

function contactFromRow(r) {
  return {
    id: r.id, accountId: r.account_id, name: r.name, email: r.email, mobilePhone: r.mobile_phone,
    emailEnabled: !!r.email_enabled, smsEnabled: !!r.sms_enabled,
    emailEvents: eventsOrNull(r.email_events), smsEvents: eventsOrNull(r.sms_events),
    active: !!r.active, notes: r.notes,
  };
}

/**
 * Create an account. Fields: name, isDefault, emailEnabled (default true), smsEnabled
 * (default false), emailEvents, smsEvents, notes. Making it the default unsets the old default.
 * @returns {number} the account's id
 */
export function createAccount(db, fields) {
  return db.transaction(() => {
    const values = columnValues({ emailEnabled: true, smsEnabled: false, ...fields }, ACCOUNT_COLUMNS);
    if (values.is_default) db.prepare("UPDATE accounts SET is_default = 0 WHERE is_default = 1").run();
    return insertRow(db, "accounts", values);
  }).immediate();
}

/** Change some of an account's fields (same names as createAccount). */
export function updateAccount(db, id, fields) {
  db.transaction(() => {
    const values = columnValues(fields, ACCOUNT_COLUMNS);
    if (values.is_default === 0 && getAccount(db, id)?.isDefault) {
      throw new Error("Make another account the default instead of unsetting the default one");
    }
    if (values.is_default) db.prepare("UPDATE accounts SET is_default = 0 WHERE is_default = 1 AND id <> ?").run(id);
    updateRow(db, "accounts", id, values);
  }).immediate();
}

/** Delete an account with its customer codes and static contacts (not the default one). */
export function deleteAccount(db, id) {
  const account = getAccount(db, id);
  if (!account) throw new Error(`accounts ${id} not found`);
  if (account.isDefault) throw new Error("The default account can't be deleted");
  db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
}

export function getAccount(db, id) {
  const r = db.prepare("SELECT * FROM accounts WHERE id = ?").get(id);
  return r ? accountFromRow(r) : null;
}

export function getAccountByName(db, name) {
  const r = db.prepare("SELECT * FROM accounts WHERE name = ?").get(String(name).trim());
  return r ? accountFromRow(r) : null;
}

export function listAccounts(db) {
  return db.prepare("SELECT * FROM accounts ORDER BY is_default DESC, name").all().map(accountFromRow);
}

/** Send a Pace customer code's shipments to an account (moves it if it was mapped elsewhere). */
export function mapCustomerCode(db, customerCode, accountId) {
  const code = String(customerCode ?? "").trim();
  if (!code) throw new Error("customer code is empty");
  db.prepare(
    `INSERT INTO account_customer_codes (customer_code, account_id) VALUES (?, ?)
     ON CONFLICT (customer_code) DO UPDATE SET account_id = excluded.account_id`
  ).run(code, accountId);
}

/** Remove a customer code's mapping: its shipments go back to the default account. */
export function unmapCustomerCode(db, customerCode) {
  db.prepare("DELETE FROM account_customer_codes WHERE customer_code = ?").run(String(customerCode).trim());
}

export function customerCodesForAccount(db, accountId) {
  return db.prepare("SELECT customer_code FROM account_customer_codes WHERE account_id = ? ORDER BY customer_code")
    .pluck().all(accountId);
}

/** The account for a customer code: the mapped one, else the default. null if there is none. */
export function accountForCustomerCode(db, customerCode) {
  const code = String(customerCode ?? "").trim();
  const mapped = code
    ? db.prepare(
      `SELECT a.* FROM account_customer_codes c JOIN accounts a ON a.id = c.account_id
        WHERE c.customer_code = ?`).get(code)
    : undefined;
  const r = mapped ?? db.prepare("SELECT * FROM accounts WHERE is_default = 1").get();
  return r ? accountFromRow(r) : null;
}

/**
 * Add a static contact to an account. Fields: name, email, mobilePhone, emailEnabled
 * (default: on when there is an email), smsEnabled (default off: texts need the person's
 * consent), emailEvents / smsEvents (default: the account's), active, notes.
 * @returns {number} the contact's id
 */
export function addStaticContact(db, accountId, fields) {
  const values = columnValues(
    { emailEnabled: !!String(fields.email ?? "").trim(), smsEnabled: false, ...fields }, CONTACT_COLUMNS);
  return insertRow(db, "static_contacts", { ...values, account_id: accountId });
}

/** Change some of a static contact's fields (same names as addStaticContact). */
export function updateStaticContact(db, id, fields) {
  updateRow(db, "static_contacts", id, columnValues(fields, CONTACT_COLUMNS));
}

/**
 * Delete a static contact. Their notification history stays (contact_id set to NULL); ids are
 * never reused, so a contact added later never counts as already notified.
 */
export function deleteStaticContact(db, id) {
  if (!db.prepare("DELETE FROM static_contacts WHERE id = ?").run(id).changes) {
    throw new Error(`static_contacts ${id} not found`);
  }
}

export function getStaticContact(db, id) {
  const r = db.prepare("SELECT * FROM static_contacts WHERE id = ?").get(id);
  return r ? contactFromRow(r) : null;
}

export function listStaticContacts(db, accountId, { activeOnly = false } = {}) {
  return db.prepare(
    `SELECT * FROM static_contacts WHERE account_id = ? ${activeOnly ? "AND active = 1" : ""} ORDER BY name, id`
  ).all(accountId).map(contactFromRow);
}
