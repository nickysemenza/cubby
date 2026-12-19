import type { PurchaseRepairRunInput } from "@cubby/schemas/browser-repair";
import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import type { repairReceiptRequest } from "@cubby/schemas/purchase-agent-services";
import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import {
  purchaseEmailSourcesSql,
  historyHeldEmailSql,
} from "~/domains/email/server/repo/email-sql";
import { resolveOrderMailContent } from "~/domains/mail/server/repo/retained-mail";
import { mailReadContent } from "~/domains/purchase-import/server/repo/gmail/read-content";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import type { CaptureMember } from "./grants";
import { memberOwnsPurchase, purchaseWindow } from "./purchase-scope";

// The hint and the read require the same current link, including its evidence
// checksum. Automatic associations alone can supply a subject but no body.
export const repairReceiptSourcesSql = (
  requested: SQL,
  member: CaptureMember,
) => sql` SELECT source."purchaseId",source."emailId","Email".shortcode,"Email".checksum,m."contentObjectKey"
 FROM (${purchaseEmailSourcesSql(requested, { currentEvidenceOnly: true })}) source
 JOIN "Email" ON "Email".id=source."emailId"
 JOIN "OrderMail" m ON m.id="Email"."orderMailId" AND m."ledgerPartyId"="Email"."ledgerPartyId" AND m."rawChecksum"="Email".checksum
 JOIN "Purchase" p ON p.id=source."purchaseId"
 WHERE "Email"."ledgerPartyId"=${member.ledgerPartyId}
 AND "Email".classification=${mailboxClassification.enum.related} AND "Email".status IN (${emailStatus.enum.completed},${emailStatus.enum.unsettled})
 AND "Email"."contentClearedAt" IS NULL AND ${notDeleted("Email")} AND NOT ${historyHeldEmailSql()}
 AND (m."vendorId" IS NULL OR m."vendorId"=p."vendorId") AND m."contentObjectKey" IS NOT NULL
`;

export async function repairReceiptSource(
  db: Database,
  member: CaptureMember,
  target: Exclude<PurchaseRepairRunInput, { targetKind: "product" }>,
  request: z.output<typeof repairReceiptRequest>,
) {
  const { purchaseShortcode, emailShortcode, continuation } = request;
  const scope =
    target.targetKind === "vendor_account"
      ? sql`${purchase.vendorId}=${target.vendorId} AND ${purchase.vendorAccountId}=${target.vendorAccountId} AND ${purchaseWindow(target.reconciliation) ?? sql`true`}`
      : sql`${purchase.id}=${target.purchaseId}`;
  const requested = sql`SELECT ${purchase.id} AS id FROM ${purchase} WHERE ${purchase.shortcode}=${purchaseShortcode} AND ${scope} AND ${memberOwnsPurchase(member)} AND ${notDeleted(purchase)}`;
  // A shortcode alone never selects a blob. Recheck the current link and
  // both sides of the retained Mail pointer on every continuation.
  const row = (
    await repositoryQueries(db).execute<{
      checksum: string;
      contentObjectKey: string;
    }>(sql`
 SELECT receipt.checksum,receipt."contentObjectKey"
 FROM (${repairReceiptSourcesSql(requested, member)}) receipt
 WHERE receipt.shortcode=${emailShortcode}
 `)
  ).rows[0];
  if (!row || (continuation && continuation.checksum !== row.checksum))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "This receipt is unavailable for the current repair.",
    );
  return row;
}

// Release the Run lock for object storage. A cancellation, grant revocation
// or new dispatch during the read must take effect before returning text.
export async function readRepairReceipt(
  request: z.output<typeof repairReceiptRequest>,
  source: () => Promise<
    Awaited<ReturnType<typeof repairReceiptSource>> & { dispatch: string }
  >,
) {
  const { purchaseShortcode, emailShortcode, continuation } = request;
  const row = await source();
  const content = await resolveOrderMailContent({
    contentObjectKey: row.contentObjectKey,
    headers: null,
  });
  const { bodyText, truncated, nextByteOffset } = mailReadContent(content, {
    byteOffset: continuation?.byteOffset,
  });
  const current = await source();
  if (
    !bodyText ||
    current.dispatch !== row.dispatch ||
    current.checksum !== row.checksum ||
    current.contentObjectKey !== row.contentObjectKey
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "This receipt is unavailable for the current repair.",
    );
  return {
    purchaseShortcode,
    emailShortcode,
    checksum: row.checksum,
    text: bodyText,
    truncated,
    ...(nextByteOffset !== null && {
      continuation: { checksum: row.checksum, byteOffset: nextByteOffset },
    }),
  };
}
