// Admin console sign-in: users, password hashing, sessions, sign-in throttling, change log.
//
// Passwords are hashed with scrypt (Node's built-in crypto), each with its own random salt.
// A session is a random token in an HttpOnly cookie; the database keeps only its SHA-256, so a
// copy of the database can't be used to sign in. Each session also has a CSRF token that every
// form must send back, so another website can't make a signed-in browser change settings.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const now = () => new Date().toISOString();

// ---------- passwords ----------

export const MIN_PASSWORD_LENGTH = 12;

/** "scrypt$N$r$p$salt$hash" (base64). */
export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), hash.toString("base64")].join("$");
}

export function verifyPassword(password, stored) {
  const parts = String(stored ?? "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, "base64");
  const actual = scryptSync(String(password), Buffer.from(saltB64, "base64"), expected.length,
    { N: +N, r: +r, p: +p, maxmem: 64 * 1024 * 1024 });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Used when the username doesn't exist, so a wrong username takes as long as a wrong password.
const DUMMY_HASH = hashPassword(randomBytes(16).toString("hex"));

/** A random password that is easy to type: 4 groups of 5 letters/digits (about 100 bits). */
export function generatePassword() {
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/l/I
  const bytes = randomBytes(20);
  const chars = [...bytes].map(b => alphabet[b % alphabet.length]).join("");
  return chars.match(/.{5}/g).join("-");
}

export function checkNewPassword(password) {
  if (String(password ?? "").length < MIN_PASSWORD_LENGTH) {
    throw new Error(`The password must be at least ${MIN_PASSWORD_LENGTH} characters long.`);
  }
}

// ---------- users ----------

export function normalizeUsername(username) {
  const u = String(username ?? "").trim();
  if (!/^[A-Za-z0-9._@-]{2,64}$/.test(u)) {
    throw new Error("A username is 2-64 letters, digits or . _ @ - (no spaces).");
  }
  return u;
}

/** @returns {Promise<number>} the new user's id */
export async function createUser(db, username, password) {
  const name = normalizeUsername(username);
  checkNewPassword(password);
  if (await findUser(db, name)) throw new Error(`The user "${name}" already exists.`);
  return db.value("INSERT INTO admin_users (username, password_hash) VALUES ($1, $2) RETURNING id",
    [name, hashPassword(password)]);
}

/** Usernames ignore case: "Court" finds "court". */
export function findUser(db, username) {
  return db.one("SELECT * FROM admin_users WHERE lower(username) = lower($1)", [String(username ?? "").trim()]);
}

export function getUser(db, id) {
  return db.one("SELECT * FROM admin_users WHERE id = $1", [id]);
}

export function listUsers(db) {
  return db.all("SELECT id, username, active, last_login_at, created_at FROM admin_users ORDER BY lower(username)");
}

/** Set a new password and sign the user out everywhere else (except keepSessionId, if given). */
export async function setPassword(db, userId, password, { keepSessionId = null } = {}) {
  checkNewPassword(password);
  const hash = hashPassword(password);
  await db.tx(async tx => {
    await tx.run("UPDATE admin_users SET password_hash = $1, updated_at = $2 WHERE id = $3", [hash, now(), userId]);
    await tx.run("DELETE FROM admin_sessions WHERE user_id = $1 AND id IS DISTINCT FROM $2::integer",
      [userId, keepSessionId]);
  });
}

/** Switch a user on or off. Switching off signs them out. */
export async function setUserActive(db, userId, active) {
  await db.tx(async tx => {
    await tx.run("UPDATE admin_users SET active = $1, updated_at = $2 WHERE id = $3", [!!active, now(), userId]);
    if (!active) await tx.run("DELETE FROM admin_sessions WHERE user_id = $1", [userId]);
  });
}

/** The user if the username and password are right and the user is active, else null. */
export async function checkCredentials(db, username, password) {
  const user = await findUser(db, username);
  const ok = verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
  return ok && user && user.active ? user : null;
}

// ---------- sessions ----------

const tokenHash = token => createHash("sha256").update(String(token)).digest("hex");

/** Start a session. @returns {Promise<{ token: string, session: object }>} token goes into the cookie */
export async function createSession(db, userId, { hours = 12, at = Date.now() } = {}) {
  const token = randomBytes(32).toString("base64url");
  const csrf = randomBytes(24).toString("base64url");
  const started = new Date(at).toISOString();
  const expiresAt = new Date(at + hours * 3_600_000).toISOString();
  const session = await db.one(
    `INSERT INTO admin_sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [tokenHash(token), userId, csrf, started, expiresAt]);
  await db.run("UPDATE admin_users SET last_login_at = $1 WHERE id = $2", [started, userId]);
  await db.run("DELETE FROM admin_sessions WHERE expires_at < $1", [started]); // tidy up
  return { token, session };
}

/** The session and its user for a cookie token, or null if unknown, expired or the user is off. */
export async function getSession(db, token, { at = Date.now() } = {}) {
  if (!token) return null;
  const row = await db.one(
    `SELECT s.*, u.username, u.active FROM admin_sessions s JOIN admin_users u ON u.id = s.user_id
      WHERE s.token_hash = $1`,
    [tokenHash(token)]);
  if (!row || !row.active || Date.parse(row.expires_at) <= at) return null;
  return row;
}

export async function deleteSession(db, sessionId) {
  await db.run("DELETE FROM admin_sessions WHERE id = $1", [sessionId]);
}

/** Compare a submitted CSRF token with the session's, in constant time. */
export function csrfMatches(session, submitted) {
  const a = Buffer.from(String(session?.csrf_token ?? ""));
  const b = Buffer.from(String(submitted ?? ""));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

// ---------- sign-in throttling ----------

/**
 * Counts failed sign-ins in memory. After `maxFailures` within `windowMinutes` for the same
 * username or the same address, further attempts are refused until the window has passed.
 */
export function createLoginThrottle({ maxFailures = 5, windowMinutes = 15 } = {}) {
  const failures = new Map(); // key -> array of timestamps (ms)
  const windowMs = windowMinutes * 60_000;
  const keys = (ip, username) => [`ip:${ip}`, `user:${String(username ?? "").trim().toLowerCase()}`];
  const recent = (key, at) => (failures.get(key) ?? []).filter(t => at - t < windowMs);
  return {
    /** Minutes to wait before trying again, or 0 if allowed. */
    blockedFor(ip, username, at = Date.now()) {
      let wait = 0;
      for (const key of keys(ip, username)) {
        const list = recent(key, at);
        // The address limit is looser: several people may sign in from one office address.
        const limit = key.startsWith("ip:") ? maxFailures * 4 : maxFailures;
        if (list.length >= limit) wait = Math.max(wait, Math.ceil((list[0] + windowMs - at) / 60_000));
      }
      return wait;
    },
    fail(ip, username, at = Date.now()) {
      for (const key of keys(ip, username)) failures.set(key, [...recent(key, at), at]);
    },
    succeed(ip, username) {
      failures.delete(keys(ip, username)[1]);
    },
  };
}

// ---------- change log ----------

export async function logAction(db, user, action, details = null) {
  await db.run("INSERT INTO admin_log (user_id, username, action, details) VALUES ($1, $2, $3, $4)",
    [user?.user_id ?? user?.id ?? null, user?.username ?? null, action, details]);
}

export function recentLog(db, limit = 100) {
  return db.all("SELECT * FROM admin_log ORDER BY id DESC LIMIT $1", [limit]);
}
