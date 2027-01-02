import { financialAccountIdentityKind } from "@cubby/schemas/financial-account";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import type {
  FinancialTransactionId,
  ShortcodeFor,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { isBrowserReviewHeld } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { emailLinkDecisionsForEmailSql } from "~/domains/email/server/repo/email-decision-sql";
import { soleCardAccessSql } from "~/domains/financial-account/server/repo/purchaser";
import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import {
  orderProofGaps,
  type OrderProofDependency,
} from "~/domains/purchase-money/server/policy/payment-match";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { statementMerchantKeySql } from "~/server/db/helpers/merchant-key";
import { notDeleted } from "~/server/db/helpers/predicates";
import { canonicalUuids } from "~/server/db/helpers/query";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";

import { purchaseOwnerMatchesPartySql } from "./fulfillment-owner-sql";
import { matchingOrderIdSql } from "./order-identity-sql";
import { safeSqlUtcDate } from "./sql-date-guard";

export const PAYMENT_REVIEW_QUESTIONS = {
  chargeChoice: "which bank charge pays this order",
  ownerChoice: "which order owns this payment",
  evidenceConflict:
    "how the conflicting source payment evidence corresponds to recorded money",
} as const;

const orderProofRow = z.object({
  id: z.string(),
  head: z.boolean(),
  purchaser: z.string().nullable(),
  purchases: z.array(z.object({ orderId: z.string(), shortcode: z.string() })),
  posting: z
    .object({
      amountMinor: z.string().transform(BigInt),
      posted: z.boolean(),
      date: z.string().nullable(),
      purchaser: z.string().nullable(),
      merchantVendors: z.array(z.string()),
      allocatedElsewhere: z.boolean(),
      rivalPostings: z.number(),
      rivalOrders: z.number(),
    })
    .nullable(),
  overridden: z.boolean(),
});

/**
 * What each corrected proof still needs before current evidence proves its
 * destination, by fact id; an empty list is proven.
 */
export async function orderProofDependencies(
  q: Pick<RepositoryQueryClient, "execute" | "select">,
  corrections: readonly {
    sourceOrderId: string;
    purchaseId: ShortcodeFor<"purchase">;
    postingId: FinancialTransactionId;
  }[],
  phase: "admission" | "publication",
): Promise<Map<string, OrderProofDependency[]>> {
  const result = new Map<string, OrderProofDependency[]>(
    corrections.map(({ sourceOrderId }) => [sourceOrderId, ["source"]]),
  );
  const destinations = new Map(
    corrections.map((row) => [row.sourceOrderId, row]),
  );
  const orders = destinations.size
    ? await q
        .select()
        .from(sourceOrderObservation)
        .where(
          inArray(
            sourceOrderObservation.id,
            canonicalUuids([...destinations.keys()]),
          ),
        )
    : [];
  if (!orders.length) return result;
  const facts = orders.map((order) => {
    const candidate = order.extraction.candidate;
    return {
      id: order.id,
      destination: destinations.get(order.id)!.postingId,
      target: destinations.get(order.id)!.purchaseId,
      event: orderEventKey(order),
      printed: candidate?.orderId ?? "",
      ordered: candidate?.orderedAt?.slice(0, 10) ?? null,
    };
  });
  const day = sql.raw(String(POSTING_WINDOW_DAYS));
  const kinds = financialTransactionKind.enum;
  const statuses = financialTransactionStatus.enum;
  const charge = sql.join([sql`${kinds.purchase}`, sql`${kinds.fee}`], sql`, `);
  const recorded = sql.join(
    [statuses.observed, statuses.pending, statuses.posted].map(
      (status) => sql`${status}`,
    ),
    sql`, `,
  );
  const namesAnotherPurchase = sql`d.kind = ${"set"} AND NOT EXISTS (
    SELECT 1 FROM "Purchase" p
    WHERE (p.id::text = lower(coalesce(d.value->>'purchaseId', d.value #>> '{}'))
      OR p.shortcode = upper(coalesce(d.value->>'purchaseId', d.value #>> '{}')))
      AND ${notDeleted("p")} AND p.id = target.id)`;
  const rows = await q.execute<z.input<typeof orderProofRow>>(sql`
    SELECT c.id,
      NOT EXISTS (SELECT 1 FROM "SourceOrderObservation" r
        WHERE r."ledgerPartyId" IS NOT DISTINCT FROM o."ledgerPartyId" AND r."orderKey" = o."orderKey"
          AND r."vendorId" = o."vendorId"
          AND (r."createdAt", r.id) > (o."createdAt", o.id))
      AND NOT EXISTS (SELECT 1 FROM "DecisionCurrentState" head
        WHERE head.channel = ${"assignment"}
          AND (head.subject IN (c.event, 'purchaseEvent:' || c.event)
            OR head.field = 'source-head:' || coalesce(o."sourceClaimId"::text, o."sourceKind" || ':' || o."sourceExternalKey"))
          AND head.kind = ${"set"} AND head.field LIKE 'source-head:%'
          AND jsonb_exists(head.value->'supersedes', c.id)) AS head,
      coalesce((SELECT account."ledgerPartyId"
        FROM (SELECT d.kind, d.value FROM "Decision" d
          WHERE d.channel = ${"assignment"}
            AND d.subject = 'purchaseEvent:' || c.event AND d.slot = 'vendorAccountId'
          ORDER BY d.at DESC, d.id DESC LIMIT 1) choice
        JOIN "VendorAccount" account ON account.id::text = lower(choice.value #>> '{}')
          AND ${notDeleted("account")}
        WHERE choice.kind = ${"set"}), o."ledgerPartyId") AS purchaser,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('orderId', p."orderId", 'shortcode', p.shortcode)), '[]'::jsonb)
        FROM "Purchase" p
        WHERE ${notDeleted("p")} AND p."vendorId" = o."vendorId"
          AND ${matchingOrderIdSql(sql`p."orderId"`, sql`c.printed`)}) AS purchases,
      CASE WHEN t.id IS NOT NULL THEN jsonb_build_object(
        'amountMinor', t."amountMinor"::text,
        'posted', t.status = ${financialTransactionStatus.enum.posted},
        'date', t.date::text,
        'purchaser', CASE
          WHEN t.owner_kind = ${ledgerPartyKind.enum.member} THEN t.owner
          WHEN t.owner_kind = ${ledgerPartyKind.enum.household} AND t.account_kind = ${financialAccountIdentityKind.enum.credit_card}
            AND ${soleCardAccessSql(sql`t."authorizedUsers"`, sql`c.ordered`)}
            AND ${soleCardAccessSql(sql`t."authorizedUsers"`, sql`t.date`)}
            THEN t.holder END,
        'merchantVendors', (SELECT coalesce(jsonb_agg(v.id), '[]'::jsonb) FROM "Vendor" v
          WHERE ${notDeleted("v")} AND btrim(coalesce(t.merchant, '')) <> ''
            AND EXISTS (SELECT 1 FROM unnest(array_prepend(v.name, v.aliases)) alias
              WHERE ${statementMerchantKeySql(sql`alias`)}
                = ${statementMerchantKeySql(sql`t.merchant`)})),
        'allocatedElsewhere', EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" allocation
          WHERE allocation."transactionId" = t.id AND ${notDeleted("allocation")}
            AND (allocation."purchaseId" <> target.id OR allocation."amountMinor" <> t."amountMinor")),
        'rivalPostings', (SELECT count(*)::int FROM "FinancialTransaction" r
          WHERE r."amountMinor" = t."amountMinor" AND r.id <> t.id AND ${notDeleted("r")}
            AND r.kind IN (${charge}) AND r.status IN (${recorded})
            AND coalesce(r."transactionDate", r."postedDate")
              BETWEEN least(c.ordered, t.date) - ${day} AND greatest(c.ordered, t.date) + ${day}),
        'rivalOrders', (SELECT count(DISTINCT (r."ledgerPartyId", r."vendorId", r."orderKey"))::int
          FROM "SourceOrderObservation" r
          CROSS JOIN LATERAL (SELECT ${safeSqlUtcDate(sql`left(r.extraction->'candidate'->>'orderedAt', 10)`)} AS ordered) placed
          WHERE (r."ledgerPartyId", r."vendorId", r."orderKey")
            IS DISTINCT FROM (o."ledgerPartyId", o."vendorId", o."orderKey")
            AND CASE WHEN jsonb_typeof(r.extraction->'candidate'->'printedGrandTotal') = ${"number"}
              AND coalesce(upper(r.extraction->'candidate'->>'currency'), ${"USD"}) = ${"USD"}
              THEN round((r.extraction->'candidate'->>'printedGrandTotal')::numeric * 100) = t."amountMinor"
              ELSE false END
            AND (placed.ordered IS NULL OR placed.ordered
              BETWEEN least(c.ordered, t.date) - ${day} AND greatest(c.ordered, t.date) + ${day}))
      ) END AS posting,
      EXISTS (SELECT 1 FROM (
          SELECT DISTINCT ON (d.subject, d.channel, d.slot) d.*
          FROM "Decision" d
          WHERE (d.channel = ${"identity"}
              AND (d.subject = c.event OR d.other = c.event))
            OR (d.channel = ${"assignment"} AND d.slot = 'purchaseId'
              AND d.subject IN (c.event, 'purchaseEvent:' || c.event, c.posting, 'purchaseEvent:' || c.destination))
          ORDER BY d.subject, d.channel, d.slot, d.at DESC, d.id DESC) d
        WHERE CASE
          WHEN d.channel = ${"assignment"} THEN d.kind = ${"none"} OR ${namesAnotherPurchase}
          WHEN c.posting IN (d.subject, d.other) THEN d.kind = ${"distinct"}
          ELSE d.kind = ${"same"} AND (d.subject LIKE 'financialTransaction:%'
            OR d.other LIKE 'financialTransaction:%') END)
      OR EXISTS (SELECT 1 FROM ${emailLinkDecisionsForEmailSql(sql`mail.id`)} link
        WHERE link.active AND link."emailId" = mail.id
          AND ((link."purchaseId" = target.id AND link.decision <> ${"linked"})
            OR (link."purchaseId" <> target.id AND link.decision = ${"linked"} AND link.authority = ${"member"}))) AS overridden
    FROM (SELECT f.id, f.target, f.destination, f.event, f.printed, ${safeSqlUtcDate(sql`f.ordered`)} AS ordered,
        'financialTransaction:' || f.destination AS posting
      FROM jsonb_to_recordset(${JSON.stringify(facts)}::jsonb)
        AS f(id text, target text, destination text, event text, printed text, ordered text)) c
    JOIN "SourceOrderObservation" o ON o.id = c.id::uuid
    JOIN "Purchase" target ON target.shortcode = c.target AND ${notDeleted("target")} AND target."lifecycleDisposition" = ${"active"}
    LEFT JOIN "VendorAccount" va ON va.id = target."vendorAccountId" AND ${notDeleted("va")}
    JOIN "Email" mail ON mail.id = o."emailId" AND ${notDeleted("mail")}
      AND mail.checksum = o.checksum AND mail."ledgerPartyId" = o."ledgerPartyId"
      AND (target."vendorAccountId" IS NULL OR va."vendorId" = target."vendorId")
      AND ${purchaseOwnerMatchesPartySql({ purchaserOverrideId: sql`target."purchaserOverrideId"`, accountPartyId: sql`va."ledgerPartyId"`, partyId: sql`mail."ledgerPartyId"`, mode: "requireKnownOwner" })}
    LEFT JOIN LATERAL (
      SELECT t.id, t."amountMinor", t.status, t.merchant,
        coalesce(t."transactionDate", t."postedDate") AS date,
        account."authorizedUsers", account.identity->>'kind' AS account_kind,
        owner.id AS owner, owner.kind AS owner_kind, holder.id AS holder
      FROM "FinancialTransaction" t
      JOIN "FinancialAccount" account ON account.id = t."accountId" AND ${notDeleted("account")}
      LEFT JOIN "LedgerParty" owner ON owner.id = account."ledgerPartyId" AND ${notDeleted("owner")}
      LEFT JOIN "LedgerParty" holder
        ON holder.id = ${effectiveFieldSql("financialAccount", "primaryCardholderId", "account")}
        AND ${notDeleted("holder")} AND holder.kind = ${ledgerPartyKind.enum.member}
      WHERE t.id = CASE WHEN c.destination ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN c.destination::uuid END
        AND ${notDeleted("t")} AND t.kind IN (${charge}) AND t."amountMinor" > 0
        AND (${phase === "admission"} OR EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" saved
          WHERE saved."transactionId" = t.id AND saved."purchaseId" = target.id
            AND ${notDeleted("saved")} AND saved."amountMinor" = t."amountMinor"))
        AND target."sourceCurrency" IS NULL
        AND (target."statedTotalMinor" IS NULL OR target."statedTotalMinor" = t."amountMinor")
        AND t."amountMinor" = (
          SELECT sum(e."costMinor") FROM "Expense" e
          WHERE e."purchaseId" = target.id AND ${notDeleted("e")} AND NOT e.future
          HAVING count(*) = count(e."costMinor"))
        AND NOT EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" other
          WHERE other."purchaseId" = target.id AND ${notDeleted("other")}
            AND other."transactionId" <> t.id)
    ) t ON true`);
  const reads = new Map(
    z
      .array(orderProofRow)
      .parse(rows.rows)
      .map((row) => [row.id, row]),
  );
  for (const order of orders) {
    const read = reads.get(order.id);
    if (
      !read ||
      read.purchaser !== order.ledgerPartyId ||
      order.extraction.status !== "ready" ||
      isBrowserReviewHeld(order.extraction) ||
      order.extraction.candidate?.sourceEvent === "cancelled" ||
      (order.extraction.candidate?.payments?.length ?? 0) > 1 ||
      order.extraction.candidate?.payments?.some(
        (payment) => payment.tender === "stored_value",
      )
    )
      continue;
    const candidate = order.extraction.candidate;
    const orderRef = candidate?.orderId
      ? normalizeOrderKey(candidate.orderId)
      : null;
    result.set(
      order.id,
      orderProofGaps(
        {
          ...read,
          orderRef,
          totalMinor:
            candidate?.printedGrandTotal == null
              ? null
              : moneyToMinor(candidate.printedGrandTotal),
          usd: candidate?.currency === "USD",
          refund: candidate?.sourceEvent === "refunded",
          orderedOn: candidate?.orderedAt?.slice(0, 10) ?? null,
          vendorId: order.vendorId,
          matchingPurchases: read.purchases.flatMap((purchase) =>
            orderRef && normalizeOrderKey(purchase.orderId) === orderRef
              ? [purchase.shortcode]
              : [],
          ),
        },
        destinations.get(order.id)!.purchaseId,
      ),
    );
  }
  return result;
}
