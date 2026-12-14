-- Mobile number for SMS. Pace fills a mobile phone field on Bilt shipments
-- (exact XML field name to be confirmed from the Bilt sample).
ALTER TABLE shipments ADD COLUMN mobile_phone TEXT;
