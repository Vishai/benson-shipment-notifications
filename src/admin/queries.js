// Read-only queries for the admin console screens (dashboard, activity, shipment detail).
// Changes go through src/db/repo.js, like the rest of the app.

const hoursAgo = (at, h) => new Date(at - h * 3_600_000).toISOString();

/** Figures and health signals for the dashboard. */
export function dashboard(db, { at = Date.now() } = {}) {
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const count = (sql, ...p) => db.prepare(sql).pluck().get(...p);
  const since24h = hoursAgo(at, 24), since7d = hoursAgo(at, 24 * 7);
  return {
    lastImport: one("SELECT file_name, imported_at, shipments_count, error FROM import_files ORDER BY id DESC LIMIT 1") ?? null,
    lastGoodImportAt: count("SELECT MAX(imported_at) FROM import_files WHERE error IS NULL"),
    failedImports7d: count("SELECT COUNT(*) FROM import_files WHERE error IS NOT NULL AND imported_at >= ?", since7d),
    lastCheckAt: count("SELECT MAX(last_checked_at) FROM packages"),
    tracked: count(
      `SELECT COUNT(*) FROM packages p JOIN shipments s ON s.id = p.shipment_id
        WHERE p.active = 1 AND p.delivered_at IS NULL AND s.deleted = 0`),
    trackingErrors: count(
      "SELECT COUNT(*) FROM packages WHERE active = 1 AND delivered_at IS NULL AND check_error IS NOT NULL"),
    shipments: count("SELECT COUNT(*) FROM shipments"),
    deliveredLast24h: count("SELECT COUNT(*) FROM packages WHERE delivered_at >= ?", since24h),
    email: channelCounts(db, "email", since24h, since7d),
    sms: channelCounts(db, "sms", since24h, since7d),
  };
}

function channelCounts(db, channel, since24h, since7d) {
  const count = (sql, ...p) => db.prepare(sql).pluck().get(...p);
  return {
    sent24h: count("SELECT COUNT(*) FROM notifications WHERE channel = ? AND status = 'sent' AND sent_at >= ?", channel, since24h),
    sent7d: count("SELECT COUNT(*) FROM notifications WHERE channel = ? AND status = 'sent' AND sent_at >= ?", channel, since7d),
    pending: count("SELECT COUNT(*) FROM notifications WHERE channel = ? AND status = 'pending'", channel),
    failed: count("SELECT COUNT(*) FROM notifications WHERE channel = ? AND status = 'failed'", channel),
    skipped24h: count(
      "SELECT COUNT(*) FROM notifications WHERE channel = ? AND status = 'skipped' AND created_at >= ?", channel, since24h),
  };
}

export const ACTIVITY_PAGE_SIZE = 50;

/**
 * Notifications, newest first, with their shipment. Filters: status, channel, and q (matches a
 * tracking number, Pace job, web order number, recipient name or email address).
 */
export function activity(db, { status = "", channel = "", q = "", page = 1 } = {}) {
  const where = [], params = {};
  if (["pending", "sent", "failed", "skipped"].includes(status)) { where.push("n.status = @status"); params.status = status; }
  if (["email", "sms"].includes(channel)) { where.push("n.channel = @channel"); params.channel = channel; }
  const term = String(q ?? "").trim();
  if (term) {
    params.like = `%${term.replace(/[\\%_]/g, c => "\\" + c)}%`;
    params.tn = term.replace(/\s+/g, "");
    where.push(`(s.job LIKE @like ESCAPE '\\' OR s.dsf_order_id LIKE @like ESCAPE '\\'
      OR s.recipient_name LIKE @like ESCAPE '\\' OR n.recipient LIKE @like ESCAPE '\\'
      OR n.sent_to LIKE @like ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM packages p WHERE p.shipment_id = s.id AND p.tracking_number = @tn))`);
  }
  const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const from = `FROM notifications n JOIN shipments s ON s.id = n.shipment_id
    LEFT JOIN static_contacts c ON c.id = n.contact_id`;
  const total = db.prepare(`SELECT COUNT(*) ${from} ${filter}`).pluck().get(params);
  const pages = Math.max(1, Math.ceil(total / ACTIVITY_PAGE_SIZE));
  const current = Math.min(Math.max(1, Math.floor(Number(page)) || 1), pages);
  const rows = db.prepare(
    `SELECT n.*, s.job, s.dsf_order_id, s.recipient_name, c.name AS contact_name,
            (SELECT GROUP_CONCAT(p.tracking_number, ', ') FROM packages p
              WHERE p.shipment_id = s.id AND p.active = 1) AS tracking_numbers
       ${from} ${filter} ORDER BY n.id DESC LIMIT @limit OFFSET @offset`
  ).all({ ...params, limit: ACTIVITY_PAGE_SIZE, offset: (current - 1) * ACTIVITY_PAGE_SIZE });
  return { rows, total, page: current, pages };
}

/** One shipment with its packages, FedEx status changes and notifications. */
export function shipmentDetail(db, id) {
  const shipment = db.prepare("SELECT * FROM shipments WHERE id = ?").get(id);
  if (!shipment) return null;
  return {
    shipment,
    packages: db.prepare("SELECT * FROM packages WHERE shipment_id = ? ORDER BY id").all(id),
    events: db.prepare(
      `SELECT e.*, p.tracking_number FROM tracking_events e JOIN packages p ON p.id = e.package_id
        WHERE p.shipment_id = ? ORDER BY e.id DESC`).all(id),
    notifications: db.prepare(
      `SELECT n.*, c.name AS contact_name FROM notifications n
         LEFT JOIN static_contacts c ON c.id = n.contact_id
        WHERE n.shipment_id = ? ORDER BY n.id DESC`).all(id),
  };
}

/** Shipments per customer code of an account (codes with no shipments yet show 0). */
export function codeShipmentCounts(db, accountId) {
  return db.prepare(
    `SELECT c.customer_code, (SELECT COUNT(*) FROM shipments s WHERE s.customer_code = c.customer_code) AS shipments
       FROM account_customer_codes c WHERE c.account_id = ? ORDER BY c.customer_code`
  ).all(accountId);
}

/** Customer codes seen in imports that aren't mapped to any account (they use the default account). */
export function unmappedCustomerCodes(db, limit = 50) {
  return db.prepare(
    `SELECT s.customer_code, COUNT(*) AS shipments, MAX(s.created_at) AS last_seen
       FROM shipments s
      WHERE s.customer_code IS NOT NULL AND s.customer_code <> ''
        AND NOT EXISTS (SELECT 1 FROM account_customer_codes c WHERE c.customer_code = s.customer_code)
      GROUP BY s.customer_code ORDER BY shipments DESC LIMIT ?`
  ).all(limit);
}

/** Which account a customer code is mapped to (null = not mapped). */
export function accountOfCode(db, code) {
  return db.prepare(
    `SELECT a.id, a.name FROM account_customer_codes c JOIN accounts a ON a.id = c.account_id
      WHERE c.customer_code = ?`).get(String(code ?? "").trim()) ?? null;
}

/** Number of active static contacts per account id. */
export function contactCounts(db) {
  return Object.fromEntries(db.prepare(
    "SELECT account_id, COUNT(*) AS n FROM static_contacts WHERE active = 1 GROUP BY account_id").all()
    .map(r => [r.account_id, r.n]));
}

export function codeCounts(db) {
  return Object.fromEntries(db.prepare(
    "SELECT account_id, COUNT(*) AS n FROM account_customer_codes GROUP BY account_id").all()
    .map(r => [r.account_id, r.n]));
}
