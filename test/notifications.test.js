import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db/index.js";
import * as repo from "../src/db/repo.js";
import { eventForStatus, parseEventList, DEFAULT_EVENTS } from "../src/notifications/events.js";
import { planNotifications, planCompletedDelivery } from "../src/notifications/planner.js";

const OPTIONS = { emailEvents: DEFAULT_EVENTS, smsEvents: DEFAULT_EVENTS };
const DELIVERED_AT = { deliveredAt: "2026-12-08T14:00:00Z" };

/** A shipment with one tracking number. Returns ids and a helper to simulate a FedEx status change. */
function setup(fields = {}, options = OPTIONS) {
  const db = openDb(":memory:");
  const shipmentId = repo.upsertShipment(db, {
    pace_shipment_id: 1, job: "J1", customer_code: "MAIN01", email: "office@example.com", ...fields,
  });
  const packageId = repo.addPackage(db, shipmentId, "111");
  const step = (code, status = {}) => {
    const pkg = repo.getPackages(db, shipmentId).find(p => p.id === packageId);
    repo.recordTrackingStatus(db, packageId, { code, ...status });
    return planNotifications(db,
      [{ packageId, shipmentId, trackingNumber: "111", from: pkg.status_code, to: code, status: { code, ...status } }],
      options);
  };
  const account = name => repo.getAccountByName(db, name);
  return { db, shipmentId, packageId, step, account };
}

/** A Bilt shipment: its customer code mapped to the Bilt account. */
function biltSetup(fields = {}) {
  const s = setup({ customer_code: "BILT01", mobile_phone: "(404) 555-0199", ...fields });
  repo.mapCustomerCode(s.db, "BILT01", s.account("Bilt").id);
  return s;
}

const summary = planned => planned.map(p => `${p.event}/${p.channel}/${p.audience}/${p.status}`);

// ---------- status mapping ----------

test("FedEx codes map to events", () => {
  assert.equal(eventForStatus("OC"), "label_created");
  assert.equal(eventForStatus("PU"), "picked_up");
  assert.equal(eventForStatus("IT"), "in_transit");
  assert.equal(eventForStatus("AR"), "in_transit");
  assert.equal(eventForStatus("HL"), "held_at_location");
  assert.equal(eventForStatus("OD"), "out_for_delivery");
  assert.equal(eventForStatus("DL"), "delivered");
  assert.equal(eventForStatus("DE"), "exception");
  assert.equal(eventForStatus("dy"), "exception", "case-insensitive");
  for (const code of ["CH", "EP", "ZZ", null, ""]) assert.equal(eventForStatus(code), null, String(code));
  assert.equal(eventForStatus("CA"), null, "cancelled (e.g. a voided label) is not told to the customer");
});

test("event lists: unknown names dropped, or rejected when strict", () => {
  assert.deepEqual(parseEventList(" delivered, nonsense ,exception,delivered"), ["delivered", "exception"]);
  assert.deepEqual(parseEventList(""), []);
  assert.deepEqual(parseEventList(["picked_up"]), ["picked_up"]);
  assert.throws(() => parseEventList("in-transit", { strict: true }), /Unknown notification event\(s\): in-transit/);
});

// ---------- the shipment recipient ----------

test("a Main shipment gets one email per step, in order; label created and picked up are off by default", () => {
  const { step } = setup();
  assert.deepEqual(summary(step("OC")), [], "label created: off by default");
  assert.deepEqual(summary(step("PU")), [], "picked up: off by default");
  assert.deepEqual(summary(step("IT")), ["in_transit/email/recipient/pending"]);
  assert.deepEqual(summary(step("AR")), [], "more in-transit scans: no repeat");
  assert.deepEqual(summary(step("OD")), ["out_for_delivery/email/recipient/pending"]);
  assert.deepEqual(summary(step("DL", DELIVERED_AT)), ["delivered/email/recipient/pending"]);
});

test("Bilt shipments also get a text; a missing mobile number is recorded as skipped", () => {
  const { step } = biltSetup();
  assert.deepEqual(summary(step("IT")), ["in_transit/email/recipient/pending", "in_transit/sms/recipient/pending"]);

  const other = biltSetup({ mobile_phone: null });
  const planned = other.step("IT");
  assert.deepEqual(summary(planned), ["in_transit/email/recipient/pending", "in_transit/sms/recipient/skipped"]);
  assert.equal(planned[1].reason, "no mobile number");
});

test("no email address: recorded as skipped, not sent", () => {
  const { step } = setup({ email: null });
  const [p] = step("IT");
  assert.equal(p.status, "skipped");
  assert.equal(p.reason, "no email address");
});

test("an unmapped customer code uses the default account (Main: email only)", () => {
  const { step } = setup({ customer_code: "NEW99", mobile_phone: "(404) 555-0199" });
  assert.deepEqual(summary(step("IT")), ["in_transit/email/recipient/pending"]);
});

test("no step is sent after a later one (e.g. in transit after out for delivery)", () => {
  const { step } = setup();
  step("OD");
  assert.deepEqual(summary(step("IT")), [], "re-routed back to in transit: no message");
});

test("a package first seen as delivered gets only the delivered message", () => {
  const { step } = setup();
  assert.deepEqual(summary(step("DL", DELIVERED_AT)), ["delivered/email/recipient/pending"]);
});

test("an exception is sent once, and later progress still goes out", () => {
  const { step } = setup();
  step("IT");
  assert.deepEqual(summary(step("DE")), ["exception/email/recipient/pending"]);
  assert.deepEqual(summary(step("DY")), [], "second problem: no repeat");
  assert.deepEqual(summary(step("OD")), ["out_for_delivery/email/recipient/pending"]);
});

test("held at a FedEx location: off by default; when on, sent once and outside the step order", () => {
  const off = setup();
  assert.deepEqual(summary(off.step("HL")), []);

  const { db, step, account } = setup();
  repo.updateAccount(db, account("Main").id, { emailEvents: [...DEFAULT_EVENTS, "held_at_location"] });
  step("OD");
  assert.deepEqual(summary(step("HL")), ["held_at_location/email/recipient/pending"], "after a failed delivery attempt");
  step("OD");
  assert.deepEqual(summary(step("HL")), [], "held again after another attempt: no repeat");
  assert.deepEqual(summary(step("DL", DELIVERED_AT)), ["delivered/email/recipient/pending"]);
});

test("label created and picked up can be turned on, and keep the step order", () => {
  const { db, step, account } = setup();
  repo.updateAccount(db, account("Main").id, { emailEvents: ["label_created", "picked_up", "in_transit"] });
  assert.deepEqual(summary(step("OC")), ["label_created/email/recipient/pending"]);
  assert.deepEqual(summary(step("IT")), ["in_transit/email/recipient/pending"], "picked-up scan missed: fine");
  assert.deepEqual(summary(step("PU")), [], "picked up after in transit: out of date");
});

test("accounts choose their own events per channel", () => {
  const { db, step, account } = setup();
  repo.updateAccount(db, account("Main").id, { emailEvents: ["delivered"] });
  assert.deepEqual(summary(step("IT")), []);
  assert.deepEqual(summary(step("DL", DELIVERED_AT)), ["delivered/email/recipient/pending"]);
});

test("email can be switched off for an account", () => {
  const { db, step, account } = setup();
  repo.updateAccount(db, account("Main").id, { emailEnabled: false });
  assert.deepEqual(summary(step("IT")), []);
});

test("deleted shipments get nothing", () => {
  const { step } = setup({ deleted: true });
  assert.deepEqual(summary(step("IT")), []);
});

test("with two tracking numbers, delivered waits for both", () => {
  const { db, shipmentId, packageId } = setup();
  const second = repo.addPackage(db, shipmentId, "222");
  const change = (pid, tn, code) => {
    repo.recordTrackingStatus(db, pid, { code, ...(code === "DL" ? DELIVERED_AT : {}) });
    return planNotifications(db, [{ packageId: pid, shipmentId, trackingNumber: tn, to: code }], OPTIONS);
  };
  assert.deepEqual(summary(change(packageId, "111", "DL")), []);
  assert.deepEqual(summary(change(second, "222", "DL")), ["delivered/email/recipient/pending"]);
});

test("a number no longer tracked announces nothing (label voided while FedEx was being asked)", () => {
  const { db, shipmentId, packageId } = setup();
  repo.syncPackages(db, shipmentId, ["222"]); // reprinted: 111 stopped
  repo.recordTrackingStatus(db, packageId, { code: "DE" });
  assert.deepEqual(planNotifications(db, [{ packageId, shipmentId, trackingNumber: "111", to: "DE" }], OPTIONS), []);
});

test("delivered goes out when the last undelivered number is stopped instead of delivered", () => {
  const { db, shipmentId, packageId } = setup();
  repo.addPackage(db, shipmentId, "222");
  repo.recordTrackingStatus(db, packageId, { code: "DL", at: "2026-12-08T13:59:00Z", ...DELIVERED_AT });
  assert.deepEqual(summary(planNotifications(db, [{ packageId, shipmentId, trackingNumber: "111", to: "DL" }], OPTIONS)),
    [], "222 not delivered yet");
  assert.deepEqual(planCompletedDelivery(db, shipmentId, OPTIONS), [], "still waiting for 222");

  repo.syncPackages(db, shipmentId, ["111"]); // 222's label voided in a newer export
  const planned = planCompletedDelivery(db, shipmentId, OPTIONS);
  assert.deepEqual(summary(planned), ["delivered/email/recipient/pending"]);
  assert.equal(planned[0].trackingNumber, "111");
  assert.deepEqual(planCompletedDelivery(db, shipmentId, OPTIONS), [], "only once");

  // Timed by the delivery itself, so the age limit still applies.
  const late = setup();
  repo.addPackage(late.db, late.shipmentId, "222");
  repo.recordTrackingStatus(late.db, late.packageId, { code: "DL", at: "2026-12-01T10:00:00Z", deliveredAt: "2026-12-01T10:00:00Z" });
  repo.syncPackages(late.db, late.shipmentId, ["111"]);
  const [old] = planCompletedDelivery(late.db, late.shipmentId,
    { ...OPTIONS, maxEventAgeHours: 48, now: Date.parse("2026-12-08T12:00:00Z") });
  assert.equal(old.status, "skipped");

  // Nothing delivered, everything stopped: no message.
  const none = setup();
  repo.syncPackages(none.db, none.shipmentId, []);
  assert.deepEqual(planCompletedDelivery(none.db, none.shipmentId, OPTIONS), []);
});

// ---------- static contacts ----------

test("static contacts get every shipment of their account, whoever the recipient is", () => {
  const { db, step, account } = biltSetup();
  const ops = repo.addStaticContact(db, account("Bilt").id, { name: "Bilt Ops", email: "ops@bilt.example" });
  const planned = step("IT");
  assert.deepEqual(summary(planned), [
    "in_transit/email/recipient/pending", "in_transit/sms/recipient/pending",
    `in_transit/email/contact:${ops}/pending`,
  ]);
  assert.equal(planned[2].recipient, "ops@bilt.example");
  assert.equal(planned[2].contactId, ops);
  assert.deepEqual(summary(step("AR")), [], "no repeats for contacts either");

  // A second Bilt shipment, different recipient: the contact gets that one too.
  const sid2 = repo.upsertShipment(db, { pace_shipment_id: 2, job: "J2", customer_code: "BILT01", email: "other@example.com" });
  const pid2 = repo.addPackage(db, sid2, "222");
  repo.recordTrackingStatus(db, pid2, { code: "OD" });
  const second = planNotifications(db, [{ packageId: pid2, shipmentId: sid2, trackingNumber: "222", to: "OD" }], OPTIONS);
  assert.ok(summary(second).includes(`out_for_delivery/email/contact:${ops}/pending`));
});

test("static contacts of another account get nothing", () => {
  const { db, step, account } = setup(); // Main shipment
  repo.addStaticContact(db, account("Bilt").id, { name: "Bilt Ops", email: "ops@bilt.example" });
  assert.deepEqual(summary(step("IT")), ["in_transit/email/recipient/pending"]);
});

test("static contacts: own events, texts only when enabled, inactive ones skipped, missing address logged", () => {
  const { db, step, account } = biltSetup();
  const bilt = account("Bilt").id;
  const dl = repo.addStaticContact(db, bilt, { name: "Delivered only", email: "d@bilt.example", emailEvents: ["delivered"] });
  const sms = repo.addStaticContact(db, bilt, { name: "Texter", mobilePhone: "(404) 555-0124", smsEnabled: true });
  const off = repo.addStaticContact(db, bilt, { name: "Gone", email: "gone@bilt.example" });
  repo.updateStaticContact(db, off, { active: false });
  const noEmail = repo.addStaticContact(db, bilt, { name: "No Email", emailEnabled: true });

  const it = summary(step("IT"));
  assert.ok(!it.some(s => s.includes(`contact:${dl}`)), "delivered-only contact skips in transit");
  assert.ok(it.includes(`in_transit/sms/contact:${sms}/pending`));
  assert.ok(!it.some(s => s.includes(`contact:${off}`)), "inactive contact gets nothing");
  assert.ok(it.includes(`in_transit/email/contact:${noEmail}/skipped`));

  const done = summary(step("DL", DELIVERED_AT));
  assert.ok(done.includes(`delivered/email/contact:${dl}/pending`));
});

test("a contact added after another is deleted never inherits that contact's history", () => {
  const { db, step, account, shipmentId } = biltSetup();
  const bilt = account("Bilt").id;
  const old = repo.addStaticContact(db, bilt, { name: "Old", email: "old@bilt.example" });
  assert.ok(summary(step("OD")).includes(`out_for_delivery/email/contact:${old}/pending`));
  repo.deleteStaticContact(db, old);
  assert.equal(repo.notificationsForShipment(db, shipmentId).find(n => n.audience === `contact:${old}`).contact_id,
    null, "history kept");

  const replacement = repo.addStaticContact(db, bilt, { name: "New", email: "new@bilt.example" });
  assert.notEqual(replacement, old, "ids are never reused");
  assert.deepEqual(repo.notifiedEvents(db, shipmentId, "email", repo.contactAudience(replacement)), []);
  assert.throws(() => repo.deleteStaticContact(db, old), /not found/);
});

// ---------- old statuses ----------

test("a status that is too old when first seen is recorded as skipped, not announced", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const { step, db, shipmentId } = setup({}, { ...OPTIONS, maxEventAgeHours: 48, now });
  const [p] = step("DL", { at: "2026-12-05T12:00:00Z", deliveredAt: "2026-12-05T12:00:00Z" });
  assert.equal(p.status, "skipped");
  assert.match(p.reason, /FedEx status is 120 hours old/);
  assert.equal(repo.notificationsForShipment(db, shipmentId)[0].status, "skipped");

  const fresh = setup({}, { ...OPTIONS, maxEventAgeHours: 48, now });
  assert.equal(fresh.step("IT", { at: "2026-12-10T09:00:00Z" })[0].status, "pending");
  assert.equal(fresh.step("OD", { at: "not a date" })[0].status, "pending", "unreadable time: sent");
});

// ---------- queue ----------

test("queued notifications are listed for sending", () => {
  const { step, db } = setup();
  step("IT");
  const pending = repo.pendingNotifications(db, "email");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].recipient, "office@example.com");
  assert.equal(pending[0].audience, "recipient");
  assert.equal(repo.pendingNotifications(db, "sms").length, 0);
});
