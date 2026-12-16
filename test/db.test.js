import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../src/db/index.js";
import * as repo from "../src/db/repo.js";
import { secondConnection, testDb } from "./helpers/db.js";

const sample = {
  pace_shipment_id: 1001001,
  job: "5001001",
  customer_code: "CUST01",
  dsf_order_id: "700100",
  email: "recipient@example.com",
  ship_via_id: 5049,
  ship_via_description: "FedEx Ground",
  shipped: true,
  deleted: false,
  pace_last_modified: "2026-12-02 16:34:45.0",
};

/** A folder of migration files for one test. */
function migrationsDir(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

// ---------- schema and database layer ----------

test("migrations run once and are recorded", async t => {
  const db = await testDb(t);
  assert.deepEqual(await migrate(db), [], "second run applies nothing");
  const tables = await db.column(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = $1", [db.schema]);
  for (const name of ["shipments", "packages", "tracking_events", "notifications", "accounts",
    "account_customer_codes", "static_contacts", "import_files", "admin_users", "admin_sessions",
    "admin_log", "job_runs", "schema_migrations"]) {
    assert.ok(tables.includes(name), `table ${name} exists`);
  }
  assert.deepEqual(await db.column("SELECT name FROM schema_migrations ORDER BY name"),
    ["001_schema.sql", "002_operations.sql", "003_account_reply_to.sql", "004_no_reply_address.sql"]);
  assert.equal((await repo.getAccountByName(db, "Bilt")).replyTo, null, "Bilt: no reply address, replies bounce (004)");
  assert.equal((await repo.getAccountByName(db, "Main")).replyTo, null, "Main: the app default");
});

test("a failing migration changes nothing and isn't recorded, so the next run tries it again", async t => {
  const db = await testDb(t, { migrate: false });
  const dir = migrationsDir(t, {
    "001_a.sql": "CREATE TABLE a (id integer PRIMARY KEY);",
    "002_bad.sql": "CREATE TABLE b (id integer PRIMARY KEY); INSERT INTO a VALUES (1); SELECT no_such_function();",
  });
  await assert.rejects(migrate(db, { dir }), /Migration 002_bad.sql failed, nothing from it was applied/);
  assert.deepEqual(await db.column("SELECT name FROM schema_migrations"), ["001_a.sql"]);
  assert.equal(await db.value("SELECT to_regclass('b')"), null, "table b rolled back");
  assert.equal(await db.value("SELECT count(*) FROM a"), 0, "insert rolled back");

  writeFileSync(join(dir, "002_bad.sql"), "CREATE TABLE b (id integer PRIMARY KEY);");
  assert.deepEqual(await migrate(db, { dir }), ["002_bad.sql"]);
});

test("two processes migrating at once apply each migration once", async t => {
  const db = await testDb(t, { migrate: false });
  const other = await secondConnection(t, db);
  const dir = migrationsDir(t, {
    "001_a.sql": "CREATE TABLE a (id integer PRIMARY KEY); SELECT pg_sleep(0.2);",
    "002_b.sql": "CREATE TABLE b (id integer PRIMARY KEY);",
  });
  const [x, y] = await Promise.all([migrate(db, { dir }), migrate(other, { dir })]);
  assert.deepEqual([...x, ...y].sort(), ["001_a.sql", "002_b.sql"]);
});

test("times come back as ISO text, yes/no as true/false, counts as numbers", async t => {
  const db = await testDb(t);
  const id = await repo.upsertShipment(db, sample);
  const row = await repo.getShipment(db, id);
  assert.match(row.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(row.shipped, true);
  assert.equal(row.deleted, false);
  assert.equal(row.pace_shipment_id, 1001001, "bigint as a number");
  assert.equal(await db.value("SELECT count(*) FROM shipments"), 1);
  assert.equal(row.pace_last_modified, "2026-12-02 16:34:45.0", "Pace's text kept as is");
});

test("write transactions roll back on error and take turns", async t => {
  const db = await testDb(t);
  await assert.rejects(db.tx(async tx => {
    await repo.upsertShipment(tx, sample);
    throw new Error("boom");
  }), /boom/);
  assert.equal(await db.value("SELECT count(*) FROM shipments"), 0, "rolled back");

  // A second writer (another process) waits until the first commits.
  const other = await secondConnection(t, db);
  const order = [];
  let releaseFirst;
  const first = db.tx(async tx => {
    await repo.upsertShipment(tx, sample);
    order.push("first wrote");
    await new Promise(resolve => { releaseFirst = resolve; });
    order.push("first commits");
  });
  while (!releaseFirst) await new Promise(r => setTimeout(r, 5));
  const second = other.tx(async tx => {
    order.push("second started");
    const existing = await repo.getShipmentByPaceId(tx, sample.pace_shipment_id);
    order.push(existing ? "second sees it" : "second sees nothing");
  });
  await new Promise(r => setTimeout(r, 150));
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first wrote", "first commits", "second started", "second sees it"]);
});

test("the database stores any character Pace may send (UTF-8)", async t => {
  const db = await testDb(t);
  const name = "Zoë’s Café → 東京 🚚";
  const id = await repo.upsertShipment(db, { ...sample, recipient_name: name });
  assert.equal((await repo.getShipment(db, id)).recipient_name, name);
});

test("a transaction can't be used after it has finished", async t => {
  const db = await testDb(t);
  let saved;
  await db.tx(async tx => { saved = tx; });
  assert.throws(() => saved.query("SELECT 1"), /already finished/);
});

// ---------- shipments and packages ----------

test("upsertShipment inserts, then updates the same Pace shipment", async t => {
  const db = await testDb(t);
  const id1 = await repo.upsertShipment(db, sample);
  const id2 = await repo.upsertShipment(db, { ...sample, email: "new@example.com", deleted: true });
  assert.equal(id1, id2);
  const row = await repo.getShipmentByPaceId(db, 1001001);
  assert.equal(row.email, "new@example.com");
  assert.equal(row.deleted, true);
  assert.equal(await db.value("SELECT count(*) FROM shipments"), 1);
});

test("addPackage does not duplicate a tracking number", async t => {
  const db = await testDb(t);
  const sid = await repo.upsertShipment(db, sample);
  const p1 = await repo.addPackage(db, sid, "000123456789");
  const p2 = await repo.addPackage(db, sid, " 0001 2345 6789 ", 9001001);
  assert.equal(p1, p2);
  const pkgs = await repo.getPackages(db, sid);
  assert.equal(pkgs.length, 1);
  assert.equal(pkgs[0].pace_carton_id, 9001001);
});

test("syncPackages stops numbers that are no longer on the shipment (voided label)", async t => {
  const db = await testDb(t);
  const sid = await repo.upsertShipment(db, sample);
  await repo.syncPackages(db, sid, ["111"]);
  const r = await repo.syncPackages(db, sid, ["222"]);
  assert.equal(r.stopped, 1);
  assert.deepEqual((await repo.getPackages(db, sid)).map(p => [p.tracking_number, p.active]),
    [["111", false], ["222", true]]);
  assert.deepEqual((await repo.packagesToCheck(db)).map(p => p.tracking_number), ["222"]);

  await repo.syncPackages(db, sid, ["111", "222"]);
  assert.equal((await repo.getPackages(db, sid))[0].active, true, "a number that comes back is tracked again");
  assert.equal((await repo.syncPackages(db, sid, [])).stopped, 2, "no numbers: nothing left to track");
});

test("packagesToCheck skips delivered packages and deleted shipments", async t => {
  const db = await testDb(t);
  const a = await repo.addPackage(db, await repo.upsertShipment(db, sample), "111");
  const b = await repo.addPackage(db, await repo.upsertShipment(db, { ...sample, pace_shipment_id: 2 }), "222");
  await repo.addPackage(db, await repo.upsertShipment(db, { ...sample, pace_shipment_id: 3, deleted: true }), "333");
  await repo.recordTrackingStatus(db, b, { code: "DL", description: "Delivered", deliveredAt: "2026-12-04T15:00:00Z" });
  assert.deepEqual((await repo.packagesToCheck(db)).map(p => p.id), [a]);
});

test("packagesToCheck: never checked first, then the oldest check; recent checks wait", async t => {
  const db = await testDb(t);
  const sid = await repo.upsertShipment(db, sample);
  const [old, recent, never] = [await repo.addPackage(db, sid, "111"), await repo.addPackage(db, sid, "222"),
    await repo.addPackage(db, sid, "333")];
  await db.run("UPDATE packages SET last_checked_at = $1 WHERE id = $2", ["2026-12-01T10:00:00Z", old]);
  await db.run("UPDATE packages SET last_checked_at = $1 WHERE id = $2", ["2026-12-15T10:00:00Z", recent]);
  assert.deepEqual((await repo.packagesToCheck(db)).map(p => p.id), [never, old, recent]);
  assert.deepEqual((await repo.packagesToCheck(db, 500, "2026-12-10T00:00:00Z")).map(p => p.id), [never, old]);
  assert.deepEqual((await repo.packagesToCheck(db, 1)).map(p => p.id), [never], "limit");
});

test("recordTrackingStatus adds an event only when the status changes", async t => {
  const db = await testDb(t);
  const sid = await repo.upsertShipment(db, sample);
  const pid = await repo.addPackage(db, sid, "000123456789");
  assert.equal(await repo.recordTrackingStatus(db, pid, { code: "IT", description: "On the way" }), true);
  assert.equal(await repo.recordTrackingStatus(db, pid, { code: "IT", description: "On the way" }), false);
  assert.equal(await repo.recordTrackingStatus(db, pid, { code: "OD", description: "Out for delivery" }), true);
  const events = await db.column("SELECT status_code FROM tracking_events WHERE package_id = $1 ORDER BY id", [pid]);
  assert.deepEqual(events, ["IT", "OD"]);
  const [pkg] = await repo.getPackages(db, sid);
  assert.equal(pkg.status_code, "OD");
  assert.ok(pkg.last_checked_at);
});

test("a delivered status without a delivery time still marks the package delivered", async t => {
  const db = await testDb(t);
  const sid = await repo.upsertShipment(db, sample);
  const pid = await repo.addPackage(db, sid, "111");
  await repo.recordTrackingStatus(db, pid, { code: "DL", at: "2026-12-07T14:03:00-05:00" });
  assert.equal((await repo.getPackages(db, sid))[0].delivered_at, "2026-12-07T14:03:00-05:00",
    "FedEx's time kept as given, with its offset");
  assert.equal(await repo.undeliveredPackageCount(db, sid), 0);

  const pid2 = await repo.addPackage(db, sid, "222");
  await repo.recordTrackingStatus(db, pid2, { code: "DL" });
  assert.ok((await repo.getPackages(db, sid))[1].delivered_at, "no time at all: the time it was seen");
});

// ---------- notifications ----------

test("claimNotification: one per shipment, event, channel and audience", async t => {
  const db = await testDb(t);
  const sid = await repo.upsertShipment(db, sample);
  const n = { shipmentId: sid, event: "in_transit", channel: "email", recipient: "a@example.com" };
  const first = await repo.claimNotification(db, n);
  assert.ok(first);
  assert.equal(await repo.claimNotification(db, n), null, "duplicate is refused");
  assert.ok(await repo.claimNotification(db, { ...n, channel: "sms", recipient: "+14045550100" }), "other channel is allowed");
  assert.ok(await repo.claimNotification(db, { ...n, event: "delivered" }), "other event is allowed");
  assert.ok(await repo.claimNotification(db, { ...n, audience: repo.contactAudience(7), recipient: "c@example.com" }),
    "a static contact gets its own copy");
  await assert.rejects(repo.claimNotification(db, { ...n, event: "nonsense" }), /Unknown notification event/);

  await repo.markNotificationFailed(db, first, "SMTP timeout");
  assert.equal((await repo.failedNotifications(db)).length, 1);
  await repo.markNotificationSent(db, first, "msg-123");
  assert.equal((await repo.failedNotifications(db)).length, 0);
});

test("two processes claiming the same notification at once: only one gets it", async t => {
  const db = await testDb(t);
  const other = await secondConnection(t, db);
  const sid = await repo.upsertShipment(db, sample);
  const n = { shipmentId: sid, event: "in_transit", channel: "email", recipient: "a@example.com" };
  const ids = await Promise.all([repo.claimNotification(db, n), repo.claimNotification(other, n)]);
  assert.equal(ids.filter(Boolean).length, 1);

  const id = ids.find(Boolean);
  const leaseCutoff = new Date(Date.now() - 600_000).toISOString();
  const claims = await Promise.all([repo.claimForSending(db, id, { leaseCutoff }), repo.claimForSending(other, id, { leaseCutoff })]);
  assert.equal(claims.filter(Boolean).length, 1, "only one sender may send it");
});

// ---------- accounts ----------

test("accounts: Main is the default, Bilt exists, customer codes choose the account", async t => {
  const db = await testDb(t);
  const main = await repo.accountForCustomerCode(db, "UNKNOWN");
  assert.deepEqual(main, { id: main.id, name: "Main", isDefault: true, emailEnabled: true, smsEnabled: false,
    emailEvents: null, smsEvents: null, replyTo: null, notes: main.notes });
  assert.equal((await repo.accountForCustomerCode(db, null)).name, "Main", "no customer code: default account");

  const bilt = await repo.getAccountByName(db, "bilt");
  assert.equal(bilt.smsEnabled, true);
  await repo.mapCustomerCode(db, " BILT01 ", bilt.id);
  assert.equal((await repo.accountForCustomerCode(db, "BILT01")).name, "Bilt");
  assert.deepEqual(await repo.customerCodesForAccount(db, bilt.id), ["BILT01"]);
  await repo.unmapCustomerCode(db, "BILT01");
  assert.equal((await repo.accountForCustomerCode(db, "BILT01")).name, "Main");
});

test("accounts can be added and changed without code changes", async t => {
  const db = await testDb(t);
  const id = await repo.createAccount(db, { name: "Acme", smsEnabled: true, smsEvents: "delivered, exception" });
  assert.deepEqual((await repo.getAccount(db, id)).smsEvents, ["delivered", "exception"]);
  await repo.updateAccount(db, id, { emailEvents: [], notes: "texts only" });
  assert.deepEqual((await repo.getAccount(db, id)).emailEvents, [], "empty list = no email events (not the default)");
  await assert.rejects(repo.updateAccount(db, id, { emailEvents: "in-transit" }), /Unknown notification event/);
  await assert.rejects(repo.createAccount(db, { name: "acme" }), err => err.code === "23505",
    "names are unique, any case");

  await repo.updateAccount(db, id, { isDefault: true });
  assert.equal((await repo.accountForCustomerCode(db, "X")).name, "Acme");
  assert.equal((await repo.getAccountByName(db, "Main")).isDefault, false, "only one default");
  await assert.rejects(repo.updateAccount(db, id, { isDefault: false }), /another account the default/);
  await assert.rejects(repo.deleteAccount(db, id), /default account can't be deleted/);

  const main = await repo.getAccountByName(db, "Main");
  await repo.updateAccount(db, main.id, { isDefault: true });
  await repo.mapCustomerCode(db, "ACME1", id);
  await repo.addStaticContact(db, id, { name: "Ops", email: "ops@example.com" });
  await repo.deleteAccount(db, id);
  assert.equal((await repo.accountForCustomerCode(db, "ACME1")).name, "Main", "its codes fall back to the default");
  assert.equal(await db.value("SELECT count(*) FROM static_contacts"), 0, "its contacts are removed");
});

test("static contacts: email on by default when there is an address, texts off until enabled", async t => {
  const db = await testDb(t);
  const bilt = await repo.getAccountByName(db, "Bilt");
  const a = await repo.addStaticContact(db, bilt.id, { name: "Bilt Ops", email: " ops@bilt.example ", mobilePhone: "(404) 555-0123" });
  const b = await repo.addStaticContact(db, bilt.id, { name: "Text Only", mobilePhone: "(404) 555-0124", smsEnabled: true });
  assert.deepEqual(await repo.getStaticContact(db, a), {
    id: a, accountId: bilt.id, name: "Bilt Ops", email: "ops@bilt.example", mobilePhone: "(404) 555-0123",
    emailEnabled: true, smsEnabled: false, emailEvents: null, smsEvents: null, active: true, notes: null,
  });
  assert.equal((await repo.getStaticContact(db, b)).emailEnabled, false);

  await repo.updateStaticContact(db, b, { active: false });
  assert.deepEqual((await repo.listStaticContacts(db, bilt.id, { activeOnly: true })).map(c => c.name), ["Bilt Ops"]);
  assert.equal((await repo.listStaticContacts(db, bilt.id)).length, 2);
  await assert.rejects(repo.updateStaticContact(db, 999, { name: "x" }), /not found/);
});

test("a deleted static contact's id is never given to a new contact", async t => {
  const db = await testDb(t);
  const bilt = await repo.getAccountByName(db, "Bilt");
  const first = await repo.addStaticContact(db, bilt.id, { name: "A", email: "a@example.com" });
  await repo.deleteStaticContact(db, first);
  const second = await repo.addStaticContact(db, bilt.id, { name: "B", email: "b@example.com" });
  assert.ok(second > first);
});

// ---------- import files ----------

test("import files are recognised by content hash", async t => {
  const db = await testDb(t);
  assert.equal(await repo.isFileImported(db, "abc"), false);
  await repo.recordImportFile(db, { fileName: "export.xml", sha256: "abc", shipmentsCount: 1 });
  assert.equal(await repo.isFileImported(db, "abc"), true);
});
