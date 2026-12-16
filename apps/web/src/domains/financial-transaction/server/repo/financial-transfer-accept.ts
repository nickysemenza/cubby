import type { ActorContext } from "@cubby/schemas/context";
import {
  acceptFinancialTransferPairOut,
  type AcceptFinancialTransferPairInput,
  type AcceptFinancialTransferPairOut,
} from "@cubby/schemas/household-contribution";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, eq, inArray, sql } from "drizzle-orm";

import { updateBankTransactions } from "~/domains/financial-transaction/server/repo/bank-mutations";
import {
  transferEvidenceLegFields,
  transferEvidenceLegProblem,
} from "~/domains/ledger-transfer/server/repo/ledger-transfer";
import { linkConfirmedTransferPair } from "~/domains/ledger-transfer/server/repo/match-transfer-pair";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  ledgerParty,
  ledgerTransfer,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

const refuse = (reason: string): AcceptFinancialTransferPairOut => ({
  canProceed: false,
  reason,
});

/** Directly links two member-confirmed transfer legs under `withMoneyLock` (ADR 0036). */
export async function acceptFinancialTransferPair(
  db: Database,
  input: AcceptFinancialTransferPairInput,
  actor: ActorContext,
): Promise<AcceptFinancialTransferPairOut> {
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const codes = [input.outflowTransactionId, input.inflowTransactionId];
    if (codes[0] === codes[1])
      return refuse("A transfer pair needs two distinct transactions.");
    const rows = await q
      .select({
        id: financialTransaction.id,
        shortcode: financialTransaction.shortcode,
        amount: financialTransaction.amount,
        kind: financialTransaction.kind,
        date: sql<
          string | null
        >`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})`,
        accountId: financialTransaction.accountId,
        ledgerTransferId: financialTransaction.ledgerTransferId,
        partyId: ledgerParty.shortcode,
        ...transferEvidenceLegFields,
      })
      .from(financialTransaction)
      .innerJoin(
        financialAccount,
        eq(financialAccount.id, financialTransaction.accountId),
      )
      .leftJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, financialAccount.ledgerPartyId),
          notDeleted(ledgerParty),
        ),
      )
      .where(
        and(
          inArray(financialTransaction.shortcode, codes),
          notDeleted(financialTransaction),
        ),
      );
    const outflow = rows.find((row) => row.shortcode === codes[0]);
    const inflow = rows.find((row) => row.shortcode === codes[1]);
    if (!outflow || !inflow)
      return refuse("Transfer evidence must name live financial transactions.");
    if (outflow.amount <= 0n || inflow.amount >= 0n)
      return refuse(
        "Opposite signs required: the outflow must be positive and the inflow negative.",
      );
    if (outflow.amount !== -inflow.amount)
      return refuse(
        "Amounts differ; transfer legs must be equal and opposite.",
      );
    if (outflow.accountId === inflow.accountId)
      return refuse(
        `Both legs are both on account ${outflow.accountShortcode}; a pair spans distinct accounts.`,
      );
    for (const leg of [outflow, inflow]) {
      const problem = transferEvidenceLegProblem(leg);
      if (problem) return refuse(`${leg.shortcode} ${problem}.`);
      if (!leg.partyId)
        return refuse(
          `Account ${leg.accountShortcode} has no owner; set its owner before accepting this pair.`,
        );
      if (leg.ledgerTransferId)
        return refuse(`${leg.shortcode} already evidences a ledger transfer.`);
      if (!leg.date)
        return refuse(`${leg.shortcode} has no posted or transaction date.`);
    }

    await q.insert(decision).values({
      channel: "identity",
      subject: `transferPair:${outflow.id}`,
      slot: `financialTransaction:${inflow.id}`,
      field: `financialTransaction:${inflow.id}`,
      kind: "same",
      value: null,
      other: `financialTransaction:${inflow.id}`,
      actorKind: "member",
      actorId: actor.userId,
    });

    const nonTransferLegs = [outflow, inflow].filter(
      (row) => !["account_transfer", "credit_card_payment"].includes(row.kind),
    );
    if (nonTransferLegs.length > 0) {
      await updateBankTransactions(
        tx,
        nonTransferLegs.map((row) => ({
          id: row.id,
          values: { kind: "account_transfer" },
        })),
        actor,
      );
    }

    const linked = await linkConfirmedTransferPair(
      tx,
      {
        firstTransactionId: outflow.id,
        secondTransactionId: inflow.id,
      },
      actor,
    );

    const [stored] = await q
      .select()
      .from(ledgerTransfer)
      .where(
        eq(
          ledgerTransfer.id,
          parseEntityId("ledgerTransfer", linked.transferId),
        ),
      );
    if (!stored) throw new Error("Transfer linker did not publish its record");

    return acceptFinancialTransferPairOut.parse({
      canProceed: true,
      transferId: stored.shortcode,
      fromPartyId: parseShortcodeFor("ledgerParty", outflow.partyId!),
      toPartyId: parseShortcodeFor("ledgerParty", inflow.partyId!),
      amount: minorToMoney(stored.amount),
      date: stored.date,
      internalMove: stored.fromPartyId === stored.toPartyId,
    });
  });
}
