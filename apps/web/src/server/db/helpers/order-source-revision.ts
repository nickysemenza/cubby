import { importSourceKind } from "@cubby/schemas/purchase-import";
import { sql, type SQL } from "drizzle-orm";

export const MAIL_BATCH_PREFIX = "mail-batch:";

// A single extraction can name several orders. Equal Email checksums alone
// cannot distinguish those siblings from a later correction of an order ID.
export function hasNewerOrderSource(obs: SQL) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM "SourceOrderObservation" newer
    WHERE newer."sourceKind" = ${obs}."sourceKind"
      AND newer."sourceExternalKey" = ${obs}."sourceExternalKey"
      AND ${obs}."sourceExternalKey" <> ''
      AND (newer."createdAt", newer.id) > (${obs}."createdAt", ${obs}.id)
      AND (
        ${obs}."sourceKind" = ${importSourceKind.enum.mail_message}
        AND starts_with(${obs}."answerHash", ${MAIL_BATCH_PREFIX})
        AND newer."answerHash" = ${obs}."answerHash"
        AND newer."emailId" = ${obs}."emailId"
        AND newer."ledgerPartyId" = ${obs}."ledgerPartyId"
        AND newer."vendorId" = ${obs}."vendorId"
        AND newer.checksum = ${obs}.checksum
        AND newer."orderKey" <> ${obs}."orderKey"
      ) IS NOT TRUE
  )`;
}
