// HTML for the admin console. Plain server-rendered pages, no JavaScript (the Content Security
// Policy forbids scripts). Every value from the database or the request goes through h().
import { escapeHtml as h } from "../email/format.js";
import { EVENTS, EVENT_LABELS } from "../notifications/events.js";

const TIME_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
});

/** "Dec 15, 2026, 10:20 AM ET" (Benson is on Eastern time); "" for no value. */
export function fmtTime(value) {
  if (!value) return "";
  const t = Date.parse(value);
  return Number.isNaN(t) ? String(value) : `${TIME_FORMAT.format(t)} ET`;
}

/** "5 min ago", "3 h ago", "2 days ago". */
export function ago(value, at = Date.now()) {
  if (!value) return "never";
  const minutes = Math.round((at - Date.parse(value)) / 60_000);
  if (Number.isNaN(minutes)) return "";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}

const eventLabel = e => EVENT_LABELS[e] ?? e;
const eventList = list => (list?.length ? list.map(eventLabel).join(", ") : "none");
const csrfField = csrf => `<input type="hidden" name="_csrf" value="${h(csrf)}">`;
const checked = on => (on ? " checked" : "");
const badge = status => `<span class="badge ${h(status)}">${h(status)}</span>`;

// ---------- layout ----------

const NAV = [["/", "Dashboard"], ["/accounts", "Accounts"], ["/activity", "Activity"], ["/log", "Admin log"]];

export function layout({ title, user, csrf, active = "", notice = "", error = "", body }) {
  const nav = NAV.map(([href, label]) =>
    `<a href="${href}"${href === active ? ' class="on"' : ""}>${label}</a>`).join("");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(title)} · Benson shipment notifications</title>
<link rel="stylesheet" href="/admin.css">
<link rel="icon" href="/logo.png">
</head><body>
<header><div class="bar">
  <a class="brand" href="/"><img src="/logo.png" alt="Benson" width="36" height="36"><span>Shipment notifications</span></a>
  ${user ? `<nav>${nav}</nav>
  <div class="me"><a href="/me">${h(user.username)}</a>
    <form method="post" action="/logout">${csrfField(csrf)}<button class="link">Sign out</button></form></div>` : ""}
</div></header>
<main>
${notice ? `<p class="notice">${h(notice)}</p>` : ""}
${error ? `<p class="error">${h(error)}</p>` : ""}
${body}
</main></body></html>`;
}

// ---------- sign in ----------

export function loginPage({ error = "", username = "", next = "/" }) {
  return layout({
    title: "Sign in", error,
    body: `<section class="narrow card">
<h1>Sign in</h1>
<form method="post" action="/login">
  <input type="hidden" name="next" value="${h(next)}">
  <label>Username <input name="username" value="${h(username)}" autocomplete="username" required autofocus></label>
  <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
  <button>Sign in</button>
</form></section>`,
  });
}

export function mePage({ user, csrf, notice, error }) {
  return layout({
    title: "My password", user, csrf, notice, error,
    body: `<section class="narrow card">
<h1>Change my password</h1>
<form method="post" action="/me/password">${csrfField(csrf)}
  <label>Current password <input type="password" name="current" autocomplete="current-password" required></label>
  <label>New password (at least 12 characters) <input type="password" name="password" autocomplete="new-password" minlength="12" required></label>
  <label>New password again <input type="password" name="password2" autocomplete="new-password" minlength="12" required></label>
  <button>Change password</button>
</form>
<p class="hint">Changing your password signs you out on every other device.</p>
</section>`,
  });
}

// ---------- dashboard ----------

export function dashboardPage({ user, csrf, notice, d, settings, warnings, unmapped, log, at }) {
  const warn = warnings.length
    ? `<ul class="warnings">${warnings.map(w => `<li>${h(w)}</li>`).join("")}</ul>`
    : `<p class="ok">Everything looks normal.</p>`;
  const mode = settings.emailMode === "live"
    ? (settings.redirectTo ? `live, <strong>test redirect to ${h(settings.redirectTo)}</strong>` : "live")
    : "off (emails wait in the queue)";
  return layout({
    title: "Dashboard", user, csrf, active: "/", notice,
    body: `<h1>Dashboard</h1>
${warn}
<div class="cards">
  <div class="card"><h2>Pace imports</h2>
    <p class="big">${h(ago(d.lastImport?.imported_at, at))}</p>
    <p>${d.lastImport ? `Last file: ${h(d.lastImport.file_name)} (${h(d.lastImport.shipments_count)} shipments)${d.lastImport.error ? `, <span class="bad">failed</span>` : ""}` : "No file imported yet."}</p>
    <p>Failed files, last 7 days: ${h(d.failedImports7d)}</p></div>
  <div class="card"><h2>FedEx tracking</h2>
    <p class="big">${h(d.tracked)} <small>packages being tracked</small></p>
    <p>Last check: ${h(ago(d.lastCheckAt, at))}${d.lastCheckAt ? ` (${h(fmtTime(d.lastCheckAt))})` : ""}</p>
    <p>Packages with a tracking error: ${h(d.trackingErrors)} · Delivered in the last 24 h: ${h(d.deliveredLast24h)}</p></div>
  <div class="card"><h2>Email</h2>
    <p class="big">${h(d.email.sent24h)} <small>sent in the last 24 h</small></p>
    <p>Sending: ${mode}</p>
    <p>Last 7 days: ${h(d.email.sent7d)} sent · Waiting: ${h(d.email.pending)} ·
      <a href="/activity?status=failed&amp;channel=email">Failed: ${h(d.email.failed)}</a> · Skipped (24 h): ${h(d.email.skipped24h)}</p></div>
  <div class="card"><h2>Text messages (Bilt)</h2>
    <p class="big">${h(d.sms.sent24h)} <small>sent in the last 24 h</small></p>
    <p>Texting isn't switched on yet (waiting for carrier approval of the SMS campaign).</p>
    <p>Waiting: ${h(d.sms.pending)} · Failed: ${h(d.sms.failed)}</p></div>
</div>
${unmapped.length ? `<section class="card"><h2>Customer codes not linked to an account</h2>
<p>These codes' shipments follow the default account's rules. Link a code to another account on that account's page.</p>
<table><thead><tr><th>Customer code</th><th>Shipments</th><th>Last seen</th></tr></thead><tbody>
${unmapped.map(u => `<tr><td>${h(u.customer_code)}</td><td>${h(u.shipments)}</td><td>${h(fmtTime(u.last_seen))}</td></tr>`).join("")}
</tbody></table></section>` : ""}
<section class="card"><h2>Recent admin changes</h2>${logTable(log.slice(0, 10))}
<p><a href="/log">Full admin log</a></p></section>`,
  });
}

// ---------- accounts ----------

export function accountsPage({ user, csrf, notice, error, accounts, codeCounts, contactCounts, defaults, form = {} }) {
  const rows = accounts.map(a => `<tr>
  <td><a href="/accounts/${a.id}">${h(a.name)}</a>${a.isDefault ? ' <span class="tag">default</span>' : ""}</td>
  <td>${a.emailEnabled ? "on" : "off"}<div class="sub">${h(eventList(a.emailEvents ?? defaults.email))}${a.emailEvents ? "" : " (app default)"}</div>${a.replyTo ? `<div class="sub">replies to ${h(a.replyTo)}</div>` : ""}</td>
  <td>${a.smsEnabled ? "on" : "off"}<div class="sub">${h(eventList(a.smsEvents ?? defaults.sms))}${a.smsEvents ? "" : " (app default)"}</div></td>
  <td>${h(codeCounts[a.id] ?? 0)}</td>
  <td>${h(contactCounts[a.id] ?? 0)}</td>
</tr>`).join("");
  return layout({
    title: "Accounts", user, csrf, active: "/accounts", notice, error,
    body: `<h1>Accounts</h1>
<p class="hint">An account holds the notification rules for its shipments: whether the recipient gets email and/or texts, for which events, and which extra people (static contacts) get a copy of every shipment's updates. Shipments are linked to an account by their Pace customer code; codes not linked to any account use the default account.</p>
<table><thead><tr><th>Account</th><th>Email to recipient</th><th>Texts to recipient</th><th>Customer codes</th><th>Static contacts</th></tr></thead>
<tbody>${rows}</tbody></table>
<section class="card"><h2>Add an account</h2>
<form method="post" action="/accounts">${csrfField(csrf)}
  <label>Name <input name="name" value="${h(form.name ?? "")}" required maxlength="100"></label>
  <label>Notes <input name="notes" value="${h(form.notes ?? "")}" maxlength="500"></label>
  <button>Add account</button>
</form>
<p class="hint">New accounts start with email to the recipient on (app default events) and texts off. Change that on the account's page.</p>
</section>`,
  });
}

/** What happens to replies when an account has no reply address of its own. */
function replyFallback(defaults) {
  if (defaults.replyTo) return `Leave it empty to use the app default, ${h(defaults.replyTo)}.`;
  return `Leave it empty and replies go to the sending address${defaults.from ? ` (${h(defaults.from)})` : ""}.`;
}

/** Radio buttons (default / custom) plus a checkbox per event. */
function eventPicker(prefix, list, { defaultLabel }) {
  const custom = list != null;
  return `<fieldset class="events"><legend>Events</legend>
  <label class="inline"><input type="radio" name="${prefix}_mode" value="default"${checked(!custom)}> ${h(defaultLabel)}</label>
  <label class="inline"><input type="radio" name="${prefix}_mode" value="custom"${checked(custom)}> Only these:</label>
  <div class="checks">${EVENTS.map(e => `<label class="inline"><input type="checkbox" name="${prefix}_events" value="${h(e)}"${checked(custom && list.includes(e))}> ${h(eventLabel(e))}</label>`).join("")}</div>
</fieldset>`;
}

export function accountPage({ user, csrf, notice, error, account, codes, contacts, unmapped, defaults }) {
  const a = account;
  const contactRows = contacts.map(c => `<tr id="contact-${c.id}"${c.active ? "" : ' class="off"'}>
  <td><a href="/contacts/${c.id}">${h(c.name)}</a>${c.active ? "" : ' <span class="tag">inactive</span>'}</td>
  <td>${h(c.email ?? "")}<div class="sub">${c.email ? (c.emailEnabled ? `on: ${h(eventList(c.emailEvents ?? a.emailEvents ?? defaults.email))}` : "email off") : ""}</div></td>
  <td>${h(c.mobilePhone ?? "")}<div class="sub">${c.mobilePhone ? (c.smsEnabled ? `on: ${h(eventList(c.smsEvents ?? a.smsEvents ?? defaults.sms))}` : "texts off") : ""}</div></td>
</tr>`).join("");
  return layout({
    title: a.name, user, csrf, active: "/accounts", notice, error,
    body: `<p class="crumbs"><a href="/accounts">Accounts</a> ›</p>
<h1>${h(a.name)}${a.isDefault ? ' <span class="tag">default</span>' : ""}</h1>

<section class="card"><h2>Notification rules</h2>
<form method="post" action="/accounts/${a.id}">${csrfField(csrf)}
  <label>Name <input name="name" value="${h(a.name)}" required maxlength="100"></label>
  <label>Notes <input name="notes" value="${h(a.notes ?? "")}" maxlength="500"></label>
  ${a.isDefault ? `<p class="hint">This is the default account: it applies to every customer code that isn't linked to another account.</p>`
    : `<label class="inline"><input type="checkbox" name="is_default" value="1"> Make this the default account</label>`}
  <h3>Email to the shipment recipient</h3>
  <label class="inline"><input type="checkbox" name="email_enabled" value="1"${checked(a.emailEnabled)}> Send emails to the recipient</label>
  ${eventPicker("email", a.emailEvents, { defaultLabel: `App default (${eventList(defaults.email)})` })}
  <label>Reply address <input type="email" name="reply_to" value="${h(a.replyTo ?? "")}" maxlength="200" placeholder="${h(defaults.replyTo ?? "")}"></label>
  <p class="hint">Where replies to this account's emails go, from recipients and static contacts. ${replyFallback(defaults)}</p>
  <h3>Texts to the shipment recipient</h3>
  <label class="inline"><input type="checkbox" name="sms_enabled" value="1"${checked(a.smsEnabled)}> Send texts to the recipient's mobile number</label>
  <p class="hint">Texts aren't sent yet: SMS starts once the carrier approves Benson's SMS campaign. Recipients must have agreed to receive texts.</p>
  ${eventPicker("sms", a.smsEvents, { defaultLabel: `App default (${eventList(defaults.sms)})` })}
  <button>Save rules</button>
</form></section>

<section class="card"><h2>Pace customer codes</h2>
<p class="hint">Shipments with these customer codes follow this account's rules.</p>
${codes.length ? `<table><thead><tr><th>Customer code</th><th>Shipments so far</th><th></th></tr></thead><tbody>
${codes.map(c => `<tr><td>${h(c.customer_code)}</td><td>${h(c.shipments)}</td><td>
  <form method="post" action="/accounts/${a.id}/codes/remove" class="row">${csrfField(csrf)}
  <input type="hidden" name="code" value="${h(c.customer_code)}"><button class="small secondary">Remove</button></form></td></tr>`).join("")}
</tbody></table>` : `<p>No customer codes linked${a.isDefault ? " (not needed for the default account)" : ""}.</p>`}
<form method="post" action="/accounts/${a.id}/codes" class="row">${csrfField(csrf)}
  <input name="code" list="unmapped-codes" placeholder="Customer code" required maxlength="50">
  <datalist id="unmapped-codes">${unmapped.map(u => `<option value="${h(u.customer_code)}">${h(u.shipments)} shipments</option>`).join("")}</datalist>
  <button>Link code</button>
</form>
<p class="hint">A code already linked to another account is moved here.</p>
</section>

<section class="card"><h2>Static contacts</h2>
<p class="hint">These people get a copy of the updates for every shipment of this account, whoever the recipient is.</p>
${contacts.length ? `<table><thead><tr><th>Name</th><th>Email</th><th>Mobile</th></tr></thead><tbody>${contactRows}</tbody></table>` : "<p>No static contacts.</p>"}
<h3>Add a contact</h3>
<form method="post" action="/accounts/${a.id}/contacts">${csrfField(csrf)}
  <label>Name <input name="name" required maxlength="100"></label>
  <label>Email <input type="email" name="email" maxlength="200"></label>
  <label>Mobile phone <input name="mobile_phone" maxlength="30"></label>
  <label class="inline"><input type="checkbox" name="email_enabled" value="1" checked> Email this contact</label>
  <label class="inline"><input type="checkbox" name="sms_enabled" value="1"> Text this contact (only with their consent)</label>
  <p class="hint">New contacts get the account's events; change them on the contact's page.</p>
  <button>Add contact</button>
</form></section>

${a.isDefault ? "" : `<p><a class="danger" href="/accounts/${a.id}/delete">Delete this account…</a></p>`}`,
  });
}

export function confirmPage({ user, csrf, title, message, action, cancel, button }) {
  return layout({
    title, user, csrf,
    body: `<section class="narrow card"><h1>${h(title)}</h1><p>${h(message)}</p>
<form method="post" action="${h(action)}" class="row">${csrfField(csrf)}
  <input type="hidden" name="confirm" value="yes">
  <button class="danger">${h(button)}</button> <a href="${h(cancel)}">Cancel</a>
</form></section>`,
  });
}

export function contactPage({ user, csrf, notice, error, contact, account, defaults }) {
  const c = contact;
  const accountEmail = account.emailEvents ?? defaults.email, accountSms = account.smsEvents ?? defaults.sms;
  return layout({
    title: c.name, user, csrf, active: "/accounts", notice, error,
    body: `<p class="crumbs"><a href="/accounts">Accounts</a> › <a href="/accounts/${account.id}">${h(account.name)}</a> ›</p>
<h1>${h(c.name)}</h1>
<section class="card">
<form method="post" action="/contacts/${c.id}">${csrfField(csrf)}
  <label>Name <input name="name" value="${h(c.name)}" required maxlength="100"></label>
  <label>Email <input type="email" name="email" value="${h(c.email ?? "")}" maxlength="200"></label>
  <label>Mobile phone <input name="mobile_phone" value="${h(c.mobilePhone ?? "")}" maxlength="30"></label>
  <label>Notes <input name="notes" value="${h(c.notes ?? "")}" maxlength="500"></label>
  <label class="inline"><input type="checkbox" name="active" value="1"${checked(c.active)}> Active (gets notifications)</label>
  <h3>Email</h3>
  <label class="inline"><input type="checkbox" name="email_enabled" value="1"${checked(c.emailEnabled)}> Email this contact</label>
  ${eventPicker("email", c.emailEvents, { defaultLabel: `Same as the account (${eventList(accountEmail)})` })}
  <h3>Texts</h3>
  <label class="inline"><input type="checkbox" name="sms_enabled" value="1"${checked(c.smsEnabled)}> Text this contact (only with their consent)</label>
  ${eventPicker("sms", c.smsEvents, { defaultLabel: `Same as the account (${eventList(accountSms)})` })}
  <button>Save contact</button>
</form></section>
<p><a class="danger" href="/contacts/${c.id}/delete">Delete this contact…</a></p>`,
  });
}

// ---------- activity ----------

function audienceText(n) {
  if (n.audience === "recipient") return "Recipient";
  return n.contact_name ? `Contact: ${n.contact_name}` : "Contact (deleted)";
}

function notificationRows(rows, csrf, { showShipment = true, back = "" } = {}) {
  return rows.map(n => `<tr>
  <td>${h(fmtTime(n.sent_at ?? n.last_attempt_at ?? n.created_at))}</td>
  ${showShipment ? `<td><a href="/shipments/${n.shipment_id}">Job ${h(n.job)}</a>${n.dsf_order_id ? `<div class="sub">Order #${h(n.dsf_order_id)}</div>` : ""}<div class="sub">${h(n.tracking_numbers ?? "")}</div></td>` : ""}
  <td>${h(eventLabel(n.event))}</td>
  <td>${h(n.channel)}</td>
  <td>${h(audienceText(n))}<div class="sub">${h(n.sent_to || n.recipient || "")}</div></td>
  <td>${badge(n.status)}${n.attempts > 1 ? `<div class="sub">${h(n.attempts)} attempts</div>` : ""}</td>
  <td class="note">${h(n.error ?? "")}</td>
  <td>${n.status === "failed" ? `<form method="post" action="/notifications/${n.id}/resend">${csrfField(csrf)}
    <input type="hidden" name="back" value="${h(back)}"><button class="small">Resend</button></form>` : ""}</td>
</tr>`).join("");
}

export function activityPage({ user, csrf, notice, error, result, filters, backUrl }) {
  const opt = (value, label, current) => `<option value="${h(value)}"${value === current ? " selected" : ""}>${h(label)}</option>`;
  const qs = p => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...filters, page: p })) if (v) params.set(k, v);
    return `/activity?${params}`;
  };
  const { rows, total, page, pages } = result;
  return layout({
    title: "Activity", user, csrf, active: "/activity", notice, error,
    body: `<h1>Activity</h1>
<form method="get" action="/activity" class="filters">
  <select name="status">${opt("", "Any status", filters.status)}${opt("sent", "Sent", filters.status)}${opt("failed", "Failed", filters.status)}${opt("pending", "Waiting", filters.status)}${opt("skipped", "Skipped", filters.status)}</select>
  <select name="channel">${opt("", "Email and texts", filters.channel)}${opt("email", "Email", filters.channel)}${opt("sms", "Texts", filters.channel)}</select>
  <input name="q" value="${h(filters.q)}" placeholder="Tracking number, job, order #, name or email">
  <button>Filter</button> <a href="/activity">Clear</a>
</form>
<p>${h(total)} notification(s).${filters.status === "failed" && total ? " Resend puts a message back in the queue; it is checked again before it goes out." : ""}</p>
${rows.length ? `<table class="activity"><thead><tr><th>Time</th><th>Shipment</th><th>Update</th><th>Channel</th><th>To</th><th>Status</th><th>Note</th><th></th></tr></thead>
<tbody>${notificationRows(rows, csrf, { back: backUrl })}</tbody></table>` : "<p>Nothing found.</p>"}
${pages > 1 ? `<p class="pager">${page > 1 ? `<a href="${h(qs(page - 1))}">‹ Newer</a>` : ""} Page ${h(page)} of ${h(pages)} ${page < pages ? `<a href="${h(qs(page + 1))}">Older ›</a>` : ""}</p>` : ""}`,
  });
}

export function shipmentPage({ user, csrf, notice, error, detail, account }) {
  const { shipment: s, packages, events, notifications } = detail;
  const field = (label, value) => (value ? `<tr><th>${h(label)}</th><td>${h(value)}</td></tr>` : "");
  return layout({
    title: `Job ${s.job}`, user, csrf, active: "/activity", notice, error,
    body: `<p class="crumbs"><a href="/activity">Activity</a> ›</p>
<h1>Shipment: job ${h(s.job)}${s.deleted ? ' <span class="tag bad">deleted in Pace</span>' : ""}</h1>
<div class="cards">
<section class="card"><h2>Details</h2><table class="kv">
${field("Web order #", s.dsf_order_id)}${field("Customer code", s.customer_code)}
<tr><th>Account</th><td>${account ? `<a href="/accounts/${account.id}">${h(account.name)}</a>` : ""}</td></tr>
${field("Carrier", s.ship_via_description)}${field("Ship date", s.ship_date)}${field("Pace shipment id", s.pace_shipment_id)}
</table></section>
<section class="card"><h2>Recipient</h2><table class="kv">
${field("Name", s.recipient_name)}${field("Contact", [s.contact_first_name, s.contact_last_name].filter(Boolean).join(" "))}
${field("Email", s.email)}${field("Phone", s.phone)}${field("Mobile", s.mobile_phone)}
${field("City", [s.city, s.state, s.zip].filter(Boolean).join(", "))}
</table></section></div>
<section class="card"><h2>Packages</h2>
<table><thead><tr><th>Tracking number</th><th>FedEx status</th><th>Estimated</th><th>Delivered</th><th>Last checked</th><th>Tracking</th></tr></thead><tbody>
${packages.map(p => `<tr${p.active ? "" : ' class="off"'}>
  <td><a href="https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(p.tracking_number)}" rel="noreferrer" target="_blank">${h(p.tracking_number)}</a></td>
  <td>${h(p.status_code ?? "")} ${h(p.status_description ?? "not checked yet")}<div class="sub">${h(fmtTime(p.status_at))}</div>${p.check_error ? `<div class="sub bad">${h(p.check_error)}</div>` : ""}</td>
  <td>${h(fmtTime(p.estimated_delivery))}</td><td>${h(fmtTime(p.delivered_at))}</td>
  <td>${h(fmtTime(p.last_checked_at))}</td>
  <td>${p.active ? (p.delivered_at ? "done" : "active") : "stopped"}</td></tr>`).join("")}
</tbody></table></section>
<section class="card"><h2>FedEx status changes</h2>
${events.length ? `<table><thead><tr><th>Time</th><th>Status</th><th>Location</th><th>Tracking number</th></tr></thead><tbody>
${events.map(e => `<tr><td>${h(fmtTime(e.event_at ?? e.recorded_at))}</td><td>${h(e.status_code)} ${h(e.status_description ?? "")}</td><td>${h(e.location ?? "")}</td><td>${h(e.tracking_number)}</td></tr>`).join("")}
</tbody></table>` : "<p>None yet.</p>"}</section>
<section class="card"><h2>Notifications</h2>
${notifications.length ? `<table class="activity"><thead><tr><th>Time</th><th>Update</th><th>Channel</th><th>To</th><th>Status</th><th>Note</th><th></th></tr></thead>
<tbody>${notificationRows(notifications, csrf, { showShipment: false, back: `/shipments/${s.id}` })}</tbody></table>` : "<p>None.</p>"}</section>`,
  });
}

// ---------- admin log ----------

function logTable(entries) {
  if (!entries.length) return "<p>No changes yet.</p>";
  return `<table><thead><tr><th>Time</th><th>User</th><th>Change</th><th>Details</th></tr></thead><tbody>
${entries.map(e => `<tr><td>${h(fmtTime(e.at))}</td><td>${h(e.username ?? "")}</td><td>${h(e.action)}</td><td class="note">${h(e.details ?? "")}</td></tr>`).join("")}
</tbody></table>`;
}

export function logPage({ user, csrf, entries }) {
  return layout({
    title: "Admin log", user, csrf, active: "/log",
    body: `<h1>Admin log</h1><p class="hint">Changes made in the admin console and sign-ins, newest first (last 200).</p>${logTable(entries)}`,
  });
}

export function errorPage({ user, csrf, status, message }) {
  return layout({ title: String(status), user, csrf, body: `<section class="narrow card"><h1>${h(status === 404 ? "Not found" : "Something went wrong")}</h1><p>${h(message)}</p><p><a href="/">Back to the dashboard</a></p></section>` });
}

// ---------- styles (served as /admin.css) ----------

export const CSS = `
:root { --green: #75BD43; --text: #1A1A1A; --muted: #525252; --border: #D5D7D4; --page: #F2F3F1; --bad: #D7282F; --link: #2F7DB0; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--text); font: 15px/1.45 'Helvetica Now Text', Helvetica, Arial, sans-serif; }
a { color: var(--link); }
header { background: #fff; border-bottom: 4px solid var(--green); }
.bar { max-width: 1200px; margin: 0 auto; padding: 10px 20px; display: flex; align-items: center; gap: 24px; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: 10px; color: var(--text); text-decoration: none; font-weight: bold; }
nav { display: flex; gap: 4px; flex: 1; flex-wrap: wrap; }
nav a { padding: 6px 12px; border-radius: 16px; color: var(--text); text-decoration: none; }
nav a.on, nav a:hover { background: var(--green); color: #fff; }
.me { display: flex; gap: 12px; align-items: center; }
.me form { margin: 0; }
main { max-width: 1200px; margin: 0 auto; padding: 20px; }
h1 { font-size: 26px; margin: 8px 0 16px; }
h2 { font-size: 18px; margin: 0 0 10px; }
h3 { font-size: 15px; margin: 18px 0 6px; }
.card { background: #fff; border: 1px solid var(--border); border-radius: 6px; padding: 16px 18px; margin-bottom: 18px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 18px; margin-bottom: 18px; }
.cards .card { margin: 0; }
.narrow { max-width: 460px; margin: 40px auto; }
.big { font-size: 26px; font-weight: bold; margin: 4px 0; }
.big small { font-size: 14px; font-weight: normal; color: var(--muted); }
table { width: 100%; border-collapse: collapse; background: #fff; }
table + .card, table + form { margin-top: 18px; }
th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-size: 13px; color: var(--muted); font-weight: bold; }
table.kv th { width: 38%; }
tr.off td { color: var(--muted); }
.sub { font-size: 12px; color: var(--muted); }
.note { font-size: 13px; color: var(--muted); max-width: 320px; }
label { display: block; margin: 10px 0; font-weight: bold; font-size: 14px; }
label input:not([type=checkbox]):not([type=radio]), select { display: block; width: 100%; margin-top: 4px; }
label.inline { display: inline-flex; align-items: center; gap: 6px; font-weight: normal; margin: 4px 14px 4px 0; }
input, select { font: inherit; padding: 7px 9px; border: 1px solid #b9bcb7; border-radius: 4px; }
fieldset.events { border: 1px solid var(--border); border-radius: 4px; margin: 8px 0; }
fieldset.events legend { font-size: 13px; color: var(--muted); }
.checks { margin: 4px 0 0 24px; }
button { font: inherit; font-weight: bold; background: var(--green); color: #fff; border: 0; border-radius: 18px; padding: 8px 18px; cursor: pointer; margin-top: 8px; }
button.secondary { background: #fff; color: var(--text); border: 1px solid #b9bcb7; }
button.small { padding: 4px 12px; font-size: 13px; margin: 0; }
button.link { background: none; color: var(--link); padding: 0; margin: 0; font-weight: normal; text-decoration: underline; }
button.danger, a.danger { background: var(--bad); }
a.danger { background: none; color: var(--bad); }
form.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 6px 0; }
form.row input { flex: 0 1 260px; }
form.row button { margin: 0; }
.filters { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
.filters input { flex: 1 1 280px; } .filters button { margin: 0; }
.hint { color: var(--muted); font-size: 13px; }
.notice { background: #EAF6E1; border: 1px solid var(--green); padding: 10px 14px; border-radius: 4px; }
.error, .warnings { background: #FBE9EA; border: 1px solid var(--bad); padding: 10px 14px; border-radius: 4px; }
.warnings { margin: 0 0 18px; padding-left: 32px; }
.ok { color: #3f7d1e; font-weight: bold; }
.bad { color: var(--bad); }
.tag { display: inline-block; font-size: 12px; font-weight: normal; padding: 1px 8px; border-radius: 10px; background: var(--page); border: 1px solid var(--border); vertical-align: middle; }
.badge { display: inline-block; font-size: 12px; padding: 1px 8px; border-radius: 10px; border: 1px solid var(--border); }
.badge.sent { background: #EAF6E1; border-color: var(--green); }
.badge.failed { background: #FBE9EA; border-color: var(--bad); }
.badge.pending { background: #FFF6DB; border-color: #E0B100; }
.crumbs { margin: 0; font-size: 13px; }
.pager { text-align: center; }
@media (max-width: 700px) { table.activity .note { display: none; } }
`;
