import type { ActorContext } from "@cubby/schemas/context";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import type {
  FinancialAccountId,
  LedgerPartyId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { paymentTender } from "@cubby/schemas/purchase-import";
import { sql } from "drizzle-orm";
import { uniqBy } from "es-toolkit";

import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import {
  ensureStoredValueMovement,
  giftCardDebitKey,
} from "~/domains/purchase-money/server/repo/stored-value-movement";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { purchase } from "~/server/db/schema";

import {
  tenderKind,
  type storedTender,
  type TenderKind,
} from "../policy/ai-receipt-extraction";
import { refuse } from "../policy/printed-order";

const POINTS = "points" satisfies TenderKind;

/**
 * The member's account that points, a gift card or a balance came from. What
 * the member chose as this Purchase's payment account wins, and proves nothing
 * for another one. Otherwise earlier
 * orders at the store must prove it: a stored copy lists the same kind of
 * payment, and this account paid that amount, or holds the points an order
 * used. Being the store's only account proves nothing, as its points can be
 * another company's. None or several: only the member can say.
 */
async function provenTenderAccount(
  tx: Database,
  input: {
    purchaseId: PurchaseId;
    vendorIds: readonly VendorId[];
    ledgerPartyId: LedgerPartyId;
    kind: TenderKind;
  },
) {
  const { rows } = await repositoryQueries(tx).execute<{
    id: FinancialAccountId;
    shortcode: string;
    name: string;
    chosen: boolean;
    label: string | null;
  }>(sql`
    WITH own AS (
      SELECT fa.id, fa.shortcode, fa.name FROM "FinancialAccount" fa
      WHERE ${notDeleted("fa")} AND fa."ledgerPartyId" = ${input.ledgerPartyId}
        AND fa.identity->>'kind' = ${financialAccountIdentityKind.enum.stored_value}
    ), choice AS (
      SELECT link."fromEntityId" AS "purchaseId", link."toEntityId" AS "accountId" FROM "EntityLink" link
      WHERE link.kind = 'purchasePaymentAccount' AND ${notDeleted("link")}
    ), earlier AS (
      SELECT p.id, p."pointsAccountId" FROM "Purchase" p
      WHERE ${notDeleted("p")} AND p."vendorId" = ANY(${uuidArrayParam(input.vendorIds)}) AND p.id <> ${input.purchaseId}
        AND NOT EXISTS (SELECT 1 FROM choice WHERE choice."purchaseId" = p.id)
    )
    SELECT own.*, true AS chosen, NULL AS label FROM own
      JOIN choice ON choice."accountId" = own.id AND choice."purchaseId" = ${input.purchaseId}
    UNION
    SELECT own.*, false, ${POINTS}::text FROM own JOIN earlier ON earlier."pointsAccountId" = own.id
    UNION
    SELECT own.*, false, payment->>'description' FROM own
      JOIN "FinancialTransaction" t ON t."accountId" = own.id AND ${notDeleted("t")}
        AND t.status <> ${financialTransactionStatus.enum.void}
      JOIN "FinancialTransactionAllocation" a ON a."transactionId" = t.id AND ${notDeleted("a")}
      JOIN earlier ON earlier.id = a."purchaseId"
      JOIN "SourceOrderObservation" copy ON copy."purchaseId" = earlier.id
      CROSS JOIN jsonb_array_elements(copy.extraction#>'{candidate,payments}') payment
      WHERE payment->>'tender' = ${paymentTender.enum.stored_value}
        AND round((payment->>'amount')::numeric * 100) = a."amountMinor"`);
  const chosen = rows.filter((row) => row.chosen);
  const fitting = uniqBy(
    chosen.length
      ? chosen
      : rows.filter(({ label }) => tenderKind(label ?? "") === input.kind),
    ({ id }) => id,
  );
  const [account, ...others] = fitting;
  if (account && !others.length) return account;
  const paidWith = input.kind === POINTS ? "points" : "gift card or balance";
  return refuse(
    "needs_member",
    `${
      account
        ? `More than one of the member's accounts can be the ${paidWith} that paid: ${fitting
            .map(({ name }) => name)
            .toSorted()
            .join(", ")}.`
        : `Cubby does not know which account the ${paidWith} came from, as no earlier order at this store shows it.`
    } On the purchase, the member can choose it under "Payment accounts", with the card that paid the rest, and then ask again.`,
    "payments",
  );
}

/**
 * Book what the member's points, gift card or balance paid, in the dollars the
 * page prints. Returns the payment only when it is new, for the undo to take
 * back.
 */
export async function bookTender(
  tx: Database,
  actor: ActorContext,
  input: {
    target: typeof purchase.$inferSelect;
    tender: ReturnType<typeof storedTender>;
    vendorIds: readonly VendorId[];
    ledgerPartyId: LedgerPartyId;
    /** The filed order's own key, and what it says. */
    orderKey: string;
    order: { orderId: string; orderedAt: string; merchant: string };
  },
) {
  const { target, tender, order, ledgerPartyId } = input;
  if (!tender) return null;
  const account = await provenTenderAccount(tx, {
    ...input,
    purchaseId: target.id,
    kind: tender.kind,
  });
  const key = (orderKey: string) =>
    giftCardDebitKey({ ledgerPartyId, orderKey });
  const paid = await ensureStoredValueMovement(tx, actor, {
    // The caller checks that all payments together make the printed total.
    allowNewAllocation: true,
    key: key(input.orderKey),
    alternateKeys: input.vendorIds.map((vendorId) =>
      key(sourceOrderKey({ vendorId, orderId: order.orderId })),
    ),
    account,
    purchase: target,
    kind: "purchase",
    amountMinor: tender.storedMinor,
    date: order.orderedAt,
    merchant: order.merchant,
    description: `${tender.label} on order ${order.orderId}`,
  });
  if (paid.status === "held")
    return refuse(
      "needs_member",
      `The payment by ${tender.kind === POINTS ? "points" : "gift card or balance"} cannot be booked. ${paid.detail}`,
      "payments",
    );
  return paid.status === "created" ? paid.transactionId : null;
}
