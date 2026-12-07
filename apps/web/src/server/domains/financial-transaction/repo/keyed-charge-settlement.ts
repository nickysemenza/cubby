import { minorToMoney } from "@cubby/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { allocationSetViolation } from "~/server/domains/financial-transaction/policy/allocation-set";
import type { DriftPolicy } from "~/server/kernel/declare";

import { purchaseMoneyFacts } from "./purchase-money-facts";

export const chargeSettlementRule = "unique-charge-settlement";
export const orderedChargeSettlementRule = "date-ordered-charge-settlement";

const settlement = z.object({
  transactionId: z.uuid(),
  purchaseId: z.uuid(),
  amountMinor: z.bigint().positive(),
  confirmsMerchant: z.literal(true),
});

/** An already priced order can gain one settlement without rewriting its spending. */
export const keyedChargeSettlement: NonNullable<
  DriftPolicy["keyedMatch"]
> = async (tx, computed, diff) => {
  const [insert] = diff.inserts;
  const rule = computed.desired?.records.find((row) => row.id === insert?.id)
    ?.provenance.amountMinor;
  if (
    !insert ||
    (rule !== chargeSettlementRule && rule !== orderedChargeSettlementRule)
  )
    return null;
  if (
    diff.inserts.length !== 1 ||
    insert.target.name !== "FinancialTransactionAllocation" ||
    diff.updates.length ||
    diff.removals.length ||
    diff.merges.length ||
    diff.rejections.length ||
    diff.bindingsAdd.length ||
    diff.bindingsRemove.length ||
    computed.missing.length
  )
    throw new Error(
      "The charge match rule can only add one settlement allocation",
    );
  const { transactionId, purchaseId, amountMinor } = settlement.parse(
    insert.values,
  );
  const q = repositoryQueries(tx);
  const read = async (applied: boolean) => {
    const [movement] = (
      await q.execute<{
        charge: string;
        amount: string;
        purchase: string;
        capacity: string | null;
        total: string;
        linked: boolean;
        count: number;
      }>(sql`
      SELECT to_jsonb(charge)::text AS charge, charge."amountMinor"::text AS amount,
        p.shortcode AS purchase,
        (SELECT sum(line."costMinor") FROM "Expense" line
          WHERE line."purchaseId" = p.id AND ${notDeleted("line")}
            AND NOT line.future AND line."economicRole" = ${"vendor"})
        - coalesce((SELECT sum(prior."amountMinor") FROM "FinancialTransactionAllocation" prior
          WHERE prior."purchaseId" = p.id AND ${notDeleted("prior")}
            AND prior."transactionId" <> charge.id AND prior."amountMinor" > 0), 0) AS capacity,
        allocations.total::text, allocations.linked, allocations.count
      FROM "FinancialTransaction" charge
      JOIN "FinancialAccount" bank ON bank.id = charge."accountId" AND ${notDeleted("bank")}
      JOIN "Purchase" p ON p.id = ${purchaseId}::uuid AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId"
        AND account."vendorId" = p."vendorId" AND ${notDeleted("account")}
      JOIN "LedgerParty" purchaser ON purchaser.id = coalesce(p."purchaserOverrideId", account."ledgerPartyId")
        AND purchaser.id = bank."ledgerPartyId" AND ${notDeleted("purchaser")}
        AND purchaser.kind = ${"member"} AND purchaser."userId" IS NOT NULL
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(a."amountMinor"), 0) AS total, count(*)::int AS count,
          coalesce(bool_or(a.id = ${insert.id}::uuid AND a."purchaseId" = p.id
            AND a."confirmsMerchant"), false) AS linked
        FROM "FinancialTransactionAllocation" a
        WHERE a."transactionId" = charge.id AND ${notDeleted("a")}
      ) allocations
      WHERE charge.id = ${transactionId}::uuid AND ${notDeleted("charge")}
        AND charge.kind = ${"purchase"} AND charge.status = ${"posted"}
        AND charge."ledgerTransferId" IS NULL
        AND NOT EXISTS (
          SELECT FROM "Expense" line WHERE line."bookingTransactionCode" = charge.shortcode
            AND ${notDeleted("line")}
        )
        -- includes-deleted: a removed settlement is an explicit correction
        AND NOT EXISTS (
          SELECT FROM "FinancialTransactionAllocation" removed
          WHERE removed."transactionId" = charge.id AND removed."purchaseId" = p.id
            AND removed."deletedAt" IS NOT NULL
        )`)
    ).rows;
    if (
      !movement ||
      movement.capacity === null ||
      BigInt(movement.capacity) !== amountMinor ||
      BigInt(movement.amount) !== amountMinor ||
      movement.count !== Number(applied) ||
      BigInt(movement.total) !== (applied ? amountMinor : 0n) ||
      movement.linked !== applied ||
      allocationSetViolation({
        transactionAmountMinor: BigInt(movement.amount),
        kind: "purchase",
        next: [{ purchaseId, amountMinor }],
      })
    )
      throw new Error(
        "The charge settlement does not conserve the recorded movement and order",
      );
    return {
      charge: movement.charge,
      purchase: movement.purchase,
      money: await purchaseMoneyFacts(
        tx,
        [{ table: insert.target.name, id: insert.id, values: insert.values }],
        insert.id,
      ),
    };
  };
  const before = await read(false);
  return {
    rule,
    receipt: {
      entityKind: "financialTransaction",
      entityId: transactionId,
      changes: {
        settledPurchase: { from: null, to: before.purchase },
        settledAmount: { from: null, to: minorToMoney(amountMinor) },
      },
    },
    async verify() {
      if (JSON.stringify(before) !== JSON.stringify(await read(true)))
        throw new Error(
          "The charge settlement changed existing spending or its attribution",
        );
    },
  };
};
