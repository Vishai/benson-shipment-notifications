// Decides which notifications a set of tracking changes should produce, and queues them.
// Sending happens later (email: step 6, SMS: step 8) from the 'pending' rows.
//
// Who gets what comes from the shipment's account (see repo.accountForCustomerCode):
//   - the shipment's recipient: email and/or text, if the account turns them on;
//   - each active static contact of the account, for every shipment of that account.
// Each audience gets each event at most once per channel (the duplicate guard), never an
// earlier delivery step after a later one, and "delivered" only when every tracking number
// of the shipment is delivered.
import * as repo from "../db/repo.js";
import { eventForStatus, PROGRESS } from "./events.js";

/**
 * @param {import("../db/index.js").Db} db the database, or the caller's transaction (tx)
 * @param {object[]} changes from runTrackingCheck(): { shipmentId, trackingNumber, to, status? }
 * @param {{ emailEvents: string[], smsEvents: string[], maxEventAgeHours?: number, now?: number }} options
 *   emailEvents / smsEvents: app default events, used when an account doesn't list its own
 *   maxEventAgeHours: a FedEx status older than this when first seen is recorded as skipped,
 *     not sent (first import of old shipments, catching up after downtime). 0 = no limit.
 * @returns {Promise<object[]>} one entry per notification decided:
 *   { notificationId, shipmentId, trackingNumber, event, channel, audience, contactId,
 *     recipient, status, reason }
 *   status: 'pending' (queued to send) or 'skipped' (recorded, not sent, with a reason)
 */
export async function planNotifications(db, changes, options) {
  const { emailEvents, smsEvents, maxEventAgeHours = 0, now = Date.now() } = options;
  const planned = [];
  // Inside a caller's transaction (tx), this runs in it.
  await db.tx(async tx => {
    for (const change of changes) {
      const event = eventForStatus(change.to);
      if (!event) continue;

      // A number no longer tracked (label voided, carrier changed) announces nothing.
      if (change.packageId != null && !(await repo.getPackage(tx, change.packageId))?.active) continue;
      const shipment = await repo.getShipment(tx, change.shipmentId);
      if (!shipment || shipment.deleted) continue;
      // With several tracking numbers, "delivered" waits until all of them are delivered.
      if (event === "delivered" && await repo.undeliveredPackageCount(tx, shipment.id) > 0) continue;

      const account = await repo.accountForCustomerCode(tx, shipment.customer_code);
      if (!account) continue; // no default account configured: nothing to send

      const stale = staleReason(change.status?.at, maxEventAgeHours, now);
      for (const a of await audiences(tx, account, shipment, { emailEvents, smsEvents })) {
        if (!a.enabled || !a.events.includes(event)) continue;
        if (isBehind(event, await repo.notifiedEvents(tx, shipment.id, a.channel, a.audience))) continue;

        const id = await repo.claimNotification(tx, {
          shipmentId: shipment.id, event, channel: a.channel, audience: a.audience,
          contactId: a.contactId, recipient: a.recipient,
        });
        if (id == null) continue; // already sent or queued: the duplicate guard

        const reason = stale ?? (a.recipient ? null : a.missing);
        if (reason) await repo.markNotificationSkipped(tx, id, reason);
        planned.push({
          notificationId: id, shipmentId: shipment.id, trackingNumber: change.trackingNumber,
          event, channel: a.channel, audience: a.audience, contactId: a.contactId,
          recipient: a.recipient ?? null, status: reason ? "skipped" : "pending", reason,
        });
      }
    }
  });
  return planned;
}

/**
 * Plan a shipment's "delivered" message if it is now due without a new FedEx status: call it
 * after tracking numbers were stopped (voided label in a newer export, or not delivered within
 * TRACK_MAX_AGE_DAYS). If every number still tracked is delivered, "delivered" goes out, timed
 * by the latest delivery (so the age limit still applies). The duplicate guard stops repeats.
 * @param {object} options as for planNotifications
 * @returns {Promise<object[]>} as planNotifications
 */
export async function planCompletedDelivery(db, shipmentId, options) {
  const tracked = (await repo.getPackages(db, shipmentId)).filter(p => p.active);
  if (!tracked.length || tracked.some(p => !p.delivered_at)) return [];
  const time = p => Date.parse(p.delivered_at) || 0;
  const last = tracked.reduce((a, b) => (time(b) > time(a) ? b : a));
  return planNotifications(db, [{
    packageId: last.id, shipmentId, trackingNumber: last.tracking_number, from: last.status_code,
    to: "DL", status: { code: "DL", at: last.status_at ?? last.delivered_at },
  }], options);
}

/** One planned notification as a log line. */
export function describePlanned(p) {
  return `${p.event} by ${p.channel} to ${p.audience} for ${p.trackingNumber}: `
    + (p.status === "pending" ? "queued" : `skipped (${p.reason})`);
}

/** Everyone a shipment's notifications can go to, one entry per person and channel. */
async function audiences(db, account, shipment, defaults) {
  const accountEmailEvents = account.emailEvents ?? defaults.emailEvents;
  const accountSmsEvents = account.smsEvents ?? defaults.smsEvents;
  const list = [
    { audience: "recipient", contactId: null, channel: "email", enabled: account.emailEnabled,
      events: accountEmailEvents, recipient: shipment.email, missing: "no email address" },
    { audience: "recipient", contactId: null, channel: "sms", enabled: account.smsEnabled,
      events: accountSmsEvents, recipient: shipment.mobile_phone, missing: "no mobile number" },
  ];
  for (const c of await repo.listStaticContacts(db, account.id, { activeOnly: true })) {
    const audience = repo.contactAudience(c.id);
    list.push(
      { audience, contactId: c.id, channel: "email", enabled: c.emailEnabled,
        events: c.emailEvents ?? accountEmailEvents, recipient: c.email,
        missing: `static contact ${c.name} has no email address` },
      { audience, contactId: c.id, channel: "sms", enabled: c.smsEnabled,
        events: c.smsEvents ?? accountSmsEvents, recipient: c.mobilePhone,
        missing: `static contact ${c.name} has no mobile number` },
    );
  }
  return list;
}

/** True if a later delivery step was already notified, so this one is out of date. */
function isBehind(event, alreadyNotified) {
  const rank = PROGRESS.indexOf(event);
  if (rank === -1) return false; // held_at_location, exception: outside the progress order
  return alreadyNotified.some(e => PROGRESS.indexOf(e) > rank);
}

/** Why a status is too old to announce, or null if it is recent enough (or its time unknown). */
function staleReason(at, maxEventAgeHours, now) {
  if (!(maxEventAgeHours > 0) || !at) return null;
  const time = Date.parse(at);
  if (Number.isNaN(time)) return null;
  const hours = (now - time) / 3_600_000;
  return hours > maxEventAgeHours
    ? `FedEx status is ${Math.floor(hours)} hours old (limit ${maxEventAgeHours}), too late to announce`
    : null;
}
