import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const CONFIG_URL = new URL("../src/config.js", import.meta.url).href;

/** Load src/config.js in a fresh process with these settings; returns its config or the error. */
function loadConfig(env) {
  const clean = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !/^(TRACK_|NOTIFY_|FEDEX_|DATABASE_|IMPORT_|EMAIL_|SENDGRID_|ADMIN_)/.test(k)));
  const code = `import(${JSON.stringify(CONFIG_URL)})
    .then(m => console.log(JSON.stringify(m.config)), e => { console.error(e.message); process.exit(3); })`;
  const r = spawnSync(process.execPath, ["-e", code], { env: { ...clean, ...env }, encoding: "utf8" });
  return r.status === 0 ? { config: JSON.parse(r.stdout) } : { error: r.stderr.trim() };
}

test("defaults when nothing is set", () => {
  const { config } = loadConfig({});
  assert.equal(config.tracking.minIntervalMinutes, 60);
  assert.equal(config.tracking.maxAgeDays, 30);
  assert.equal(config.tracking.maxPerRun, 10000);
  assert.equal(config.notifications.maxEventAgeHours, 48);
  assert.deepEqual(config.notifications.emailEvents, ["in_transit", "out_for_delivery", "delivered", "exception"]);
  assert.equal(config.importSettleSeconds, 30);
  assert.equal(config.fedex.baseUrl, "https://apis-sandbox.fedex.com");
});

test("0 means 0 where allowed (check every run), and is refused where it makes no sense", () => {
  assert.equal(loadConfig({ TRACK_MIN_INTERVAL_MINUTES: "0" }).config.tracking.minIntervalMinutes, 0);
  assert.equal(loadConfig({ TRACK_MIN_INTERVAL_MINUTES: "15" }).config.tracking.minIntervalMinutes, 15);
  assert.equal(loadConfig({ IMPORT_SETTLE_SECONDS: "0" }).config.importSettleSeconds, 0);
  assert.match(loadConfig({ TRACK_MAX_AGE_DAYS: "0" }).error, /TRACK_MAX_AGE_DAYS must be a whole number from 1 to 365/);
  assert.match(loadConfig({ TRACK_MIN_INTERVAL_MINUTES: "soon" }).error, /TRACK_MIN_INTERVAL_MINUTES/);
});

test("numbers that would break every run are refused at start-up (fractions, huge values)", () => {
  assert.match(loadConfig({ TRACK_MAX_PER_RUN: "2.5" }).error, /TRACK_MAX_PER_RUN must be a whole number/);
  assert.match(loadConfig({ TRACK_MAX_AGE_DAYS: "1000000000" }).error, /TRACK_MAX_AGE_DAYS must be a whole number from 1 to 365/);
  assert.match(loadConfig({ TRACK_MIN_INTERVAL_MINUTES: "99999999999" }).error, /TRACK_MIN_INTERVAL_MINUTES/);
  assert.match(loadConfig({ NOTIFY_MAX_EVENT_AGE_HOURS: "-1" }).error, /NOTIFY_MAX_EVENT_AGE_HOURS/);
});

test("the FedEx address must be a full https URL; a trailing slash is dropped", () => {
  assert.equal(loadConfig({ FEDEX_BASE_URL: "https://apis.fedex.com/" }).config.fedex.baseUrl, "https://apis.fedex.com");
  assert.equal(loadConfig({ FEDEX_BASE_URL: "http://localhost:8080" }).config.fedex.baseUrl, "http://localhost:8080",
    "plain http only for a test server on this computer");
  for (const bad of ["apis.fedex.com", "apis.fedex.com:443", "http://apis.fedex.com"]) {
    assert.match(loadConfig({ FEDEX_BASE_URL: bad }).error, /FEDEX_BASE_URL must be a full https:\/\/ address/, bad);
  }
});

test("a typo in an event list stops the app instead of silently sending nothing", () => {
  assert.match(loadConfig({ NOTIFY_EMAIL_EVENTS: "in-transit,delivered" }).error,
    /NOTIFY_EMAIL_EVENTS: Unknown notification event\(s\): in-transit/);
  assert.deepEqual(loadConfig({ NOTIFY_SMS_EVENTS: "" }).config.notifications.smsEvents, [], "empty = none");
  assert.deepEqual(loadConfig({ NOTIFY_SMS_EVENTS: "delivered, held_at_location" }).config.notifications.smsEvents,
    ["delivered", "held_at_location"]);
});

test("email: off unless switched on; addresses and the logo address are checked at start-up", () => {
  const { config } = loadConfig({});
  assert.equal(config.email.mode, "off");
  assert.equal(config.email.from, null);
  assert.equal(config.email.fromName, "Benson Integrated Marketing Solutions");
  assert.equal(config.email.maxQueuedHours, 48);
  assert.equal(config.email.maxAttempts, 5);
  assert.equal(config.email.logoUrl, null);

  const live = loadConfig({ EMAIL_MODE: "Live", EMAIL_FROM: "shipping@yourbenson.com", EMAIL_LOGO_URL: "https://example.com/logo.png" }).config;
  assert.equal(live.email.mode, "live");
  assert.equal(live.email.from, "shipping@yourbenson.com");
  assert.equal(live.email.logoUrl, "https://example.com/logo.png");

  assert.match(loadConfig({ EMAIL_MODE: "on" }).error, /EMAIL_MODE must be one of: off, live/);
  assert.match(loadConfig({ EMAIL_FROM: "Benson <shipping@yourbenson.com>" }).error, /EMAIL_FROM must be a plain email address/);
  assert.match(loadConfig({ EMAIL_REDIRECT_TO: "me" }).error, /EMAIL_REDIRECT_TO must be a plain email address/);
  assert.match(loadConfig({ EMAIL_LOGO_URL: "http://example.com/logo.png" }).error, /EMAIL_LOGO_URL must be a full https:\/\/ address/);
  assert.match(loadConfig({ EMAIL_MAX_ATTEMPTS: "0" }).error, /EMAIL_MAX_ATTEMPTS must be a whole number from 1 to 20/);
});

test("the database address must be a PostgreSQL URL, and is never echoed back", () => {
  assert.equal(loadConfig({}).config.databaseUrl, null, "unset: commands say it is missing when they start");
  const url = "postgres://shipments:s3cret@127.0.0.1:5432/shipments";
  assert.equal(loadConfig({ DATABASE_URL: url }).config.databaseUrl, url);
  for (const bad of ["data/app.db", "mysql://u:pw@host/db", "postgres://", "postgres://u:s3cret@host"]) {
    const { error } = loadConfig({ DATABASE_URL: bad });
    assert.match(error ?? "", /DATABASE_URL must be a PostgreSQL address/, bad);
    assert.ok(!error.includes("s3cret"), "password not shown");
  }
});
