-- Which events each customer gets, per channel: comma-separated event names,
-- e.g. 'in_transit,out_for_delivery,delivered,exception'. NULL = use the app default
-- (NOTIFY_EMAIL_EVENTS / NOTIFY_SMS_EVENTS settings).
ALTER TABLE customer_rules ADD COLUMN email_events TEXT;
ALTER TABLE customer_rules ADD COLUMN sms_events TEXT;
