-- Reply address per account (Dec 16, 2026).
--
-- Emails come from no-reply@yourbenson.com. When a customer replies, the reply goes to the
-- account's reply address; when the account has none, to EMAIL_REPLY_TO; when that isn't set
-- either, to the from address. Benson's Bilt Team mailbox takes the replies to Bilt shipment
-- emails (Win); replies from other customers must not go there (Courtney).
ALTER TABLE accounts ADD COLUMN reply_to text;

UPDATE accounts SET reply_to = 'biltteam@yourbenson.com' WHERE lower(name) = 'bilt' AND reply_to IS NULL;
