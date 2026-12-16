import { test } from "node:test";
import assert from "node:assert/strict";
import * as repo from "../src/db/repo.js";
import { createFedexClient, normalizeTrackResult } from "../src/tracking/fedexClient.js";
import { runTrackingCheck } from "../src/tracking/checker.js";
import { planCompletedDelivery } from "../src/notifications/planner.js";
import { DEFAULT_EVENTS } from "../src/notifications/events.js";
import { testDb } from "./helpers/db.js";

// ---------- a fake FedEx ----------

const result = (code, extra = {}) => ({
  latestStatusDetail: { code, description: { IT: "In transit", OD: "On FedEx vehicle for delivery", DL: "Delivered" }[code] ?? code,
    scanLocation: { city: "ATLANTA", stateOrProvinceCode: "GA" } },
  scanEvents: [{ date: "2026-12-07T08:00:00-05:00" }],
  dateAndTimes: code === "DL" ? [{ type: "ACTUAL_DELIVERY", dateTime: "2026-12-07T14:03:00-05:00" }] : [],
  estimatedDeliveryTimeWindow: { window: { ends: "2026-12-08T20:00:00-05:00" } },
  ...extra,
});

/**
 * statuses: tracking number -> track result, { error }, or an array of track results (a reused
 * number); script: optional list of HTTP statuses to return for the next track calls (e.g. [429, 401]).
 */
function fakeFedex({ statuses = {}, script = [], tokenStatus = 200, echo = n => n } = {}) {
  const calls = { token: 0, track: 0, numbers: [] };
  const json = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300, status, json: async () => body,
    headers: { get: k => headers[k.toLowerCase()] ?? null },
  });
  const fetch = async (url, init) => {
    if (url.endsWith("/oauth/token")) {
      calls.token++;
      return tokenStatus === 200
        ? json(200, { access_token: `token-${calls.token}`, expires_in: 3599 })
        : json(tokenStatus, { errors: [{ code: "NOT.AUTHORIZED.ERROR", message: "bad key" }] });
    }
    calls.track++;
    const next = script.shift();
    if (next && next !== 200) return json(next, { errors: [{ code: "ERR", message: `HTTP ${next}` }] });
    const numbers = JSON.parse(init.body).trackingInfo.map(t => t.trackingNumberInfo.trackingNumber);
    calls.numbers.push(numbers);
    return json(200, { output: { completeTrackResults: numbers.map(n => ({
      trackingNumber: echo(n),
      trackResults: Array.isArray(statuses[n]) ? statuses[n] : [statuses[n]?.error
        ? { error: { code: "TRACKING.TRACKINGNUMBER.NOTFOUND", message: "Tracking number cannot be found." } }
        : statuses[n] ?? result("IT")],
    })) } });
  };
  const client = createFedexClient({ baseUrl: "https://fedex.test", apiKey: "k", secretKey: "s", fetch, sleep: async () => {} });
  return { client, calls };
}

/** A test database with one shipment per tracking number (ids 1, 2, … in order). */
async function dbWithPackages(t, ...trackingNumbers) {
  const db = await testDb(t);
  for (const [i, tn] of trackingNumbers.entries()) {
    const sid = await repo.upsertShipment(db, { pace_shipment_id: i + 1, job: `J${i + 1}`, customer_code: "MAIN01" });
    await repo.addPackage(db, sid, tn);
  }
  return db;
}

// ---------- client ----------

test("normalizeTrackResult reads status, location, estimate and delivery time", () => {
  assert.deepEqual(normalizeTrackResult(result("DL")), {
    code: "DL", description: "Delivered", at: "2026-12-07T08:00:00-05:00", location: "ATLANTA, GA",
    estimatedDelivery: "2026-12-08T20:00:00-05:00", deliveredAt: "2026-12-07T14:03:00-05:00",
  });
  assert.equal(normalizeTrackResult(result("IT")).deliveredAt, null);
  assert.equal(normalizeTrackResult({}).code, "UNKNOWN");
  assert.equal(normalizeTrackResult({ scanEvents: null }).at, null);
});

test("normalizeTrackResult takes the newest scan by its time, whatever the order", () => {
  const r = result("IT", { scanEvents: [
    { date: "2026-12-06T09:00:00-05:00" }, { date: "2026-12-07T10:00:00-05:00" }, { date: "2026-12-05T08:00:00-05:00" },
  ] });
  assert.equal(normalizeTrackResult(r).at, "2026-12-07T10:00:00-05:00");
});

test("client takes the newest result when FedEx returns several for a reused number", async () => {
  const old = result("DL", { scanEvents: [{ date: "2024-03-01T10:00:00-05:00" }],
    dateAndTimes: [{ type: "ACTUAL_DELIVERY", dateTime: "2024-03-01T10:00:00-05:00" }],
    estimatedDeliveryTimeWindow: {} });
  const current = result("IT");
  for (const order of [[old, current], [current, old]]) {
    const { client } = fakeFedex({ statuses: { "111": order } });
    const [r] = await client.track(["111"]);
    assert.equal(r.status.code, "IT");
  }
});

test("client copes with a trailing slash in the FedEx address", async () => {
  const urls = [];
  const fetch = async url => {
    urls.push(url);
    return url.endsWith("/oauth/token")
      ? { ok: true, status: 200, json: async () => ({ access_token: "t", expires_in: 3599 }) }
      : { ok: true, status: 200, json: async () => ({ output: { completeTrackResults: [] } }) };
  };
  const client = createFedexClient({ baseUrl: "https://fedex.test/", apiKey: "k", secretKey: "s", fetch });
  await client.track(["1"]);
  assert.deepEqual(urls, ["https://fedex.test/oauth/token", "https://fedex.test/track/v1/trackingnumbers"]);
});

test("client reuses the login token across requests", async () => {
  const { client, calls } = fakeFedex();
  await client.track(["1"]);
  await client.track(["2"]);
  assert.equal(calls.token, 1);
  assert.equal(calls.track, 2);
});

test("client returns one result per number, in order, including not-found errors", async () => {
  const { client } = fakeFedex({ statuses: { "2": { error: true } } });
  const r = await client.track(["1", "2"]);
  assert.equal(r[0].status.code, "IT");
  assert.match(r[1].error, /NOTFOUND/);
});

test("client retries on rate limit and server errors", async () => {
  const { client, calls } = fakeFedex({ script: [429, 503] });
  const r = await client.track(["1"]);
  assert.equal(r[0].status.code, "IT");
  assert.equal(calls.track, 3);
});

test("client logs in again once if the token is rejected", async () => {
  const { client, calls } = fakeFedex({ script: [401] });
  const r = await client.track(["1"]);
  assert.equal(r[0].status.code, "IT");
  assert.equal(calls.token, 2);
});

test("client reports a failed login clearly", async () => {
  const { client } = fakeFedex({ tokenStatus: 401 });
  await assert.rejects(client.track(["1"]), /FedEx login failed \(HTTP 401\): NOT.AUTHORIZED.ERROR/);
});

test("client matches results even if FedEx drops leading zeros", async () => {
  const { client } = fakeFedex({ echo: n => n.replace(/^0+/, "") });
  const r = await client.track(["000123456789", "987"]);
  assert.equal(r[0].status.code, "IT");
  assert.equal(r[1].status.code, "IT");
});

test("client refuses more than 30 numbers in one request", async () => {
  const { client } = fakeFedex();
  await assert.rejects(client.track(Array.from({ length: 31 }, (_, i) => String(i))), /At most 30/);
});

// ---------- checker ----------

test("checker records new statuses and reports each change once", async t => {
  const db = await dbWithPackages(t, "111", "222");
  const fedex = fakeFedex({ statuses: { "111": result("IT"), "222": result("OD") } });

  const first = await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0 });
  assert.equal(first.checked, 2);
  assert.deepEqual(first.changes.map(c => [c.trackingNumber, c.from, c.to]), [["111", null, "IT"], ["222", null, "OD"]]);

  const second = await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0 });
  assert.equal(second.changes.length, 0);
  assert.equal(second.unchanged, 2);
});

test("checker stops checking a package once it is delivered", async t => {
  const db = await dbWithPackages(t, "111");
  const statuses = { "111": result("OD") };
  const fedex = fakeFedex({ statuses });
  await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0 });
  statuses["111"] = result("DL");
  const r = await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0 });
  assert.deepEqual(r.changes.map(c => [c.from, c.to]), [["OD", "DL"]]);
  assert.ok((await repo.getPackages(db, 1))[0].delivered_at);

  const after = await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0 });
  assert.equal(after.checked, 0);
});

test("checker skips packages checked recently", async t => {
  const db = await dbWithPackages(t, "111");
  const fedex = fakeFedex();
  await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 60 });
  const again = await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 60 });
  assert.equal(again.checked, 0);
});

test("checker sends at most 30 numbers per request", async t => {
  const numbers = Array.from({ length: 65 }, (_, i) => String(1000 + i));
  const db = await dbWithPackages(t, ...numbers);
  const fedex = fakeFedex();
  const r = await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0 });
  assert.equal(r.checked, 65);
  assert.deepEqual(fedex.calls.numbers.map(n => n.length), [30, 30, 5]);
});

test("checker saves per-number errors and keeps tracking those packages", async t => {
  const db = await dbWithPackages(t, "111", "222");
  const fedex = fakeFedex({ statuses: { "222": { error: true } } });
  const r = await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0 });
  assert.equal(r.errors.length, 1);
  const [pkg] = await repo.getPackages(db, 2);
  assert.match(pkg.check_error, /NOTFOUND/);
  assert.equal(pkg.active, true);
});

test("checker stops the run if FedEx login fails, marks that batch and leaves later batches alone", async t => {
  const db = await dbWithPackages(t, ...Array.from({ length: 35 }, (_, i) => String(1000 + i)));
  const fedex = fakeFedex({ tokenStatus: 401 });
  const r = await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0 });
  assert.match(r.aborted, /login failed/);
  assert.equal(fedex.calls.token, 1, "no second attempt for the next batch");
  const errors = await db.column("SELECT check_error FROM packages");
  assert.equal(errors.filter(e => /login failed/.test(e ?? "")).length, 30, "first batch marked");
  assert.equal(errors.filter(e => e === null).length, 5, "second batch never tried");
});

test("checker leaves a package that was stopped while FedEx was being asked", async t => {
  const db = await dbWithPackages(t, "111");
  const seen = [];
  // A new export voids the label while the FedEx request is on its way.
  const client = { track: async numbers => {
    await repo.syncPackages(db, 1, ["999"]);
    return numbers.map(n => ({ trackingNumber: n, status: { code: "DE", description: "Delivery exception" } }));
  } };
  const r = await runTrackingCheck(db, client, { minIntervalMinutes: 0, onChange: (tx, c) => seen.push(c) });
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.changes, []);
  assert.deepEqual(seen, [], "nothing planned");
  assert.equal((await repo.getPackages(db, 1)).find(p => p.tracking_number === "111").status_code, null);
});

test("checker hands each change to onChange, in the same transaction as the status", async t => {
  const db = await dbWithPackages(t, "111", "222");
  const fedex = fakeFedex({ statuses: { "111": result("OD"), "222": result("IT") } });

  // The follow-up step fails for one package: its status change must not be saved without it,
  // and the other package still goes through.
  const broken = (tx, c) => { if (c.trackingNumber === "111") throw new Error("planner broke"); };
  const first = await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0, onChange: broken });
  assert.deepEqual(first.changes.map(c => c.trackingNumber), ["222"]);
  assert.match(first.errors[0].error, /could not record status OD: planner broke/);
  const [pkg] = await repo.getPackages(db, 1);
  assert.equal(pkg.status_code, null, "rolled back");
  assert.match(pkg.check_error, /planner broke/);
  assert.equal(await db.value("SELECT count(*) FROM tracking_events WHERE package_id = 1"), 0);

  // Next run: the change is seen again and handed over once, with the transaction that holds it.
  const seen = [];
  const onChange = async (tx, c) => {
    seen.push([c.trackingNumber, c.from, c.to, (await repo.getPackage(tx, c.packageId)).status_code]);
  };
  const r = await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0, onChange });
  assert.deepEqual(seen, [["111", null, "OD", "OD"]], "the hook sees the new status before the commit");
  assert.equal(r.changes.length, 1);
  await runTrackingCheck(db, fedex.client, { minIntervalMinutes: 0, onChange });
  assert.equal(seen.length, 1, "no change, no call");
});

test("checker stops tracking packages not delivered after maxAgeDays", async t => {
  const db = await dbWithPackages(t, "111");
  await db.run("UPDATE packages SET created_at = '2020-01-01T00:00:00.000Z'");
  const r = await runTrackingCheck(db, fakeFedex().client, { minIntervalMinutes: 0, maxAgeDays: 30 });
  assert.equal(r.stopped, 1);
  assert.equal(r.checked, 0);
});

test("when the last undelivered package is stopped for age, the shipment's delivered message goes out", async t => {
  const db = await testDb(t);
  const sid = await repo.upsertShipment(db, { pace_shipment_id: 1, job: "J1", customer_code: "MAIN01", email: "a@example.com" });
  const delivered = await repo.addPackage(db, sid, "111");
  await repo.recordTrackingStatus(db, delivered, { code: "DL", deliveredAt: new Date().toISOString() });
  const lost = await repo.addPackage(db, sid, "222"); // never found by FedEx
  await db.run("UPDATE packages SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = $1", [lost]);

  const options = { emailEvents: DEFAULT_EVENTS, smsEvents: [] };
  const planned = [];
  const r = await runTrackingCheck(db, fakeFedex().client, { minIntervalMinutes: 0, maxAgeDays: 30,
    onPackagesStopped: async (tx, id) => planned.push(...await planCompletedDelivery(tx, id, options)) });
  assert.equal(r.stopped, 1);
  assert.deepEqual(planned.map(p => `${p.event}/${p.channel}/${p.status}`), ["delivered/email/pending"]);
});

test("if the follow-up for stopped packages fails, they stay tracked and are tried again", async t => {
  const db = await dbWithPackages(t, "111");
  await db.run("UPDATE packages SET created_at = '2020-01-01T00:00:00.000Z'");
  const r = await runTrackingCheck(db, fakeFedex().client, { minIntervalMinutes: 0, maxAgeDays: 30,
    onPackagesStopped: () => { throw new Error("planner broke"); } });
  assert.equal(r.stopped, 0);
  assert.match(r.errors[0].error, /could not stop tracking: planner broke/);
  assert.equal((await repo.getPackages(db, 1))[0].active, true);
});
