-- Widen WhatsApp contact identity columns so @lid / username JIDs fit.
-- Digits-only normalize previously collapsed non-phone contacts to "" and broke replies.

ALTER TABLE wa_conversations
  ALTER COLUMN contact_phone TYPE VARCHAR(128);

ALTER TABLE wa_inbound_events
  ALTER COLUMN from_phone TYPE VARCHAR(128);

ALTER TABLE wa_outbound_jobs
  ALTER COLUMN to_phone TYPE VARCHAR(128);

ALTER TABLE wa_support_audit
  ALTER COLUMN contact_phone TYPE VARCHAR(128);

-- Down Migration
-- ALTER TABLE wa_conversations ALTER COLUMN contact_phone TYPE VARCHAR(32);
-- ALTER TABLE wa_inbound_events ALTER COLUMN from_phone TYPE VARCHAR(32);
-- ALTER TABLE wa_outbound_jobs ALTER COLUMN to_phone TYPE VARCHAR(32);
-- ALTER TABLE wa_support_audit ALTER COLUMN contact_phone TYPE VARCHAR(32);
