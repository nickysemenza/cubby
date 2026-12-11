-- The order-key reader no longer takes street and unit numbers, CSS colors or
-- dates for order numbers. Mark stale the stored keys that hold such a shape
-- while the original is retained; the maintenance "mail-keys" step recomputes
-- them, and readers treat them as unread until then. Disposed originals keep
-- their last keys.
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
       OR k.key ~* '^[0-9a-f]{3,8}$'
       OR k.key ~ '^[0-9]{1,4}[/-][0-9]{1,2}([/-][0-9]{1,4})?$'
  );
