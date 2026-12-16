// Sends the queued ('pending') email notifications.
//
// Each email is checked again just before it goes out, because things can change after it was
// queued: the shipment deleted in Pace, its tracking number voided or replaced, a static contact
// removed or switched off, the account's settings changed, the address corrected in Pace, or a
// later update (e.g. "delivered") already queued. An email that has waited too long (the sender
// was off or down) is skipped rather than sent late.
import * as repo from "../db/repo.js";
import { eventForStatus, PROGRESS } from "../notifications/events.js";
import { parseEmailAddresses } from "./format.js";
import { renderEmail, STEP_OF_EVENT, TEMPLATE_EVENTS } from "./templates.js";

export const LEASE_MINUTES = 10; // a claim older than this is treated as abandoned (sender crashed)
const MAX_FAILURES_IN_A_ROW = 3; // SendGrid down or rate-limiting: stop the run, retry next time

/**
 * @param {import("../db/index.js").Db} db
 * @param {{ send: Function }|null} mailer from createSendGridClient (null for a dry run)
 * @param {object} options
 * @param {'live'|'dry-run'|'sandbox'} [options.mode] live: send and record. dry-run: send nothing,
 *   change nothing, report what would happen. sandbox: send through SendGrid's sandbox (checks the
 *   key and settings, delivers nothing) and change nothing.
 * @param {{ email: string, name?: string }} [options.from]
 * @param {string|null} [options.replyTo] where replies go when the shipment's account has no reply
 *   address of its own (EMAIL_REPLY_TO); null = to the from address
 * @param {string|null} [options.redirectTo] testing: send every email here instead (subject says
 *   who it was for); recorded as sent, to this address
 * @param {string[]} [options.emailEvents] app default events, for accounts that don't list their own
 * @param {number} [options.limit] most emails considered in one run
 * @param {number} [options.maxAttempts] failed sends before giving up on an email
 * @param {number} [options.maxQueuedHours] an email still waiting after this long is skipped (0 = no limit)
 * @param {string} [options.logoUrl] [options.accountTeamEmail] passed to the templates
 * @param {number} [options.now] ms, for tests
 * @returns {Promise<{ considered: number, sent: number, skipped: number, failed: number,
 *   retrying: number, aborted: string|null, results: object[] }>}
 */
export async function runEmailSender(db, mailer, options = {}) {
  const {
    mode = "live", from, replyTo = null, redirectTo = null, emailEvents = null, limit = 1000,
    maxAttempts = 5, maxQueuedHours = 48, logoUrl, accountTeamEmail, now = Date.now(),
  } = options;
  if (!["live", "dry-run", "sandbox"].includes(mode)) throw new Error(`Unknown sender mode "${mode}"`);
  const sending = mode !== "dry-run";
  const recording = mode === "live";
  if (sending && !mailer) throw new Error("A mailer is needed to send");
  if (sending && !from?.email) throw new Error("A from address is needed (EMAIL_FROM)");

  const summary = { considered: 0, sent: 0, skipped: 0, failed: 0, retrying: 0, aborted: null, results: [] };
  const leaseCutoff = new Date(now - LEASE_MINUTES * 60_000).toISOString();
  const at = new Date(now).toISOString();
  let failuresInARow = 0;

  for (const row of await repo.sendableNotifications(db, "email", { limit, leaseCutoff })) {
    const n = recording ? await repo.claimForSending(db, row.id, { at, leaseCutoff }) : row;
    if (!n) continue; // another sender took it, or it was settled meanwhile
    summary.considered++;
    const base = { id: n.id, shipmentId: n.shipment_id, event: n.event, audience: n.audience };

    let plan;
    try {
      plan = await prepareEmail(db, n, { now, maxQueuedHours, emailEvents, logoUrl, accountTeamEmail, redirectTo, replyTo });
    } catch (err) { // a bug or bad data: keep it for a later run (up to maxAttempts)
      const message = `could not build the email: ${err.message}`;
      const r = recording ? await repo.recordSendRetry(db, n.id, message, maxAttempts) : { status: "pending" };
      summary[r.status === "failed" ? "failed" : "retrying"]++;
      summary.results.push({ ...base, status: r.status === "failed" ? "failed" : "retrying", reason: message });
      continue;
    }

    if (plan.skip) {
      if (recording) await repo.markNotificationSkipped(db, n.id, plan.skip);
      summary.skipped++;
      summary.results.push({ ...base, status: "skipped", reason: plan.skip });
      continue;
    }
    const result = { ...base, to: plan.to, replyTo: plan.replyTo, subject: plan.email.subject };
    if (!sending) {
      summary.results.push({ ...result, status: "would send" });
      continue;
    }

    try {
      const { messageId } = await mailer.send({
        to: plan.to, from, replyTo: plan.replyTo,
        subject: plan.email.subject, text: plan.email.text, html: plan.email.html,
        categories: ["shipment-notification", n.event],
        customArgs: { notification_id: n.id },
      });
      failuresInARow = 0;
      if (recording) await repo.markNotificationSent(db, n.id, messageId, plan.to.join(", "));
      summary.sent++;
      summary.results.push({ ...result, status: recording ? "sent" : "accepted by SendGrid sandbox", messageId });
    } catch (err) {
      const kind = err.kind ?? "transient";
      if (kind === "auth") { // every send would fail the same way: stop, keep the email as it was
        if (recording) await repo.releaseNotification(db, n.id);
        summary.aborted = err.message;
        summary.results.push({ ...result, status: "not sent", reason: err.message });
        break;
      }
      if (kind === "rejected") {
        if (recording) await repo.markNotificationFailed(db, n.id, err.message);
        summary.failed++;
        summary.results.push({ ...result, status: "failed", reason: err.message });
        continue;
      }
      const r = recording ? await repo.recordSendRetry(db, n.id, err.message, maxAttempts) : { status: "pending" };
      summary[r.status === "failed" ? "failed" : "retrying"]++;
      summary.results.push({ ...result, status: r.status === "failed" ? "failed" : "retrying", reason: err.message });
      if (++failuresInARow >= MAX_FAILURES_IN_A_ROW) {
        summary.aborted = `stopped after ${failuresInARow} failed sends in a row (last: ${err.message})`;
        break;
      }
    }
  }
  return summary;
}

/**
 * Decide whether a queued email should still go out, to whom, where replies go, and build it.
 * Replies go to the account's reply address, else to `replyTo` (the app default), else to the
 * from address (replyTo null). Test redirects keep the reply address, so they look like the real email.
 * @returns {Promise<{ skip: string }|{ to: string[], replyTo: string|null, email: object, intendedFor?: string[] }>}
 */
export async function prepareEmail(db, n, { now = Date.now(), maxQueuedHours = 0, emailEvents = null, logoUrl, accountTeamEmail, redirectTo, replyTo = null } = {}) {
  if (!TEMPLATE_EVENTS.includes(n.event)) return { skip: `no email template for "${n.event}"` };

  const shipment = await repo.getShipment(db, n.shipment_id);
  if (!shipment) return { skip: "shipment no longer exists" };
  if (shipment.deleted) return { skip: "shipment was deleted in Pace before sending" };
  const packages = (await repo.getPackages(db, shipment.id)).filter(p => p.active);
  if (!packages.length) return { skip: "the shipment's tracking number was removed or replaced before sending" };

  if (maxQueuedHours > 0) {
    // A resent notification (admin console) counts from when it was resent.
    const hours = (now - Date.parse(n.requeued_at ?? n.created_at)) / 3_600_000;
    if (hours > maxQueuedHours) {
      return { skip: `waited ${Math.floor(hours)} hours to be sent (limit ${maxQueuedHours}), too late to send` };
    }
  }

  const later = supersededBy(n, await repo.notificationStatuses(db, shipment.id, "email", n.audience));
  if (later) return { skip: `out of date: "${later}" is already sent or queued` };

  // Who it goes to, with the settings as they are now.
  const account = await repo.accountForCustomerCode(db, shipment.customer_code);
  if (!account) return { skip: "no account for this shipment (no default account)" };
  const accountEvents = account.emailEvents ?? emailEvents;
  let address;
  const isContact = n.audience !== "recipient";
  if (!isContact) {
    if (!account.emailEnabled) return { skip: `email to recipients is turned off for account ${account.name}` };
    if (accountEvents && !accountEvents.includes(n.event)) return { skip: `"${n.event}" emails are turned off for account ${account.name}` };
    address = shipment.email;
  } else {
    const contact = n.contact_id != null ? await repo.getStaticContact(db, n.contact_id) : null;
    if (!contact) return { skip: "static contact was removed before sending" };
    if (contact.accountId !== account.id) return { skip: `static contact ${contact.name} is not on this shipment's account (${account.name}) any more` };
    if (!contact.active) return { skip: `static contact ${contact.name} is inactive` };
    if (!contact.emailEnabled) return { skip: `email is turned off for static contact ${contact.name}` };
    const events = contact.emailEvents ?? accountEvents;
    if (events && !events.includes(n.event)) return { skip: `"${n.event}" emails are turned off for static contact ${contact.name}` };
    address = contact.email;
  }
  const { valid, invalid } = parseEmailAddresses(address);
  if (!valid.length) return { skip: invalid.length ? `invalid email address: ${invalid.join(", ")}` : "no email address" };

  const email = renderEmail(n.event, await emailData(db, shipment, packages, isContact), { logoUrl, accountTeamEmail });
  const replies = account.replyTo ?? replyTo ?? null;
  if (redirectTo) {
    email.subject = `[TEST for ${valid.join(", ")}] ${email.subject}`;
    return { to: [redirectTo], replyTo: replies, email, intendedFor: valid };
  }
  return { to: valid, replyTo: replies, email };
}

/**
 * A queued email that a later update has made pointless: "delivered" makes every other update
 * moot, and a later delivery step makes an earlier one moot ("in transit" after "out for delivery").
 * Happens when both were queued before the sender ran (e.g. it was down for a while).
 * @returns {string|null} the later event
 */
function supersededBy(n, statuses) {
  const others = statuses.filter(s => s.id !== n.id && (s.status === "pending" || s.status === "sent"));
  if (n.event !== "delivered" && others.some(s => s.event === "delivered")) return "delivered";
  const rank = PROGRESS.indexOf(n.event);
  if (rank === -1) return null;
  return others.find(s => PROGRESS.indexOf(s.event) > rank)?.event ?? null;
}

/** What the template shows, from the shipment as it is now. */
export async function emailData(db, shipment, packages, isContact) {
  const events = await repo.trackingEventsForShipment(db, shipment.id);
  let progress = 0;
  for (const e of events) {
    const step = STEP_OF_EVENT[eventForStatus(e.status_code)];
    if (step != null) progress = Math.max(progress, step);
  }
  const lastException = events.find(e => eventForStatus(e.status_code) === "exception");
  const latest = field => packages.map(p => p[field]).filter(Boolean)
    .sort((a, b) => (Date.parse(b) || 0) - (Date.parse(a) || 0))[0] ?? null;
  const contactName = [shipment.contact_first_name, shipment.contact_last_name].filter(Boolean).join(" ");
  return {
    audience: isContact ? "contact" : "recipient",
    // DSF (web store) order number when there is one, otherwise the Pace job number.
    orderNumber: shipment.dsf_order_id || shipment.job,
    trackingNumbers: packages.map(p => p.tracking_number),
    shipTo: { name: shipment.recipient_name || contactName, city: shipment.city, state: shipment.state },
    estimatedDelivery: latest("estimated_delivery"),
    deliveredAt: latest("delivered_at"),
    statusDescription: lastException?.status_description ?? null,
    progress,
  };
}

/** One sender result as a log line. A dry run also says where replies would go. */
export function describeSendResult(r) {
  const who = r.to ? ` to ${r.to.join(", ")}` : "";
  const replies = r.status === "would send" ? `, replies to ${r.replyTo ?? "the from address"}` : "";
  const why = r.reason ? ` (${r.reason})` : "";
  return `#${r.id} ${r.event} for ${r.audience}${who}${replies}: ${r.status}${why}`;
}
