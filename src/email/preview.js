// Write every shipment email, filled with made-up sample data, to a folder to look at in a browser.
//   npm run email:preview                       → data/email-previews/index.html
//   npm run email:preview -- --out <folder>
// Uses EMAIL_LOGO_URL and EMAIL_ACCOUNT_TEAM_ADDRESS from .env if set. No database, no sending.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { config } from "../config.js";
import { escapeHtml as h } from "./format.js";
import { renderEmail, TEMPLATE_EVENTS } from "./templates.js";

const { values } = parseArgs({ options: { out: { type: "string" } } });
const outDir = resolve(values.out ?? "data/email-previews");

// Made-up data only (no real shipments or people).
const SAMPLE = {
  orderNumber: "123456",
  trackingNumbers: ["123456789012"],
  shipTo: { name: "Maple Grove Apartments", city: "Atlanta", state: "GA" },
  estimatedDelivery: "2026-12-14T00:00:00-05:00",
  deliveredAt: "2026-12-14T14:14:00-05:00",
  statusDescription: "Customer not available or business closed",
  progress: 2,
};

const previews = [
  ...TEMPLATE_EVENTS.map(event => ({ file: event, event, note: "to the shipment's recipient", data: SAMPLE })),
  { file: "delivered-static-contact", event: "delivered", note: "copy to a static contact (e.g. Bilt)",
    data: { ...SAMPLE, audience: "contact" } },
  { file: "in_transit-two-numbers-no-order", event: "in_transit", note: "two tracking numbers, no order number, no estimate",
    data: { ...SAMPLE, orderNumber: null, estimatedDelivery: null, trackingNumbers: ["123456789012", "123456789013"] } },
];

mkdirSync(outDir, { recursive: true });
const options = { logoUrl: config.email.logoUrl, accountTeamEmail: config.email.accountTeamEmail };
const rows = previews.map(p => {
  const email = renderEmail(p.event, p.data, options);
  writeFileSync(join(outDir, `${p.file}.html`), email.html);
  writeFileSync(join(outDir, `${p.file}.txt`), `Subject: ${email.subject}\n\n${email.text}`);
  return `<tr><td><a href="${h(p.file)}.html">${h(p.event)}</a></td><td>${h(p.note)}</td>`
    + `<td>${h(email.subject)}</td><td><a href="${h(p.file)}.txt">text</a></td></tr>`;
});
writeFileSync(join(outDir, "index.html"), `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>Shipment email previews</title>
<style>body{font-family:Arial,sans-serif;margin:32px;color:#1a1a1a}td,th{padding:6px 12px;text-align:left;border-bottom:1px solid #ddd}</style>
</head><body><h1>Shipment email previews</h1><p>Sample data only. Generated ${h(new Date().toISOString())}.</p>
<table><tr><th>Event</th><th>Variant</th><th>Subject</th><th></th></tr>${rows.join("\n")}</table></body></html>
`);
console.log(`Wrote ${previews.length} previews: ${join(outDir, "index.html")}`);
