// First FedEx Track API test call.
// Usage: node --env-file=.env scripts/fedex-track-test.mjs [trackingNumber]

const { FEDEX_BASE_URL, FEDEX_API_KEY, FEDEX_SECRET_KEY } = process.env;
if (!FEDEX_BASE_URL || !FEDEX_API_KEY || !FEDEX_SECRET_KEY) {
  console.error("Missing FEDEX_BASE_URL, FEDEX_API_KEY or FEDEX_SECRET_KEY in .env");
  process.exit(1);
}

const trackingNumber = process.argv[2] || "123456789012"; // sandbox sample number

// 1. Get an OAuth access token (valid about 1 hour)
const tokenRes = await fetch(`${FEDEX_BASE_URL}/oauth/token`, {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "client_credentials",
    client_id: FEDEX_API_KEY,
    client_secret: FEDEX_SECRET_KEY,
  }),
});
const token = await tokenRes.json();
if (!tokenRes.ok) {
  console.error("Token request failed:", tokenRes.status, JSON.stringify(token, null, 2));
  process.exit(1);
}
console.log(`Token OK (expires in ${token.expires_in}s)`);

// 2. Track one number
const trackRes = await fetch(`${FEDEX_BASE_URL}/track/v1/trackingnumbers`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token.access_token}`,
    "X-locale": "en_US",
  },
  body: JSON.stringify({
    includeDetailedScans: true,
    trackingInfo: [{ trackingNumberInfo: { trackingNumber } }],
  }),
});
const track = await trackRes.json();
if (!trackRes.ok) {
  console.error("Track request failed:", trackRes.status, JSON.stringify(track, null, 2));
  process.exit(1);
}

// 3. Print a short summary, then the full response
const result = track.output?.completeTrackResults?.[0]?.trackResults?.[0];
const latest = result?.latestStatusDetail;
console.log("\nTracking number:", trackingNumber);
console.log("Status:", latest?.code, "-", latest?.description);
console.log("Estimated delivery:", result?.estimatedDeliveryTimeWindow?.window?.ends ?? "n/a");
if (result?.error) console.log("Error:", result.error.code, "-", result.error.message);
console.log("\nFull response:\n" + JSON.stringify(track, null, 2));
