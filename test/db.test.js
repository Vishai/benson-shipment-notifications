import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, migrate } from "../src/db/index.js";
import * as repo from "../src/db/repo.js";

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

// ---------- schema ----------

test("migrations run once and are recorded", () => {
  const db = openDb(":memory:");
  assert.deepEqual(migrate(db), [], "second run applies nothing");
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
  for (const t of ["shipments", "packages", "tracking_events", "notifications", "accounts",
    "account_customer_codes", "static_contacts", "import_files"]) {
    assert.ok(tables.includes(t), `table ${t} exists`);
  }
  assert.ok(!tables.includes("customer_rules"), "replaced by accounts");
});

test("migration 004 carries old customer rules and notifications over", () => {
  // A database as it was before accounts existed (migrations 001-003), with some data.
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT 'x')");
  for (const name of ["001_initial.sql", "002_mobile_phone.sql", "003_rule_events.sql"]) {
    db.exec(readFileSync(new URL(`../src/db/migrations/${name}`, import.meta.url), "utf8"));
    db.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(name);
  }
  db.prepare("INSERT INTO customer_rules (customer_code, brand, sms_enabled) VALUES ('BILT01', 'bilt', 1)").run();
  db.prepare("INSERT INTO customer_rules (customer_code, brand) VALUES ('MAIN01', 'main')").run();
  db.prepare("INSERT INTO shipments (pace_shipment_id, job, customer_code) VALUES (1, 'J1', 'BILT01')").run();
  db.prepare(`INSERT INTO notifications (shipment_id, event, channel, recipient, status)
              VALUES (1, 'in_transit', 'email', 'a@example.com', 'sent')`).run();

  const applied = migrate(db);
  assert.equal(applied[0], "004_accounts.sql", "001-003 not run again; 004 next (later migrations follow)");
  assert.ok(applied.every(name => name >= "004"));

  assert.deepEqual(repo.listAccounts(db).map(a => [a.name, a.isDefault]), [["Main", true], ["Bilt", false]]);
  assert.equal(repo.accountForCustomerCode(db, "BILT01").name, "Bilt");
  assert.equal(repo.accountForCustomerCode(db, "MAIN01").name, "Main");
  const [n] = repo.notificationsForShipment(db, 1);
  assert.equal(n.audience, "recipient");
  assert.equal(n.status, "sent");
  assert.equal(repo.claimNotification(db, { shipmentId: 1, event: "in_transit", channel: "email", recipient: "a@example.com" }),
    null, "the old row still blocks a repeat");
});

test("a migration can rebuild a table others point to without losing their rows; broken keys are refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  try {
    writeFileSync(join(dir, "001_tables.sql"), `
      CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent (id) ON DELETE CASCADE);
      INSERT INTO parent VALUES (1, 'p'); INSERT INTO child VALUES (1, 1);`);
    writeFileSync(join(dir, "002_rebuild_parent.sql"), `
      CREATE TABLE parent_new (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
      INSERT INTO parent_new SELECT id, name FROM parent;
      DROP TABLE parent;
      ALTER TABLE parent_new RENAME TO parent;`);
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    const children = () => db.prepare("SELECT COUNT(*) FROM child").pluck().get();

    assert.deepEqual(migrate(db, { dir }), ["001_tables.sql", "002_rebuild_parent.sql"]);
    assert.equal(children(), 1, "dropping the old parent table did not cascade");
    assert.equal(db.pragma("foreign_keys", { simple: true }), 1, "foreign keys back on");

    writeFileSync(join(dir, "003_bad.sql"), "INSERT INTO child VALUES (2, 99);");
    assert.throws(() => migrate(db, { dir }), /Migration 003_bad.sql breaks 1 foreign key/);
    assert.equal(children(), 1, "rolled back");
    assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
    assert.ok(!db.prepare("SELECT 1 FROM schema_migrations WHERE name = '003_bad.sql'").get());

    db.prepare("DELETE FROM parent WHERE id = 1").run();
    assert.equal(children(), 0, "the rebuilt parent still cascades");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- shipments and packages ----------

test("upsertShipment inserts, then updates the same Pace shipment", () => {
  const db = openDb(":memory:");
  const id1 = repo.upsertShipment(db, sample);
  const id2 = repo.upsertShipment(db, { ...sample, email: "new@example.com", deleted: true });
  assert.equal(id1, id2);
  const row = repo.getShipmentByPaceId(db, 1001001);
  assert.equal(row.email, "new@example.com");
  assert.equal(row.deleted, 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM shipments").pluck().get(), 1);
});

test("addPackage does not duplicate a tracking number", () => {
  const db = openDb(":memory:");
  const sid = repo.upsertShipment(db, sample);
  const p1 = repo.addPackage(db, sid, "000123456789");
  const p2 = repo.addPackage(db, sid, " 0001 2345 6789 ", 9001001);
  assert.equal(p1, p2);
  const pkgs = repo.getPackages(db, sid);
  assert.equal(pkgs.length, 1);
  assert.equal(pkgs[0].pace_carton_id, 9001001);
});

test("syncPackages stops numbers that are no longer on the shipment (voided label)", () => {
  const db = openDb(":memory:");
  const sid = repo.upsertShipment(db, sample);
  repo.syncPackages(db, sid, ["111"]);
  const r = repo.syncPackages(db, sid, ["222"]);
  assert.equal(r.stopped, 1);
  assert.deepEqual(repo.getPackages(db, sid).map(p => [p.tracking_number, p.active]), [["111", 0], ["222", 1]]);
  assert.deepEqual(repo.packagesToCheck(db).map(p => p.tracking_number), ["222"]);

  repo.syncPackages(db, sid, ["111", "222"]);
  assert.equal(repo.getPackages(db, sid)[0].active, 1, "a number that comes back is tracked again");
  assert.equal(repo.syncPackages(db, sid, []).stopped, 2, "no numbers: nothing left to track");
});

test("packagesToCheck skips delivered packages and deleted shipments", () => {
  const db = openDb(":memory:");
  const a = repo.addPackage(db, repo.upsertShipment(db, sample), "111");
  const b = repo.addPackage(db, repo.upsertShipment(db, { ...sample, pace_shipment_id: 2 }), "222");
  repo.addPackage(db, repo.upsertShipment(db, { ...sample, pace_shipment_id: 3, deleted: true }), "333");
  repo.recordTrackingStatus(db, b, { code: "DL", description: "Delivered", deliveredAt: "2026-12-04T15:00:00Z" });
  assert.deepEqual(repo.packagesToCheck(db).map(p => p.id), [a]);
});

test("recordTrackingStatus adds an event only when the status changes", () => {
  const db = openDb(":memory:");
  const pid = repo.addPackage(db, repo.upsertShipment(db, sample), "000123456789");
  assert.equal(repo.recordTrackingStatus(db, pid, { code: "IT", description: "On the way" }), true);
  assert.equal(repo.recordTrackingStatus(db, pid, { code: "IT", description: "On the way" }), false);
  assert.equal(repo.recordTrackingStatus(db, pid, { code: "OD", description: "Out for delivery" }), true);
  const events = db.prepare("SELECT status_code FROM tracking_events WHERE package_id = ? ORDER BY id").pluck().all(pid);
  assert.deepEqual(events, ["IT", "OD"]);
  const pkg = repo.getPackages(db, 1)[0];
  assert.equal(pkg.status_code, "OD");
  assert.ok(pkg.last_checked_at);
});

test("a delivered status without a delivery time still marks the package delivered", () => {
  const db = openDb(":memory:");
  const sid = repo.upsertShipment(db, sample);
  const pid = repo.addPackage(db, sid, "111");
  repo.recordTrackingStatus(db, pid, { code: "DL", at: "2026-12-07T14:03:00-05:00" });
  assert.equal(repo.getPackages(db, sid)[0].delivered_at, "2026-12-07T14:03:00-05:00");
  assert.equal(repo.undeliveredPackageCount(db, sid), 0);

  const pid2 = repo.addPackage(db, sid, "222");
  repo.recordTrackingStatus(db, pid2, { code: "DL" });
  assert.ok(repo.getPackages(db, sid)[1].delivered_at, "no time at all: the time it was seen");
});

// ---------- notifications ----------

test("claimNotification: one per shipment, event, channel and audience", () => {
  const db = openDb(":memory:");
  const sid = repo.upsertShipment(db, sample);
  const n = { shipmentId: sid, event: "in_transit", channel: "email", recipient: "a@example.com" };
  const first = repo.claimNotification(db, n);
  assert.ok(first);
  assert.equal(repo.claimNotification(db, n), null, "duplicate is refused");
  assert.ok(repo.claimNotification(db, { ...n, channel: "sms", recipient: "+14045550100" }), "other channel is allowed");
  assert.ok(repo.claimNotification(db, { ...n, event: "delivered" }), "other event is allowed");
  assert.ok(repo.claimNotification(db, { ...n, audience: repo.contactAudience(7), recipient: "c@example.com" }),
    "a static contact gets its own copy");
  assert.throws(() => repo.claimNotification(db, { ...n, event: "nonsense" }), /Unknown notification event/);

  repo.markNotificationFailed(db, first, "SMTP timeout");
  assert.equal(repo.failedNotifications(db).length, 1);
  repo.markNotificationSent(db, first, "msg-123");
  assert.equal(repo.failedNotifications(db).length, 0);
});

// ---------- accounts ----------

test("accounts: Main is the default, Bilt exists, customer codes choose the account", () => {
  const db = openDb(":memory:");
  const main = repo.accountForCustomerCode(db, "UNKNOWN");
  assert.deepEqual(main, { id: main.id, name: "Main", isDefault: true, emailEnabled: true, smsEnabled: false,
    emailEvents: null, smsEvents: null, notes: main.notes });
  assert.equal(repo.accountForCustomerCode(db, null).name, "Main", "no customer code: default account");

  const bilt = repo.getAccountByName(db, "bilt");
  assert.equal(bilt.smsEnabled, true);
  repo.mapCustomerCode(db, " BILT01 ", bilt.id);
  assert.equal(repo.accountForCustomerCode(db, "BILT01").name, "Bilt");
  assert.deepEqual(repo.customerCodesForAccount(db, bilt.id), ["BILT01"]);
  repo.unmapCustomerCode(db, "BILT01");
  assert.equal(repo.accountForCustomerCode(db, "BILT01").name, "Main");
});

test("accounts can be added and changed without code changes", () => {
  const db = openDb(":memory:");
  const id = repo.createAccount(db, { name: "Acme", smsEnabled: true, smsEvents: "delivered, exception" });
  assert.deepEqual(repo.getAccount(db, id).smsEvents, ["delivered", "exception"]);
  repo.updateAccount(db, id, { emailEvents: [], notes: "texts only" });
  assert.deepEqual(repo.getAccount(db, id).emailEvents, [], "empty list = no email events (not the default)");
  assert.throws(() => repo.updateAccount(db, id, { emailEvents: "in-transit" }), /Unknown notification event/);
  assert.throws(() => repo.createAccount(db, { name: "acme" }), /UNIQUE/, "names are unique, any case");

  repo.updateAccount(db, id, { isDefault: true });
  assert.equal(repo.accountForCustomerCode(db, "X").name, "Acme");
  assert.equal(repo.getAccountByName(db, "Main").isDefault, false, "only one default");
  assert.throws(() => repo.updateAccount(db, id, { isDefault: false }), /another account the default/);
  assert.throws(() => repo.deleteAccount(db, id), /default account can't be deleted/);

  const main = repo.getAccountByName(db, "Main");
  repo.updateAccount(db, main.id, { isDefault: true });
  repo.mapCustomerCode(db, "ACME1", id);
  repo.addStaticContact(db, id, { name: "Ops", email: "ops@example.com" });
  repo.deleteAccount(db, id);
  assert.equal(repo.accountForCustomerCode(db, "ACME1").name, "Main", "its codes fall back to the default");
  assert.equal(db.prepare("SELECT COUNT(*) FROM static_contacts").pluck().get(), 0, "its contacts are removed");
});

test("static contacts: email on by default when there is an address, texts off until enabled", () => {
  const db = openDb(":memory:");
  const bilt = repo.getAccountByName(db, "Bilt");
  const a = repo.addStaticContact(db, bilt.id, { name: "Bilt Ops", email: " ops@bilt.example ", mobilePhone: "(404) 555-0123" });
  const b = repo.addStaticContact(db, bilt.id, { name: "Text Only", mobilePhone: "(404) 555-0124", smsEnabled: true });
  assert.deepEqual(repo.getStaticContact(db, a), {
    id: a, accountId: bilt.id, name: "Bilt Ops", email: "ops@bilt.example", mobilePhone: "(404) 555-0123",
    emailEnabled: true, smsEnabled: false, emailEvents: null, smsEvents: null, active: true, notes: null,
  });
  assert.equal(repo.getStaticContact(db, b).emailEnabled, false);

  repo.updateStaticContact(db, b, { active: false });
  assert.deepEqual(repo.listStaticContacts(db, bilt.id, { activeOnly: true }).map(c => c.name), ["Bilt Ops"]);
  assert.equal(repo.listStaticContacts(db, bilt.id).length, 2);
  assert.throws(() => repo.updateStaticContact(db, 999, { name: "x" }), /not found/);
});

// ---------- import files ----------

test("import files are recognised by content hash", () => {
  const db = openDb(":memory:");
  assert.equal(repo.isFileImported(db, "abc"), false);
  repo.recordImportFile(db, { fileName: "export.xml", sha256: "abc", shipmentsCount: 1 });
  assert.equal(repo.isFileImported(db, "abc"), true);
});
