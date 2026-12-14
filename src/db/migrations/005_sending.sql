-- Sending (Dec 10): what the email sender (and later the SMS sender) needs on each notification.
-- Added columns only, no table rebuild.

-- Set while a sender is working on the row, so two senders running at the same time can't both
-- send it. A claim older than the sender's lease (10 minutes) counts as abandoned (crash).
ALTER TABLE notifications ADD COLUMN claimed_at TEXT;

-- The address(es) the message actually went to. Can differ from `recipient` (the address known
-- when it was queued): the sender uses the current address, and a test redirect is recorded here.
ALTER TABLE notifications ADD COLUMN sent_to TEXT;

-- Time of the last send attempt (successful or not).
ALTER TABLE notifications ADD COLUMN last_attempt_at TEXT;

CREATE INDEX notifications_queue ON notifications (channel, status, id);
