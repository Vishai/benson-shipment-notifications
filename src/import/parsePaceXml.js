// Turns a Pace JobShipment export into flat shipment records.
//
// Export layout (from the sample):
//   import/JobShipments/JobShipment   one delivery; holds trackingNumber, recipient, shipVia, job
//     Cartons/Carton                  boxes (no tracking numbers of their own)
//   import/Jobs/Job                   customer (code), dsfOrderID; joined on job
//   import/ShipVias/ShipVia           carrier service, e.g. "FedEx Ground"; joined on id
import { XMLParser, XMLValidator } from "fast-xml-parser";

const ARRAY_TAGS = new Set(["JobShipment", "Job", "ShipVia", "Carton", "CartonContent"]);

const parser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false, // keep everything as text: tracking numbers and IDs must not become numbers
  trimValues: true,
  isArray: name => ARRAY_TAGS.has(name),
});

// Pace's shipment field for a mobile number has not been confirmed yet; take the first
// field whose name looks like one ("mobilePhone", "cellPhone", "cell"...) and whose value
// looks like a phone number. The name pattern must not match words like "cancelled".
const MOBILE_FIELD = /mobile|cell(phone|number|no)?$|^cell/i;
const looksLikePhone = v => (String(v ?? "").match(/\d/g) ?? []).length >= 10;

const text = v => (v == null || v === "" || typeof v === "object" ? null : String(v).trim() || null);
const flag = v => String(v).trim().toLowerCase() === "true";
const int = v => (text(v) == null ? null : Number.parseInt(v, 10));

/**
 * Should a shipment be tracked with FedEx? Yes if its carrier (ShipVia description) says FedEx.
 * If the carrier is unknown, yes, unless a tracking number is plainly UPS ("1Z…"): better to
 * ask FedEx about a number it doesn't know than to miss a real FedEx shipment.
 */
export function isFedex(shipViaDescription, trackingNumbers = []) {
  if (shipViaDescription) return /fed\s*ex/i.test(shipViaDescription);
  return !trackingNumbers.some(n => /^1Z/i.test(n));
}

/**
 * @param {string|Buffer} xml contents of one export file
 * @returns {{ shipments: object[] }}
 *   Each shipment has the column names of the shipments table, plus tracking_numbers (string[]),
 *   is_fedex (from this file alone), and job_found / ship_via_found: whether the shipment's Job
 *   and ShipVia records were in the file (if not, customer_code, dsf_order_id and
 *   ship_via_description are unknown rather than empty, and the importer keeps stored values).
 */
export function parsePaceXml(xml) {
  const source = String(xml);
  // The parser alone accepts a file cut off after any closing tag (half-copied, disk full),
  // which would import partial shipments and drop the Jobs and ShipVias that come last.
  const valid = XMLValidator.validate(source);
  if (valid !== true) throw new Error(`Incomplete or invalid XML file: ${describeXmlError(valid.err)}`);

  const doc = parser.parse(source);
  if (!doc || !("import" in doc)) throw new Error("Not a Pace export: no <import> element");
  const root = typeof doc.import === "object" ? doc.import : {}; // empty export: no shipments

  const jobs = new Map((root.Jobs?.Job ?? []).map(j => [text(j.job), j]));
  const shipVias = new Map((root.ShipVias?.ShipVia ?? []).map(v => [text(v.id), v]));

  const shipments = (root.JobShipments?.JobShipment ?? []).map(js => {
    const id = int(js.id);
    if (id == null) throw new Error("JobShipment without <id>");
    const job = jobs.get(text(js.job));
    const shipVia = shipVias.get(text(js.shipVia));
    const shipViaDescription = text(shipVia?.description);

    // One tracking number per shipment today; also pick up carton-level numbers if Pace ever sends them.
    const cartons = js.Cartons?.Carton ?? [];
    const trackingNumbers = trackingNumbersFrom([js.trackingNumber, ...cartons.map(c => c.trackingNumber)]);

    const mobileKey = Object.keys(js).find(k => MOBILE_FIELD.test(k) && typeof js[k] !== "object"
      && looksLikePhone(js[k]));

    return {
      pace_shipment_id: id,
      job: text(js.job),
      customer_code: text(job?.customer),
      dsf_order_id: text(job?.dsfOrderID),
      dsf_shipping_detail_id: text(js.dsfShippingDetailID),
      ship_via_id: int(js.shipVia),
      ship_via_description: shipViaDescription,
      recipient_name: text(js.name),
      contact_first_name: text(js.contactFirstName),
      contact_last_name: text(js.contactLastName),
      email: text(js.email),
      phone: text(js.phone),
      mobile_phone: mobileKey ? text(js[mobileKey]) : null,
      address1: text(js.address1),
      address2: text(js.address2),
      city: text(js.city),
      state: text(js.state),
      zip: text(js.zip),
      ship_date: text(js.date),
      promise_date: text(js.promiseDate),
      shipped: flag(js.shipped),
      deleted: flag(js.shipmentDeleted),
      pace_last_modified: text(js.lastModified),
      tracking_numbers: trackingNumbers,
      job_found: !!job,
      ship_via_found: !!shipVia,
      is_fedex: isFedex(shipViaDescription, trackingNumbers),
    };
  });

  return { shipments };
}

/**
 * Tracking numbers from tracking number fields. A field may hold several numbers (separated by
 * commas, semicolons or line breaks, or as repeated tags). Spaces inside one number are only
 * for readability ("7712 3456 7890") and are removed; several long space-separated parts
 * ("771234567890 771234567891") are several numbers.
 */
function trackingNumbersFrom(fields) {
  const numbers = fields.flat()
    .map(text).filter(Boolean)
    .flatMap(v => v.split(/[,;|\r\n]+/))
    .flatMap(part => {
      const words = part.trim().split(/\s+/).filter(Boolean);
      return words.length > 1 && words.every(w => w.length >= 10) ? words : [words.join("")];
    })
    .filter(Boolean);
  return [...new Set(numbers)];
}

/** fast-xml-parser's error, in words: "Invalid '[ "import", "Jobs" ]' found." means unclosed tags. */
function describeXmlError({ msg = "", line } = {}) {
  const unclosed = /^Invalid '\[(.*)\]' found/s.exec(msg);
  if (unclosed) {
    const tags = unclosed[1].split(",").map(t => t.replace(/["\s]/g, "")).filter(Boolean);
    return `it ends before ${tags.map(t => `<${t}>`).join(", ")} ${tags.length > 1 ? "are" : "is"} closed`
      + " (cut off or still being written?)";
  }
  return `${msg.replace(/\s+/g, " ")}${line ? ` (line ${line})` : ""}`;
}
