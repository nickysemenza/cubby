import type { ActorContext } from "@cubby/schemas/context";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import type {
  FinancialAccountId,
  LedgerPartyId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";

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
import { financialEvidenceAlias } from "~/server/db/tables/finance";

import type { storedTender, TenderKind } from "../policy/ai-receipt-extraction";
import { refuse } from "../policy/printed-order";

const HOLDS_POINTS = /points?\b|\bpts\b|miles\b|\brewards?\b/iu;

/**
 * The member's account that points, a gift card or a balance came from. What
 * the member chose as this Purchase's payment account wins, and says nothing
 * of another one. Without a choice, a gift card or credit is the store's one
 * account, unless that holds points. Points can be another company's, so only
 * the member can say whose they are.
 */
async function tenderAccount(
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
    atStore: boolean;
  }>(sql`
    SELECT fa.id, fa.shortcode, fa.name,
      coalesce(fa."providerVendorId" = ANY(${uuidArrayParam(input.vendorIds)}), false) AS "atStore",
      EXISTS (SELECT 1 FROM "EntityLink" link WHERE link."toEntityId" = fa.id
        AND link."fromEntityId" = ${input.purchaseId}
        AND link.kind = 'purchasePaymentAccount' AND ${notDeleted("link")}) AS chosen
    FROM "FinancialAccount" fa
    WHERE ${notDeleted("fa")} AND fa."ledgerPartyId" = ${input.ledgerPartyId}
      AND fa.identity->>'kind' = ${financialAccountIdentityKind.enum.stored_value}
    ORDER BY fa.name`);
  const chosen = rows.filter((row) => row.chosen);
  const fitting =
    chosen.length || input.kind === "points"
      ? chosen
      : rows.filter((row) => row.atStore);
  const [account, ...others] = fitting;
  const isPoints = !account?.chosen && HOLDS_POINTS.test(account?.name ?? "");
  if (account && !others.length && !isPoints) return account;
  const names = fitting.map(({ name }) => name).join(", ");
  return refuse(
    "needs_member",
    `${
      others.length
        ? `More than one of the member's accounts fits: ${names}.`
        : `Cubby does not know which account the ${input.kind === "points" ? "points" : "gift card or balance"} came from${isPoints ? `, as ${names} holds points` : ""}.`
    } On the purchase, the member can choose it under "Payment accounts", with the card that paid the rest, and then ask again.`,
    "payments",
  );
}

/**
 * Book what the member's points, gift card or balance paid, in the dollars the
 * page prints. Returns what the undo takes back: the payment if it is new, and the
 * references that it got here.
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
  const account = await tenderAccount(tx, {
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
      `The payment by ${tender.kind === "points" ? "points" : "gift card or balance"} cannot be booked. ${paid.detail}`,
      "payments",
    );
  const { id, value, historicalTransactionId } = financialEvidenceAlias;
  const own = await repositoryQueries(tx)
    .select({ id })
    .from(financialEvidenceAlias)
    .where(
      and(
        eq(historicalTransactionId, paid.transactionId),
        eq(value, key(input.orderKey)),
        notDeleted(financialEvidenceAlias),
      ),
    );
  return {
    minor: Number(tender.storedMinor),
    createdId: paid.status === "created" ? paid.transactionId : null,
    aliasIds:
      paid.status === "already_settled" ? [] : own.map((alias) => alias.id),
  };
}
