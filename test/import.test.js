import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, copyFileSync, writeFileSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db/index.js";
import * as repo from "../src/db/repo.js";
import { parsePaceXml } from "../src/import/parsePaceXml.js";
import { importXml, importFolder } from "../src/import/importer.js";

const FIXTURE = new URL("./fixtures/pace-export.xml", import.meta.url);
const xml = readFileSync(FIXTURE, "utf8");

/** A one-file export: JobShipment bodies, plus optional Jobs and ShipVias blocks. */
const exportOf = (jobShipments, rest = "") =>
  `<import><JobShipments>${jobShipments.map(b => `<JobShipment>${b}</JobShipment>`).join("")}</JobShipments>${rest}</import>`;

test("parser joins customer code, order ID and carrier onto each shipment", () => {
  const { shipments } = parsePaceXml(xml);
  assert.equal(shipments.length, 5);

  const s = shipments[0];
  assert.equal(s.job_found, true);
  assert.equal(s.ship_via_found, true);
  assert.equal(s.pace_shipment_id, 1001);
  assert.equal(s.job, "5001");
  assert.equal(s.customer_code, "MAIN01");
  assert.equal(s.dsf_order_id, "100");
  assert.equal(s.ship_via_description, "FedEx Ground");
  assert.equal(s.email, "office@example.com");
  assert.equal(s.shipped, true);
  assert.equal(s.deleted, false);
  assert.equal(s.is_fedex, true);
  assert.deepEqual(s.tracking_numbers, ["000123456789"], "leading zeros kept, one number for two boxes");
});

test("parser picks up a mobile number, deleted flag and non-FedEx carrier", () => {
  const [, bilt, deleted, ups, noTracking] = parsePaceXml(xml).shipments;
  assert.equal(bilt.customer_code, "BILT01");
  assert.equal(bilt.mobile_phone, "(404) 555-0199");
  assert.equal(deleted.deleted, true);
  assert.equal(ups.is_fedex, false);
  assert.deepEqual(noTracking.tracking_numbers, []);
});

test("parser takes a mobile number only from a phone-like field (not e.g. 'cancelled')", () => {
  const one = fields => parsePaceXml(
    `<import><JobShipments><JobShipment><id>1</id><job>9</job>${fields}</JobShipment></JobShipments></import>`
  ).shipments[0].mobile_phone;
  assert.equal(one("<cancelled>false</cancelled><excellentService>4045550100</excellentService>"), null);
  assert.equal(one("<cellPhone>+1 404 555 0101</cellPhone>"), "+1 404 555 0101");
  assert.equal(one("<contactCellNumber>404.555.0102</contactCellNumber>"), "404.555.0102");
  assert.equal(one("<isMobileVerified>true</isMobileVerified><mobilePhone>(404) 555-0103</mobilePhone>"), "(404) 555-0103");
  assert.equal(one("<mobilePhone>555-0104</mobilePhone>"), null, "too short to text");
});

test("parser removes spaces inside tracking numbers", () => {
  const { shipments } = parsePaceXml(exportOf(["<id>1</id><job>9</job><trackingNumber> 7712 3456 7890 </trackingNumber>"]));
  assert.deepEqual(shipments[0].tracking_numbers, ["771234567890"]);
});

test("parser splits a field holding several tracking numbers", () => {
  const numbers = field => parsePaceXml(exportOf([`<id>1</id><job>9</job>${field}`])).shipments[0].tracking_numbers;
  const both = ["771234567890", "771234567891"];
  assert.deepEqual(numbers("<trackingNumber>771234567890, 771234567891</trackingNumber>"), both);
  assert.deepEqual(numbers("<trackingNumber>771234567890;771234567891</trackingNumber>"), both);
  assert.deepEqual(numbers("<trackingNumber>771234567890\n771234567891</trackingNumber>"), both);
  assert.deepEqual(numbers("<trackingNumber>771234567890 771234567891</trackingNumber>"), both);
  assert.deepEqual(numbers("<trackingNumber>771234567890</trackingNumber><trackingNumber>771234567891</trackingNumber>"),
    both, "repeated tags");
  assert.deepEqual(numbers("<trackingNumber>1Z999AA1 0123456784</trackingNumber>"), ["1Z999AA10123456784"],
    "one number written in groups");
});

test("parser flags a Job or ShipVia missing from the file, and guesses the carrier from the number", () => {
  const [fedexLike, ups] = parsePaceXml(exportOf([
    "<id>1</id><job>9</job><shipVia>99</shipVia><trackingNumber>771234567890</trackingNumber>",
    "<id>2</id><job>9</job><shipVia>99</shipVia><trackingNumber>1Z999AA10123456784</trackingNumber>",
  ])).shipments;
  assert.equal(fedexLike.job_found, false);
  assert.equal(fedexLike.ship_via_found, false);
  assert.equal(fedexLike.customer_code, null);
  assert.equal(fedexLike.is_fedex, true, "unknown carrier: tracked with FedEx");
  assert.equal(ups.is_fedex, false, "unknown carrier but a UPS number: not tracked");
});

test("parser rejects a file that is not a Pace export", () => {
  assert.throws(() => parsePaceXml("<other/>"), /Not a Pace export/);
  assert.throws(() => parsePaceXml(""), /Incomplete or invalid XML/);
});

test("an empty export is fine: no shipments, not a failure", () => {
  assert.deepEqual(parsePaceXml("<import></import>").shipments, []);
  assert.deepEqual(parsePaceXml("<?xml version=\"1.0\"?><import><!-- nothing changed --></import>").shipments, []);
  const r = importXml(openDb(":memory:"), "<import><JobShipments/></import>", "empty.xml");
  assert.equal(r.shipments, 0);
});

test("a file cut off part-way is rejected and nothing from it is saved", () => {
  const cut = xml.slice(0, xml.indexOf("</email>", xml.indexOf("<id>1002</id>")) + "</email>".length);
  assert.throws(() => parsePaceXml(cut),
    /Incomplete or invalid XML file: it ends before <import>, <JobShipments>, <JobShipment> are closed/);

  const db = openDb(":memory:");
  assert.throws(() => importXml(db, cut, "cut.xml"), /Incomplete/);
  assert.equal(db.prepare("SELECT COUNT(*) FROM shipments").pluck().get(), 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM import_files").pluck().get(), 0, "can be imported once complete");
});

test("import saves shipments and only tracks active FedEx shipments", () => {
  const db = openDb(":memory:");
  const r = importXml(db, xml, "export.xml");
  assert.equal(r.shipments, 5);
  assert.equal(r.packages, 3, "1001, 1002 and the deleted 1003");
  assert.equal(r.deleted, 1);
  assert.equal(r.notFedEx, 1);
  assert.equal(r.noTracking, 1);

  const toCheck = repo.packagesToCheck(db).map(p => p.tracking_number).sort();
  assert.deepEqual(toCheck, ["000123456789", "000987654321"], "deleted shipment is not checked");
  assert.equal(repo.getShipmentByPaceId(db, 1002).mobile_phone, "(404) 555-0199");
});

test("the same file is imported only once", () => {
  const db = openDb(":memory:");
  importXml(db, xml, "export.xml");
  const again = importXml(db, xml, "export-copy.xml");
  assert.equal(again.duplicate, true);
  assert.equal(db.prepare("SELECT COUNT(*) FROM shipments").pluck().get(), 5);
});

test("a later file updates a shipment; an older one does not overwrite it", () => {
  const db = openDb(":memory:");
  importXml(db, xml, "export.xml");

  const newer = xml.replace("office@example.com", "new@example.com")
    .replace("2026-12-02 16:34:45.0", "2026-12-03 09:00:00.0");
  importXml(db, newer, "newer.xml");
  assert.equal(repo.getShipmentByPaceId(db, 1001).email, "new@example.com");

  const older = xml.replace("office@example.com", "old@example.com")
    .replace("2026-12-02 16:34:45.0", "2026-12-01 09:00:00.0");
  const r = importXml(db, older, "older.xml");
  assert.equal(r.outdated, 1);
  assert.equal(repo.getShipmentByPaceId(db, 1001).email, "new@example.com");

  // No lastModified at all: can't be shown to be newer, so it doesn't replace a dated version.
  const undated = xml.replace("office@example.com", "undated@example.com")
    .replace("<lastModified>2026-12-02 16:34:45.0</lastModified>", "");
  const u = importXml(db, undated, "undated.xml");
  assert.equal(u.outdated, 1);
  assert.match(u.warnings.join("\n"), /Shipment 1001: no lastModified in this file; kept the version from 2026-12-03/);
  const kept = repo.getShipmentByPaceId(db, 1001);
  assert.equal(kept.email, "new@example.com");
  assert.equal(kept.pace_last_modified, "2026-12-03 09:00:00.0", "the older-file check still works");
});

test("a later file without the shipment's Job or ShipVia keeps the stored customer code and carrier", () => {
  const db = openDb(":memory:");
  importXml(db, xml, "export.xml");
  const later = exportOf([
    "<id>1002</id><job>5002</job><trackingNumber>000987654321</trackingNumber><email>buyer@example.com</email>"
      + "<shipVia>10</shipVia><shipped>true</shipped><lastModified>2026-12-03 17:00:00.0</lastModified>",
    "<id>1004</id><job>5001</job><trackingNumber>1Z999AA10123456784</trackingNumber>"
      + "<shipVia>20</shipVia><shipped>true</shipped><lastModified>2026-12-03 18:00:00.0</lastModified>",
  ]); // no Jobs, no ShipVias
  const r = importXml(db, later, "later.xml");
  assert.equal(r.shipments, 2);
  assert.deepEqual(r.warnings, []);

  const bilt = repo.getShipmentByPaceId(db, 1002);
  assert.equal(bilt.customer_code, "BILT01", "still a Bilt shipment");
  assert.equal(bilt.dsf_order_id, "200");
  assert.equal(bilt.ship_via_description, "FedEx Ground");
  assert.equal(repo.getPackages(db, bilt.id)[0].active, 1);

  const ups = repo.getShipmentByPaceId(db, 1004);
  assert.equal(ups.ship_via_description, "UPS Ground");
  assert.deepEqual(repo.getPackages(db, ups.id), [], "still UPS: not tracked with FedEx");
  assert.equal(r.notFedEx, 1);
});

test("first import with an unknown carrier: FedEx is assumed, unless the number is UPS", () => {
  const db = openDb(":memory:");
  const r = importXml(db, exportOf([
    "<id>1</id><job>9</job><shipVia>99</shipVia><trackingNumber>771234567890</trackingNumber>",
    "<id>2</id><job>9</job><shipVia>99</shipVia><trackingNumber>1Z999AA10123456784</trackingNumber>",
  ]), "unknown.xml");
  assert.deepEqual(repo.packagesToCheck(db).map(p => p.tracking_number), ["771234567890"]);
  assert.equal(r.notFedEx, 1);
  assert.deepEqual(r.warnings, [
    "Shipment 1: job 9 not in file, so no customer code (default account)",
    "Shipment 1: carrier unknown (shipVia 99 not in file), assuming FedEx",
    "Shipment 2: job 9 not in file, so no customer code (default account)",
    "Shipment 2: carrier unknown (shipVia 99 not in file), tracking number looks like UPS, not tracked",
  ]);
});

test("a tracking number added in a later file is picked up", () => {
  const db = openDb(":memory:");
  importXml(db, xml, "export.xml");
  const later = xml.replace(
    "<JobShipment><id>1005</id><job>5002</job>",
    "<JobShipment><id>1005</id><job>5002</job><trackingNumber>000555555555</trackingNumber>"
  ).replace(/2026-12-02 18:00:00.0/g, "2026-12-03 18:00:00.0");
  importXml(db, later, "later.xml");
  const s = repo.getShipmentByPaceId(db, 1005);
  assert.deepEqual(repo.getPackages(db, s.id).map(p => p.tracking_number), ["000555555555"]);
});

test("a reprinted label replaces the old tracking number; a carrier change stops tracking", () => {
  const db = openDb(":memory:");
  importXml(db, xml, "export.xml");
  const reprint = xml.replace("000123456789", "000123450000")
    .replace("2026-12-02 16:34:45.0", "2026-12-03 09:00:00.0");
  const r = importXml(db, reprint, "reprint.xml");
  assert.equal(r.stoppedPackages, 1);
  const s = repo.getShipmentByPaceId(db, 1001);
  assert.deepEqual(repo.getPackages(db, s.id).map(p => [p.tracking_number, p.active]),
    [["000123456789", 0], ["000123450000", 1]]);

  // Shipment 1001 is the only one with the accountNumber comment after its shipVia.
  const toUps = reprint.replace(
    /<shipVia>10<\/shipVia>(<shipped>true<\/shipped><shipmentDeleted>false<\/shipmentDeleted>\s*<!--<accountNumber>)/,
    "<shipVia>20</shipVia>$1")
    .replace("2026-12-03 09:00:00.0", "2026-12-04 09:00:00.0");
  assert.notEqual(toUps, reprint, "fixture edit applied");
  importXml(db, toUps, "ups.xml");
  assert.ok(repo.getPackages(db, s.id).every(p => p.active === 0), "now UPS: nothing tracked with FedEx");
});

test("stopping a voided number hands the shipment to onPackagesStopped, in the same transaction", () => {
  const db = openDb(":memory:");
  importXml(db, xml, "export.xml");
  const reprint = xml.replace("000123456789", "000123450000").replace("2026-12-02 16:34:45.0", "2026-12-03 09:00:00.0");
  const shipment1001 = repo.getShipmentByPaceId(db, 1001).id;

  // The hook fails: the whole file is rolled back, so it can be imported again.
  assert.throws(() => importXml(db, reprint, "reprint.xml", { onPackagesStopped: () => { throw new Error("planner broke"); } }),
    /planner broke/);
  assert.equal(repo.getPackages(db, shipment1001).length, 1, "nothing saved");

  const seen = [];
  const r = importXml(db, reprint, "reprint.xml", { onPackagesStopped: id => { seen.push(id); return [{ planned: id }]; } });
  assert.deepEqual(seen, [shipment1001]);
  assert.deepEqual(r.planned, [{ planned: shipment1001 }], "what the hook returns is reported with the file");
});

test("importFolder moves good files to processed/ and bad files to failed/", () => {
  const dir = mkdtempSync(join(tmpdir(), "pace-inbox-"));
  try {
    copyFileSync(FIXTURE, join(dir, "good.xml"));
    writeFileSync(join(dir, "bad.xml"), "<not-pace/>");
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const db = openDb(":memory:");
    const results = importFolder(db, dir, { settleSeconds: 0 });

    assert.equal(results.length, 2);
    assert.match(results.find(r => r.fileName === "bad.xml").error, /Not a Pace export/);
    assert.equal(results.find(r => r.fileName === "good.xml").shipments, 5);
    assert.deepEqual(readdirSync(join(dir, "processed")), ["good.xml"]);
    assert.deepEqual(readdirSync(join(dir, "failed")), ["bad.xml"]);
    assert.ok(readdirSync(dir).includes("notes.txt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("importFolder leaves a file that may still be being written for the next run", () => {
  const dir = mkdtempSync(join(tmpdir(), "pace-inbox-"));
  try {
    const file = join(dir, "export.xml");
    writeFileSync(file, xml);
    const now = Date.now();
    const db = openDb(":memory:");
    assert.deepEqual(importFolder(db, dir, { settleSeconds: 30, now }), [{ fileName: "export.xml", waiting: true }]);
    assert.ok(readdirSync(dir).includes("export.xml"), "left in the inbox");

    const minuteAgo = new Date(now - 60_000);
    utimesSync(file, minuteAgo, minuteAgo); // not changed for a minute: complete
    const [r] = importFolder(db, dir, { settleSeconds: 30, now });
    assert.equal(r.shipments, 5);
    assert.deepEqual(readdirSync(join(dir, "processed")), ["export.xml"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
