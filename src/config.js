// Settings come from environment variables (see .env.example).
// Values that are only needed by one part of the app are checked where they are used.
// Invalid values stop the app at start-up with a clear message, rather than being guessed.
import { DEFAULT_EVENTS, parseEventList } from "./notifications/events.js";
import { isEmailAddress, parseEmailAddresses } from "./email/format.js";

export const config = {
  // PostgreSQL, e.g. postgres://shipments:password@127.0.0.1:5432/shipments. Required by every command.
  databaseUrl: databaseUrlSetting("DATABASE_URL"),
  importDir: process.env.IMPORT_DIR || "data/inbox",
  // A file in the inbox changed less than this long ago may still be being written: wait.
  importSettleSeconds: numberSetting("IMPORT_SETTLE_SECONDS", 30, { max: 3600 }),
  fedex: {
    baseUrl: urlSetting("FEDEX_BASE_URL", "https://apis-sandbox.fedex.com"),
    apiKey: process.env.FEDEX_API_KEY,
    secretKey: process.env.FEDEX_SECRET_KEY,
  },
  tracking: {
    // Don't check the same package more often than this (0 = check every run).
    minIntervalMinutes: numberSetting("TRACK_MIN_INTERVAL_MINUTES", 60, { max: 1440 }),
    // Stop tracking packages still not delivered after this many days.
    maxAgeDays: numberSetting("TRACK_MAX_AGE_DAYS", 30, { min: 1, max: 365 }),
    // Most packages checked in one run (30 per FedEx request).
    maxPerRun: numberSetting("TRACK_MAX_PER_RUN", 10_000, { min: 1, max: 100_000 }),
  },
  notifications: {
    // Default events per channel; an account can list its own. Pending Benson's approval.
    emailEvents: eventSetting("NOTIFY_EMAIL_EVENTS"),
    smsEvents: eventSetting("NOTIFY_SMS_EVENTS"),
    // A FedEx status older than this when first seen is recorded but not announced (0 = no limit).
    maxEventAgeHours: numberSetting("NOTIFY_MAX_EVENT_AGE_HOURS", 48, { max: 8760 }),
  },
  email: {
    // off: nothing is sent (emails stay queued). live: `npm run send` sends through SendGrid.
    mode: choiceSetting("EMAIL_MODE", "off", ["off", "live"]),
    sendgridApiKey: process.env.SENDGRID_API_KEY,
    from: emailSetting("EMAIL_FROM"),
    fromName: process.env.EMAIL_FROM_NAME?.trim() || "Benson Integrated Marketing Solutions",
    replyTo: emailSetting("EMAIL_REPLY_TO"),
    // Testing: every email goes to this address instead (the subject says who it was for).
    redirectTo: emailSetting("EMAIL_REDIRECT_TO"),
    // An email still waiting after this many hours is skipped, not sent late (0 = no limit).
    maxQueuedHours: numberSetting("EMAIL_MAX_QUEUED_HOURS", 48, { max: 8760 }),
    maxPerRun: numberSetting("EMAIL_MAX_PER_RUN", 1000, { min: 1, max: 100_000 }),
    maxAttempts: numberSetting("EMAIL_MAX_ATTEMPTS", 5, { min: 1, max: 20 }),
    // Benson's approved logo image (PNG, https). Without it a text stand-in is drawn.
    logoUrl: urlSetting("EMAIL_LOGO_URL", null, "https://yourbenson.com/logo.png"),
    // Shown in the footer as "Email your Benson Account Team" when set.
    accountTeamEmail: emailSetting("EMAIL_ACCOUNT_TEAM_ADDRESS"),
  },
  worker: {
    // npm run worker: import, FedEx check and sending, one after another, every this many minutes.
    // How often each package is asked about is TRACK_MIN_INTERVAL_MINUTES.
    everyMinutes: numberSetting("WORKER_EVERY_MINUTES", 5, { min: 1, max: 60 }),
  },
  alerts: {
    // npm run monitor: who gets an email when something stops working (empty = only logged).
    // ALERT_EMAIL_TO gets every alert; ALERT_INFRA_EMAIL_TO also gets the server ones
    // (database unreachable, disk nearly full, backups failing).
    to: emailListSetting("ALERT_EMAIL_TO"),
    infraTo: emailListSetting("ALERT_INFRA_EMAIL_TO"),
    // A problem that isn't fixed is emailed again after this many hours.
    repeatHours: numberSetting("ALERT_REPEAT_HOURS", 24, { min: 1, max: 168 }),
    // No new Pace file for this many hours is a problem (0 = don't check).
    noImportHours: numberSetting("ALERT_NO_IMPORT_HOURS", 24, { max: 720 }),
    // No good database backup for this many hours is a problem (0 = don't check).
    backupHours: numberSetting("ALERT_BACKUP_HOURS", 26, { max: 720 }),
    // What was last emailed, so the same problem isn't sent every 15 minutes.
    stateFile: process.env.ALERT_STATE_FILE?.trim() || "data/alert-state.json",
  },
  backup: {
    // npm run backup: where the nightly copies go, and how long they are kept.
    dir: process.env.BACKUP_DIR?.trim() || "data/backups",
    keepDays: numberSetting("BACKUP_KEEP_DAYS", 14, { min: 1, max: 365 }),
    // Folder holding pg_dump and pg_restore (empty = found on the PATH, as on the server).
    pgBin: process.env.BACKUP_PG_BIN?.trim() || null,
  },
  admin: {
    // Where the admin console listens. 127.0.0.1 = this computer only (put HTTPS in front on the server).
    host: process.env.ADMIN_HOST?.trim() || "127.0.0.1",
    port: numberSetting("ADMIN_PORT", 8080, { min: 1, max: 65535 }),
    // A sign-in lasts this long, then the user signs in again.
    sessionHours: numberSetting("ADMIN_SESSION_HOURS", 12, { min: 1, max: 168 }),
    // Session cookie only sent over HTTPS. Browsers treat http://localhost as secure too.
    cookieSecure: choiceSetting("ADMIN_COOKIE_SECURE", "on", ["on", "off"]) === "on",
  },
};

/** Throw a clear error if a required setting is missing. */
export function requireSetting(value, name) {
  if (!value) throw new Error(`Missing setting ${name}. Add it to .env (see .env.example).`);
  return value;
}

/** A whole number from min to max; unset or empty = the default. */
function numberSetting(name, fallback, { min = 0, max }) {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Setting ${name} must be a whole number from ${min} to ${max} (got "${raw}"). See .env.example.`);
  }
  return n;
}

/** An https URL (http only for this computer, e.g. a test server), without a trailing slash. */
function urlSetting(name, fallback, example = "https://apis.fedex.com") {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  let url;
  try { url = new URL(raw); } catch { url = null; }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url?.hostname);
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && local))) {
    throw new Error(`Setting ${name} must be a full https:// address, e.g. ${example} (got "${raw}").`);
  }
  return raw.replace(/\/+$/, "");
}

/** An optional PostgreSQL address (postgres:// or postgresql://); unset or empty = null. */
function databaseUrlSetting(name) {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { url = null; }
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2) {
    // Don't echo the value: it may hold the database password.
    throw new Error(`Setting ${name} must be a PostgreSQL address like postgres://user:password@127.0.0.1:5432/shipments.`);
  }
  return raw;
}

/** One of a fixed list of words (case-insensitive); unset or empty = the default. */
function choiceSetting(name, fallback, choices) {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (!choices.includes(raw)) {
    throw new Error(`Setting ${name} must be one of: ${choices.join(", ")} (got "${process.env[name]}").`);
  }
  return raw;
}

/** An optional plain email address (name@example.com); unset or empty = null. */
function emailSetting(name) {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  if (!isEmailAddress(raw)) {
    throw new Error(`Setting ${name} must be a plain email address like name@example.com (got "${raw}").`);
  }
  return raw;
}

/** Email addresses separated by commas, semicolons or spaces; unset or empty = none. */
function emailListSetting(name) {
  const { valid, invalid } = parseEmailAddresses(process.env[name]);
  if (invalid.length) {
    throw new Error(`Setting ${name} must be email addresses separated by commas (not an address: "${invalid[0]}").`);
  }
  return valid;
}

function eventSetting(name) {
  const raw = process.env[name];
  if (raw == null) return [...DEFAULT_EVENTS];
  try {
    return parseEventList(raw, { strict: true }); // empty = no events on that channel
  } catch (err) {
    throw new Error(`Setting ${name}: ${err.message}`);
  }
}
