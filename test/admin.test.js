import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import * as repo from "../src/db/repo.js";
import * as auth from "../src/admin/auth.js";
import { createAdminApp, healthWarnings } from "../src/admin/app.js";
import { DEFAULT_EVENTS } from "../src/notifications/events.js";
import { testDb } from "./helpers/db.js";

const PASSWORD = "correct-horse-battery";

const SETTINGS = {
  sessionHours: 12, cookieSecure: true, emailMode: "off", redirectTo: null,
  defaults: { email: DEFAULT_EVENTS, sms: DEFAULT_EVENTS }, trackMinIntervalMinutes: 60,
};

/** An admin console on a free port with a fresh database and one user; stopped when the test ends. */
async function start(t, { settings = {}, now } = {}) {
  const db = await testDb(t);
  await auth.createUser(db, "court", PASSWORD);
  const clock = { t: Date.now() };
  const app = createAdminApp({ db, settings: { ...SETTINGS, ...settings }, now: now ?? (() => clock.t) });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, base, clock };
}

/** A browser-like client: keeps the session cookie and the last CSRF token it saw. */
function browser(base) {
  let cookie = "", csrf = "";
  const remember = (res, body) => {
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    const m = /name="_csrf" value="([^"]+)"/.exec(body);
    if (m) csrf = m[1];
  };
  return {
    get csrf() { return csrf; },
    async get(path) {
      const res = await fetch(base + path, { redirect: "manual", headers: { cookie } });
      const body = await res.text();
      remember(res, body);
      return { res, body, status: res.status, location: res.headers.get("location") };
    },
    async post(path, data = {}, { withCsrf = true, headers = {} } = {}) {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(data)) for (const item of [].concat(v)) form.append(k, item);
      if (withCsrf && !form.has("_csrf")) form.set("_csrf", csrf);
      const res = await fetch(base + path, {
        method: "POST", redirect: "manual", body: form,
        headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...headers },
      });
      const body = await res.text();
      remember(res, body);
      return { res, body, status: res.status, location: res.headers.get("location") };
    },
  };
}

async function signedIn(base) {
  const b = browser(base);
  const r = await b.post("/login", { username: "court", password: PASSWORD, next: "/" }, { withCsrf: false });
  assert.equal(r.status, 303);
  await b.get("/"); // picks up the CSRF token
  return b;
}


// ---------- passwords, users, throttle ----------

test("passwords are hashed with a salt and checked in constant time", () => {
  const a = auth.hashPassword(PASSWORD), b = auth.hashPassword(PASSWORD);
  assert.match(a, /^scrypt\$16384\$8\$1\$/);
  assert.notEqual(a, b, "each hash has its own salt");
  assert.ok(!a.includes(PASSWORD));
  assert.equal(auth.verifyPassword(PASSWORD, a), true);
  assert.equal(auth.verifyPassword("wrong-password-123", a), false);
  assert.equal(auth.verifyPassword(PASSWORD, "garbage"), false);
  assert.match(auth.generatePassword(), /^[A-Za-z2-9]{5}(-[A-Za-z2-9]{5}){3}$/);
});

test("users: short passwords, bad usernames and duplicates are refused; disabled users can't sign in", async t => {
  const db = await testDb(t);
  await assert.rejects(auth.createUser(db, "win", "short"), /at least 12 characters/);
  await assert.rejects(auth.createUser(db, "has space", PASSWORD), /username is/);
  const id = await auth.createUser(db, "win", PASSWORD);
  await assert.rejects(auth.createUser(db, "WIN", PASSWORD), /already exists/, "usernames ignore case");
  assert.equal((await auth.checkCredentials(db, "win", PASSWORD))?.id, id);
  assert.equal(await auth.checkCredentials(db, "win", "wrong-password-123"), null);
  assert.equal(await auth.checkCredentials(db, "nobody", PASSWORD), null);
  const { token } = await auth.createSession(db, id);
  await auth.setUserActive(db, id, false);
  assert.equal(await auth.checkCredentials(db, "win", PASSWORD), null);
  assert.equal(await auth.getSession(db, token), null, "disabling signs the user out");
});

test("sign-in throttle: 5 failures for a username block it for the window; others are unaffected", () => {
  const t = auth.createLoginThrottle({ maxFailures: 5, windowMinutes: 15 });
  const at = Date.now();
  for (let i = 0; i < 5; i++) t.fail("1.2.3.4", "court", at);
  assert.equal(t.blockedFor("1.2.3.4", "court", at), 15);
  assert.equal(t.blockedFor("5.6.7.8", "COURT ", at), 15, "same username from anywhere");
  assert.equal(t.blockedFor("1.2.3.4", "win", at), 0, "the address limit is higher");
  assert.equal(t.blockedFor("1.2.3.4", "court", at + 16 * 60_000), 0, "window passed");
});

// ---------- access control ----------

test("every page needs a session; sign-in sets a secure, HttpOnly cookie and goes back to the page", async t => {
  const app = await start(t);
  const anon = browser(app.base);
  let r = await anon.get("/accounts?x=1");
  assert.equal(r.status, 303);
  assert.equal(r.location, "/login?next=%2Faccounts%3Fx%3D1");
  r = await anon.post("/accounts", { name: "X" }, { withCsrf: false });
  assert.equal(r.status, 403);
  assert.equal((await repo.listAccounts(app.db)).length, 2, "nothing created");

  r = await anon.post("/login", { username: "court", password: "wrong-password-123" }, { withCsrf: false });
  assert.equal(r.status, 401);
  assert.match(r.body, /Wrong username or password/);

  const b = browser(app.base);
  r = await b.post("/login", { username: "court", password: PASSWORD, next: "/accounts?x=1" }, { withCsrf: false });
  assert.equal(r.status, 303);
  assert.equal(r.location, "/accounts?x=1");
  const cookie = r.res.headers.get("set-cookie");
  assert.match(cookie, /^admin_session=[\w-]{40,}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);

  r = await b.get("/");
  assert.equal(r.status, 200);
  assert.match(r.body, /Dashboard/);
  const csp = r.res.headers.get("content-security-policy");
  assert.match(csp, /default-src 'none'/);
  assert.ok(!/script-src/.test(csp), "no scripts allowed at all");
  assert.equal(r.res.headers.get("x-frame-options"), "DENY");
  assert.equal(r.res.headers.get("cache-control"), "no-store");

  const log = (await auth.recentLog(app.db)).map(e => `${e.username}: ${e.action}`);
  assert.deepEqual(log, ["court: Signed in", "court: Sign-in failed"]);
});

test("sign-in never redirects to another site", async t => {
  const app = await start(t);
  for (const next of ["//evil.example/x", "https://evil.example", "/\\evil.example", "javascript:alert(1)"]) {
    const r = await browser(app.base).post("/login", { username: "court", password: PASSWORD, next }, { withCsrf: false });
    assert.equal(r.location, "/", next);
  }
});

test("changes need the session's CSRF token and must come from the same site", async t => {
  const app = await start(t);
  const b = await signedIn(app.base);
  let r = await b.post("/accounts", { name: "Acme", _csrf: "forged" });
  assert.equal(r.status, 403);
  assert.match(r.body, /form has expired/);
  r = await b.post("/accounts", { name: "Acme" }, { headers: { origin: "https://evil.example" } });
  assert.equal(r.status, 403);
  assert.equal(await repo.getAccountByName(app.db, "Acme"), null, "nothing created");
  r = await b.post("/accounts", { name: "Acme" }, { headers: { origin: app.base } });
  assert.equal(r.status, 303);
  assert.ok(await repo.getAccountByName(app.db, "Acme"));
});

test("a session ends after ADMIN_SESSION_HOURS, and on sign-out", async t => {
  const app = await start(t);
  const b = await signedIn(app.base);
  app.clock.t += 13 * 3_600_000;
  let r = await b.get("/");
  assert.equal(r.status, 303, "expired");
  app.clock.t -= 13 * 3_600_000;
  r = await b.get("/");
  assert.equal(r.status, 200);
  r = await b.post("/logout");
  assert.equal(r.location, "/login");
  assert.equal((await b.get("/")).status, 303);
});

test("changing my password needs the current one and signs out my other sessions", async t => {
  const app = await start(t);
  const b = await signedIn(app.base);
  const other = await signedIn(app.base);
  await b.get("/me");
  let r = await b.post("/me/password", { current: "wrong-password-123", password: "new-password-1234", password2: "new-password-1234" });
  assert.equal(r.status, 400);
  assert.match(r.body, /current password is wrong/);
  r = await b.post("/me/password", { current: PASSWORD, password: "new-password-1234", password2: "different-12345" });
  assert.match(r.body, /don&#39;t match/);
  r = await b.post("/me/password", { current: PASSWORD, password: "new-password-1234", password2: "new-password-1234" });
  assert.equal(r.status, 303);
  assert.equal((await b.get("/")).status, 200, "this session stays");
  assert.equal((await other.get("/")).status, 303, "other session signed out");
  assert.ok(await auth.checkCredentials(app.db, "court", "new-password-1234"));
});

// ---------- accounts, codes, contacts ----------

test("accounts: add, rename, set email/SMS switches and events; duplicates and the default are protected", async t => {
  const app = await start(t);
  const b = await signedIn(app.base);
  let r = await b.post("/accounts", { name: "Acme", notes: "test" });
  assert.match(r.location, /^\/accounts\/\d+\?done=account-created$/);
  const id = (await repo.getAccountByName(app.db, "Acme")).id;
  r = await b.post("/accounts", { name: "acme" });
  assert.equal(r.status, 400);
  assert.match(r.body, /An account named &quot;acme&quot; already exists/);

  await b.get(`/accounts/${id}`);
  r = await b.post(`/accounts/${id}`, {
    name: "Acme Co", notes: "", email_enabled: "1", email_mode: "custom", email_events: ["delivered", "exception", "bogus"],
    sms_mode: "default",
  });
  assert.equal(r.status, 303);
  let a = await repo.getAccount(app.db, id);
  assert.equal(a.name, "Acme Co");
  assert.equal(a.emailEnabled, true);
  assert.deepEqual(a.emailEvents, ["delivered", "exception"], "unknown events ignored");
  assert.equal(a.smsEnabled, false);
  assert.equal(a.smsEvents, null, "default list");

  r = await b.post(`/accounts/${id}`, { name: "Acme Co", email_mode: "custom", sms_mode: "default" });
  a = await repo.getAccount(app.db, id);
  assert.equal(a.emailEnabled, false, "unticked box = off");
  assert.deepEqual(a.emailEvents, [], "custom with nothing ticked = no events");

  const main = await repo.getAccountByName(app.db, "Main");
  r = await b.get(`/accounts/${main.id}/delete`);
  assert.equal(r.status, 400);
  r = await b.post(`/accounts/${main.id}/delete`, { confirm: "yes" });
  assert.equal(r.status, 400);
  assert.match(r.body, /default account can&#39;t be deleted/);

  r = await b.post(`/accounts/${id}/delete`, {});
  assert.ok(await repo.getAccount(app.db, id), "not deleted without confirmation");
  r = await b.post(`/accounts/${id}/delete`, { confirm: "yes" });
  assert.equal(r.location, "/accounts?done=account-deleted");
  assert.equal(await repo.getAccount(app.db, id), null);

  const entries = await auth.recentLog(app.db);
  assert.deepEqual(entries.slice(0, 4).map(e => e.action),
    ["Deleted account", "Changed account rules", "Changed account rules", "Added account"]);
  assert.match(entries[2].details, /Acme Co: email on \[delivered, exception\], texts off \[default/);
});

test("accounts: reply address set, checked, shown and cleared", async t => {
  const app = await start(t, { settings: { defaults: { ...SETTINGS.defaults, replyTo: null, from: "no-reply@yourbenson.com" } } });
  const b = await signedIn(app.base);
  const main = await repo.getAccountByName(app.db, "Main");
  const bilt = await repo.getAccountByName(app.db, "Bilt");
  const save = replyTo => b.post(`/accounts/${main.id}`, { name: "Main", email_enabled: "1", email_mode: "default", sms_mode: "default", reply_to: replyTo });

  let r = await b.get(`/accounts/${bilt.id}`);
  assert.match(r.body, /name="reply_to" value=""/, "Bilt starts with no reply address: replies bounce");
  r = await b.get(`/accounts/${main.id}`);
  assert.match(r.body, /name="reply_to" value=""/);
  assert.match(r.body, /replies go to the sending address \(no-reply@yourbenson\.com\)/);

  r = await save("front desk");
  assert.equal(r.status, 400);
  assert.match(r.body, /reply address doesn&#39;t look right/);
  r = await save("a@yourbenson.com, b@yourbenson.com");
  assert.equal(r.status, 400, "one address only");
  assert.equal((await repo.getAccount(app.db, main.id)).replyTo, null, "nothing saved");

  r = await save(" service@yourbenson.com ");
  assert.equal(r.status, 303);
  assert.equal((await repo.getAccount(app.db, main.id)).replyTo, "service@yourbenson.com");
  r = await b.get("/accounts");
  assert.match(r.body, /replies to service@yourbenson\.com/);
  assert.equal(r.body.match(/replies to /g).length, 1, "only the account that has one shows it");
  assert.match((await auth.recentLog(app.db, 1))[0].details, /replies to service@yourbenson\.com, default account$/);

  r = await save("");
  assert.equal((await repo.getAccount(app.db, main.id)).replyTo, null, "emptied: back to the default");
  assert.match((await auth.recentLog(app.db, 1))[0].details, /replies to default, default account$/);

  const withDefault = await start(t, { settings: { defaults: { ...SETTINGS.defaults, replyTo: "help@yourbenson.com" } } });
  const b2 = await signedIn(withDefault.base);
  r = await b2.get(`/accounts/${(await repo.getAccountByName(withDefault.db, "Main")).id}`);
  assert.match(r.body, /Leave it empty to use the app default, help@yourbenson\.com\./);
});

test("customer codes: link (moving from another account), list unmapped codes, remove", async t => {
  const app = await start(t);
  await repo.upsertShipment(app.db, { pace_shipment_id: 1, job: "J1", customer_code: "BILT01" });
  await repo.upsertShipment(app.db, { pace_shipment_id: 2, job: "J2", customer_code: "BILT01" });
  const bilt = await repo.getAccountByName(app.db, "Bilt"), main = await repo.getAccountByName(app.db, "Main");
  const b = await signedIn(app.base);
  let r = await b.get("/");
  assert.match(r.body, /Customer codes not linked to an account/);
  assert.match(r.body, /<td>BILT01<\/td><td>2<\/td>/);

  await repo.mapCustomerCode(app.db, "BILT01", main.id);
  await b.get(`/accounts/${bilt.id}`);
  r = await b.post(`/accounts/${bilt.id}/codes`, { code: " BILT01 " });
  assert.equal(r.location, `/accounts/${bilt.id}?done=code-linked`);
  assert.equal((await repo.accountForCustomerCode(app.db, "BILT01")).name, "Bilt");
  assert.equal((await auth.recentLog(app.db))[0].details, "BILT01 → Bilt (moved from Main)");
  r = await b.get(`/accounts/${bilt.id}`);
  assert.match(r.body, /<td>BILT01<\/td><td>2<\/td>/, "shipment count shown");

  r = await b.post(`/accounts/${bilt.id}/codes`, { code: "BILT01" });
  assert.equal(r.location, `/accounts/${bilt.id}?done=code-already`);

  r = await b.post(`/accounts/${bilt.id}/codes/remove`, { code: "BILT01" });
  assert.equal((await repo.accountForCustomerCode(app.db, "BILT01")).name, "Main", "back to the default");
});

test("static contacts: add with checks, change events, deactivate, delete", async t => {
  const app = await start(t);
  const bilt = await repo.getAccountByName(app.db, "Bilt");
  const b = await signedIn(app.base);
  await b.get(`/accounts/${bilt.id}`);
  let r = await b.post(`/accounts/${bilt.id}/contacts`, { name: "Ops", email: "not-an-email", email_enabled: "1" });
  assert.equal(r.status, 400);
  assert.match(r.body, /email address doesn&#39;t look right/);
  r = await b.post(`/accounts/${bilt.id}/contacts`, { name: "Ops", mobile_phone: "123", sms_enabled: "1" });
  assert.match(r.body, /mobile number doesn&#39;t look right/);
  r = await b.post(`/accounts/${bilt.id}/contacts`, { name: "Ops", email: "", email_enabled: "1" });
  assert.match(r.body, /Add an email address or a mobile number/);
  assert.equal((await repo.listStaticContacts(app.db, bilt.id)).length, 0);

  r = await b.post(`/accounts/${bilt.id}/contacts`, { name: "Bilt Ops", email: "ops@bilt.example", email_enabled: "1" });
  assert.equal(r.status, 303);
  const [c] = await repo.listStaticContacts(app.db, bilt.id);
  assert.deepEqual([c.name, c.email, c.emailEnabled, c.smsEnabled, c.emailEvents], ["Bilt Ops", "ops@bilt.example", true, false, null]);

  await b.get(`/contacts/${c.id}`);
  r = await b.post(`/contacts/${c.id}`, {
    name: "Bilt Ops", email: "ops@bilt.example", mobile_phone: "(404) 555-0123", email_enabled: "1",
    email_mode: "custom", email_events: ["delivered"], sms_mode: "default",
  });
  assert.equal(r.status, 303);
  const saved = await repo.getStaticContact(app.db, c.id);
  assert.deepEqual(saved.emailEvents, ["delivered"]);
  assert.equal(saved.mobilePhone, "(404) 555-0123");
  assert.equal(saved.active, false, "active box unticked");
  assert.equal(saved.smsEnabled, false);

  r = await b.post(`/contacts/${c.id}/delete`, { confirm: "yes" });
  assert.equal(r.location, `/accounts/${bilt.id}?done=contact-deleted`);
  assert.equal(await repo.getStaticContact(app.db, c.id), null);
});

test("everything shown is escaped (names, codes, search terms)", async t => {
  const app = await start(t);
  const evil = `<script>alert("x")</script>`;
  await repo.createAccount(app.db, { name: evil });
  await repo.upsertShipment(app.db, { pace_shipment_id: 9, job: "J9", customer_code: `<img src=x onerror=alert(1)>` });
  const b = await signedIn(app.base);
  for (const path of ["/accounts", "/", `/activity?q=${encodeURIComponent(evil)}`]) {
    const { body } = await b.get(path);
    assert.ok(!body.includes("<script>alert"), path);
    assert.ok(!body.includes("<img src=x"), path);
  }
  assert.match((await b.get("/accounts")).body, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
});

// ---------- activity and resend ----------

async function seedNotifications(db) {
  const shipmentId = await repo.upsertShipment(db, {
    pace_shipment_id: 5, job: "J500", dsf_order_id: "700500", customer_code: "MAIN01",
    email: "office@example.com", recipient_name: "Maple Grove",
  });
  await repo.addPackage(db, shipmentId, "123456789012");
  const sent = await repo.claimNotification(db, { shipmentId, event: "in_transit", channel: "email", recipient: "office@example.com" });
  await repo.markNotificationSent(db, sent, "msg-1", "office@example.com");
  const failed = await repo.claimNotification(db, { shipmentId, event: "delivered", channel: "email", recipient: "office@example.com" });
  await repo.markNotificationFailed(db, failed, "SendGrid did not accept the email (HTTP 400)");
  return { shipmentId, sent, failed };
}

test("activity: filter by status and search; resend puts a failed email back in the queue once", async t => {
  const app = await start(t);
  const { shipmentId, failed } = await seedNotifications(app.db);
  const b = await signedIn(app.base);
  let r = await b.get("/activity");
  assert.match(r.body, /2 notification\(s\)/);
  r = await b.get("/activity?status=failed");
  assert.match(r.body, /1 notification\(s\)/);
  assert.match(r.body, /HTTP 400/);
  for (const q of ["1234 5678 9012", "J500", "j500", "700500", "office@", "Maple", "maple"]) {
    r = await b.get(`/activity?q=${encodeURIComponent(q)}`);
    assert.match(r.body, /2 notification\(s\)/, q);
  }
  for (const q of ["nothing-like-this", "100%", "J_00"]) {
    r = await b.get(`/activity?q=${encodeURIComponent(q)}`);
    assert.match(r.body, /0 notification\(s\)/, `${q}: % and _ are plain characters in a search`);
  }

  await b.get("/activity?status=failed");
  r = await b.post(`/notifications/${failed}/resend`, { back: "/activity?status=failed&done=resent" });
  assert.equal(r.location, "/activity?status=failed&done=resent");
  const n = await repo.getNotification(app.db, failed);
  assert.deepEqual([n.status, n.attempts, n.error], ["pending", 0, null]);
  assert.equal((await auth.recentLog(app.db))[0].details, 'email "delivered" for job J500 (recipient)');

  r = await b.post(`/notifications/${failed}/resend`, { back: "https://evil.example" });
  assert.equal(r.location, "/activity?done=not-resent", "already resent; unsafe back link replaced");

  r = await b.get(`/shipments/${shipmentId}`);
  assert.equal(r.status, 200);
  assert.match(r.body, /Shipment: job J500/);
  assert.match(r.body, /trknbr=123456789012/);
  assert.match(r.body, /<a href="\/accounts\/\d+">Main<\/a>/, "account from the customer code");
  assert.equal((await b.get("/shipments/999")).status, 404);
});

test("dashboard counts come from the database", async t => {
  const app = await start(t);
  await seedNotifications(app.db);
  const b = await signedIn(app.base);
  const { status, body } = await b.get("/");
  assert.equal(status, 200);
  assert.match(body, /Dashboard/);
  assert.match(body, /1 email\(s\) failed/, "the failed email is warned about");
});

test("dashboard shows the stop alert's checks: worker not running, backups", async t => {
  const monitor = { workerEveryMinutes: 5, trackMinIntervalMinutes: 60, emailMode: "off", noImportHours: 24, backupHours: 26 };
  const app = await start(t, { settings: { monitor } });
  const b = await signedIn(app.base);
  let { body } = await b.get("/");
  assert.match(body, /The worker has never run\./);
  assert.match(body, /No database backup has worked yet\./);

  // Once the worker and a backup have run, both warnings go.
  for (const job of ["import", "track", "backup"]) {
    const id = await repo.startJobRun(app.db, job);
    await repo.finishJobRun(app.db, id, { ok: true, summary: "x" });
  }
  ({ body } = await b.get("/"));
  assert.doesNotMatch(body, /The worker has never run|No database backup/);
});

test("dashboard warnings: stopped checks, no imports, failed emails, test redirect", () => {
  const at = Date.parse("2026-12-15T18:00:00Z");
  const d = {
    lastGoodImportAt: "2026-12-14T10:00:00Z", failedImports7d: 1, tracked: 40, lastCheckAt: "2026-12-15T13:00:00Z",
    trackingErrors: 0, email: { pending: 0, failed: 2 },
  };
  const w = healthWarnings(d, { emailMode: "live", redirectTo: "me@example.com", trackMinIntervalMinutes: 60 }, at);
  assert.deepEqual(w.map(s => s.split(":")[0].split(" (")[0]), [
    "Test redirect is on",
    "No Pace file imported in over a day",
    "1 Pace file(s) couldn't be imported in the last 7 days",
    "FedEx checks may have stopped",
    "2 email(s) failed. See Activity, filtered on Failed, to resend them.",
  ]);
  const quiet = healthWarnings({ ...d, failedImports7d: 0, lastGoodImportAt: "2026-12-15T17:00:00Z", lastCheckAt: "2026-12-15T17:30:00Z", email: { pending: 3, failed: 0 } },
    { emailMode: "off", trackMinIntervalMinutes: 60 }, at);
  assert.deepEqual(quiet, ["Email sending is off: 3 email(s) are waiting and won't go out until it is switched on."]);
});

test("unknown pages are 404, wrong methods 405, non-form bodies refused", async t => {
  const app = await start(t);
  const b = await signedIn(app.base);
  assert.equal((await b.get("/nope")).status, 404);
  assert.equal((await b.get("/accounts/12345")).status, 404);
  assert.equal((await b.get("/logout")).status, 405);
  const res = await fetch(`${app.base}/accounts`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  assert.equal(res.status, 403, "no session");
});
