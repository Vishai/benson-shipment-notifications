// The admin console: a small web app on Node's built-in http server.
//
//   createAdminApp({ db, settings }) → (req, res) handler; src/admin/cli.js starts the server.
//
// Security: every page except sign-in needs a session; every change (POST) must carry the
// session's CSRF token and, if the browser sends an Origin header, come from this same site.
// Pages carry a strict Content-Security-Policy (no scripts at all) and are never cached.
// Handlers are async so the data layer can become asynchronous (PostgreSQL) without changes here.
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as repo from "../db/repo.js";
import { isEmailAddress } from "../email/format.js";
import { EVENTS } from "../notifications/events.js";
import { DASHBOARD_PROBLEM_KEYS, findProblems } from "../monitor/checks.js";
import * as auth from "./auth.js";
import * as queries from "./queries.js";
import * as views from "./views.js";

const COOKIE = "admin_session";
const MAX_BODY = 32 * 1024;

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
};

// Messages shown after a change (?done=<key>). Fixed texts only: nothing from the URL is shown.
const DONE = {
  saved: "Saved.",
  "account-created": "Account added. Set its rules below.",
  "account-deleted": "Account deleted. Its customer codes now follow the default account.",
  "code-linked": "Customer code linked to this account.",
  "code-already": "That customer code was already linked to this account.",
  "code-removed": "Customer code removed: its shipments now follow the default account.",
  "contact-added": "Contact added.",
  "contact-saved": "Contact saved.",
  "contact-deleted": "Contact deleted.",
  resent: "Put back in the queue. It is checked again and sent on the next sending run (when email sending is on).",
  "not-resent": "Not resent: it isn't failed any more (already resent, sent or skipped).",
  password: "Password changed.",
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** A user mistake in a form: shown on the page, nothing changed. */
class FormError extends Error {}

/**
 * @param {object} options
 * @param {import('../db/index.js').Db} options.db
 * @param {object} options.settings { sessionHours, cookieSecure, emailMode, redirectTo,
 *   defaults: { email: string[], sms: string[], replyTo?: string|null, from?: string|null },
 *   trackMinIntervalMinutes,
 *   monitor?: settings for the stop alert's checks (src/monitor/checks.js) plus diskPaths }
 * @param {() => number} [options.now] clock (tests)
 */
export function createAdminApp({ db, settings, now = () => Date.now(), throttle = auth.createLoginThrottle() }) {
  const logoPath = fileURLToPath(new URL("../../assets/benson-logo.png", import.meta.url));
  const logo = existsSync(logoPath) ? readFileSync(logoPath) : null;

  const routes = [];
  const route = (method, pattern, handler, { open = false } = {}) => routes.push({ method, pattern, handler, open });

  // ---------- static ----------
  route("GET", /^\/admin\.css$/, ({ res }) => send(res, 200, views.CSS, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "max-age=3600" }), { open: true });
  route("GET", /^\/logo\.png$/, ({ res }) => (logo
    ? send(res, 200, logo, { "Content-Type": "image/png", "Cache-Control": "max-age=86400" })
    : send(res, 404, "", {})), { open: true });

  // ---------- sign in / out ----------
  route("GET", /^\/login$/, ({ res, url, session }) => {
    if (session) return redirect(res, "/");
    return html(res, 200, views.loginPage({ next: safeNext(url.searchParams.get("next")) }));
  }, { open: true });

  route("POST", /^\/login$/, async ({ req, res, form }) => {
    const username = String(form.get("username") ?? "").trim();
    const next = safeNext(form.get("next"));
    const ip = req.socket.remoteAddress ?? "";
    const wait = throttle.blockedFor(ip, username, now());
    if (wait) {
      return html(res, 429, views.loginPage({ username, next, error: `Too many failed sign-ins. Try again in ${wait} minute(s).` }));
    }
    const user = await auth.checkCredentials(db, username, form.get("password") ?? "");
    if (!user) {
      throttle.fail(ip, username, now());
      await auth.logAction(db, { username: username.slice(0, 64) || "(empty)" }, "Sign-in failed", `from ${ip}`);
      return html(res, 401, views.loginPage({ username, next, error: "Wrong username or password." }));
    }
    throttle.succeed(ip, username);
    const { token } = await auth.createSession(db, user.id, { hours: settings.sessionHours, at: now() });
    await auth.logAction(db, user, "Signed in", `from ${ip}`);
    res.setHeader("Set-Cookie", sessionCookie(token, settings.sessionHours * 3600));
    return redirect(res, next);
  }, { open: true });

  route("POST", /^\/logout$/, async ({ res, session }) => {
    await auth.deleteSession(db, session.id);
    res.setHeader("Set-Cookie", sessionCookie("", 0));
    return redirect(res, "/login");
  });

  route("GET", /^\/me$/, ({ res, page }) => html(res, 200, views.mePage({ ...page })));

  route("POST", /^\/me\/password$/, async ({ res, form, session, page }) => {
    const user = await auth.getUser(db, session.user_id);
    try {
      if (!auth.verifyPassword(form.get("current") ?? "", user.password_hash)) throw new FormError("The current password is wrong.");
      if ((form.get("password") ?? "") !== (form.get("password2") ?? "")) throw new FormError("The two new passwords don't match.");
      await auth.setPassword(db, user.id, form.get("password"), { keepSessionId: session.id });
    } catch (err) {
      return html(res, 400, views.mePage({ ...page, error: formMessage(err) }));
    }
    await auth.logAction(db, session, "Changed own password");
    return redirect(res, "/me?done=password");
  });

  // ---------- dashboard ----------
  route("GET", /^\/$/, async ({ res, page }) => {
    const at = now();
    const [d, unmapped, log, problems] = await Promise.all([
      queries.dashboard(db, { at }), queries.unmappedCustomerCodes(db, 20), auth.recentLog(db, 10),
      // The stop alert's checks on the worker, backups and disk (the rest is in healthWarnings).
      settings.monitor
        ? findProblems(db, settings.monitor, { now: at, diskPaths: settings.monitor.diskPaths ?? [] })
          .then(ps => ps.filter(p => DASHBOARD_PROBLEM_KEYS.has(p.key)))
        : [],
    ]);
    return html(res, 200, views.dashboardPage({
      ...page, d, at, settings: { emailMode: settings.emailMode, redirectTo: settings.redirectTo },
      warnings: [...problems.map(p => `${p.title}.`), ...healthWarnings(d, settings, at)], unmapped, log,
    }));
  });

  // ---------- accounts ----------
  const accountsPage = async (page, extra = {}) => {
    const [accounts, codeCounts, contactCounts] = await Promise.all([
      repo.listAccounts(db), queries.codeCounts(db), queries.contactCounts(db),
    ]);
    return views.accountsPage({ ...page, accounts, codeCounts, contactCounts, defaults: settings.defaults, ...extra });
  };

  route("GET", /^\/accounts$/, async ({ res, page }) => html(res, 200, await accountsPage(page)));

  route("POST", /^\/accounts$/, async ({ res, form, session, page }) => {
    const name = text(form, "name", 100), notes = text(form, "notes", 500);
    let id;
    try {
      if (!name) throw new FormError("Give the account a name.");
      id = await repo.createAccount(db, { name, notes });
    } catch (err) {
      return html(res, 400, await accountsPage(page, { error: formMessage(err, { unique: `An account named "${name}" already exists.` }), form: { name, notes } }));
    }
    await auth.logAction(db, session, "Added account", name);
    return redirect(res, `/accounts/${id}?done=account-created`);
  });

  const accountPage = async (page, account, extra = {}) => {
    const [codes, contacts, unmapped] = await Promise.all([
      queries.codeShipmentCounts(db, account.id), repo.listStaticContacts(db, account.id),
      queries.unmappedCustomerCodes(db, 200),
    ]);
    return views.accountPage({ ...page, account, codes, contacts, unmapped, defaults: settings.defaults, ...extra });
  };
  const findAccount = async id => (await repo.getAccount(db, Number(id))) ?? notFound("No such account.");

  route("GET", /^\/accounts\/(\d+)$/, async ({ res, page, params }) => html(res, 200, await accountPage(page, await findAccount(params[0]))));

  route("POST", /^\/accounts\/(\d+)$/, async ({ res, form, session, page, params }) => {
    const account = await findAccount(params[0]);
    const fields = {
      name: text(form, "name", 100), notes: text(form, "notes", 500),
      emailEnabled: form.has("email_enabled"), smsEnabled: form.has("sms_enabled"),
      emailEvents: eventChoice(form, "email"), smsEvents: eventChoice(form, "sms"),
      replyTo: text(form, "reply_to", 200),
    };
    if (form.has("is_default")) fields.isDefault = true;
    try {
      if (!fields.name) throw new FormError("The account needs a name.");
      if (fields.replyTo && !isEmailAddress(fields.replyTo)) {
        throw new FormError("That reply address doesn't look right (one address, like name@example.com).");
      }
      await repo.updateAccount(db, account.id, fields);
    } catch (err) {
      return html(res, 400, await accountPage(page, account, { error: formMessage(err, { unique: `An account named "${fields.name}" already exists.` }) }));
    }
    const saved = await repo.getAccount(db, account.id);
    await auth.logAction(db, session, "Changed account rules", `${saved.name}: ${describeRules(saved, settings.defaults)}`);
    return redirect(res, `/accounts/${account.id}?done=saved`);
  });

  route("POST", /^\/accounts\/(\d+)\/codes$/, async ({ res, form, session, page, params }) => {
    const account = await findAccount(params[0]);
    const code = text(form, "code", 50);
    if (!code) return html(res, 400, await accountPage(page, account, { error: "Type a customer code." }));
    const current = await queries.accountOfCode(db, code);
    if (current?.id === account.id) return redirect(res, `/accounts/${account.id}?done=code-already`);
    await repo.mapCustomerCode(db, code, account.id);
    await auth.logAction(db, session, "Linked customer code", `${code} → ${account.name}${current ? ` (moved from ${current.name})` : ""}`);
    return redirect(res, `/accounts/${account.id}?done=code-linked`);
  });

  route("POST", /^\/accounts\/(\d+)\/codes\/remove$/, async ({ res, form, session, params }) => {
    const account = await findAccount(params[0]);
    const code = text(form, "code", 50);
    if ((await queries.accountOfCode(db, code))?.id === account.id) {
      await repo.unmapCustomerCode(db, code);
      await auth.logAction(db, session, "Removed customer code", `${code} from ${account.name}`);
    }
    return redirect(res, `/accounts/${account.id}?done=code-removed`);
  });

  route("POST", /^\/accounts\/(\d+)\/contacts$/, async ({ res, form, session, page, params }) => {
    const account = await findAccount(params[0]);
    let fields, id;
    try {
      fields = contactFields(form, { withEvents: false });
      id = await repo.addStaticContact(db, account.id, fields);
    } catch (err) {
      return html(res, 400, await accountPage(page, account, { error: formMessage(err) }));
    }
    await auth.logAction(db, session, "Added static contact", `${fields.name} to ${account.name} (${contactSummary(fields)})`);
    return redirect(res, `/accounts/${account.id}?done=contact-added#contact-${id}`);
  });

  route("GET", /^\/accounts\/(\d+)\/delete$/, async ({ res, page, params }) => {
    const account = await findAccount(params[0]);
    if (account.isDefault) return html(res, 400, await accountPage(page, account, { error: "The default account can't be deleted." }));
    return html(res, 200, views.confirmPage({
      ...page, title: `Delete ${account.name}?`, button: "Delete account",
      message: `This deletes the account "${account.name}", its customer code links and its static contacts. Its shipments will follow the default account's rules. Notification history is kept.`,
      action: `/accounts/${account.id}/delete`, cancel: `/accounts/${account.id}`,
    }));
  });

  route("POST", /^\/accounts\/(\d+)\/delete$/, async ({ res, form, session, page, params }) => {
    const account = await findAccount(params[0]);
    if (form.get("confirm") !== "yes") return redirect(res, `/accounts/${account.id}`);
    try {
      await repo.deleteAccount(db, account.id);
    } catch (err) {
      return html(res, 400, await accountPage(page, account, { error: formMessage(err) }));
    }
    await auth.logAction(db, session, "Deleted account", account.name);
    return redirect(res, "/accounts?done=account-deleted");
  });

  // ---------- static contacts ----------
  const findContact = async id => (await repo.getStaticContact(db, Number(id))) ?? notFound("No such contact.");
  const contactPage = async (page, contact, extra = {}) => views.contactPage({
    ...page, contact, account: await repo.getAccount(db, contact.accountId), defaults: settings.defaults, ...extra,
  });

  route("GET", /^\/contacts\/(\d+)$/, async ({ res, page, params }) => html(res, 200, await contactPage(page, await findContact(params[0]))));

  route("POST", /^\/contacts\/(\d+)$/, async ({ res, form, session, page, params }) => {
    const contact = await findContact(params[0]);
    let fields;
    try {
      fields = contactFields(form, { withEvents: true });
      await repo.updateStaticContact(db, contact.id, fields);
    } catch (err) {
      return html(res, 400, await contactPage(page, contact, { error: formMessage(err) }));
    }
    const account = await repo.getAccount(db, contact.accountId);
    await auth.logAction(db, session, "Changed static contact", `${fields.name} (${account.name}): ${contactSummary(fields)}`);
    return redirect(res, `/contacts/${contact.id}?done=contact-saved`);
  });

  route("GET", /^\/contacts\/(\d+)\/delete$/, async ({ res, page, params }) => {
    const contact = await findContact(params[0]);
    return html(res, 200, views.confirmPage({
      ...page, title: `Delete ${contact.name}?`, button: "Delete contact",
      message: `${contact.name} will stop getting notifications. Their notification history is kept.`,
      action: `/contacts/${contact.id}/delete`, cancel: `/contacts/${contact.id}`,
    }));
  });

  route("POST", /^\/contacts\/(\d+)\/delete$/, async ({ res, form, session, params }) => {
    const contact = await findContact(params[0]);
    if (form.get("confirm") !== "yes") return redirect(res, `/contacts/${contact.id}`);
    const account = await repo.getAccount(db, contact.accountId);
    await repo.deleteStaticContact(db, contact.id);
    await auth.logAction(db, session, "Deleted static contact", `${contact.name} (${account?.name ?? ""})`);
    return redirect(res, `/accounts/${contact.accountId}?done=contact-deleted`);
  });

  // ---------- activity, shipments, resend ----------
  route("GET", /^\/activity$/, async ({ res, url, page }) => {
    const filters = {
      status: url.searchParams.get("status") ?? "", channel: url.searchParams.get("channel") ?? "",
      q: (url.searchParams.get("q") ?? "").slice(0, 100),
    };
    const result = await queries.activity(db, { ...filters, page: url.searchParams.get("page") });
    return html(res, 200, views.activityPage({ ...page, filters, result, backUrl: url.pathname + url.search }));
  });

  route("GET", /^\/shipments\/(\d+)$/, async ({ res, page, params }) => {
    const detail = (await queries.shipmentDetail(db, Number(params[0]))) ?? notFound("No such shipment.");
    return html(res, 200, views.shipmentPage({
      ...page, detail, account: await repo.accountForCustomerCode(db, detail.shipment.customer_code),
    }));
  });

  route("POST", /^\/notifications\/(\d+)\/resend$/, async ({ res, form, session, params }) => {
    const n = (await repo.getNotification(db, Number(params[0]))) ?? notFound("No such notification.");
    const ok = await repo.requeueNotification(db, n.id);
    if (ok) {
      const s = await repo.getShipment(db, n.shipment_id);
      await auth.logAction(db, session, "Resent notification", `${n.channel} "${n.event}" for job ${s?.job ?? "?"} (${n.audience})`);
    }
    const back = safeBack(form.get("back"));
    return redirect(res, `${back}${back.includes("?") ? "&" : "?"}done=${ok ? "resent" : "not-resent"}`);
  });

  // ---------- admin log ----------
  route("GET", /^\/log$/, async ({ res, page }) => html(res, 200, views.logPage({ ...page, entries: await auth.recentLog(db, 200) })));

  // ---------- request handling ----------
  return async function handle(req, res) {
    let session = null;
    try {
      const url = new URL(req.url, "http://admin.local");
      session = await auth.getSession(db, parseCookies(req.headers.cookie)[COOKIE], { at: now() });
      const method = req.method === "HEAD" ? "GET" : req.method;
      const matches = routes.filter(r => r.pattern.test(url.pathname));
      const r = matches.find(m => m.method === method);
      if (!r) throw new HttpError(matches.length ? 405 : 404, matches.length ? "Method not allowed." : "Page not found.");
      if (!r.open && !session) {
        if (method === "GET") return redirect(res, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
        throw new HttpError(403, "Your session has ended. Sign in again.");
      }
      let form = new URLSearchParams();
      if (method === "POST") {
        checkOrigin(req);
        form = await readForm(req);
        if (!r.open && !auth.csrfMatches(session, form.get("_csrf"))) {
          throw new HttpError(403, "This form has expired. Go back, reload the page and try again.");
        }
      }
      const done = DONE[url.searchParams.get("done")] ?? "";
      const page = { user: session ? { username: session.username } : null, csrf: session?.csrf_token, notice: done };
      const params = url.pathname.match(r.pattern).slice(1);
      await r.handler({ req, res, url, form, session, page, params });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(`[admin] ${req.method} ${req.url}:`, err);
      if (res.headersSent) return res.end();
      html(res, status, views.errorPage({
        user: session ? { username: session.username } : null, csrf: session?.csrf_token, status,
        message: status === 500 ? "The server hit an error. It has been logged; try again." : err.message,
      }));
    }
  };

  function sessionCookie(value, maxAge) {
    return [`${COOKIE}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`,
      ...(settings.cookieSecure ? ["Secure"] : [])].join("; ");
  }
}

// ---------- helpers ----------

function send(res, status, body, headers) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function html(res, status, body) {
  send(res, status, body, { "Content-Type": "text/html; charset=utf-8" });
}

function redirect(res, location) {
  send(res, 303, "", { Location: location });
}

function notFound(message) {
  throw new HttpError(404, message);
}

/** Only same-site paths, so a link can't send a signed-in user to another site after sign-in. */
function safeNext(value) {
  const v = String(value ?? "");
  return /^\/(?![/\\])[^\s]*$/.test(v) && !v.startsWith("/login") ? v : "/";
}

function safeBack(value) {
  const v = safeNext(value);
  return /^\/(activity|shipments\/\d+)(\?|$)/.test(v) ? v.replace(/([?&])done=[^&]*&?/g, "$1").replace(/[?&]$/, "") : "/activity";
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** A form post from another site is refused (the browser says where it came from). */
function checkOrigin(req) {
  const origin = req.headers.origin;
  if (origin == null) return; // older browsers / tools; the CSRF token still protects changes
  let host = null;
  try { host = new URL(origin).host; } catch { /* "null" or junk */ }
  if (host !== req.headers.host) throw new HttpError(403, "This request came from another site and was refused.");
}

async function readForm(req) {
  const type = String(req.headers["content-type"] ?? "");
  if (!type.startsWith("application/x-www-form-urlencoded")) throw new HttpError(415, "Unsupported form encoding.");
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "The form is too large.");
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function text(form, name, max) {
  return String(form.get(name) ?? "").trim().slice(0, max);
}

/** null = use the default list; otherwise the ticked events (possibly none). */
function eventChoice(form, prefix) {
  if (form.get(`${prefix}_mode`) !== "custom") return null;
  return form.getAll(`${prefix}_events`).filter(e => EVENTS.includes(e));
}

function contactFields(form, { withEvents }) {
  const fields = {
    name: text(form, "name", 100), email: text(form, "email", 200), mobilePhone: text(form, "mobile_phone", 30),
    emailEnabled: form.has("email_enabled"), smsEnabled: form.has("sms_enabled"),
  };
  if (withEvents) {
    fields.notes = text(form, "notes", 500);
    fields.active = form.has("active");
    fields.emailEvents = eventChoice(form, "email");
    fields.smsEvents = eventChoice(form, "sms");
  }
  if (!fields.name) throw new FormError("Give the contact a name.");
  if (!fields.email && !fields.mobilePhone) throw new FormError("Add an email address or a mobile number.");
  if (fields.email && !isEmailAddress(fields.email)) throw new FormError("That email address doesn't look right (one address, like name@example.com).");
  const digits = fields.mobilePhone.replace(/\D/g, "");
  if (fields.mobilePhone && (digits.length < 10 || digits.length > 15 || /[^\d\s()+.-]/.test(fields.mobilePhone))) {
    throw new FormError("That mobile number doesn't look right (10-15 digits, e.g. 404 555 0123).");
  }
  if (fields.emailEnabled && !fields.email) throw new FormError("Add an email address, or untick \"Email this contact\".");
  if (fields.smsEnabled && !fields.mobilePhone) throw new FormError("Add a mobile number, or untick \"Text this contact\".");
  return fields;
}

function formMessage(err, { unique } = {}) {
  if (err instanceof FormError) return err.message;
  if (unique && err.code === "23505") return unique; // PostgreSQL: unique constraint violated
  if (/password must be|username is|already exists|default account|Make another account/i.test(err.message)) return err.message;
  console.error("[admin] unexpected form error:", err);
  return "That couldn't be saved. Check the values and try again.";
}

function describeRules(a, defaults) {
  const list = (l, d) => (l == null ? `default (${d.join(", ") || "none"})` : (l.join(", ") || "none"));
  return `email ${a.emailEnabled ? "on" : "off"} [${list(a.emailEvents, defaults.email)}], `
    + `texts ${a.smsEnabled ? "on" : "off"} [${list(a.smsEvents, defaults.sms)}], `
    + `replies to ${a.replyTo ?? "default"}${a.isDefault ? ", default account" : ""}`;
}

function contactSummary(f) {
  return [f.email ? `email ${f.emailEnabled ? "on" : "off"}` : null, f.mobilePhone ? `texts ${f.smsEnabled ? "on" : "off"}` : null,
    f.active === false ? "inactive" : null].filter(Boolean).join(", ");
}

/** Plain-language warnings for the dashboard. */
export function healthWarnings(d, settings, at) {
  const w = [];
  const hoursSince = t => (t ? (at - Date.parse(t)) / 3_600_000 : Infinity);
  if (settings.emailMode === "live" && settings.redirectTo) {
    w.push(`Test redirect is on: every email goes to ${settings.redirectTo} instead of the customer.`);
  }
  if (settings.emailMode !== "live" && d.email.pending > 0) {
    w.push(`Email sending is off: ${d.email.pending} email(s) are waiting and won't go out until it is switched on.`);
  }
  if (!d.lastGoodImportAt) w.push("No Pace file has been imported yet.");
  else if (hoursSince(d.lastGoodImportAt) > 24) w.push(`No Pace file imported in over a day (last one ${Math.round(hoursSince(d.lastGoodImportAt))} hours ago). Check the Pace export.`);
  if (d.failedImports7d) w.push(`${d.failedImports7d} Pace file(s) couldn't be imported in the last 7 days (they are in the failed folder).`);
  const checkLimitHours = Math.max(2, (3 * (settings.trackMinIntervalMinutes ?? 60)) / 60);
  if (d.tracked > 0 && hoursSince(d.lastCheckAt) > checkLimitHours) {
    w.push(`FedEx checks may have stopped: last check ${d.lastCheckAt ? `${Math.round(hoursSince(d.lastCheckAt))} hours ago` : "never"}, with ${d.tracked} package(s) waiting.`);
  }
  if (d.trackingErrors) w.push(`${d.trackingErrors} package(s) have a FedEx tracking error (e.g. number not found yet).`);
  if (d.email.failed) w.push(`${d.email.failed} email(s) failed. See Activity, filtered on Failed, to resend them.`);
  return w;
}
