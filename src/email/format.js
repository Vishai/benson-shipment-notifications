// Small formatting helpers for the email templates.

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];

// Benson is in Alpharetta, GA. Times without their own offset are shown in Eastern time.
const HOME_TIME_ZONE = "America/New_York";

/** Make text safe to put inside HTML (element content or a quoted attribute). */
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/**
 * The calendar date and wall-clock time of a FedEx time, as the person at the delivery address
 * would read it. FedEx sends local times with their offset ("2026-12-10T14:14:00-05:00"):
 * those are shown as written. A UTC time ("…Z", e.g. when FedEx gave no delivery time and the
 * app used its own clock) is shown in Eastern time.
 * @returns {{ y: number, m: number, d: number, hh: number|null, mm: number|null }|null}
 */
function wallClock(value) {
  const s = String(value ?? "").trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!m) return null;
  if (m[6] && m[6].toUpperCase() === "Z" && m[4] != null) {
    const date = new Date(s);
    if (Number.isNaN(date.getTime())) return null;
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: HOME_TIME_ZONE, year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", hourCycle: "h23",
    }).formatToParts(date).map(p => [p.type, p.value]));
    return { y: +parts.year, m: +parts.month, d: +parts.day, hh: +parts.hour, mm: +parts.minute };
  }
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y, m: mo, d, hh: m[4] != null ? +m[4] : null, mm: m[5] != null ? +m[5] : null };
}

/** "Friday, December 18", or null if the value isn't a date. */
export function formatDate(value) {
  const w = wallClock(value);
  if (!w) return null;
  const weekday = WEEKDAYS[new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay()];
  return `${weekday}, ${MONTHS[w.m - 1]} ${w.d}`;
}

/** "Thursday, December 10 at 2:14 PM"; just the date if there is no time (or it's midnight). */
export function formatDateTime(value) {
  const date = formatDate(value);
  const w = wallClock(value);
  if (!date || w.hh == null || (w.hh === 0 && w.mm === 0)) return date;
  const hour12 = w.hh % 12 || 12;
  return `${date} at ${hour12}:${String(w.mm).padStart(2, "0")} ${w.hh < 12 ? "AM" : "PM"}`;
}

/** FedEx's public tracking page for a number. */
export function fedexTrackingUrl(trackingNumber) {
  return `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(String(trackingNumber ?? "").trim())}`;
}

/**
 * Email addresses in a contact field. Pace fields sometimes hold several ("a@x.com; b@y.com").
 * @returns {{ valid: string[], invalid: string[] }}
 */
export function parseEmailAddresses(value) {
  const parts = String(value ?? "").split(/[;,\s]+/).map(s => s.trim().replace(/^<|>$/g, "")).filter(Boolean);
  const valid = [], invalid = [], seen = new Set();
  for (const p of parts) {
    if (!isEmailAddress(p)) { invalid.push(p); continue; }
    const key = p.toLowerCase();
    if (!seen.has(key)) { seen.add(key); valid.push(p); }
  }
  return { valid, invalid };
}

/** A plain address like name@example.com (no display name, no spaces). */
export function isEmailAddress(value) {
  return /^[^\s@<>()[\]",;:]+@[^\s@<>()[\]",;:]+\.[A-Za-z]{2,}$/.test(String(value ?? ""));
}
