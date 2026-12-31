-- A Vendor's senders are household-wide, so any member may answer who sent an
-- order email. New questions name no member; clear it from the open ones.
UPDATE "NeedsYouQuestion"
SET "memberPartyId" = NULL
WHERE kind = 'vendor_sender'
	AND status = 'open'
	AND "memberPartyId" IS NOT NULL;
