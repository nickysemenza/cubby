import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { generateShortcode } from "@cubby/shared";
import { and, desc, eq, gte, inArray, isNull, lte, ne, or } from "drizzle-orm";

import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  ledgerTransfer,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { isTransferPairKind } from "~/server/domains/ledger-transfer/policy/transfer-kind";
import {
  dismissNeedsYouByDedupeKey,
  dismissNeedsYouForRecord,
  upsertNeedsYouQuestion,
} from "~/server/domains/needs-you/repo/needs-you";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";

const TRANSFER_WINDOW_DAYS = 5;

export type MatchTransferPairResult =
  | { kind: "noop"; reason: string }
  | {
      kind: "matched";
      transferId: string;
      transferShortcode: string;
      outflowId: string;
      inflowId: string;
    }
  | {
      kind: "ambiguous";
      anchorId: string;
      candidateIds: string[];
    };

function txDate(
  row: Pick<
    typeof financialTransaction.$inferSelect,
    "transactionDate" | "postedDate"
  >,
): string | null {
  return row.transactionDate ?? row.postedDate ?? null;
}

function isEligibleTransferAccountPair(
  kind: typeof financialTransaction.$inferSelect.kind,
  outflowAccount: typeof financialAccount.$inferSelect | undefined,
  inflowAccount: typeof financialAccount.$inferSelect | undefined,
): boolean {
  if (!outflowAccount || !inflowAccount) return false;
  if (kind === "account_transfer") {
    return [outflowAccount, inflowAccount].every((acc) =>
      ["bank_account", "stored_value"].includes(acc.identity.kind),
    );
  }
  if (kind === "credit_card_payment") {
    return (
      ["bank_account", "stored_value"].includes(outflowAccount.identity.kind) &&
      inflowAccount.identity.kind === "credit_card"
    );
  }
  return false;
}

/**
 * Direct transactional replacement for `transferPair` reconciler (ADR 0036).
 * Matches opposite-sign posted transfer/card-payment legs under the money lock:
 * - Mutual-unique 1:1 pair -> creates `LedgerTransfer` + links both legs + `AuditLog`.
 * - Multi-candidate ambiguity -> upserts a 2-record `NeedsYouQuestion` carrying
 *   both `primaryShortcode` and `secondaryShortcode`.
 */
export async function matchTransferPair(
  db: Database,
  transactionId: string,
  options?: { actor?: ActorContext },
): Promise<MatchTransferPairResult> {
  const actor = options?.actor ?? systemActor();
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const id = parseEntityId("financialTransaction", transactionId);
    const [anchor] = await q
      .select()
      .from(financialTransaction)
      .where(
        and(eq(financialTransaction.id, id), notDeleted(financialTransaction)),
      )
      .limit(1);

    if (!anchor) return { kind: "noop", reason: "missing_transaction" };
    if (!isTransferPairKind(anchor.kind)) {
      return { kind: "noop", reason: "not_transfer_kind" };
    }
    if (anchor.ledgerTransferId) {
      return { kind: "noop", reason: "already_linked" };
    }
    if (anchor.status !== "posted") {
      return { kind: "noop", reason: "not_posted" };
    }

    const anchorDate = txDate(anchor);
    if (!anchorDate) return { kind: "noop", reason: "missing_date" };

    // Anchor must not already be allocated to a Purchase or booked to an Expense.
    const [existingAlloc, existingExp] = await Promise.all([
      q
        .select({ id: financialTransactionAllocation.id })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, anchor.id),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        )
        .limit(1),
      q
        .select({ id: expense.id })
        .from(expense)
        .where(
          and(
            eq(expense.bookingTransactionCode, anchor.shortcode),
            notDeleted(expense),
          ),
        )
        .limit(1),
    ]);
    if (existingAlloc.length > 0 || existingExp.length > 0) {
      return { kind: "noop", reason: "already_allocated" };
    }

    const minDate = shiftPlainDate(anchorDate, -TRANSFER_WINDOW_DAYS);
    const maxDate = shiftPlainDate(anchorDate, TRANSFER_WINDOW_DAYS);
    const oppositeAmount = -anchor.amount;

    const rawCandidates = await q
      .select()
      .from(financialTransaction)
      .where(
        and(
          notDeleted(financialTransaction),
          ne(financialTransaction.id, anchor.id),
          ne(financialTransaction.accountId, anchor.accountId),
          eq(financialTransaction.kind, anchor.kind),
          eq(financialTransaction.status, "posted"),
          eq(financialTransaction.amount, oppositeAmount),
          isNull(financialTransaction.ledgerTransferId),
          or(
            and(
              gte(financialTransaction.transactionDate, minDate),
              lte(financialTransaction.transactionDate, maxDate),
            ),
            and(
              isNull(financialTransaction.transactionDate),
              gte(financialTransaction.postedDate, minDate),
              lte(financialTransaction.postedDate, maxDate),
            ),
          ),
        ),
      );

    if (rawCandidates.length === 0) {
      return { kind: "noop", reason: "no_opposite_candidate" };
    }

    const candidateIds = rawCandidates.map((c) => c.id);
    const candidateShortcodes = rawCandidates.map((c) => c.shortcode);
    const accountIds = [
      ...new Set([anchor.accountId, ...rawCandidates.map((c) => c.accountId)]),
    ];

    const [accounts, allocs, bookedExps, distinctDecisions] = await Promise.all(
      [
        q
          .select()
          .from(financialAccount)
          .where(
            and(
              inArray(financialAccount.id, accountIds),
              notDeleted(financialAccount),
            ),
          ),
        q
          .select({
            transactionId: financialTransactionAllocation.transactionId,
          })
          .from(financialTransactionAllocation)
          .where(
            and(
              inArray(
                financialTransactionAllocation.transactionId,
                candidateIds,
              ),
              isNull(financialTransactionAllocation.deletedAt),
            ),
          ),
        q
          .select({ code: expense.bookingTransactionCode })
          .from(expense)
          .where(
            and(
              inArray(expense.bookingTransactionCode, candidateShortcodes),
              notDeleted(expense),
            ),
          ),
        q
          .select()
          .from(decision)
          .where(
            and(
              eq(decision.channel, "identity"),
              or(
                eq(decision.subject, `transferPair:${anchor.id}`),
                eq(decision.subject, `financialTransaction:${anchor.id}`),
                eq(decision.other, `financialTransaction:${anchor.id}`),
                inArray(
                  decision.subject,
                  candidateIds.flatMap((cid) => [
                    `transferPair:${cid}`,
                    `financialTransaction:${cid}`,
                  ]),
                ),
                inArray(
                  decision.other,
                  candidateIds.map((cid) => `financialTransaction:${cid}`),
                ),
              ),
            ),
          )
          .orderBy(desc(decision.at), desc(decision.id)),
      ],
    );

    const accountById = new Map(accounts.map((a) => [a.id, a]));
    const allocatedIds = new Set(allocs.map((a) => a.transactionId));
    const bookedCodes = new Set(bookedExps.map((e) => e.code));

    const partyIds = [
      ...new Set(
        accounts
          .map((a) => a.ledgerPartyId)
          .filter((p): p is NonNullable<typeof p> => p !== null),
      ),
    ];
    const parties = partyIds.length
      ? await q
          .select()
          .from(ledgerParty)
          .where(
            and(inArray(ledgerParty.id, partyIds), notDeleted(ledgerParty)),
          )
      : [];
    const memberPartyIds = new Set(
      parties
        .filter((p) => p.kind === "member" && p.userId !== null)
        .map((p) => p.id),
    );

    const isDistinctPair = (outflowId: string, inflowId: string): boolean => {
      const legacySubject = `transferPair:${outflowId}`;
      const outSubject = `financialTransaction:${outflowId}`;
      const inSubject = `financialTransaction:${inflowId}`;
      const latest = distinctDecisions.find(
        (d) =>
          (d.subject === legacySubject && d.field === inSubject) ||
          (d.subject === outSubject &&
            (d.other === inSubject || d.field === inSubject)) ||
          (d.subject === inSubject &&
            (d.other === outSubject || d.field === outSubject)),
      );
      return latest?.kind === "distinct";
    };

    const anchorAccount = accountById.get(anchor.accountId);
    const eligible = rawCandidates.filter((other) => {
      const otherDate = txDate(other);
      if (!otherDate) return false;
      if (
        Math.abs(plainDateDaysBetween(anchorDate, otherDate)) >
        TRANSFER_WINDOW_DAYS
      ) {
        return false;
      }
      if (allocatedIds.has(other.id) || bookedCodes.has(other.shortcode)) {
        return false;
      }
      const otherAccount = accountById.get(other.accountId);
      if (!anchorAccount || !otherAccount) return false;
      if (anchorAccount.ledgerPartyId !== otherAccount.ledgerPartyId) {
        return false;
      }
      if (
        !anchorAccount.ledgerPartyId ||
        !memberPartyIds.has(anchorAccount.ledgerPartyId)
      ) {
        return false;
      }
      const outflow = anchor.amount > 0n ? anchor : other;
      const inflow = anchor.amount < 0n ? anchor : other;
      if (isDistinctPair(outflow.id, inflow.id)) return false;
      return isEligibleTransferAccountPair(
        anchor.kind,
        accountById.get(outflow.accountId),
        accountById.get(inflow.accountId),
      );
    });

    if (eligible.length === 0) {
      return { kind: "noop", reason: "no_eligible_candidate" };
    }

    if (eligible.length === 1) {
      const other = eligible[0]!;
      const outflow = anchor.amount > 0n ? anchor : other;
      const inflow = anchor.amount < 0n ? anchor : other;
      const fromPartyId = accountById.get(outflow.accountId)!.ledgerPartyId!;
      const toPartyId = accountById.get(inflow.accountId)!.ledgerPartyId!;
      const amount = outflow.amount < 0n ? -outflow.amount : outflow.amount;
      const date = [txDate(outflow), txDate(inflow)]
        .filter((d): d is string => d !== null)
        .sort()[0]!;

      const created = await repositoryTransaction(tx, async (innerTx) =>
        insertPayloadWithIdentity(innerTx, ledgerTransfer, "ledgerTransfer", {
          shortcode: generateShortcode("ledgerTransfer"),
          fromPartyId,
          toPartyId,
          amount,
          date,
          notes: null,
        }),
      );

      await q
        .update(financialTransaction)
        .set({ ledgerTransferId: created.id, updatedAt: new Date() })
        .where(inArray(financialTransaction.id, [outflow.id, inflow.id]));

      await Promise.all([
        logAuditEntry(tx, actor, {
          entityKind: "ledgerTransfer",
          entityId: created.id,
          action: "create",
          changes: computeChanges(
            {},
            { fromPartyId, toPartyId, amount: amount.toString(), date },
            ["fromPartyId", "toPartyId", "amount", "date"],
          ),
        }),
        logAuditEntry(tx, actor, {
          entityKind: "financialTransaction",
          entityId: outflow.id,
          action: "update",
          changes: {
            ledgerTransferId: { from: null, to: created.id },
          },
        }),
        logAuditEntry(tx, actor, {
          entityKind: "financialTransaction",
          entityId: inflow.id,
          action: "update",
          changes: {
            ledgerTransferId: { from: null, to: created.id },
          },
        }),
        dismissNeedsYouForRecord(tx, "financialTransaction", outflow.id),
        dismissNeedsYouForRecord(tx, "financialTransaction", inflow.id),
      ]);

      return {
        kind: "matched",
        transferId: created.id,
        transferShortcode: created.shortcode,
        outflowId: outflow.id,
        inflowId: inflow.id,
      };
    }

    // Multiple eligible opposite legs: open a 2-record NeedsYouQuestion for each pair.
    const outflowAnchor = anchor.amount > 0n ? anchor : eligible[0]!;
    for (const candidate of eligible) {
      const pairKey = [anchor.id, candidate.id].sort().join("|");
      await upsertNeedsYouQuestion(tx, {
        dedupeKey: `duplicate:transfer:${pairKey}`,
        kind: "duplicate_or_conflict",
        clusterKey: `transfer-pair:${anchor.id}`,
        prompt: "Are these two bank transactions the same transfer?",
        primaryEntity: "financialTransaction",
        primaryEntityId: anchor.id,
        primaryShortcode: anchor.shortcode,
        secondaryEntity: "financialTransaction",
        secondaryEntityId: candidate.id,
        secondaryShortcode: candidate.shortcode,
        memberPartyId: anchorAccount?.ledgerPartyId ?? null,
        actions: [
          {
            id: `same:${candidate.id}`,
            label: `Same transfer (${candidate.shortcode})`,
            kind: "merge_same",
            payload: {
              primaryId: anchor.id,
              secondaryId: candidate.id,
              outflowId: outflowAnchor.id,
            },
          },
          {
            id: `distinct:${candidate.id}`,
            label: `Different transfers (${candidate.shortcode})`,
            kind: "keep_distinct",
            payload: {
              primaryId: anchor.id,
              secondaryId: candidate.id,
            },
          },
        ],
      });
    }

    return {
      kind: "ambiguous",
      anchorId: anchor.id,
      candidateIds: eligible.map((c) => c.id),
    };
  });
}

/**
 * Directly links two member-confirmed opposite-sign transactions into a
 * `LedgerTransfer` inside the caller's money-locked transaction (ADR 0036).
 */
export async function linkConfirmedTransferPair(
  tx: Database,
  input: {
    firstTransactionId: string;
    secondTransactionId: string;
  },
  actor: ActorContext,
): Promise<{
  transferId: string;
  transferShortcode: string;
  outflowId: string;
  inflowId: string;
}> {
  const q = repositoryQueries(tx);
  const firstId = parseEntityId(
    "financialTransaction",
    input.firstTransactionId,
  );
  const secondId = parseEntityId(
    "financialTransaction",
    input.secondTransactionId,
  );
  const rows = await q
    .select()
    .from(financialTransaction)
    .where(
      and(
        inArray(financialTransaction.id, [firstId, secondId]),
        notDeleted(financialTransaction),
      ),
    );
  if (rows.length !== 2) {
    throw new Error("Both transfer transactions must be live.");
  }
  const outflow = rows.find((r) => r.amount > 0n);
  const inflow = rows.find((r) => r.amount < 0n);
  if (!outflow || !inflow || outflow.amount !== -inflow.amount) {
    throw new Error("Transfer legs must have equal and opposite amounts.");
  }
  if (outflow.ledgerTransferId || inflow.ledgerTransferId) {
    throw new Error("One of the transfer legs is already linked.");
  }
  const accounts = await q
    .select()
    .from(financialAccount)
    .where(
      and(
        inArray(financialAccount.id, [outflow.accountId, inflow.accountId]),
        notDeleted(financialAccount),
      ),
    );
  const outAcc = accounts.find((a) => a.id === outflow.accountId);
  const inAcc = accounts.find((a) => a.id === inflow.accountId);
  if (!outAcc?.ledgerPartyId || !inAcc?.ledgerPartyId) {
    throw new Error("Both accounts must have an owner party.");
  }
  // The movement happened when its first leg did, as an automatic pair dates it.
  const transferDate = [txDate(outflow), txDate(inflow)]
    .filter((date): date is string => date !== null)
    .sort()[0];
  if (!transferDate) {
    throw new Error("Transfer legs must carry a date.");
  }

  const shortcode = generateShortcode("ledgerTransfer");
  const created = await repositoryTransaction(tx, async (innerTx) =>
    insertPayloadWithIdentity(innerTx, ledgerTransfer, "ledgerTransfer", {
      shortcode,
      fromPartyId: outAcc.ledgerPartyId!,
      toPartyId: inAcc.ledgerPartyId!,
      amount: outflow.amount,
      date: transferDate,
      notes: null,
    }),
  );

  await q
    .update(financialTransaction)
    .set({ ledgerTransferId: created.id, updatedAt: new Date() })
    .where(inArray(financialTransaction.id, [outflow.id, inflow.id]));

  const pairKey = [outflow.id, inflow.id].sort().join("|");
  await Promise.all([
    logAuditEntry(tx, actor, {
      entityKind: "ledgerTransfer",
      entityId: created.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          fromPartyId: outAcc.ledgerPartyId!,
          toPartyId: inAcc.ledgerPartyId!,
          amount: outflow.amount.toString(),
          date: transferDate,
        },
        ["fromPartyId", "toPartyId", "amount", "date"],
      ),
    }),
    logAuditEntry(tx, actor, {
      entityKind: "financialTransaction",
      entityId: outflow.id,
      action: "update",
      changes: { ledgerTransferId: { from: null, to: created.id } },
    }),
    logAuditEntry(tx, actor, {
      entityKind: "financialTransaction",
      entityId: inflow.id,
      action: "update",
      changes: { ledgerTransferId: { from: null, to: created.id } },
    }),
    dismissNeedsYouByDedupeKey(tx, `duplicate:transfer:${pairKey}`),
    dismissNeedsYouForRecord(tx, "financialTransaction", outflow.id),
    dismissNeedsYouForRecord(tx, "financialTransaction", inflow.id),
  ]);

  return {
    transferId: created.id,
    transferShortcode: created.shortcode,
    outflowId: outflow.id,
    inflowId: inflow.id,
  };
}
