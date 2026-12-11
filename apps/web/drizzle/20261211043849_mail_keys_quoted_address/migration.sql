-- The order-key reader now looks past quote markers (`> >`, `|`) when it
-- recognizes a street or unit number, so a forwarded address such as
-- `1700 Sample Street > > #201` no longer yields `201`. Mark stale the stored
-- keys that hold a plain number while the original is retained; the
-- maintenance "mail-keys" step recomputes them.
UPDATE "Email" AS e
SET "mailKeysChecksum" = NULL
FROM "OrderMail" AS om
WHERE om."id" = e."orderMailId"
  AND om."ledgerPartyId" = e."ledgerPartyId"
  AND om."contentObjectKey" IS NOT NULL
  AND om."rawChecksum" = e."checksum"
  AND e."mailKeysChecksum" = e."checksum"
  AND e."deletedAt" IS NULL
  AND jsonb_typeof(e."orderKeys") = 'array'
  AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(e."orderKeys") AS k(key)
    WHERE k.key ~ '^[0-9]{1,6}$'
  );
