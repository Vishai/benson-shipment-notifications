// FedEx Track API (Basic Integrated Visibility) client.
//   POST /oauth/token                   client-credentials token, valid about 1 hour
//   POST /track/v1/trackingnumbers      up to 30 tracking numbers per request

export const MAX_PER_REQUEST = 30;
const TOKEN_MARGIN_MS = 60_000; // renew a minute before the token expires

/**
 * @param {{ baseUrl: string, apiKey: string, secretKey: string,
 *           fetch?: typeof fetch, sleep?: (ms: number) => Promise<void>, maxRetries?: number }} options
 */
export function createFedexClient({
  baseUrl, apiKey, secretKey,
  fetch: fetchFn = globalThis.fetch,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  maxRetries = 3,
}) {
  if (!baseUrl || !apiKey || !secretKey) throw new Error("FedEx baseUrl, apiKey and secretKey are required");
  baseUrl = String(baseUrl).replace(/\/+$/, ""); // "https://apis.fedex.com/" → no "//oauth/token"
  let token = null; // { value, expiresAt }

  async function getToken() {
    if (token && Date.now() < token.expiresAt - TOKEN_MARGIN_MS) return token.value;
    const res = await withRetry(() => fetchFn(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: apiKey, client_secret: secretKey }),
    }));
    const body = await readJson(res);
    if (!res.ok) throw new FedexError(`FedEx login failed (HTTP ${res.status}): ${errorText(body)}`, res.status);
    token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return token.value;
  }

  // Retry on rate limits (429) and FedEx-side errors (5xx), with growing waits.
  async function withRetry(call) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await call();
      } catch (err) { // network failure
        if (attempt >= maxRetries) throw new FedexError(`Cannot reach FedEx: ${err.message}`);
        await sleep(backoff(attempt));
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        const retryAfter = Number(res.headers?.get?.("retry-after"));
        await sleep(retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
        continue;
      }
      return res;
    }
  }

  async function postTrack(numbers, accessToken) {
    return withRetry(() => fetchFn(`${baseUrl}/track/v1/trackingnumbers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-locale": "en_US",
      },
      body: JSON.stringify({
        includeDetailedScans: true,
        trackingInfo: numbers.map(n => ({ trackingNumberInfo: { trackingNumber: n } })),
      }),
    }));
  }

  /**
   * Track up to 30 numbers in one request.
   * @returns {Promise<Array<{ trackingNumber: string, status?: object, error?: string }>>}
   *   one entry per requested number, in the same order
   */
  async function track(numbers) {
    if (numbers.length === 0) return [];
    if (numbers.length > MAX_PER_REQUEST) throw new Error(`At most ${MAX_PER_REQUEST} tracking numbers per request`);

    let res = await postTrack(numbers, await getToken());
    if (res.status === 401) { // token revoked or expired early: log in again once
      token = null;
      res = await postTrack(numbers, await getToken());
    }
    const body = await readJson(res);
    if (!res.ok) throw new FedexError(`FedEx tracking failed (HTTP ${res.status}): ${errorText(body)}`, res.status);

    // Match results to the numbers asked for, tolerating FedEx echoing a number with
    // leading zeros dropped or spaces added.
    const key = n => String(n ?? "").replace(/\s+/g, "").replace(/^0+(?=.)/, "");
    const byNumber = new Map();
    for (const c of body?.output?.completeTrackResults ?? []) {
      byNumber.set(key(c.trackingNumber), latestResult(c.trackResults));
    }
    return numbers.map(n => {
      const r = byNumber.get(key(n));
      if (!r) return { trackingNumber: n, error: "No result from FedEx" };
      if (r.error) return { trackingNumber: n, error: `${r.error.code}: ${r.error.message}`, errorCode: r.error.code };
      return { trackingNumber: n, status: normalizeTrackResult(r) };
    });
  }

  return { track, getToken };
}

/**
 * The parts of a FedEx track result the app uses.
 * @returns {{ code: string, description: string|null, at: string|null, location: string|null,
 *             estimatedDelivery: string|null, deliveredAt: string|null }}
 */
export function normalizeTrackResult(r) {
  const latest = r.latestStatusDetail ?? {};
  const scan = latestScan(r.scanEvents);
  const dates = Object.fromEntries((r.dateAndTimes ?? []).map(d => [d.type, d.dateTime]));
  const code = latest.code || latest.derivedCode || scan?.derivedStatusCode || "UNKNOWN";
  const loc = latest.scanLocation ?? scan?.scanLocation;
  const location = [loc?.city, loc?.stateOrProvinceCode].filter(Boolean).join(", ") || null;
  return {
    code,
    description: latest.description || latest.statusByLocale || null,
    at: scan?.date || null,
    location,
    estimatedDelivery: r.estimatedDeliveryTimeWindow?.window?.ends || dates.ESTIMATED_DELIVERY || null,
    deliveredAt: code === "DL" ? (dates.ACTUAL_DELIVERY || scan?.date || null) : null,
  };
}

const time = d => { const t = Date.parse(d); return Number.isFinite(t) ? t : -Infinity; };

/** The newest scan by its date (FedEx usually lists newest first; don't rely on it). */
function latestScan(events) {
  if (!Array.isArray(events)) return null;
  return events.reduce((best, e) => (time(e?.date) > time(best?.date) ? e : best), events[0]) ?? null;
}

/**
 * FedEx reuses tracking numbers and may return several results for one number (an old
 * shipment and the current one). Take the one with the most recent activity.
 */
function latestResult(results) {
  if (!Array.isArray(results) || results.length < 2) return results?.[0];
  const lastActivity = r => Math.max(-Infinity,
    ...(r.scanEvents ?? []).map(e => time(e?.date)),
    ...(r.dateAndTimes ?? []).map(d => time(d?.dateTime)));
  return results.reduce((best, r) => (lastActivity(r) > lastActivity(best) ? r : best));
}

export class FedexError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = "FedexError";
    this.status = status;
  }
}

const backoff = attempt => Math.min(30_000, 1000 * 2 ** attempt);

async function readJson(res) {
  try { return await res.json(); } catch { return null; }
}

function errorText(body) {
  const e = body?.errors?.[0];
  return e ? `${e.code}: ${e.message}` : "no details";
}
