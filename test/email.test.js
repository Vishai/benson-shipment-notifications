import { test } from "node:test";
import assert from "node:assert/strict";
import * as repo from "../src/db/repo.js";
import { DEFAULT_EVENTS } from "../src/notifications/events.js";
import { planNotifications } from "../src/notifications/planner.js";
import { formatDate, formatDateTime, parseEmailAddresses, fedexTrackingUrl, escapeHtml } from "../src/email/format.js";
import { renderEmail, trackerSteps, TEMPLATE_EVENTS } from "../src/email/templates.js";
import { createSendGridClient, EmailSendError, mailBody } from "../src/email/sendgrid.js";
import { describeSendResult, runEmailSender, LEASE_MINUTES } from "../src/email/sender.js";
import { secondConnection, testDb } from "./helpers/db.js";

// ---------- formatting ----------

test("FedEx times are shown as the local date and time FedEx gives; UTC times in Eastern time", () => {
  assert.equal(formatDateTime("2026-12-10T14:14:00-05:00"), "Thursday, December 10 at 2:14 PM");
  assert.equal(formatDateTime("2026-12-10T09:05:00-06:00"), "Thursday, December 10 at 9:05 AM");
  assert.equal(formatDateTime("2026-12-10T00:00:00-05:00"), "Thursday, December 10", "midnight = date only");
  assert.equal(formatDate("2026-12-18"), "Friday, December 18");
  assert.equal(formatDateTime("2026-12-11T03:30:00.000Z"), "Thursday, December 10 at 10:30 PM", "UTC → Eastern");
  for (const bad of [null, "", "soon", "2026-13-01"]) assert.equal(formatDate(bad), null, String(bad));
});

test("email addresses: several in one Pace field, invalid ones reported", () => {
  assert.deepEqual(parseEmailAddresses(" a@example.com; B@Example.com ,a@example.com"),
    { valid: ["a@example.com", "B@Example.com"], invalid: [] });
  assert.deepEqual(parseEmailAddresses("office at example dot com"), { valid: [], invalid: ["office", "at", "example", "dot", "com"] });
  assert.deepEqual(parseEmailAddresses(null), { valid: [], invalid: [] });
  assert.equal(fedexTrackingUrl(" 1234 "), "https://www.fedex.com/fedextrack/?trknbr=1234");
  assert.equal(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
});

// ---------- templates ----------

const SAMPLE = {
  orderNumber: "123456",
  trackingNumbers: ["123456789012"],
  shipTo: { name: "Maple Grove Apartments", city: "Atlanta", state: "GA" },
  estimatedDelivery: "2026-12-14T00:00:00-05:00",
  deliveredAt: "2026-12-14T14:14:00-05:00",
  statusDescription: "Customer not available or business closed",
  progress: 2,
};

test("every event has a complete email: subject, HTML and text, nothing left blank", () => {
  for (const event of TEMPLATE_EVENTS) {
    for (const data of [SAMPLE, {}]) {
      const e = renderEmail(event, data);
      for (const [part, value] of Object.entries(e)) {
        assert.ok(value.length > 0, `${event} ${part}`);
        assert.doesNotMatch(value, /undefined|NaN|\[object|\bnull\b/, `${event} ${part}`);
      }
      assert.match(e.html, /^<!DOCTYPE html>/);
      assert.match(e.html, /\(800\) 737-4434/);
      assert.match(e.text, /6195 Shiloh Rd, Alpharetta GA 30005/);
    }
  }
  assert.throws(() => renderEmail("cancelled", SAMPLE), /No email template for event "cancelled"/);
});

test("subjects carry the order number (so different orders don't thread together)", () => {
  assert.equal(renderEmail("in_transit", SAMPLE).subject, "Your Benson order #123456 is on its way");
  assert.equal(renderEmail("delivered", { ...SAMPLE, orderNumber: null }).subject, "Your Benson order has been delivered");
  assert.equal(renderEmail("out_for_delivery", { ...SAMPLE, audience: "contact" }).subject,
    "Benson shipment #123456 to Maple Grove Apartments is out for delivery");
});

test("the details: tracking link, dates, FedEx's reason, ship-to", () => {
  const transit = renderEmail("in_transit", SAMPLE);
  assert.match(transit.html, /href="https:\/\/www\.fedex\.com\/fedextrack\/\?trknbr=123456789012"/);
  assert.match(transit.html, /Track Your Package/);
  assert.match(transit.html, /Order #: 123456/);
  assert.match(transit.text, /expected to arrive Monday, December 14/);
  assert.match(transit.text, /Shipping to: Maple Grove Apartments, Atlanta, GA/);

  const delivered = renderEmail("delivered", SAMPLE);
  assert.match(delivered.text, /FedEx delivered your order on Monday, December 14 at 2:14 PM/);
  assert.match(delivered.html, /View Delivery Details/);
  assert.doesNotMatch(delivered.text, /Estimated delivery/, "no estimate once delivered");

  const exception = renderEmail("exception", SAMPLE);
  assert.match(exception.text, /FedEx update: Customer not available or business closed/);
  assert.doesNotMatch(renderEmail("in_transit", SAMPLE).text, /FedEx update/);
});

test("several tracking numbers: each is a link, no single 'track' button", () => {
  const e = renderEmail("in_transit", { ...SAMPLE, trackingNumbers: ["111111111111", "222222222222"] });
  assert.match(e.html, /trknbr=111111111111/);
  assert.match(e.html, /trknbr=222222222222/);
  assert.doesNotMatch(e.html, /Track Your Package/);
  assert.match(e.text, /Tracking numbers: 111111111111, 222222222222/);
});

test("text from Pace is escaped in the HTML", () => {
  const e = renderEmail("in_transit", { ...SAMPLE, shipTo: { name: `<script>alert(1)</script> & "Co"` }, orderNumber: "<b>1</b>" });
  assert.doesNotMatch(e.html, /<script>alert/);
  assert.match(e.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;Co&quot;/);
  assert.match(e.html, /Order #: &lt;b&gt;1&lt;\/b&gt;/);
  assert.match(e.text, /<script>alert\(1\)<\/script> & "Co"/, "plain text is left as is");
});

test("static contacts read 'this order' and why they get it", () => {
  const e = renderEmail("delivered", { ...SAMPLE, audience: "contact" });
  assert.match(e.text, /This order has been delivered/);
  assert.match(e.text, /as a contact on this account/);
  assert.doesNotMatch(e.text, /your order/i);
});

test("tracker: steps done, problems in red at the next step, pickup instead of delivery", () => {
  const states = (event, reached) => trackerSteps(event, reached).map(s => `${s.label}:${s.state}`);
  assert.deepEqual(states("in_transit"), ["Shipped:done", "In transit:done", "Out for delivery:pending", "Delivered:pending"]);
  assert.deepEqual(states("delivered"), ["Shipped:done", "In transit:done", "Out for delivery:done", "Delivered:done"]);
  assert.deepEqual(states("label_created"), ["Shipped:done", "In transit:pending", "Out for delivery:pending", "Delivered:pending"]);
  assert.deepEqual(states("exception", 1), ["Shipped:done", "In transit:done", "Out for delivery:alert", "Delivered:pending"]);
  assert.deepEqual(states("exception", 2), ["Shipped:done", "In transit:done", "Out for delivery:done", "Delivered:alert"]);
  assert.deepEqual(states("exception", 3), states("exception", 2), "never past the last step");
  assert.deepEqual(states("exception", undefined), ["Shipped:done", "In transit:alert", "Out for delivery:pending", "Delivered:pending"]);
  assert.deepEqual(states("held_at_location"), ["Shipped:done", "In transit:done", "Ready for pickup:done", "Delivered:pending"]);
});

test("logo: Benson's image when EMAIL_LOGO_URL is set, a text stand-in otherwise", () => {
  assert.match(renderEmail("in_transit", SAMPLE, { logoUrl: "https://example.com/logo.png" }).html,
    /<img src="https:\/\/example\.com\/logo\.png"[^>]*alt="Benson"/);
  assert.match(renderEmail("in_transit", SAMPLE).html, /BEN<br>SO<br>N/);
  assert.match(renderEmail("in_transit", SAMPLE, { accountTeamEmail: "team@example.com" }).html, /mailto:team@example\.com/);
  assert.doesNotMatch(renderEmail("in_transit", SAMPLE).html, /mailto:/);
});

// ---------- SendGrid client ----------

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return {
      ok: r.status >= 200 && r.status < 300, status: r.status,
      headers: { get: name => (r.headers ?? {})[name.toLowerCase()] ?? null },
      json: async () => r.body ?? null,
    };
  };
  fn.calls = calls;
  return fn;
}

const MESSAGE = {
  to: ["office@example.com"], from: { email: "shipping@yourbenson.com", name: "Benson" }, replyTo: "help@yourbenson.com",
  subject: "S", text: "T", html: "<p>H</p>", categories: ["shipment-notification", "delivered"], customArgs: { notification_id: 7 },
};

test("SendGrid: the request SendGrid expects; the message id comes back", async () => {
  const fetch = fakeFetch([{ status: 202, headers: { "x-message-id": "abc123" } }]);
  const client = createSendGridClient({ apiKey: "SG.key", fetch, baseUrl: "https://api.sendgrid.com/" });
  assert.deepEqual(await client.send(MESSAGE), { messageId: "abc123", status: 202 });
  const { url, init, body } = fetch.calls[0];
  assert.equal(url, "https://api.sendgrid.com/v3/mail/send");
  assert.equal(init.headers.Authorization, "Bearer SG.key");
  assert.deepEqual(body.personalizations, [{ to: [{ email: "office@example.com" }] }]);
  assert.deepEqual(body.content.map(c => c.type), ["text/plain", "text/html"], "plain text first (SendGrid requires it)");
  assert.deepEqual(body.reply_to, { email: "help@yourbenson.com" });
  assert.deepEqual(body.custom_args, { notification_id: "7" }, "custom args must be strings");
  assert.equal(body.tracking_settings.click_tracking.enable, false, "links go straight to FedEx");
  assert.equal(body.tracking_settings.open_tracking.enable, false);
  assert.equal(body.mail_settings.sandbox_mode.enable, false);
  assert.equal(mailBody(MESSAGE, true).mail_settings.sandbox_mode.enable, true);
});

test("SendGrid errors are sorted: bad key, refused message, try again later", async () => {
  const kindOf = async response => {
    const client = createSendGridClient({ apiKey: "k", fetch: fakeFetch([response]) });
    try { await client.send(MESSAGE); return "sent"; } catch (err) {
      assert.ok(err instanceof EmailSendError);
      return `${err.kind}: ${err.message}`;
    }
  };
  assert.match(await kindOf({ status: 401, body: { errors: [{ message: "The provided authorization grant is invalid" }] } }),
    /^auth: SendGrid refused the API key \(HTTP 401\): The provided authorization grant is invalid/);
  assert.match(await kindOf({ status: 403 }), /^auth:/);
  assert.match(await kindOf({ status: 400, body: { errors: [{ message: "Does not contain a valid address.", field: "personalizations.0.to.0.email" }] } }),
    /^rejected: .*Does not contain a valid address\. \(personalizations\.0\.to\.0\.email\)/);
  assert.match(await kindOf({ status: 429 }), /^transient:/);
  assert.match(await kindOf({ status: 503 }), /^transient:/);
  assert.match(await kindOf(new Error("socket hang up")), /^transient: Cannot reach SendGrid: socket hang up/);
});

// ---------- the sender ----------

const SEND_OPTIONS = {
  from: { email: "shipping@yourbenson.com", name: "Benson" }, emailEvents: DEFAULT_EVENTS, maxQueuedHours: 48,
};

/** A shipment with one tracking number; step() records a FedEx status and queues its notifications. */
async function setup(t, fields = {}) {
  const db = await testDb(t);
  const shipmentId = await repo.upsertShipment(db, {
    pace_shipment_id: 1, job: "J100", customer_code: "MAIN01", email: "office@example.com",
    recipient_name: "Maple Grove Apartments", city: "Atlanta", state: "GA", ...fields,
  });
  const packageId = await repo.addPackage(db, shipmentId, "123456789012");
  const step = async (code, status = {}) => {
    const from = (await repo.getPackage(db, packageId)).status_code;
    await repo.recordTrackingStatus(db, packageId, { code, ...status });
    return planNotifications(db, [{ packageId, shipmentId, trackingNumber: "123456789012", from, to: code, status: { code, ...status } }],
      { emailEvents: DEFAULT_EVENTS, smsEvents: DEFAULT_EVENTS });
  };
  const emails = async () => (await repo.notificationsForShipment(db, shipmentId)).filter(n => n.channel === "email");
  return { db, shipmentId, packageId, step, emails };
}

/** A database with `count` shipments, each with one queued email (to o1@example.com, o2@…). */
async function queuedEmails(t, count) {
  const db = await testDb(t);
  for (let i = 1; i <= count; i++) {
    const id = await repo.upsertShipment(db, { pace_shipment_id: i, job: `J${i}`, email: `o${i}@example.com` });
    await repo.addPackage(db, id, `10000000000${i}`);
    await repo.claimNotification(db, { shipmentId: id, event: "in_transit", channel: "email", recipient: `o${i}@example.com` });
  }
  return db;
}

/** A mailer that records what it was asked to send. `reply(n)` may return a result or an Error. */
function fakeMailer(reply = n => ({ messageId: `msg-${n}` })) {
  const sent = [];
  return {
    sent,
    async send(message) {
      sent.push(message);
      const r = reply(sent.length, message);
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

test("a queued email is sent once and recorded; texts are left for the SMS sender", async t => {
  const s = await setup(t, { customer_code: "BILT01", mobile_phone: "4045550199" });
  await repo.mapCustomerCode(s.db, "BILT01", (await repo.getAccountByName(s.db, "Bilt")).id);
  await s.step("IT");
  const mailer = fakeMailer();
  const summary = await runEmailSender(s.db, mailer, SEND_OPTIONS);
  assert.equal(summary.sent, 1);
  assert.equal(mailer.sent.length, 1);
  const m = mailer.sent[0];
  assert.deepEqual(m.to, ["office@example.com"]);
  assert.equal(m.subject, "Your Benson order #J100 is on its way", "no web order number: the Pace job number");
  assert.match(m.html, /trknbr=123456789012/);
  assert.deepEqual(m.categories, ["shipment-notification", "in_transit"]);
  assert.equal(m.from.email, "shipping@yourbenson.com");

  const [email] = await s.emails();
  assert.equal(email.status, "sent");
  assert.equal(email.provider_message_id, "msg-1");
  assert.equal(email.sent_to, "office@example.com");
  assert.equal(email.attempts, 1);
  assert.equal(email.claimed_at, null);
  const sms = (await repo.notificationsForShipment(s.db, s.shipmentId)).find(n => n.channel === "sms");
  assert.equal(sms.status, "pending", "SMS untouched");

  assert.equal((await runEmailSender(s.db, mailer, SEND_OPTIONS)).considered, 0, "nothing left to send");
  assert.equal(mailer.sent.length, 1);
});

test("checked again before sending: deleted shipment, voided number, account settings changed", async t => {
  const reason = async change => {
    const s = await setup(t);
    await s.step("IT");
    await change(s);
    const summary = await runEmailSender(s.db, fakeMailer(), SEND_OPTIONS);
    assert.equal(summary.sent, 0);
    const [email] = await s.emails();
    assert.equal(email.status, "skipped");
    return email.error;
  };
  const main = async s => (await repo.getAccountByName(s.db, "Main")).id;
  assert.match(await reason(async s => repo.upsertShipment(s.db, { ...await repo.getShipment(s.db, s.shipmentId), deleted: true })),
    /deleted in Pace/);
  assert.match(await reason(s => repo.syncPackages(s.db, s.shipmentId, [])), /tracking number was removed or replaced/);
  assert.match(await reason(async s => repo.updateAccount(s.db, await main(s), { emailEnabled: false })),
    /email to recipients is turned off for account Main/);
  assert.match(await reason(async s => repo.updateAccount(s.db, await main(s), { emailEvents: "delivered" })),
    /"in_transit" emails are turned off for account Main/);
});

test("the current address is used; several addresses in Pace all get it; a bad one is skipped", async t => {
  const s = await setup(t);
  await s.step("IT");
  await repo.upsertShipment(s.db, { ...await repo.getShipment(s.db, s.shipmentId), email: "new@example.com; boss@example.com" });
  const mailer = fakeMailer();
  await runEmailSender(s.db, mailer, SEND_OPTIONS);
  assert.deepEqual(mailer.sent[0].to, ["new@example.com", "boss@example.com"]);
  const [email] = await s.emails();
  assert.equal(email.sent_to, "new@example.com, boss@example.com");
  assert.equal(email.recipient, "office@example.com", "the address known when queued is kept");

  const bad = await setup(t);
  await bad.step("IT");
  await repo.upsertShipment(bad.db, { ...await repo.getShipment(bad.db, bad.shipmentId), email: "front desk" });
  await runEmailSender(bad.db, fakeMailer(), SEND_OPTIONS);
  const [badEmail] = await bad.emails();
  assert.equal(badEmail.status, "skipped");
  assert.equal(badEmail.error, "invalid email address: front, desk");
});

test("static contacts: sent while active; skipped once removed, inactive, switched off or moved", async t => {
  const run = async change => {
    const s = await setup(t, { customer_code: "BILT01" });
    const bilt = await repo.getAccountByName(s.db, "Bilt");
    await repo.mapCustomerCode(s.db, "BILT01", bilt.id);
    const contactId = await repo.addStaticContact(s.db, bilt.id, { name: "Pat Lee", email: "pat@example.com" });
    await s.step("IT");
    await change?.(s, contactId);
    const mailer = fakeMailer();
    await runEmailSender(s.db, mailer, SEND_OPTIONS);
    const emails = await s.emails();
    const row = emails.find(n => n.audience === `contact:${contactId}`) ?? emails.find(n => n.audience !== "recipient");
    return { row, mailer };
  };
  const ok = await run();
  assert.equal(ok.row.status, "sent");
  const toContact = ok.mailer.sent.find(m => m.to[0] === "pat@example.com");
  assert.equal(toContact.subject, "Benson shipment #J100 to Maple Grove Apartments is on its way");
  assert.match(toContact.text, /as a contact on this account/);

  assert.match((await run((s, id) => repo.deleteStaticContact(s.db, id))).row.error, /static contact was removed/);
  assert.match((await run((s, id) => repo.updateStaticContact(s.db, id, { active: false }))).row.error, /Pat Lee is inactive/);
  assert.match((await run((s, id) => repo.updateStaticContact(s.db, id, { emailEnabled: false }))).row.error,
    /email is turned off for static contact Pat Lee/);
  assert.match((await run(s => repo.unmapCustomerCode(s.db, "BILT01"))).row.error, /not on this shipment's account \(Main\)/);
});

test("an update already overtaken by a later one is skipped (both queued before the sender ran)", async t => {
  const s = await setup(t);
  await s.step("IT");
  await s.step("OD");
  const mailer = fakeMailer();
  const summary = await runEmailSender(s.db, mailer, SEND_OPTIONS);
  const emails = await s.emails();
  assert.deepEqual(emails.map(n => `${n.event}:${n.status}`), ["in_transit:skipped", "out_for_delivery:sent"]);
  assert.match(emails[0].error, /out of date: "out_for_delivery" is already sent or queued/);
  assert.equal(summary.sent, 1);

  const d = await setup(t);
  await d.step("IT");
  await runEmailSender(d.db, fakeMailer(), SEND_OPTIONS); // in transit sent
  await d.step("DE");
  await d.step("DL", { deliveredAt: new Date().toISOString() });
  await runEmailSender(d.db, fakeMailer(), SEND_OPTIONS);
  assert.deepEqual((await d.emails()).map(n => `${n.event}:${n.status}`), ["in_transit:sent", "exception:skipped", "delivered:sent"]);
});

test("an email that waited too long (sender off or down) is skipped, not sent late", async t => {
  const fiftyHoursAgo = () => new Date(Date.now() - 50 * 3_600_000).toISOString();
  const s = await setup(t);
  await s.step("IT");
  await s.db.run("UPDATE notifications SET created_at = $1", [fiftyHoursAgo()]);
  await runEmailSender(s.db, fakeMailer(), SEND_OPTIONS);
  const [email] = await s.emails();
  assert.equal(email.status, "skipped");
  assert.match(email.error, /waited 50 hours to be sent \(limit 48\), too late to send/);

  const noLimit = await setup(t);
  await noLimit.step("IT");
  await noLimit.db.run("UPDATE notifications SET created_at = $1", [fiftyHoursAgo()]);
  await runEmailSender(noLimit.db, fakeMailer(), { ...SEND_OPTIONS, maxQueuedHours: 0 });
  assert.equal((await noLimit.emails())[0].status, "sent");
});

test("a failed email resent from the admin console goes out even if it was queued long ago", async t => {
  const s = await setup(t);
  await s.step("IT");
  const [n] = await s.emails();
  await s.db.run("UPDATE notifications SET created_at = $1, status = 'failed', attempts = 5, error = 'HTTP 503' WHERE id = $2",
    [new Date(Date.now() - 72 * 3_600_000).toISOString(), n.id]);
  assert.equal(await repo.requeueNotification(s.db, n.id), true);
  let [row] = await s.emails();
  assert.deepEqual([row.status, row.attempts, row.error], ["pending", 0, null]);
  assert.ok(row.requeued_at, "resend time recorded");
  assert.equal(await repo.requeueNotification(s.db, n.id), false, "only a failed notification can be resent");

  await runEmailSender(s.db, fakeMailer(), SEND_OPTIONS);
  [row] = await s.emails();
  assert.equal(row.status, "sent", "the 48 h limit counts from the resend, not from when it was first queued");
});

test("SendGrid busy or down: kept for the next run, failed after the last attempt, run stops after 3 in a row", async t => {
  const s = await setup(t);
  await s.step("IT");
  const busy = () => new EmailSendError("SendGrid did not accept the email (HTTP 503): no details", { kind: "transient", status: 503 });
  const summary = await runEmailSender(s.db, fakeMailer(busy), { ...SEND_OPTIONS, maxAttempts: 2 });
  assert.equal(summary.retrying, 1);
  let [row] = await s.emails();
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 1);
  assert.match(row.error, /HTTP 503/);
  assert.equal(row.claimed_at, null);
  await runEmailSender(s.db, fakeMailer(busy), { ...SEND_OPTIONS, maxAttempts: 2 });
  [row] = await s.emails();
  assert.equal(row.status, "failed", "gave up after maxAttempts");
  assert.equal(row.attempts, 2);

  // Four shipments queued; SendGrid keeps failing: the run stops after three.
  const db = await queuedEmails(t, 4);
  const mailer = fakeMailer(busy);
  const run = await runEmailSender(db, mailer, SEND_OPTIONS);
  assert.equal(mailer.sent.length, 3);
  assert.match(run.aborted, /stopped after 3 failed sends in a row/);
  assert.deepEqual(await db.column("SELECT attempts FROM notifications ORDER BY id"), [1, 1, 1, 0]);
});

test("a refused message fails without retry and the run carries on; a bad API key stops the run untouched", async t => {
  const db = await queuedEmails(t, 2);
  const refusedFirst = fakeMailer(n => (n === 1 ? new EmailSendError("bad address", { kind: "rejected", status: 400 }) : { messageId: "ok" }));
  const s1 = await runEmailSender(db, refusedFirst, SEND_OPTIONS);
  assert.equal(s1.failed, 1);
  assert.equal(s1.sent, 1);
  assert.deepEqual(await db.column("SELECT status FROM notifications ORDER BY id"), ["failed", "sent"]);

  const db2 = await queuedEmails(t, 2);
  const badKey = fakeMailer(() => new EmailSendError("SendGrid refused the API key (HTTP 401)", { kind: "auth", status: 401 }));
  const s2 = await runEmailSender(db2, badKey, SEND_OPTIONS);
  assert.match(s2.aborted, /refused the API key/);
  assert.equal(badKey.sent.length, 1, "stopped at the first");
  assert.deepEqual(await db2.column(
    "SELECT status || '/' || attempts || '/' || COALESCE(claimed_at::text, '-') FROM notifications ORDER BY id"),
  ["pending/0/-", "pending/0/-"], "nothing counted against the emails");
});

test("test redirect: everything goes to the test address, the subject says who it was for", async t => {
  const s = await setup(t);
  await s.step("IT");
  const mailer = fakeMailer();
  await runEmailSender(s.db, mailer, { ...SEND_OPTIONS, redirectTo: "brandon@example.com" });
  assert.deepEqual(mailer.sent[0].to, ["brandon@example.com"]);
  assert.equal(mailer.sent[0].subject, "[TEST for office@example.com] Your Benson order #J100 is on its way");
  assert.equal((await s.emails())[0].sent_to, "brandon@example.com");
});

test("replies go to the account's reply address, else EMAIL_REPLY_TO, else the from address", async t => {
  const replyTo = async (options, { account, accountReplyTo, change } = {}) => {
    const s = await setup(t, { customer_code: account === "Bilt" ? "BILT01" : "MAIN01" });
    const bilt = await repo.getAccountByName(s.db, "Bilt");
    if (account === "Bilt") {
      await repo.mapCustomerCode(s.db, "BILT01", bilt.id);
      await repo.addStaticContact(s.db, bilt.id, { name: "Pat Lee", email: "pat@example.com" });
      if (accountReplyTo) await repo.updateAccount(s.db, bilt.id, { replyTo: accountReplyTo });
    }
    await s.step("IT");
    await change?.(s);
    const mailer = fakeMailer();
    await runEmailSender(s.db, mailer, { ...SEND_OPTIONS, ...options });
    assert.ok(mailer.sent.length >= 1);
    return mailer.sent.map(m => m.replyTo ?? null);
  };
  const appDefault = { replyTo: "help@yourbenson.com" };
  assert.deepEqual(await replyTo({}), [null], "Main, no app default: no Reply-To, replies go to the from address");
  assert.deepEqual(await replyTo(appDefault), ["help@yourbenson.com"], "Main: the app default");
  assert.deepEqual(await replyTo({}, { account: "Bilt" }), [null, null],
    "Bilt as installed: no Reply-To either, so replies go to no-reply@ and bounce");
  assert.deepEqual(await replyTo(appDefault, { account: "Bilt", accountReplyTo: "team@yourbenson.com" }),
    ["team@yourbenson.com", "team@yourbenson.com"], "an account's own address, for the recipient and the static contact");
  assert.deepEqual(await replyTo({}, {
    change: async s => repo.updateAccount(s.db, (await repo.getAccountByName(s.db, "Main")).id, { replyTo: "service@yourbenson.com" }),
  }), ["service@yourbenson.com"], "set after the email was queued: the current address is used");
  assert.deepEqual(await replyTo({ redirectTo: "brandon@example.com" }, { account: "Bilt", accountReplyTo: "team@yourbenson.com" }),
    ["team@yourbenson.com", "team@yourbenson.com"], "a test redirect keeps the reply address");

  const s = await setup(t);
  await s.step("IT");
  const dry = await runEmailSender(s.db, null, { ...appDefault, mode: "dry-run", emailEvents: DEFAULT_EVENTS });
  assert.match(describeSendResult(dry.results[0]), /to office@example\.com, replies to help@yourbenson\.com: would send$/);
  const none = await runEmailSender(s.db, null, { mode: "dry-run", emailEvents: DEFAULT_EVENTS });
  assert.match(describeSendResult(none.results[0]), /, replies to the from address: would send$/);
});

test("two senders at once: a fresh claim is respected, an abandoned one is taken over", async t => {
  const s = await setup(t);
  await s.step("IT");
  const now = Date.now();
  await s.db.run("UPDATE notifications SET claimed_at = $1", [new Date(now - 60_000).toISOString()]);
  const mailer = fakeMailer();
  assert.equal((await runEmailSender(s.db, mailer, { ...SEND_OPTIONS, now })).considered, 0, "another sender is on it");
  assert.equal(mailer.sent.length, 0);

  await s.db.run("UPDATE notifications SET claimed_at = $1", [new Date(now - (LEASE_MINUTES + 1) * 60_000).toISOString()]);
  assert.equal((await runEmailSender(s.db, mailer, { ...SEND_OPTIONS, now })).sent, 1, "claim older than the lease: sender crashed");
});

test("dry run and SendGrid sandbox change nothing; limit caps a run", async t => {
  const s = await setup(t);
  await s.step("IT");
  const mailer = fakeMailer();
  const dry = await runEmailSender(s.db, mailer, { mode: "dry-run" });
  assert.equal(mailer.sent.length, 0, "dry run sends nothing");
  assert.equal(dry.results[0].status, "would send");
  assert.deepEqual(dry.results[0].to, ["office@example.com"]);

  const sandbox = await runEmailSender(s.db, mailer, { ...SEND_OPTIONS, mode: "sandbox" });
  assert.equal(mailer.sent.length, 1, "sandbox calls SendGrid");
  assert.equal(sandbox.results[0].status, "accepted by SendGrid sandbox");
  const [email] = await s.emails();
  assert.equal(email.status, "pending", "still queued");
  assert.equal(email.attempts, 0);

  const db = await queuedEmails(t, 3);
  assert.equal((await runEmailSender(db, fakeMailer(), { ...SEND_OPTIONS, limit: 2 })).sent, 2);
  assert.equal(await repo.countNotifications(db, "email", "pending"), 1);
});

test("exception email shows where it went wrong and FedEx's reason", async t => {
  const s = await setup(t);
  await s.step("IT");
  await s.step("OD");
  await runEmailSender(s.db, fakeMailer(), SEND_OPTIONS);
  await s.step("DE", { description: "Customer not available or business closed" });
  const mailer = fakeMailer();
  await runEmailSender(s.db, mailer, SEND_OPTIONS);
  assert.equal(mailer.sent.length, 1);
  assert.match(mailer.sent[0].text, /FedEx update: Customer not available or business closed/);
  assert.match(mailer.sent[0].text, /\[x\] Out for delivery  \[!\] Delivered/, "problem shown at the delivery step");
});

test("two senders running at the same time never send the same email twice", async t => {
  const db = await queuedEmails(t, 3);
  const other = await secondConnection(t, db); // the second sender is another process
  // Each send takes a moment, so the two runs interleave: both start with the same list of emails.
  const sent = [];
  const mailer = { async send(m) { sent.push(m.to[0]); await new Promise(r => setTimeout(r, 20)); return { messageId: "x" }; } };
  const [a, b] = await Promise.all([runEmailSender(db, mailer, SEND_OPTIONS), runEmailSender(other, mailer, SEND_OPTIONS)]);
  assert.deepEqual(sent.sort(), ["o1@example.com", "o2@example.com", "o3@example.com"]);
  assert.equal(a.sent + b.sent, 3);
  assert.ok(a.sent > 0 && b.sent > 0, "both runs did some of the work");
  assert.equal(await repo.countNotifications(db, "email", "sent"), 3);
});
