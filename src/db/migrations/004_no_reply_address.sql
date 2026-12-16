-- Every reply bounces, Bilt included (Dec 16, 2026).
--
-- Courtney decided that replies to shipment emails must not reach anyone: no email carries a
-- reply address, so replies go to no-reply@yourbenson.com, where Benson's Microsoft 365 rule
-- rejects them and the customer gets a bounce. This undoes the Bilt reply address set by 003.
-- Only that seeded value is cleared: an address typed in the admin console since then stays.
-- The reply_to column stays, empty, in case an account needs one later.
UPDATE accounts SET reply_to = NULL WHERE lower(name) = 'bilt' AND reply_to = 'biltteam@yourbenson.com';
