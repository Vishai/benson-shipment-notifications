// FedEx status code → notification event. Edit this table to change what triggers what.
//
// Every event the job post lists can be produced, but only DEFAULT_EVENTS are sent unless an
// account (or NOTIFY_*_EVENTS) turns more on. The final list still needs Benson's approval
// (the "notification matrix"). Label created / picked up are off by default because Benson's
// existing "Order Shipped" email already covers that moment.

export const EVENTS = [
  "label_created", "picked_up", "in_transit", "held_at_location",
  "out_for_delivery", "delivered", "exception",
];

export const DEFAULT_EVENTS = ["in_transit", "out_for_delivery", "delivered", "exception"];

// Delivery progress order. A shipment never gets an earlier step after a later one
// (e.g. no "in transit" after "out for delivery"). "held_at_location" and "exception" are
// outside this order: each is sent once, whenever it happens, and doesn't block later steps.
export const PROGRESS = ["label_created", "picked_up", "in_transit", "out_for_delivery", "delivered"];

// Plain-language names, for templates and the admin screen.
export const EVENT_LABELS = {
  label_created: "Label created",
  picked_up: "Picked up",
  in_transit: "In transit",
  held_at_location: "Held at a FedEx location for pickup",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  exception: "Delivery exception or delay",
};

const STATUS_EVENTS = {
  OC: "label_created", // Order created / label created

  PU: "picked_up",     // Picked up
  PX: "picked_up",     // Picked up (see details)

  // Moving through the FedEx network
  IT: "in_transit",  // In transit
  IX: "in_transit",  // In transit (see details)
  AR: "in_transit",  // Arrived at FedEx location
  DP: "in_transit",  // Departed FedEx location
  AF: "in_transit",  // At local FedEx facility
  OF: "in_transit",  // At FedEx origin facility
  FD: "in_transit",  // At FedEx destination facility
  SF: "in_transit",  // At sort facility
  LO: "in_transit",  // Left FedEx origin location
  AA: "in_transit",  // At airport
  EA: "in_transit",  // Enroute to airport
  EO: "in_transit",  // Enroute to origin airport
  PF: "in_transit",  // Plane in flight
  PL: "in_transit",  // Plane landed
  TR: "in_transit",  // Transfer
  CC: "in_transit",  // Cleared customs
  CP: "in_transit",  // Clearance in progress
  AX: "in_transit",  // At USPS facility (FedEx Ground Economy)
  ED: "in_transit",  // Enroute to delivery

  HL: "held_at_location", // Held at a FedEx location for pickup

  OD: "out_for_delivery", // On FedEx vehicle for delivery
  AD: "out_for_delivery", // At delivery location

  DL: "delivered",

  // Problems and delays
  DE: "exception",   // Delivery exception
  SE: "exception",   // Shipment exception
  DY: "exception",   // Delay
  DD: "exception",   // Delivery delay
  CD: "exception",   // Clearance delay
  RS: "exception",   // Returning to shipper

  // No notification: pickup stages (AP, EP, DS, DR, PD), location or delivery-option changes
  // (CH, RR, RM, RC), return-label notices (RP, LP, RG, RD), split status (SP), anything unknown,
  // and CA (shipment cancelled): a voided label shows as cancelled at FedEx, sometimes before
  // the corrected Pace export arrives, and must not reach the customer as a delivery problem.
};

/** The event for a FedEx status code, or null if that status sends nothing. */
export function eventForStatus(code) {
  return STATUS_EVENTS[String(code ?? "").toUpperCase()] ?? null;
}

/**
 * Parse a list of events (comma-separated text or an array).
 * Unknown names are dropped, or with { strict: true } rejected, so a typo in a setting
 * can't silently switch notifications off.
 */
export function parseEventList(value, { strict = false } = {}) {
  const names = (Array.isArray(value) ? value : String(value ?? "").split(","))
    .map(s => String(s).trim()).filter(Boolean);
  const unknown = names.filter(e => !EVENTS.includes(e));
  if (strict && unknown.length) {
    throw new Error(`Unknown notification event(s): ${unknown.join(", ")}. Known: ${EVENTS.join(", ")}`);
  }
  return [...new Set(names.filter(e => EVENTS.includes(e)))];
}
