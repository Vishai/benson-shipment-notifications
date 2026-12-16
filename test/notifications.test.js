import { test } from "node:test";
import assert from "node:assert/strict";
import * as repo from "../src/db/repo.js";
import { eventForStatus, parseEventList, DEFAULT_EVENTS } from "../src/notifications/events.js";
import { planNotifications, planCompletedDelivery } from "../src/notifications/planner.js";
import { testDb } from "./helpers/db.js";

const OPTIONS = { emailEvents: DEFAULT_EVENTS, smsEvents: DEFAULT_EVENTS };
const DELIVERED_AT = { deliveredAt: "2026-12-08T14:00:00Z" };

/** A shipment with one tracking number. Returns ids and a helper to simulate a FedEx status change. */
async function setup(t, fields = {}, options = OPTIONS) {
  const db = await testDb(t);
  const shipmentId = await repo.upsertShipment(db, {
    pace_shipment_id: 1, job: "J1", customer_code: "MAIN01", email: "office@example.com", ...fields,
  });
  const packageId = await repo.addPackage(db, shipmentId, "111");
  const step = async (code, status = {}) => {
    const pkg = await repo.getPackage(db, packageId);
    await repo.recordTrackingStatus(db, packageId, { code, ...status });
    return planNotifications(db,
      [{ packageId, shipmentId, trackingNumber: "111", from: pkg.status_code, to: code, status: { code, ...status } }],
      options);
  };
  const account = name => repo.getAccountByName(db, name);
  return { db, shipmentId, packageId, step, account };
}

/** A Bilt shipment: its customer code mapped to the Bilt account. */
async function biltSetup(t, fields = {}) {
  const s = await setup(t, { customer_code: "BILT01", mobile_phone: "(404) 555-0199", ...fields });
  await repo.mapCustomerCode(s.db, "BILT01", (await s.account("Bilt")).id);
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

test("a Main shipment gets one email per step, in order; label created and picked up are off by default", async t => {
  const { step } = await setup(t);
  assert.deepEqual(summary(await step("OC")), [], "label created: off by default");
  assert.deepEqual(summary(await step("PU")), [], "picked up: off by default");
  assert.deepEqual(summary(await step("IT")), ["in_transit/email/recipient/pending"]);
  assert.deepEqual(summary(await step("AR")), [], "more in-transit scans: no repeat");
  assert.deepEqual(summary(await step("OD")), ["out_for_delivery/email/recipient/pending"]);
  assert.deepEqual(summary(await step("DL", DELIVERED_AT)), ["delivered/email/recipient/pending"]);
});

test("Bilt shipments also get a text; a missing mobile number is recorded as skipped", async t => {
  const { step } = await biltSetup(t);
  assert.deepEqual(summary(await step("IT")), ["in_transit/email/recipient/pending", "in_transit/sms/recipient/pending"]);

  const other = await biltSetup(t, { mobile_phone: null });
  const planned = await other.step("IT");
  assert.deepEqual(summary(planned), ["in_transit/email/recipient/pending", "in_transit/sms/recipient/skipped"]);
  assert.equal(planned[1].reason, "no mobile number");
});

test("no email address: recorded as skipped, not sent", async t => {
  const { step } = await setup(t, { email: null });
  const [p] = await step("IT");
  assert.equal(p.status, "skipped");
  assert.equal(p.reason, "no email address");
});

test("an unmapped customer code uses the default account (Main: email only)", async t => {
  const { step } = await setup(t, { customer_code: "NEW99", mobile_phone: "(404) 555-0199" });
  assert.deepEqual(summary(await step("IT")), ["in_transit/email/recipient/pending"]);
});

test("no step is sent after a later one (e.g. in transit after out for delivery)", async t => {
  const { step } = await setup(t);
  await step("OD");
  assert.deepEqual(summary(await step("IT")), [], "re-routed back to in transit: no message");
});

test("a package first seen as delivered gets only the delivered message", async t => {
  const { step } = await setup(t);
  assert.deepEqual(summary(await step("DL", DELIVERED_AT)), ["delivered/email/recipient/pending"]);
});

test("an exception is sent once, and later progress still goes out", async t => {
  const { step } = await setup(t);
  await step("IT");
  assert.deepEqual(summary(await step("DE")), ["exception/email/recipient/pending"]);
  assert.deepEqual(summary(await step("DY")), [], "second problem: no repeat");
  assert.deepEqual(summary(await step("OD")), ["out_for_delivery/email/recipient/pending"]);
});

test("held at a FedEx location: off by default; when on, sent once and outside the step order", async t => {
  const off = await setup(t);
  assert.deepEqual(summary(await off.step("HL")), []);

  const { db, step, account } = await setup(t);
  await repo.updateAccount(db, (await account("Main")).id, { emailEvents: [...DEFAULT_EVENTS, "held_at_location"] });
  await step("OD");
  assert.deepEqual(summary(await step("HL")), ["held_at_location/email/recipient/pending"], "after a failed delivery attempt");
  await step("OD");
  assert.deepEqual(summary(await step("HL")), [], "held again after another attempt: no repeat");
  assert.deepEqual(summary(await step("DL", DELIVERED_AT)), ["delivered/email/recipient/pending"]);
});

test("label created and picked up can be turned on, and keep the step order", async t => {
  const { db, step, account } = await setup(t);
  await repo.updateAccount(db, (await account("Main")).id, { emailEvents: ["label_created", "picked_up", "in_transit"] });
  assert.deepEqual(summary(await step("OC")), ["label_created/email/recipient/pending"]);
  assert.deepEqual(summary(await step("IT")), ["in_transit/email/recipient/pending"], "picked-up scan missed: fine");
  assert.deepEqual(summary(await step("PU")), [], "picked up after in transit: out of date");
});

test("accounts choose their own events per channel", async t => {
  const { db, step, account } = await setup(t);
  await repo.updateAccount(db, (await account("Main")).id, { emailEvents: ["delivered"] });
  assert.deepEqual(summary(await step("IT")), []);
  assert.deepEqual(summary(await step("DL", DELIVERED_AT)), ["delivered/email/recipient/pending"]);
});

test("email can be switched off for an account", async t => {
  const { db, step, account } = await setup(t);
  await repo.updateAccount(db, (await account("Main")).id, { emailEnabled: false });
  assert.deepEqual(summary(await step("IT")), []);
});

test("deleted shipments get nothing", async t => {
  const { step } = await setup(t, { deleted: true });
  assert.deepEqual(summary(await step("IT")), []);
});

test("with two tracking numbers, delivered waits for both", async t => {
  const { db, shipmentId, packageId } = await setup(t);
  const second = await repo.addPackage(db, shipmentId, "222");
  const change = async (pid, tn, code) => {
    await repo.recordTrackingStatus(db, pid, { code, ...(code === "DL" ? DELIVERED_AT : {}) });
    return planNotifications(db, [{ packageId: pid, shipmentId, trackingNumber: tn, to: code }], OPTIONS);
  };
  assert.deepEqual(summary(await change(packageId, "111", "DL")), []);
  assert.deepEqual(summary(await change(second, "222", "DL")), ["delivered/email/recipient/pending"]);
});

test("planning inside a caller's transaction is undone with it", async t => {
  const { db, shipmentId, packageId } = await setup(t);
  await assert.rejects(db.tx(async tx => {
    await repo.recordTrackingStatus(tx, packageId, { code: "IT" });
    const planned = await planNotifications(tx, [{ packageId, shipmentId, trackingNumber: "111", to: "IT" }], OPTIONS);
    assert.equal(planned.length, 1);
    throw new Error("crash before commit");
  }), /crash before commit/);
  assert.deepEqual(await repo.notificationsForShipment(db, shipmentId), [], "nothing queued");
  assert.equal((await repo.getPackage(db, packageId)).status_code, null, "status not saved either");
});

test("a number no longer tracked announces nothing (label voided while FedEx was being asked)", async t => {
  const { db, shipmentId, packageId } = await setup(t);
  await repo.syncPackages(db, shipmentId, ["222"]); // reprinted: 111 stopped
  await repo.recordTrackingStatus(db, packageId, { code: "DE" });
  assert.deepEqual(await planNotifications(db, [{ packageId, shipmentId, trackingNumber: "111", to: "DE" }], OPTIONS), []);
});

test("delivered goes out when the last undelivered number is stopped instead of delivered", async t => {
  const { db, shipmentId, packageId } = await setup(t);
  await repo.addPackage(db, shipmentId, "222");
  await repo.recordTrackingStatus(db, packageId, { code: "DL", at: "2026-12-08T13:59:00Z", ...DELIVERED_AT });
  assert.deepEqual(summary(await planNotifications(db, [{ packageId, shipmentId, trackingNumber: "111", to: "DL" }], OPTIONS)),
    [], "222 not delivered yet");
  assert.deepEqual(await planCompletedDelivery(db, shipmentId, OPTIONS), [], "still waiting for 222");

  await repo.syncPackages(db, shipmentId, ["111"]); // 222's label voided in a newer export
  const planned = await planCompletedDelivery(db, shipmentId, OPTIONS);
  assert.deepEqual(summary(planned), ["delivered/email/recipient/pending"]);
  assert.equal(planned[0].trackingNumber, "111");
  assert.deepEqual(await planCompletedDelivery(db, shipmentId, OPTIONS), [], "only once");

  // Timed by the delivery itself, so the age limit still applies.
  const late = await setup(t);
  await repo.addPackage(late.db, late.shipmentId, "222");
  await repo.recordTrackingStatus(late.db, late.packageId, { code: "DL", at: "2026-12-01T10:00:00Z", deliveredAt: "2026-12-01T10:00:00Z" });
  await repo.syncPackages(late.db, late.shipmentId, ["111"]);
  const [old] = await planCompletedDelivery(late.db, late.shipmentId,
    { ...OPTIONS, maxEventAgeHours: 48, now: Date.parse("2026-12-08T12:00:00Z") });
  assert.equal(old.status, "skipped");

  // Nothing delivered, everything stopped: no message.
  const none = await setup(t);
  await repo.syncPackages(none.db, none.shipmentId, []);
  assert.deepEqual(await planCompletedDelivery(none.db, none.shipmentId, OPTIONS), []);
});

// ---------- static contacts ----------

test("static contacts get every shipment of their account, whoever the recipient is", async t => {
  const { db, step, account } = await biltSetup(t);
  const ops = await repo.addStaticContact(db, (await account("Bilt")).id, { name: "Bilt Ops", email: "ops@bilt.example" });
  const planned = await step("IT");
  assert.deepEqual(summary(planned), [
    "in_transit/email/recipient/pending", "in_transit/sms/recipient/pending",
    `in_transit/email/contact:${ops}/pending`,
  ]);
  assert.equal(planned[2].recipient, "ops@bilt.example");
  assert.equal(planned[2].contactId, ops);
  assert.deepEqual(summary(await step("AR")), [], "no repeats for contacts either");

  // A second Bilt shipment, different recipient: the contact gets that one too.
  const sid2 = await repo.upsertShipment(db, { pace_shipment_id: 2, job: "J2", customer_code: "BILT01", email: "other@example.com" });
  const pid2 = await repo.addPackage(db, sid2, "222");
  await repo.recordTrackingStatus(db, pid2, { code: "OD" });
  const second = await planNotifications(db, [{ packageId: pid2, shipmentId: sid2, trackingNumber: "222", to: "OD" }], OPTIONS);
  assert.ok(summary(second).includes(`out_for_delivery/email/contact:${ops}/pending`));
});

test("static contacts of another account get nothing", async t => {
  const { db, step, account } = await setup(t); // Main shipment
  await repo.addStaticContact(db, (await account("Bilt")).id, { name: "Bilt Ops", email: "ops@bilt.example" });
  assert.deepEqual(summary(await step("IT")), ["in_transit/email/recipient/pending"]);
});

test("static contacts: own events, texts only when enabled, inactive ones skipped, missing address logged", async t => {
  const { db, step, account } = await biltSetup(t);
  const bilt = (await account("Bilt")).id;
  const dl = await repo.addStaticContact(db, bilt, { name: "Delivered only", email: "d@bilt.example", emailEvents: ["delivered"] });
  const sms = await repo.addStaticContact(db, bilt, { name: "Texter", mobilePhone: "(404) 555-0124", smsEnabled: true });
  const off = await repo.addStaticContact(db, bilt, { name: "Gone", email: "gone@bilt.example" });
  await repo.updateStaticContact(db, off, { active: false });
  const noEmail = await repo.addStaticContact(db, bilt, { name: "No Email", emailEnabled: true });

  const it = summary(await step("IT"));
  assert.ok(!it.some(s => s.includes(`contact:${dl}`)), "delivered-only contact skips in transit");
  assert.ok(it.includes(`in_transit/sms/contact:${sms}/pending`));
  assert.ok(!it.some(s => s.includes(`contact:${off}`)), "inactive contact gets nothing");
  assert.ok(it.includes(`in_transit/email/contact:${noEmail}/skipped`));

  const done = summary(await step("DL", DELIVERED_AT));
  assert.ok(done.includes(`delivered/email/contact:${dl}/pending`));
});

test("a contact added after another is deleted never inherits that contact's history", async t => {
  const { db, step, account, shipmentId } = await biltSetup(t);
  const bilt = (await account("Bilt")).id;
  const old = await repo.addStaticContact(db, bilt, { name: "Old", email: "old@bilt.example" });
  assert.ok(summary(await step("OD")).includes(`out_for_delivery/email/contact:${old}/pending`));
  await repo.deleteStaticContact(db, old);
  assert.equal((await repo.notificationsForShipment(db, shipmentId)).find(n => n.audience === `contact:${old}`).contact_id,
    null, "history kept");

  const replacement = await repo.addStaticContact(db, bilt, { name: "New", email: "new@bilt.example" });
  assert.notEqual(replacement, old, "ids are never reused");
  assert.deepEqual(await repo.notifiedEvents(db, shipmentId, "email", repo.contactAudience(replacement)), []);
  await assert.rejects(repo.deleteStaticContact(db, old), /not found/);
});

// ---------- old statuses ----------

test("a status that is too old when first seen is recorded as skipped, not announced", async t => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const { step, db, shipmentId } = await setup(t, {}, { ...OPTIONS, maxEventAgeHours: 48, now });
  const [p] = await step("DL", { at: "2026-12-05T12:00:00Z", deliveredAt: "2026-12-05T12:00:00Z" });
  assert.equal(p.status, "skipped");
  assert.match(p.reason, /FedEx status is 120 hours old/);
  assert.equal((await repo.notificationsForShipment(db, shipmentId))[0].status, "skipped");

  const fresh = await setup(t, {}, { ...OPTIONS, maxEventAgeHours: 48, now });
  assert.equal((await fresh.step("IT", { at: "2026-12-10T09:00:00Z" }))[0].status, "pending");
  assert.equal((await fresh.step("OD", { at: "not a date" }))[0].status, "pending", "unreadable time: sent");
});

// ---------- queue ----------

test("queued notifications are listed for sending", async t => {
  const { step, db } = await setup(t);
  await step("IT");
  const pending = await repo.pendingNotifications(db, "email");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].recipient, "office@example.com");
  assert.equal(pending[0].audience, "recipient");
  assert.equal((await repo.pendingNotifications(db, "sms")).length, 0);
});
