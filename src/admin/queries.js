// Read-only queries for the admin console screens (dashboard, activity, shipment detail).
// Changes go through src/db/repo.js, like the rest of the app.

const hoursAgo = (at, h) => new Date(at - h * 3_600_000).toISOString();

/** Figures and health signals for the dashboard. */
export async function dashboard(db, { at = Date.now() } = {}) {
  const since24h = hoursAgo(at, 24), since7d = hoursAgo(at, 24 * 7);
  const [lastImport, lastGoodImportAt, failedImports7d, lastCheckAt, tracked, trackingErrors, shipments,
    deliveredLast24h, email, sms] = await Promise.all([
    db.one("SELECT file_name, imported_at, shipments_count, error FROM import_files ORDER BY id DESC LIMIT 1"),
    db.value("SELECT max(imported_at) FROM import_files WHERE error IS NULL"),
    db.value("SELECT count(*) FROM import_files WHERE error IS NOT NULL AND imported_at >= $1", [since7d]),
    db.value("SELECT max(last_checked_at) FROM packages"),
    db.value(
      `SELECT count(*) FROM packages p JOIN shipments s ON s.id = p.shipment_id
        WHERE p.active AND p.delivered_at IS NULL AND NOT s.deleted`),
    db.value("SELECT count(*) FROM packages WHERE active AND delivered_at IS NULL AND check_error IS NOT NULL"),
    db.value("SELECT count(*) FROM shipments"),
    // delivered_at is FedEx's text (with the shipper's offset): only well-formed times are compared.
    db.value(
      `SELECT count(*) FROM packages
        WHERE delivered_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}'
          AND delivered_at::timestamptz >= $1`, [since24h]),
    channelCounts(db, "email", since24h, since7d),
    channelCounts(db, "sms", since24h, since7d),
  ]);
  return {
    lastImport, lastGoodImportAt, failedImports7d, lastCheckAt, tracked, trackingErrors, shipments,
    deliveredLast24h, email, sms,
  };
}

function channelCounts(db, channel, since24h, since7d) {
  return db.one(
    `SELECT count(*) FILTER (WHERE status = 'sent' AND sent_at >= $2) AS "sent24h",
            count(*) FILTER (WHERE status = 'sent' AND sent_at >= $3) AS "sent7d",
            count(*) FILTER (WHERE status = 'pending') AS "pending",
            count(*) FILTER (WHERE status = 'failed') AS "failed",
            count(*) FILTER (WHERE status = 'skipped' AND created_at >= $2) AS "skipped24h"
       FROM notifications WHERE channel = $1`,
    [channel, since24h, since7d]);
}

export const ACTIVITY_PAGE_SIZE = 50;

/** "%term%" for LIKE, with LIKE's own wildcards (\ % _) taken literally. */
const likePattern = term => `%${term.replace(/[\\%_]/g, c => `\\${c}`)}%`;

/**
 * Notifications, newest first, with their shipment. Filters: status, channel, and q (matches a
 * tracking number, Pace job, web order number, recipient name or email address; any case).
 */
export async function activity(db, { status = "", channel = "", q = "", page = 1 } = {}) {
  const where = [], params = [];
  const param = v => { params.push(v); return `$${params.length}`; };
  if (["pending", "sent", "failed", "skipped"].includes(status)) where.push(`n.status = ${param(status)}`);
  if (["email", "sms"].includes(channel)) where.push(`n.channel = ${param(channel)}`);
  const term = String(q ?? "").trim();
  if (term) {
    const like = param(likePattern(term));
    const tn = param(term.replace(/\s+/g, ""));
    where.push(`(s.job ILIKE ${like} OR s.dsf_order_id ILIKE ${like}
      OR s.recipient_name ILIKE ${like} OR n.recipient ILIKE ${like} OR n.sent_to ILIKE ${like}
      OR EXISTS (SELECT 1 FROM packages p WHERE p.shipment_id = s.id AND p.tracking_number = ${tn}))`);
  }
  const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const from = `FROM notifications n JOIN shipments s ON s.id = n.shipment_id
    LEFT JOIN static_contacts c ON c.id = n.contact_id`;
  const total = await db.value(`SELECT count(*) ${from} ${filter}`, params);
  const pages = Math.max(1, Math.ceil(total / ACTIVITY_PAGE_SIZE));
  const current = Math.min(Math.max(1, Math.floor(Number(page)) || 1), pages);
  const limit = param(ACTIVITY_PAGE_SIZE), offset = param((current - 1) * ACTIVITY_PAGE_SIZE);
  const rows = await db.all(
    `SELECT n.*, s.job, s.dsf_order_id, s.recipient_name, c.name AS contact_name,
            (SELECT string_agg(p.tracking_number, ', ' ORDER BY p.id) FROM packages p
              WHERE p.shipment_id = s.id AND p.active) AS tracking_numbers
       ${from} ${filter} ORDER BY n.id DESC LIMIT ${limit} OFFSET ${offset}`,
    params);
  return { rows, total, page: current, pages };
}

/** One shipment with its packages, FedEx status changes and notifications. */
export async function shipmentDetail(db, id) {
  const shipment = await db.one("SELECT * FROM shipments WHERE id = $1", [id]);
  if (!shipment) return null;
  const [packages, events, notifications] = await Promise.all([
    db.all("SELECT * FROM packages WHERE shipment_id = $1 ORDER BY id", [id]),
    db.all(
      `SELECT e.*, p.tracking_number FROM tracking_events e JOIN packages p ON p.id = e.package_id
        WHERE p.shipment_id = $1 ORDER BY e.id DESC`, [id]),
    db.all(
      `SELECT n.*, c.name AS contact_name FROM notifications n
         LEFT JOIN static_contacts c ON c.id = n.contact_id
        WHERE n.shipment_id = $1 ORDER BY n.id DESC`, [id]),
  ]);
  return { shipment, packages, events, notifications };
}

/** Shipments per customer code of an account (codes with no shipments yet show 0). */
export function codeShipmentCounts(db, accountId) {
  return db.all(
    `SELECT c.customer_code, (SELECT count(*) FROM shipments s WHERE s.customer_code = c.customer_code) AS shipments
       FROM account_customer_codes c WHERE c.account_id = $1 ORDER BY c.customer_code`,
    [accountId]);
}

/** Customer codes seen in imports that aren't mapped to any account (they use the default account). */
export function unmappedCustomerCodes(db, limit = 50) {
  return db.all(
    `SELECT s.customer_code, count(*) AS shipments, max(s.created_at) AS last_seen
       FROM shipments s
      WHERE s.customer_code IS NOT NULL AND s.customer_code <> ''
        AND NOT EXISTS (SELECT 1 FROM account_customer_codes c WHERE c.customer_code = s.customer_code)
      GROUP BY s.customer_code ORDER BY shipments DESC, s.customer_code LIMIT $1`,
    [limit]);
}

/** Which account a customer code is mapped to (null = not mapped). */
export function accountOfCode(db, code) {
  return db.one(
    `SELECT a.id, a.name FROM account_customer_codes c JOIN accounts a ON a.id = c.account_id
      WHERE c.customer_code = $1`, [String(code ?? "").trim()]);
}

/** Number of active static contacts per account id. */
export async function contactCounts(db) {
  const rows = await db.all("SELECT account_id, count(*) AS n FROM static_contacts WHERE active GROUP BY account_id");
  return Object.fromEntries(rows.map(r => [r.account_id, r.n]));
}

export async function codeCounts(db) {
  const rows = await db.all("SELECT account_id, count(*) AS n FROM account_customer_codes GROUP BY account_id");
  return Object.fromEntries(rows.map(r => [r.account_id, r.n]));
}
