// Data access used by the import, tracking and notification steps.
// All functions take an open database (from openDb), or a transaction (tx), as the first
// argument, and return promises.
import { EVENTS, parseEventList } from "../notifications/events.js";

const now = () => new Date().toISOString();

const SHIPMENT_FIELDS = [
  "job", "customer_code", "dsf_order_id", "dsf_shipping_detail_id", "ship_via_id",
  "ship_via_description", "recipient_name", "contact_first_name", "contact_last_name",
  "email", "phone", "mobile_phone", "address1", "address2", "city", "state", "zip", "ship_date",
  "promise_date", "shipped", "deleted", "pace_last_modified", "import_file_id",
];

/** "$1, $2, …, $n" */
const placeholders = (n, from = 1) => Array.from({ length: n }, (_, i) => `$${i + from}`).join(", ");

// ---------- import files ----------

/** Has a file with this content already been imported? */
export async function isFileImported(db, sha256) {
  return (await db.one("SELECT 1 FROM import_files WHERE sha256 = $1", [sha256])) != null;
}

/** Record an imported file. Returns its id. */
export async function recordImportFile(db, { fileName, sha256, shipmentsCount = 0, error = null }) {
  return db.value(
    "INSERT INTO import_files (file_name, sha256, shipments_count, error) VALUES ($1, $2, $3, $4) RETURNING id",
    [fileName, sha256, shipmentsCount, error]);
}

/** Record a file that couldn't be imported (no checksum: its content isn't marked as imported). */
export async function recordImportFailure(db, { fileName, error }) {
  return db.value(
    "INSERT INTO import_files (file_name, sha256, error) VALUES ($1, NULL, $2) RETURNING id",
    [fileName, String(error).slice(0, 2000)]);
}

// ---------- background job runs (worker, backup) ----------

/** A job run starts. @returns {Promise<number>} its id */
export async function startJobRun(db, job, { at = new Date() } = {}) {
  return db.value("INSERT INTO job_runs (job, started_at) VALUES ($1, $2) RETURNING id", [job, toIso(at)]);
}

/** A job run ends, well (ok) or not (error says why). */
export async function finishJobRun(db, id, { ok, summary = null, error = null }, { at = new Date() } = {}) {
  await db.run(
    "UPDATE job_runs SET finished_at = $1, ok = $2, summary = $3, error = $4 WHERE id = $5",
    [toIso(at), !!ok, summary == null ? null : String(summary).slice(0, 1000),
      error == null ? null : String(error).slice(0, 2000), id]);
}

/**
 * Runs left unfinished by a process that stopped (crash, restart, power cut) are closed as failed,
 * so they don't look like a run still going. Called when the worker starts.
 */
export async function closeUnfinishedJobRuns(db, jobs, { at = new Date() } = {}) {
  return db.run(
    `UPDATE job_runs SET finished_at = $1, ok = false, error = 'The worker stopped during this run.'
      WHERE finished_at IS NULL AND job = ANY($2::text[])`, [toIso(at), jobs]);
}

/** Delete job runs older than `days`. @returns {Promise<number>} how many */
export async function pruneJobRuns(db, days, { at = new Date() } = {}) {
  return db.run("DELETE FROM job_runs WHERE started_at < $1::timestamptz - make_interval(days => $2)", [toIso(at), days]);
}

const toIso = at => (at instanceof Date ? at : new Date(at)).toISOString();

// ---------- shipments and packages ----------

/**
 * Insert a shipment, or update it if Pace sent it before.
 * @param {object} s fields named as in SHIPMENT_FIELDS, plus pace_shipment_id
 * @returns {Promise<number>} the shipment's id
 */
export async function upsertShipment(db, s) {
  if (s.pace_shipment_id == null) throw new Error("pace_shipment_id is required");
  if (s.job == null) throw new Error("job is required");
  const row = { pace_shipment_id: s.pace_shipment_id };
  for (const f of SHIPMENT_FIELDS) row[f] = s[f] ?? null;
  row.shipped = !!s.shipped;
  row.deleted = !!s.deleted;
  row.updated_at = now();

  const cols = Object.keys(row);
  const updates = cols.filter(c => c !== "pace_shipment_id").map(c => `${c} = EXCLUDED.${c}`).join(", ");
  return db.value(
    `INSERT INTO shipments (${cols.join(", ")}) VALUES (${placeholders(cols.length)})
     ON CONFLICT (pace_shipment_id) DO UPDATE SET ${updates}
     RETURNING id`,
    Object.values(row));
}

export function getShipmentByPaceId(db, paceShipmentId) {
  return db.one("SELECT * FROM shipments WHERE pace_shipment_id = $1", [paceShipmentId]);
}

export function getShipment(db, id) {
  return db.one("SELECT * FROM shipments WHERE id = $1", [id]);
}

/** Tracking numbers are stored without spaces ("7712 3456 7890" → "771234567890"). */
export const normalizeTrackingNumber = tn => String(tn ?? "").replace(/\s+/g, "");

/**
 * Add a tracking number to a shipment. If it is already there it is kept, and tracked again
 * if it had been stopped.
 * @returns {Promise<number>} the package's id
 */
export async function addPackage(db, shipmentId, trackingNumber, paceCartonId = null) {
  const tn = normalizeTrackingNumber(trackingNumber);
  if (!tn) throw new Error("tracking number is empty");
  return db.value(
    `INSERT INTO packages (shipment_id, tracking_number, pace_carton_id) VALUES ($1, $2, $3)
     ON CONFLICT (shipment_id, tracking_number)
       DO UPDATE SET pace_carton_id = COALESCE(EXCLUDED.pace_carton_id, packages.pace_carton_id),
                     active = true, updated_at = $4
     RETURNING id`,
    [shipmentId, tn, paceCartonId, now()]);
}

/**
 * Make a shipment's tracked numbers match the latest Pace export: add new numbers and stop
 * tracking numbers that are no longer on the shipment (label voided and reprinted, carrier
 * changed, tracking number removed). Stopped packages keep their history. Without this, a
 * voided label would keep being tracked and "delivered" would wait for it forever. (When the
 * numbers left are all delivered, the caller re-plans "delivered": see importer.js.)
 * @param {string[]} trackingNumbers the shipment's numbers in the export ([] = none to track)
 * @returns {Promise<{ packageIds: number[], stopped: number }>}
 */
export async function syncPackages(db, shipmentId, trackingNumbers) {
  const keep = [...new Set(trackingNumbers.map(normalizeTrackingNumber).filter(Boolean))];
  const packageIds = [];
  for (const tn of keep) packageIds.push(await addPackage(db, shipmentId, tn));
  const stopped = await db.run(
    `UPDATE packages SET active = false, updated_at = $1
      WHERE shipment_id = $2 AND active AND NOT (tracking_number = ANY($3::text[]))`,
    [now(), shipmentId, keep]);
  return { packageIds, stopped };
}

export function getPackages(db, shipmentId) {
  return db.all("SELECT * FROM packages WHERE shipment_id = $1 ORDER BY id", [shipmentId]);
}

export function getPackage(db, id) {
  return db.one("SELECT * FROM packages WHERE id = $1", [id]);
}

/**
 * Packages that still need a FedEx check: active, not delivered, shipment not deleted,
 * never checked first, then oldest check first.
 * @param {string|null} checkedBefore ISO time: skip packages checked at or after this
 */
export function packagesToCheck(db, limit = 500, checkedBefore = null) {
  return db.all(
    `SELECT p.*, s.customer_code, s.pace_shipment_id
       FROM packages p JOIN shipments s ON s.id = p.shipment_id
      WHERE p.active AND p.delivered_at IS NULL AND NOT s.deleted
        AND ($1::timestamptz IS NULL OR p.last_checked_at IS NULL OR p.last_checked_at < $1)
      ORDER BY p.last_checked_at NULLS FIRST, p.id
      LIMIT $2`,
    [checkedBefore, limit]);
}

/**
 * Packages still not delivered long after they were added (lost, returned, or a bad tracking
 * number): due to be stopped with stopTracking.
 * @returns {Promise<Array<{ id: number, shipment_id: number, tracking_number: string }>>}
 */
export function stalePackages(db, maxAgeDays) {
  const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
  return db.all(
    `SELECT id, shipment_id, tracking_number FROM packages
      WHERE active AND delivered_at IS NULL AND created_at < $1 ORDER BY shipment_id, id`,
    [cutoff]);
}

/** Stop tracking these packages (history is kept). @returns {Promise<number>} how many were stopped */
export async function stopTracking(db, packageIds) {
  if (!packageIds.length) return 0;
  return db.run(
    "UPDATE packages SET active = false, updated_at = $1 WHERE active AND id = ANY($2::integer[])",
    [now(), packageIds]);
}

/**
 * Save the result of a FedEx check. Adds a tracking_events row only when the status
 * code changed.
 * @param {{ code: string, description?: string, at?: string, location?: string,
 *           estimatedDelivery?: string, deliveredAt?: string }} status
 * @returns {Promise<boolean>} true if the status changed
 */
export function recordTrackingStatus(db, packageId, status) {
  return db.tx(async tx => {
    const pkg = await tx.one("SELECT status_code FROM packages WHERE id = $1", [packageId]);
    if (!pkg) throw new Error(`package ${packageId} not found`);
    const changed = pkg.status_code !== status.code;
    const t = now();
    // A delivered package must get a delivery time, even if FedEx left it out: the package is
    // then no longer checked, and "delivered" for the shipment can go out.
    const deliveredAt = status.deliveredAt ?? (status.code === "DL" ? (status.at ?? t) : null);
    await tx.run(
      `UPDATE packages SET status_code = $1, status_description = $2, status_at = $3,
              estimated_delivery = $4, delivered_at = COALESCE($5, delivered_at),
              last_checked_at = $6, check_error = NULL, updated_at = $6
        WHERE id = $7`,
      [status.code, status.description ?? null, status.at ?? null,
        status.estimatedDelivery ?? null, deliveredAt, t, packageId]);
    if (changed) {
      await tx.run(
        `INSERT INTO tracking_events (package_id, status_code, status_description, event_at, location)
         VALUES ($1, $2, $3, $4, $5)`,
        [packageId, status.code, status.description ?? null, status.at ?? null, status.location ?? null]);
    }
    return changed;
  });
}

/** Save a failed FedEx check so it shows in the admin screen. */
export async function recordTrackingError(db, packageId, message) {
  await db.run("UPDATE packages SET last_checked_at = $1, check_error = $2, updated_at = $1 WHERE id = $3",
    [now(), String(message), packageId]);
}

/** Active tracking numbers of a shipment that are not delivered yet. */
export function undeliveredPackageCount(db, shipmentId) {
  return db.value(
    "SELECT count(*) FROM packages WHERE shipment_id = $1 AND active AND delivered_at IS NULL", [shipmentId]);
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
export async function claimNotification(db, { shipmentId, event, channel, audience = "recipient", contactId = null, recipient }) {
  if (!EVENTS.includes(event)) throw new Error(`Unknown notification event: ${event}`);
  return db.value(
    `INSERT INTO notifications (shipment_id, event, channel, audience, contact_id, recipient)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (shipment_id, event, channel, audience) DO NOTHING
     RETURNING id`,
    [shipmentId, event, channel, audience, contactId, recipient ?? ""]);
}

/**
 * @param {string|null} providerMessageId e.g. SendGrid's X-Message-Id
 * @param {string|null} sentTo the address(es) actually used (may differ from `recipient`)
 */
export async function markNotificationSent(db, id, providerMessageId = null, sentTo = null) {
  await db.run(
    `UPDATE notifications SET status = 'sent', attempts = attempts + 1, provider_message_id = $1,
            sent_to = $2, error = NULL, sent_at = $3, last_attempt_at = $3, claimed_at = NULL WHERE id = $4`,
    [providerMessageId, sentTo, now(), id]);
}

/** A send that won't be retried (e.g. the provider refused the address). */
export async function markNotificationFailed(db, id, message) {
  await db.run(
    `UPDATE notifications SET status = 'failed', attempts = attempts + 1, error = $1,
            last_attempt_at = $2, claimed_at = NULL WHERE id = $3`,
    [String(message), now(), id]);
}

/** Record that a notification was deliberately not sent (e.g. no email address). */
export async function markNotificationSkipped(db, id, reason) {
  await db.run("UPDATE notifications SET status = 'skipped', error = $1, claimed_at = NULL WHERE id = $2",
    [String(reason), id]);
}

// ---------- sending ----------
//
// A sender claims a pending notification (claimed_at) before sending it, so two senders running
// at once can't both send it. A claim older than the lease is treated as abandoned (a crash).

/** Pending notifications of a channel that no other sender is working on, oldest first. */
export function sendableNotifications(db, channel, { limit = 1000, leaseCutoff }) {
  return db.all(
    `SELECT * FROM notifications
      WHERE channel = $1 AND status = 'pending' AND (claimed_at IS NULL OR claimed_at < $2)
      ORDER BY id LIMIT $3`,
    [channel, leaseCutoff, limit]);
}

/** Claim a notification for sending. @returns the row, or null if it's taken or no longer pending */
export function claimForSending(db, id, { at = now(), leaseCutoff }) {
  return db.one(
    `UPDATE notifications SET claimed_at = $1
      WHERE id = $2 AND status = 'pending' AND (claimed_at IS NULL OR claimed_at < $3)
      RETURNING *`,
    [at, id, leaseCutoff]);
}

/** Give a claimed notification back untouched (e.g. the run stopped before sending it). */
export async function releaseNotification(db, id) {
  await db.run("UPDATE notifications SET claimed_at = NULL WHERE id = $1", [id]);
}

/**
 * A send failed in a way worth retrying (rate limit, provider down). It stays pending for the
 * next run, unless this was attempt number maxAttempts: then it is marked failed.
 * @returns {Promise<{ status: string, attempts: number }>}
 */
export function recordSendRetry(db, id, message, maxAttempts) {
  return db.one(
    `UPDATE notifications
        SET attempts = attempts + 1, error = $1, last_attempt_at = $2, claimed_at = NULL,
            status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE status END
      WHERE id = $4 RETURNING status, attempts`,
    [String(message), now(), maxAttempts, id]);
}

/**
 * Resend a failed notification (admin console): it goes back to the queue with a fresh attempt
 * count. The sender still re-checks everything before sending (shipment, account, superseded).
 * requeued_at restarts the "waited too long" clock.
 * @returns {Promise<boolean>} false if it isn't failed (already resent, sent or skipped)
 */
export async function requeueNotification(db, id) {
  return (await db.run(
    `UPDATE notifications
        SET status = 'pending', attempts = 0, error = NULL, claimed_at = NULL, requeued_at = $1
      WHERE id = $2 AND status = 'failed'`,
    [now(), id])) === 1;
}

export function getNotification(db, id) {
  return db.one("SELECT * FROM notifications WHERE id = $1", [id]);
}

/** Events and their status for one audience of a shipment on one channel. */
export function notificationStatuses(db, shipmentId, channel, audience = "recipient") {
  return db.all(
    "SELECT id, event, status FROM notifications WHERE shipment_id = $1 AND channel = $2 AND audience = $3 ORDER BY id",
    [shipmentId, channel, audience]);
}

/** How many notifications of a channel have a status (e.g. pending emails). */
export function countNotifications(db, channel, status) {
  return db.value("SELECT count(*) FROM notifications WHERE channel = $1 AND status = $2", [channel, status]);
}

/** FedEx status changes of a shipment's tracked numbers, newest first. */
export function trackingEventsForShipment(db, shipmentId) {
  return db.all(
    `SELECT e.*, p.tracking_number FROM tracking_events e JOIN packages p ON p.id = e.package_id
      WHERE p.shipment_id = $1 AND p.active ORDER BY e.id DESC`,
    [shipmentId]);
}

/** Failed notifications that can be retried. */
export function failedNotifications(db, maxAttempts = 3) {
  return db.all("SELECT * FROM notifications WHERE status = 'failed' AND attempts < $1 ORDER BY id", [maxAttempts]);
}

/** Events already recorded (any status) for one audience of a shipment on one channel. */
export function notifiedEvents(db, shipmentId, channel, audience = "recipient") {
  return db.column(
    "SELECT event FROM notifications WHERE shipment_id = $1 AND channel = $2 AND audience = $3 ORDER BY id",
    [shipmentId, channel, audience]);
}

/** Notifications waiting to be sent, oldest first. */
export function pendingNotifications(db, channel = null, limit = 500) {
  return db.all(
    `SELECT * FROM notifications WHERE status = 'pending' AND ($1::text IS NULL OR channel = $1)
      ORDER BY id LIMIT $2`,
    [channel, limit]);
}

/** Every notification of a shipment, in order (activity log). */
export function notificationsForShipment(db, shipmentId) {
  return db.all("SELECT * FROM notifications WHERE shipment_id = $1 ORDER BY id", [shipmentId]);
}

// ---------- accounts, customer codes, static contacts ----------
//
// An account holds the notification rules (job post: "rules by FedEx account"): whether the
// shipment recipient gets email and/or texts, for which events, plus static contacts who get
// every shipment's notifications. Pace customer codes are mapped to accounts; unmapped codes
// use the default account (Main). Event lists are null when the app default applies.

const ACCOUNT_COLUMNS = {
  name: "name", isDefault: "is_default", emailEnabled: "email_enabled", smsEnabled: "sms_enabled",
  emailEvents: "email_events", smsEvents: "sms_events", replyTo: "reply_to", notes: "notes",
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
    if (BOOL_FIELDS.has(key)) v = !!v;
    else if (EVENT_FIELDS.has(key)) v = v == null ? null : parseEventList(v, { strict: true }).join(",");
    else if (typeof v === "string") v = v.trim() || null;
    values[column] = v;
  }
  return values;
}

// Table and column names here come from the constants above, never from user input.
function insertRow(db, table, values) {
  const cols = Object.keys(values);
  return db.value(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders(cols.length)}) RETURNING id`,
    Object.values(values));
}

async function updateRow(db, table, id, values) {
  const cols = Object.keys(values);
  const sets = [...cols.map((c, i) => `${c} = $${i + 1}`), `updated_at = $${cols.length + 1}`];
  const changed = await db.run(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = $${cols.length + 2}`,
    [...Object.values(values), now(), id]);
  if (!changed) throw new Error(`${table} ${id} not found`);
}

const eventsOrNull = v => (v == null ? null : parseEventList(v));

function accountFromRow(r) {
  return {
    id: r.id, name: r.name, isDefault: r.is_default,
    emailEnabled: r.email_enabled, smsEnabled: r.sms_enabled,
    emailEvents: eventsOrNull(r.email_events), smsEvents: eventsOrNull(r.sms_events),
    replyTo: r.reply_to, notes: r.notes,
  };
}

function contactFromRow(r) {
  return {
    id: r.id, accountId: r.account_id, name: r.name, email: r.email, mobilePhone: r.mobile_phone,
    emailEnabled: r.email_enabled, smsEnabled: r.sms_enabled,
    emailEvents: eventsOrNull(r.email_events), smsEvents: eventsOrNull(r.sms_events),
    active: r.active, notes: r.notes,
  };
}

/**
 * Create an account. Fields: name, isDefault, emailEnabled (default true), smsEnabled
 * (default false), emailEvents, smsEvents, replyTo (where customers' replies go; null = the
 * app default, EMAIL_REPLY_TO), notes. Making it the default unsets the old default.
 * @returns {Promise<number>} the account's id
 */
export function createAccount(db, fields) {
  return db.tx(async tx => {
    const values = columnValues({ emailEnabled: true, smsEnabled: false, ...fields }, ACCOUNT_COLUMNS);
    if (values.is_default) await tx.run("UPDATE accounts SET is_default = false WHERE is_default");
    return insertRow(tx, "accounts", values);
  });
}

/** Change some of an account's fields (same names as createAccount). */
export function updateAccount(db, id, fields) {
  return db.tx(async tx => {
    const values = columnValues(fields, ACCOUNT_COLUMNS);
    if (values.is_default === false && (await getAccount(tx, id))?.isDefault) {
      throw new Error("Make another account the default instead of unsetting the default one");
    }
    if (values.is_default) await tx.run("UPDATE accounts SET is_default = false WHERE is_default AND id <> $1", [id]);
    await updateRow(tx, "accounts", id, values);
  });
}

/** Delete an account with its customer codes and static contacts (not the default one). */
export async function deleteAccount(db, id) {
  const account = await getAccount(db, id);
  if (!account) throw new Error(`accounts ${id} not found`);
  if (account.isDefault) throw new Error("The default account can't be deleted");
  await db.run("DELETE FROM accounts WHERE id = $1 AND NOT is_default", [id]);
}

export async function getAccount(db, id) {
  const r = await db.one("SELECT * FROM accounts WHERE id = $1", [id]);
  return r ? accountFromRow(r) : null;
}

/** Account names are unique in any case: "bilt" finds "Bilt". */
export async function getAccountByName(db, name) {
  const r = await db.one("SELECT * FROM accounts WHERE lower(name) = lower($1)", [String(name).trim()]);
  return r ? accountFromRow(r) : null;
}

export async function listAccounts(db) {
  return (await db.all("SELECT * FROM accounts ORDER BY is_default DESC, lower(name), id")).map(accountFromRow);
}

/** Send a Pace customer code's shipments to an account (moves it if it was mapped elsewhere). */
export async function mapCustomerCode(db, customerCode, accountId) {
  const code = String(customerCode ?? "").trim();
  if (!code) throw new Error("customer code is empty");
  await db.run(
    `INSERT INTO account_customer_codes (customer_code, account_id) VALUES ($1, $2)
     ON CONFLICT (customer_code) DO UPDATE SET account_id = EXCLUDED.account_id`,
    [code, accountId]);
}

/** Remove a customer code's mapping: its shipments go back to the default account. */
export async function unmapCustomerCode(db, customerCode) {
  await db.run("DELETE FROM account_customer_codes WHERE customer_code = $1", [String(customerCode).trim()]);
}

export function customerCodesForAccount(db, accountId) {
  return db.column(
    "SELECT customer_code FROM account_customer_codes WHERE account_id = $1 ORDER BY customer_code", [accountId]);
}

/** The account for a customer code: the mapped one, else the default. null if there is none. */
export async function accountForCustomerCode(db, customerCode) {
  const code = String(customerCode ?? "").trim();
  const mapped = code
    ? await db.one(
      `SELECT a.* FROM account_customer_codes c JOIN accounts a ON a.id = c.account_id
        WHERE c.customer_code = $1`, [code])
    : null;
  const r = mapped ?? await db.one("SELECT * FROM accounts WHERE is_default");
  return r ? accountFromRow(r) : null;
}

/**
 * Add a static contact to an account. Fields: name, email, mobilePhone, emailEnabled
 * (default: on when there is an email), smsEnabled (default off: texts need the person's
 * consent), emailEvents / smsEvents (default: the account's), active, notes.
 * @returns {Promise<number>} the contact's id
 */
export function addStaticContact(db, accountId, fields) {
  const values = columnValues(
    { emailEnabled: !!String(fields.email ?? "").trim(), smsEnabled: false, ...fields }, CONTACT_COLUMNS);
  return insertRow(db, "static_contacts", { ...values, account_id: accountId });
}

/** Change some of a static contact's fields (same names as addStaticContact). */
export function updateStaticContact(db, id, fields) {
  return updateRow(db, "static_contacts", id, columnValues(fields, CONTACT_COLUMNS));
}

/**
 * Delete a static contact. Their notification history stays (contact_id set to NULL); ids are
 * never reused, so a contact added later never counts as already notified.
 */
export async function deleteStaticContact(db, id) {
  if (!await db.run("DELETE FROM static_contacts WHERE id = $1", [id])) {
    throw new Error(`static_contacts ${id} not found`);
  }
}

export async function getStaticContact(db, id) {
  const r = await db.one("SELECT * FROM static_contacts WHERE id = $1", [id]);
  return r ? contactFromRow(r) : null;
}

export async function listStaticContacts(db, accountId, { activeOnly = false } = {}) {
  return (await db.all(
    `SELECT * FROM static_contacts WHERE account_id = $1 ${activeOnly ? "AND active" : ""} ORDER BY lower(name), id`,
    [accountId])).map(contactFromRow);
}
