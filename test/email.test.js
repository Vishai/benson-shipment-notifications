import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db/index.js";
import * as repo from "../src/db/repo.js";
import { DEFAULT_EVENTS } from "../src/notifications/events.js";
import { planNotifications } from "../src/notifications/planner.js";
import { formatDate, formatDateTime, parseEmailAddresses, fedexTrackingUrl, escapeHtml } from "../src/email/format.js";
import { renderEmail, trackerSteps, TEMPLATE_EVENTS } from "../src/email/templates.js";
import { createSendGridClient, EmailSendError, mailBody } from "../src/email/sendgrid.js";
import { runEmailSender, LEASE_MINUTES } from "../src/email/sender.js";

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
function setup(fields = {}) {
  const db = openDb(":memory:");
  const shipmentId = repo.upsertShipment(db, {
    pace_shipment_id: 1, job: "J100", customer_code: "MAIN01", email: "office@example.com",
    recipient_name: "Maple Grove Apartments", city: "Atlanta", state: "GA", ...fields,
  });
  const packageId = repo.addPackage(db, shipmentId, "123456789012");
  const step = (code, status = {}) => {
    const from = repo.getPackage(db, packageId).status_code;
    repo.recordTrackingStatus(db, packageId, { code, ...status });
    return planNotifications(db, [{ packageId, shipmentId, trackingNumber: "123456789012", from, to: code, status: { code, ...status } }],
      { emailEvents: DEFAULT_EVENTS, smsEvents: DEFAULT_EVENTS });
  };
  const emails = () => repo.notificationsForShipment(db, shipmentId).filter(n => n.channel === "email");
  return { db, shipmentId, packageId, step, emails };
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

test("a queued email is sent once and recorded; texts are left for the SMS sender", async () => {
  const s = setup({ customer_code: "BILT01", mobile_phone: "4045550199" });
  repo.mapCustomerCode(s.db, "BILT01", repo.getAccountByName(s.db, "Bilt").id);
  s.step("IT");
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

  const [email] = s.emails();
  assert.equal(email.status, "sent");
  assert.equal(email.provider_message_id, "msg-1");
  assert.equal(email.sent_to, "office@example.com");
  assert.equal(email.attempts, 1);
  assert.equal(email.claimed_at, null);
  const sms = repo.notificationsForShipment(s.db, s.shipmentId).find(n => n.channel === "sms");
  assert.equal(sms.status, "pending", "SMS untouched");

  assert.equal((await runEmailSender(s.db, mailer, SEND_OPTIONS)).considered, 0, "nothing left to send");
  assert.equal(mailer.sent.length, 1);
});

test("checked again before sending: deleted shipment, voided number, account settings changed", async () => {
  const reason = async (change) => {
    const s = setup();
    s.step("IT");
    change(s);
    const summary = await runEmailSender(s.db, fakeMailer(), SEND_OPTIONS);
    assert.equal(summary.sent, 0);
    assert.equal(s.emails()[0].status, "skipped");
    return s.emails()[0].error;
  };
  assert.match(await reason(s => repo.upsertShipment(s.db, { ...repo.getShipment(s.db, s.shipmentId), deleted: 1 })),
    /deleted in Pace/);
  assert.match(await reason(s => repo.syncPackages(s.db, s.shipmentId, [])), /tracking number was removed or replaced/);
  assert.match(await reason(s => repo.updateAccount(s.db, repo.getAccountByName(s.db, "Main").id, { emailEnabled: false })),
    /email to recipients is turned off for account Main/);
  assert.match(await reason(s => repo.updateAccount(s.db, repo.getAccountByName(s.db, "Main").id, { emailEvents: "delivered" })),
    /"in_transit" emails are turned off for account Main/);
});

test("the current address is used; several addresses in Pace all get it; a bad one is skipped", async () => {
  const s = setup();
  s.step("IT");
  repo.upsertShipment(s.db, { ...repo.getShipment(s.db, s.shipmentId), email: "new@example.com; boss@example.com" });
  const mailer = fakeMailer();
  await runEmailSender(s.db, mailer, SEND_OPTIONS);
  assert.deepEqual(mailer.sent[0].to, ["new@example.com", "boss@example.com"]);
  assert.equal(s.emails()[0].sent_to, "new@example.com, boss@example.com");
  assert.equal(s.emails()[0].recipient, "office@example.com", "the address known when queued is kept");

  const bad = setup();
  bad.step("IT");
  repo.upsertShipment(bad.db, { ...repo.getShipment(bad.db, bad.shipmentId), email: "front desk" });
  await runEmailSender(bad.db, fakeMailer(), SEND_OPTIONS);
  assert.equal(bad.emails()[0].status, "skipped");
  assert.equal(bad.emails()[0].error, "invalid email address: front, desk");
});

test("static contacts: sent while active; skipped once removed, inactive, switched off or moved", async () => {
  const run = async (change) => {
    const s = setup({ customer_code: "BILT01" });
    const bilt = repo.getAccountByName(s.db, "Bilt");
    repo.mapCustomerCode(s.db, "BILT01", bilt.id);
    const contactId = repo.addStaticContact(s.db, bilt.id, { name: "Pat Lee", email: "pat@example.com" });
    s.step("IT");
    change?.(s, contactId);
    const mailer = fakeMailer();
    await runEmailSender(s.db, mailer, SEND_OPTIONS);
    const row = s.emails().find(n => n.audience === `contact:${contactId}`)
      ?? s.emails().find(n => n.audience !== "recipient");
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

test("an update already overtaken by a later one is skipped (both queued before the sender ran)", async () => {
  const s = setup();
  s.step("IT");
  s.step("OD");
  const mailer = fakeMailer();
  const summary = await runEmailSender(s.db, mailer, SEND_OPTIONS);
  assert.deepEqual(s.emails().map(n => `${n.event}:${n.status}`), ["in_transit:skipped", "out_for_delivery:sent"]);
  assert.match(s.emails()[0].error, /out of date: "out_for_delivery" is already sent or queued/);
  assert.equal(summary.sent, 1);

  const d = setup();
  d.step("IT");
  await runEmailSender(d.db, fakeMailer(), SEND_OPTIONS); // in transit sent
  d.step("DE");
  d.step("DL", { deliveredAt: new Date().toISOString() });
  await runEmailSender(d.db, fakeMailer(), SEND_OPTIONS);
  assert.deepEqual(d.emails().map(n => `${n.event}:${n.status}`), ["in_transit:sent", "exception:skipped", "delivered:sent"]);
});

test("an email that waited too long (sender off or down) is skipped, not sent late", async () => {
  const s = setup();
  s.step("IT");
  s.db.prepare("UPDATE notifications SET created_at = ?").run(new Date(Date.now() - 50 * 3_600_000).toISOString());
  await runEmailSender(s.db, fakeMailer(), SEND_OPTIONS);
  assert.equal(s.emails()[0].status, "skipped");
  assert.match(s.emails()[0].error, /waited 50 hours to be sent \(limit 48\), too late to send/);

  const noLimit = setup();
  noLimit.step("IT");
  noLimit.db.prepare("UPDATE notifications SET created_at = ?").run(new Date(Date.now() - 50 * 3_600_000).toISOString());
  await runEmailSender(noLimit.db, fakeMailer(), { ...SEND_OPTIONS, maxQueuedHours: 0 });
  assert.equal(noLimit.emails()[0].status, "sent");
});

test("a failed email resent from the admin console goes out even if it was queued long ago", async () => {
  const s = setup();
  s.step("IT");
  const [n] = s.emails();
  s.db.prepare("UPDATE notifications SET created_at = ?, status = 'failed', attempts = 5, error = 'HTTP 503' WHERE id = ?")
    .run(new Date(Date.now() - 72 * 3_600_000).toISOString(), n.id);
  assert.equal(repo.requeueNotification(s.db, n.id), true);
  let [row] = s.emails();
  assert.deepEqual([row.status, row.attempts, row.error], ["pending", 0, null]);
  assert.ok(row.requeued_at, "resend time recorded");
  assert.equal(repo.requeueNotification(s.db, n.id), false, "only a failed notification can be resent");

  await runEmailSender(s.db, fakeMailer(), SEND_OPTIONS);
  [row] = s.emails();
  assert.equal(row.status, "sent", "the 48 h limit counts from the resend, not from when it was first queued");
});

test("SendGrid busy or down: kept for the next run, failed after the last attempt, run stops after 3 in a row", async () => {
  const s = setup();
  s.step("IT");
  const busy = () => new EmailSendError("SendGrid did not accept the email (HTTP 503): no details", { kind: "transient", status: 503 });
  const summary = await runEmailSender(s.db, fakeMailer(busy), { ...SEND_OPTIONS, maxAttempts: 2 });
  assert.equal(summary.retrying, 1);
  let [row] = s.emails();
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 1);
  assert.match(row.error, /HTTP 503/);
  assert.equal(row.claimed_at, null);
  await runEmailSender(s.db, fakeMailer(busy), { ...SEND_OPTIONS, maxAttempts: 2 });
  [row] = s.emails();
  assert.equal(row.status, "failed", "gave up after maxAttempts");
  assert.equal(row.attempts, 2);

  // Four shipments queued; SendGrid keeps failing: the run stops after three.
  const db = openDb(":memory:");
  for (let i = 1; i <= 4; i++) {
    const id = repo.upsertShipment(db, { pace_shipment_id: i, job: `J${i}`, email: `o${i}@example.com` });
    repo.claimNotification(db, { shipmentId: id, event: "in_transit", channel: "email", recipient: `o${i}@example.com` });
    repo.addPackage(db, id, `10000000000${i}`);
  }
  const mailer = fakeMailer(busy);
  const run = await runEmailSender(db, mailer, SEND_OPTIONS);
  assert.equal(mailer.sent.length, 3);
  assert.match(run.aborted, /stopped after 3 failed sends in a row/);
  assert.deepEqual(db.prepare("SELECT attempts FROM notifications ORDER BY id").pluck().all(), [1, 1, 1, 0]);
});

test("a refused message fails without retry and the run carries on; a bad API key stops the run untouched", async () => {
  const db = openDb(":memory:");
  for (let i = 1; i <= 2; i++) {
    const id = repo.upsertShipment(db, { pace_shipment_id: i, job: `J${i}`, email: `o${i}@example.com` });
    repo.addPackage(db, id, `10000000000${i}`);
    repo.claimNotification(db, { shipmentId: id, event: "in_transit", channel: "email", recipient: `o${i}@example.com` });
  }
  const refusedFirst = fakeMailer(n => (n === 1 ? new EmailSendError("bad address", { kind: "rejected", status: 400 }) : { messageId: "ok" }));
  const s1 = await runEmailSender(db, refusedFirst, SEND_OPTIONS);
  assert.equal(s1.failed, 1);
  assert.equal(s1.sent, 1);
  assert.deepEqual(db.prepare("SELECT status FROM notifications ORDER BY id").pluck().all(), ["failed", "sent"]);

  const db2 = openDb(":memory:");
  for (let i = 1; i <= 2; i++) {
    const id = repo.upsertShipment(db2, { pace_shipment_id: i, job: `J${i}`, email: `o${i}@example.com` });
    repo.addPackage(db2, id, `10000000000${i}`);
    repo.claimNotification(db2, { shipmentId: id, event: "in_transit", channel: "email", recipient: `o${i}@example.com` });
  }
  const badKey = fakeMailer(() => new EmailSendError("SendGrid refused the API key (HTTP 401)", { kind: "auth", status: 401 }));
  const s2 = await runEmailSender(db2, badKey, SEND_OPTIONS);
  assert.match(s2.aborted, /refused the API key/);
  assert.equal(badKey.sent.length, 1, "stopped at the first");
  assert.deepEqual(db2.prepare("SELECT status || '/' || attempts || '/' || IFNULL(claimed_at, '-') FROM notifications ORDER BY id").pluck().all(),
    ["pending/0/-", "pending/0/-"], "nothing counted against the emails");
});

test("test redirect: everything goes to the test address, the subject says who it was for", async () => {
  const s = setup();
  s.step("IT");
  const mailer = fakeMailer();
  await runEmailSender(s.db, mailer, { ...SEND_OPTIONS, redirectTo: "brandon@example.com" });
  assert.deepEqual(mailer.sent[0].to, ["brandon@example.com"]);
  assert.equal(mailer.sent[0].subject, "[TEST for office@example.com] Your Benson order #J100 is on its way");
  assert.equal(s.emails()[0].sent_to, "brandon@example.com");
});

test("two senders at once: a fresh claim is respected, an abandoned one is taken over", async () => {
  const s = setup();
  s.step("IT");
  const now = Date.now();
  s.db.prepare("UPDATE notifications SET claimed_at = ?").run(new Date(now - 60_000).toISOString());
  const mailer = fakeMailer();
  assert.equal((await runEmailSender(s.db, mailer, { ...SEND_OPTIONS, now })).considered, 0, "another sender is on it");
  assert.equal(mailer.sent.length, 0);

  s.db.prepare("UPDATE notifications SET claimed_at = ?").run(new Date(now - (LEASE_MINUTES + 1) * 60_000).toISOString());
  assert.equal((await runEmailSender(s.db, mailer, { ...SEND_OPTIONS, now })).sent, 1, "claim older than the lease: sender crashed");
});

test("dry run and SendGrid sandbox change nothing; limit caps a run", async () => {
  const s = setup();
  s.step("IT");
  const mailer = fakeMailer();
  const dry = await runEmailSender(s.db, mailer, { mode: "dry-run" });
  assert.equal(mailer.sent.length, 0, "dry run sends nothing");
  assert.equal(dry.results[0].status, "would send");
  assert.deepEqual(dry.results[0].to, ["office@example.com"]);

  const sandbox = await runEmailSender(s.db, mailer, { ...SEND_OPTIONS, mode: "sandbox" });
  assert.equal(mailer.sent.length, 1, "sandbox calls SendGrid");
  assert.equal(sandbox.results[0].status, "accepted by SendGrid sandbox");
  assert.equal(s.emails()[0].status, "pending", "still queued");
  assert.equal(s.emails()[0].attempts, 0);

  const db = openDb(":memory:");
  for (let i = 1; i <= 3; i++) {
    const id = repo.upsertShipment(db, { pace_shipment_id: i, job: `J${i}`, email: `o${i}@example.com` });
    repo.addPackage(db, id, `10000000000${i}`);
    repo.claimNotification(db, { shipmentId: id, event: "in_transit", channel: "email", recipient: `o${i}@example.com` });
  }
  assert.equal((await runEmailSender(db, fakeMailer(), { ...SEND_OPTIONS, limit: 2 })).sent, 2);
  assert.equal(repo.countNotifications(db, "email", "pending"), 1);
});

test("exception email shows where it went wrong and FedEx's reason", async () => {
  const s = setup();
  s.step("IT");
  s.step("OD");
  await runEmailSender(s.db, fakeMailer(), SEND_OPTIONS);
  s.step("DE", { description: "Customer not available or business closed" });
  const mailer = fakeMailer();
  await runEmailSender(s.db, mailer, SEND_OPTIONS);
  assert.equal(mailer.sent.length, 1);
  assert.match(mailer.sent[0].text, /FedEx update: Customer not available or business closed/);
  assert.match(mailer.sent[0].text, /\[x\] Out for delivery  \[!\] Delivered/, "problem shown at the delivery step");
});

test("two senders running at the same time never send the same email twice", async () => {
  const db = openDb(":memory:");
  for (let i = 1; i <= 3; i++) {
    const id = repo.upsertShipment(db, { pace_shipment_id: i, job: `J${i}`, email: `o${i}@example.com` });
    repo.addPackage(db, id, `10000000000${i}`);
    repo.claimNotification(db, { shipmentId: id, event: "in_transit", channel: "email", recipient: `o${i}@example.com` });
  }
  // Each send takes a moment, so the two runs interleave: both start with the same list of emails.
  const sent = [];
  const mailer = { async send(m) { sent.push(m.to[0]); await new Promise(r => setImmediate(r)); return { messageId: "x" }; } };
  const [a, b] = await Promise.all([runEmailSender(db, mailer, SEND_OPTIONS), runEmailSender(db, mailer, SEND_OPTIONS)]);
  assert.deepEqual(sent.sort(), ["o1@example.com", "o2@example.com", "o3@example.com"]);
  assert.equal(a.sent + b.sent, 3);
  assert.ok(a.sent > 0 && b.sent > 0, "both runs did some of the work");
  assert.equal(repo.countNotifications(db, "email", "sent"), 3);
});
