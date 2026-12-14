// Shipment emails in the style of Benson's existing order emails ("Benson's Order Notification
// System"): logo, green header with a short uppercase headline, a progress tracker, the order
// number in a green pill, the details, then Benson's standard footer.
//
// Their tracker ends at "Shipped" (Ordered, Creating, Shipped). These emails continue the
// story after that: Shipped, In transit, Out for delivery, Delivered.
//
// Everything is plain HTML and inline styles (no images, no web fonts), so the email looks the
// same with images blocked. The logo is an image only if EMAIL_LOGO_URL is set (Benson's
// approved logo file); otherwise a text stand-in is drawn.
import { BRAND } from "./brand.js";
import { escapeHtml as h, fedexTrackingUrl, formatDate, formatDateTime } from "./format.js";

export const STEPS = ["Shipped", "In transit", "Out for delivery", "Delivered"];

/** Where each delivery step sits on the tracker (index into STEPS). */
export const STEP_OF_EVENT = { label_created: 0, picked_up: 0, in_transit: 1, out_for_delivery: 2, delivered: 3 };

// Wording per event. `order` is "your order" for the shipment's recipient and "this order" for a
// static contact (who gets a copy of every shipment of their account).
const COPY = {
  label_created: {
    phrase: "is ready to ship",
    headline: "READY TO SHIP!",
    subtitle: d => `${cap(d.order)} has its shipping label.`,
    message: d => `${cap(d.order)} is packed and labeled for FedEx. We'll let you know as soon as it's on its way.`,
  },
  picked_up: {
    phrase: "has been picked up by FedEx",
    headline: "ON THE MOVE!",
    subtitle: d => `FedEx has picked up ${d.order}.`,
    message: d => `${cap(d.order)} is in FedEx's hands and starting its trip.`,
  },
  in_transit: {
    phrase: "is on its way",
    headline: "ON ITS WAY!",
    subtitle: d => `${cap(d.order)} is in transit with FedEx.`,
    message: d => `Good things are coming your way! ${cap(d.order)} is moving through the FedEx network.`
      + (d.estimatedDelivery ? ` It's expected to arrive ${d.estimatedDelivery}.` : ""),
  },
  held_at_location: {
    phrase: "is ready for pickup at FedEx",
    headline: "READY FOR PICKUP!",
    subtitle: d => `${cap(d.order)} is waiting at a FedEx location.`,
    message: d => `FedEx is holding ${d.order} for pickup. The tracking link has the location's address and hours. Please bring a photo ID when you pick it up.`,
  },
  out_for_delivery: {
    phrase: "is out for delivery",
    headline: "ALMOST THERE!",
    subtitle: d => `${cap(d.order)} is out for delivery today.`,
    message: d => `${cap(d.order)} is on the FedEx truck and expected to arrive today.`,
  },
  delivered: {
    phrase: "has been delivered",
    headline: "IT'S HERE!",
    subtitle: d => `${cap(d.order)} has been delivered.`,
    message: d => `FedEx delivered ${d.order}${d.deliveredAt ? ` on ${d.deliveredAt}` : ""}. We hope you love it! `
      + "If anything isn't right, your Benson Account Team is here to help.",
  },
  exception: {
    phrase: "has a delivery update",
    headline: "HEADS UP!",
    subtitle: () => "There's an update on your delivery.",
    message: d => `FedEx reported a delay or delivery issue with ${d.order}. FedEx is working to get it back on track, `
      + "and the tracking link has the latest. If you need a hand, your Benson Account Team is here to help.",
  },
};

export const TEMPLATE_EVENTS = Object.keys(COPY);

/**
 * The tracker's steps for an event.
 * @param {number} reached for "exception": the furthest step FedEx had reported before the problem
 *   (index into STEPS); the next step is shown in red.
 * @returns {Array<{ label: string, state: 'done'|'alert'|'pending' }>}
 */
export function trackerSteps(event, reached = 0) {
  const labels = [...STEPS];
  const states = STEPS.map(() => "pending");
  const fill = last => { for (let i = 0; i <= last; i++) states[i] = "done"; };
  if (event in STEP_OF_EVENT) {
    fill(STEP_OF_EVENT[event]);
  } else if (event === "held_at_location") {
    fill(2);
    labels[2] = "Ready for pickup";
  } else if (event === "exception") {
    const r = Math.min(Math.max(Number.isInteger(reached) ? reached : 0, 0), STEPS.length - 2);
    fill(r);
    states[r + 1] = "alert";
  }
  return labels.map((label, i) => ({ label, state: states[i] }));
}

/**
 * Build one shipment email.
 * @param {string} event one of TEMPLATE_EVENTS
 * @param {{ audience?: 'recipient'|'contact', orderNumber?: string, trackingNumbers?: string[],
 *           shipTo?: { name?: string, city?: string, state?: string },
 *           estimatedDelivery?: string, deliveredAt?: string, statusDescription?: string,
 *           progress?: number }} data  times as FedEx sends them (ISO 8601)
 * @param {{ brand?: object, logoUrl?: string, accountTeamEmail?: string }} [options]
 * @returns {{ subject: string, preheader: string, html: string, text: string }}
 */
export function renderEmail(event, data = {}, options = {}) {
  const copy = COPY[event];
  if (!copy) throw new Error(`No email template for event "${event}"`);
  const brand = options.brand ?? BRAND;
  const d = normalize(data);

  const ref = d.orderNumber ? ` #${d.orderNumber}` : "";
  const subject = d.isContact
    ? `${brand.shortName} shipment${ref}${d.shipTo.name ? ` to ${d.shipTo.name}` : ""} ${copy.phrase}`
    : `Your ${brand.shortName} order${ref} ${copy.phrase}`;
  const content = {
    headline: copy.headline,
    subtitle: copy.subtitle(d),
    message: copy.message(d),
    steps: trackerSteps(event, d.progress),
    details: detailRows(event, d),
    // One number: a "Track Your Package" button. Several: each number in the details is a link.
    trackingUrl: d.trackingNumbers.length === 1 ? fedexTrackingUrl(d.trackingNumbers[0]) : null,
    buttonLabel: event === "delivered" ? "View Delivery Details" : "Track Your Package",
    why: d.isContact
      ? "You're receiving shipment updates as a contact on this account, so you'll hear about each shipment until it's delivered."
      : "We believe a great relationship is all about communication, so we'll keep you updated on your shipment until it reaches you.",
  };
  const preheader = [content.subtitle, d.estimatedDelivery && event === "in_transit"
    ? `Expected ${d.estimatedDelivery}.` : null].filter(Boolean).join(" ");

  return {
    subject,
    preheader,
    html: htmlEmail(content, d, { brand, preheader, logoUrl: options.logoUrl, accountTeamEmail: options.accountTeamEmail, subject }),
    text: textEmail(content, d, { brand, accountTeamEmail: options.accountTeamEmail }),
  };
}

// ---------- data ----------

const clean = v => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

function normalize(data) {
  const isContact = data.audience === "contact";
  return {
    isContact,
    order: isContact ? "this order" : "your order",
    orderNumber: clean(data.orderNumber),
    trackingNumbers: [...new Set((data.trackingNumbers ?? []).map(clean).filter(Boolean))],
    shipTo: { name: clean(data.shipTo?.name), city: clean(data.shipTo?.city), state: clean(data.shipTo?.state) },
    estimatedDelivery: formatDate(data.estimatedDelivery),
    deliveredAt: formatDateTime(data.deliveredAt),
    statusDescription: clean(data.statusDescription),
    progress: Number.isInteger(data.progress) ? data.progress : 0,
  };
}

/** Label/value rows under the message. Values are plain text; `links` are tracking numbers. */
function detailRows(event, d) {
  const rows = [];
  if (d.trackingNumbers.length) {
    rows.push({ label: d.trackingNumbers.length > 1 ? "Tracking numbers" : "Tracking number", links: d.trackingNumbers });
  }
  if (event === "delivered" && d.deliveredAt) rows.push({ label: "Delivered", value: d.deliveredAt });
  if (["label_created", "picked_up", "in_transit", "exception"].includes(event) && d.estimatedDelivery) {
    rows.push({ label: "Estimated delivery", value: d.estimatedDelivery });
  }
  if (event === "exception" && d.statusDescription) rows.push({ label: "FedEx update", value: d.statusDescription });
  const place = [d.shipTo.city, d.shipTo.state].filter(Boolean).join(", ");
  const shipTo = [d.shipTo.name, place].filter(Boolean).join(", ");
  if (shipTo) rows.push({ label: "Shipping to", value: shipTo });
  return rows;
}

// ---------- HTML ----------

function htmlEmail(c, d, { brand, preheader, logoUrl, accountTeamEmail, subject }) {
  const col = brand.colors;
  const font = brand.font;
  const pill = d.orderNumber ? orderPill(d.orderNumber, brand) : "";
  const button = c.trackingUrl ? trackButton(c.trackingUrl, c.buttonLabel, brand) : "";
  const details = c.details.length ? detailTable(c.details, brand) : "";

  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${h(subject)}</title>
<style>
  body { margin: 0; padding: 0; }
  a { color: ${col.link}; }
  @media (max-width: 480px) {
    .px { padding-left: 20px !important; padding-right: 20px !important; }
    .headline { font-size: 26px !important; }
    .step-label { font-size: 11px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:${col.page};">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${col.page};">${h(preheader)}&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${col.page};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid ${col.border};">
  <tr><td align="center" style="padding:28px 24px 24px;">${logo(logoUrl, brand)}</td></tr>
  <tr><td align="center" class="px" bgcolor="${col.green}" style="background-color:${col.green};padding:34px 40px 30px;font-family:${font};">
    <div class="headline" style="font-size:32px;line-height:1.15;font-weight:800;letter-spacing:1.5px;color:#ffffff;">${h(c.headline)}</div>
    <div style="padding-top:10px;font-size:16px;line-height:1.4;font-weight:bold;color:#ffffff;">${h(c.subtitle)}</div>
  </td></tr>
  <tr><td class="px" style="padding:30px 30px 6px;">${tracker(c.steps, brand)}</td></tr>
  ${pill ? `<tr><td align="center" style="padding:18px 30px 0;">${pill}</td></tr>` : ""}
  <tr><td align="center" class="px" style="padding:22px 50px 6px;font-family:${font};font-size:16px;line-height:1.6;font-weight:bold;color:${col.text};">${h(c.message)}</td></tr>
  ${button ? `<tr><td align="center" style="padding:20px 30px 4px;">${button}</td></tr>` : ""}
  ${details ? `<tr><td class="px" style="padding:24px 50px 0;">${rule(brand)}</td></tr>
  <tr><td align="center" class="px" style="padding:20px 40px 0;">${details}</td></tr>` : ""}
  <tr><td class="px" style="padding:26px 50px 0;">${rule(brand)}</td></tr>
  <tr><td class="px" style="padding:22px 30px 0;">${footerContacts(brand, accountTeamEmail)}</td></tr>
  <tr><td align="center" class="px" style="padding:22px 50px 0;font-family:${font};font-size:11px;line-height:1.6;color:${col.text};">
    <strong>Why am I getting this email?</strong> ${h(c.why)}
  </td></tr>
  <tr><td align="center" class="px" style="padding:16px 50px 30px;font-family:${font};font-size:11px;line-height:1.6;color:${col.text};">
    ${h(brand.companyName)}<br>${h(brand.address)}
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
}

function logo(logoUrl, brand) {
  if (logoUrl) {
    return `<img src="${h(logoUrl)}" width="56" height="56" alt="${h(brand.shortName)}" style="display:block;width:56px;height:56px;border:0;outline:none;text-decoration:none;">`;
  }
  // Text stand-in for the outline box logo, until Benson's logo file is hosted (EMAIL_LOGO_URL).
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    <td style="border:1.5px solid #000000;padding:7px 8px 6px 7px;font-family:${brand.font};font-size:14px;line-height:14px;font-weight:300;letter-spacing:1px;color:#000000;text-align:left;">BEN<br>SO<br>N</td>
  </tr></table>`;
}

/** The progress tracker: circles joined by lines, labels underneath (like Benson's emails). */
function tracker(steps, brand) {
  const col = brand.colors;
  const color = s => (s === "done" ? col.green : s === "alert" ? col.alert : col.pending);
  // The line between two steps is green once the later step is reached (done or a problem).
  const segment = i => (steps[i].state === "done" && steps[i + 1].state !== "pending" ? col.green : col.pending);
  const line = c => (c
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td height="17" style="height:17px;border-bottom:2px solid ${c};font-size:1px;line-height:1px;">&nbsp;</td></tr>
        <tr><td height="17" style="height:17px;font-size:1px;line-height:1px;">&nbsp;</td></tr></table>`
    : "&nbsp;");
  const mark = s => (s === "done" ? "&#10003;" : s === "alert" ? "!" : "&nbsp;");

  const cells = steps.map((s, i) => {
    const left = i > 0 ? line(segment(i - 1)) : "&nbsp;";
    const right = i < steps.length - 1 ? line(segment(i)) : "&nbsp;";
    return `<td width="25%" valign="top" align="center" style="width:25%;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td valign="middle" style="font-size:1px;line-height:1px;">${left}</td>
        <td width="32" height="32" align="center" valign="middle" style="width:32px;height:32px;border:2px solid ${color(s.state)};border-radius:50%;font-family:${brand.font};font-size:17px;line-height:32px;font-weight:bold;color:${color(s.state)};">${mark(s.state)}</td>
        <td valign="middle" style="font-size:1px;line-height:1px;">${right}</td>
      </tr></table>
      <div class="step-label" style="padding-top:8px;font-family:${brand.font};font-size:13px;line-height:1.3;font-weight:${s.state === "pending" ? "bold" : "normal"};color:${color(s.state)};">${h(s.label)}</div>
    </td>`;
  }).join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${cells}</tr></table>`;
}

function orderPill(orderNumber, brand) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    <td align="center" bgcolor="${brand.colors.green}" style="background-color:${brand.colors.green};border-radius:20px;padding:9px 30px;font-family:${brand.font};font-size:14px;line-height:1.2;font-weight:bold;color:#ffffff;">Order #: ${h(orderNumber)}</td>
  </tr></table>`;
}

function trackButton(url, label, brand) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    <td align="center" bgcolor="${brand.colors.green}" style="background-color:${brand.colors.green};border-radius:24px;">
      <a href="${h(url)}" target="_blank" style="display:inline-block;padding:13px 32px;font-family:${brand.font};font-size:15px;line-height:1.2;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:24px;">${h(label)}</a>
    </td>
  </tr></table>`;
}

function detailTable(rows, brand) {
  const col = brand.colors;
  const value = r => (r.links
    ? r.links.map(tn => `<a href="${h(fedexTrackingUrl(tn))}" target="_blank" style="color:${col.link};font-weight:bold;text-decoration:underline;">${h(tn)}</a>`).join("<br>")
    : h(r.value));
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="font-family:${brand.font};font-size:14px;line-height:1.5;color:${col.text};">
    ${rows.map(r => `<tr>
      <td valign="top" align="right" style="padding:4px 12px 4px 0;color:${col.muted};white-space:nowrap;">${h(r.label)}</td>
      <td valign="top" align="left" style="padding:4px 0;font-weight:bold;">${value(r)}</td>
    </tr>`).join("")}
  </table>`;
}

function rule(brand) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    <td style="border-top:1px solid ${brand.colors.rule};font-size:1px;line-height:1px;">&nbsp;</td></tr></table>`;
}

function footerContacts(brand, accountTeamEmail) {
  const col = brand.colors;
  const cols = [
    { href: brand.website.url, label: brand.website.label, note: brand.website.note },
    { href: `tel:${brand.phone.tel}`, label: brand.phone.label, note: brand.phone.note },
  ];
  if (accountTeamEmail) cols.push({ href: `mailto:${accountTeamEmail}`, label: "Email your Benson", note: "Account Team" });
  const width = `${Math.floor(100 / cols.length)}%`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    ${cols.map(c => `<td width="${width}" align="center" valign="top" style="width:${width};font-family:${brand.font};font-size:12px;line-height:1.5;color:${col.text};">
      <a href="${h(c.href)}" style="color:${col.text};font-weight:bold;text-decoration:none;">${h(c.label)}</a><br>${h(c.note)}
    </td>`).join("")}
  </tr></table>`;
}

// ---------- plain text ----------

function textEmail(c, d, { brand, accountTeamEmail }) {
  const lines = [c.headline, c.subtitle, "", c.message, ""];
  const progress = c.steps.map(s => (s.state === "done" ? `[x] ${s.label}` : s.state === "alert" ? `[!] ${s.label}` : `[ ] ${s.label}`));
  lines.push(progress.join("  "), "");
  if (d.orderNumber) lines.push(`Order #: ${d.orderNumber}`);
  for (const r of c.details) lines.push(`${r.label}: ${r.links ? r.links.join(", ") : r.value}`);
  if (d.trackingNumbers.length) {
    lines.push("", d.trackingNumbers.length > 1 ? "Track your packages:" : "Track your package:",
      ...d.trackingNumbers.map(fedexTrackingUrl));
  }
  lines.push("", "Questions? Contact your Benson Account Team:",
    `${brand.website.label} (${brand.website.note})`,
    `${brand.phone.label} (${brand.phone.note})`);
  if (accountTeamEmail) lines.push(accountTeamEmail);
  lines.push("", `Why am I getting this email? ${c.why}`, "", brand.companyName, brand.address);
  return lines.join("\n") + "\n";
}
