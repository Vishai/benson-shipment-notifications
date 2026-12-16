// When to email about problems, and what the email says.
//
// An email goes out when a problem appears, when one is fixed, and as a reminder every
// ALERT_REPEAT_HOURS while one lasts; never every 15 minutes for the same thing. What was sent
// is kept in a small file (ALERT_STATE_FILE), not the database, so an alert can still go out
// when the database is the problem.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { escapeHtml } from "../email/format.js";

const HOUR = 3_600_000;

/**
 * @param {Array<{ key, kind, title, detail }>} problems found now
 * @param {{ problems?: Record<string, { since: string, lastSentAt: string|null, kind: string, title: string }> }} state what was emailed before
 * @returns {{ send: boolean, fresh: object[], ongoing: object[], fixed: object[], reminder: boolean }}
 */
export function decideAlert(problems, state, { now = Date.now(), repeatHours = 24 } = {}) {
  const before = state?.problems ?? {};
  const fresh = problems.filter(p => !before[p.key]);
  const ongoing = problems.filter(p => before[p.key]);
  const keysNow = new Set(problems.map(p => p.key));
  const fixed = Object.entries(before).filter(([key]) => !keysNow.has(key)).map(([key, v]) => ({ key, ...v }));
  const reminder = ongoing.some(p => {
    const last = before[p.key].lastSentAt;
    return !last || now - Date.parse(last) >= repeatHours * HOUR;
  });
  return { send: fresh.length > 0 || fixed.length > 0 || reminder, fresh, ongoing, fixed, reminder };
}

/** The state to keep after this check (sent: whether the email went out). */
export function nextState(problems, state, { now = Date.now(), sent }) {
  const before = state?.problems ?? {};
  const at = new Date(now).toISOString();
  const out = {};
  for (const p of problems) {
    const prev = before[p.key];
    out[p.key] = {
      kind: p.kind,
      title: p.title,
      since: prev?.since ?? at,
      // Not sent (no recipients, or SendGrid failed): it counts as not emailed yet, so the next
      // check tries again.
      lastSentAt: sent ? at : (prev?.lastSentAt ?? null),
    };
  }
  // A fixed problem whose "fixed" email couldn't go out is kept until it can.
  if (!sent) {
    for (const [key, v] of Object.entries(before)) if (!out[key]) out[key] = { ...v, fixedPending: true };
  }
  return { problems: out, checkedAt: at };
}

/** Who gets this email: everyone on ALERT_EMAIL_TO; ALERT_INFRA_EMAIL_TO too if a server problem is in it. */
export function alertRecipients(decision, { to = [], infraTo = [] }) {
  const all = [...decision.fresh, ...decision.ongoing, ...decision.fixed];
  const list = [...to];
  if (all.some(p => p.kind === "infra")) list.push(...infraTo);
  const seen = new Set();
  return list.filter(a => !seen.has(a.toLowerCase()) && seen.add(a.toLowerCase()));
}

/** Subject and body (plain text, plus the same as simple HTML). */
export function alertEmail(decision, { host, now = Date.now() }) {
  const current = [...decision.fresh, ...decision.ongoing];
  const subject = current.length
    ? `[Shipment notifications] ${current.length === 1 ? current[0].title : `${current.length} problems: ${current.map(p => p.title).join("; ")}`}`
    : `[Shipment notifications] Fixed: ${decision.fixed.map(p => p.title).join("; ")}`;

  const lines = [];
  if (decision.fresh.length) {
    lines.push("NEW PROBLEMS", "");
    for (const p of decision.fresh) lines.push(`- ${p.title}`, `  ${p.detail}`, "");
  }
  if (decision.ongoing.length) {
    lines.push(decision.fresh.length ? "STILL NOT FIXED" : "STILL NOT FIXED (reminder)", "");
    for (const p of decision.ongoing) lines.push(`- ${p.title}`, `  ${p.detail}`, "");
  }
  if (decision.fixed.length) {
    lines.push("FIXED", "");
    for (const p of decision.fixed) lines.push(`- ${p.title}`, "");
  }
  lines.push("--",
    `Sent by the shipment notification app on ${host} at ${new Date(now).toISOString()}.`,
    current.length
      ? "You'll get one more email when this is fixed, and a reminder each day until then."
      : "Everything the app checks is working again.");
  const text = lines.join("\n");
  const html = `<pre style="font-family:Consolas,Menlo,monospace;font-size:13px;white-space:pre-wrap">${escapeHtml(text)}</pre>`;
  return { subject: subject.length > 180 ? `${subject.slice(0, 177)}...` : subject, text, html };
}

/** The saved state, or an empty one (no file yet, or an unreadable file). */
export function readState(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { problems: {} };
  }
}

/** Save the state (written to a temporary file, then renamed, so a crash never leaves half a file). */
export function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, file);
}
