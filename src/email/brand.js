// Benson's brand details used in the shipment emails. Edit here.
//
// Sources: the Benson Brand Guide (Jan 2026): Benson Green #75BD43, Press Gray #525252,
// Canvas Gray #D5D7D4, Helvetica Now; and the footer of Benson's existing order emails
// ("Benson's Order Notification System"): website, phone and hours, Alpharetta address.
// The red for problems matches the warning icons in those emails.

export const BRAND = {
  companyName: "Benson Integrated Marketing Solutions",
  shortName: "Benson",
  colors: {
    green: "#75BD43",
    link: "#3F91C4", // Innovation Blue; Benson's emails use blue text links (green text is hard to read on white)
    alert: "#D7282F",
    text: "#1A1A1A",
    muted: "#525252",
    pending: "#1A1A1A",
    rule: "#1A1A1A",
    page: "#F2F3F1",
    border: "#D5D7D4",
  },
  // Helvetica Now isn't installed on most readers' devices; Helvetica/Arial are the close fallbacks.
  font: "'Helvetica Now Text', 'Helvetica Now', Helvetica, Arial, sans-serif",
  website: { label: "YourBenson.com", url: "https://yourbenson.com", note: "Open 24/7" },
  phone: { label: "(800) 737-4434", tel: "+18007374434", note: "Mon - Fri: 8am - 6pm EST" },
  address: "6195 Shiloh Rd, Alpharetta GA 30005",
};
