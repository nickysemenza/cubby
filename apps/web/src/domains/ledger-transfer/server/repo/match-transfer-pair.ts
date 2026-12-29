import { systemActor, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  type LedgerTransferId,
} from "@cubby/schemas/identifiers";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
} from "drizzle-orm";

import {
  insertMoneyAssignments,
  moneyPatchSql,
} from "~/domains/financial-transaction/server/repo/money-patches";
import {
  isTransferPairKind,
  TRANSFER_WINDOW_DAYS,
} from "~/domains/ledger-transfer/server/policy/transfer-kind";
import {
  transferEvidenceLegFields,
  transferEvidenceLegProblem,
} from "~/domains/ledger-transfer/server/repo/transfer-evidence-leg";
import {
  dismissNeedsYouByDedupeKey,
  dismissNeedsYouByDedupeKeys,
  dismissNeedsYouForRecord,
} from "~/domains/needs-you/server/repo/needs-you";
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
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { createAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  logAuditEntries,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";

/** Automated proof tiers a matched opposite leg firms up to `proven`. */
const PROMOTABLE_PROOF_TIERS = ["inferred", "assumed"] as const;

/** Records explicit transfer classification for legs admitted under the money gate. */
export async function classifyTransferLegs(
  tx: Database,
  legs: readonly (typeof financialTransaction.$inferSelect)[],
  actor: ActorContext,
) {
  const unclassified = legs.filter((leg) => !isTransferPairKind(leg.kind));
  if (!unclassified.length) return legs;
  const actorKind =
    actor.channel === "system" || actor.runId ? "system" : "member";
  const updatedAt = new Date();
  const replacements = new Map(
    unclassified.map((leg) => {
      const proofTier =
        leg.proofTier === "assumed" && actorKind === "member"
          ? ("member_pinned" as const)
          : leg.proofTier;
      return [
        leg.id,
        { ...leg, kind: "account_transfer" as const, proofTier, updatedAt },
      ];
    }),
  );
  await insertMoneyAssignments(
    tx,
    unclassified.map((leg) => ({
      channel: "assignment",
      kind: "set",
      subject: `financialTransaction:${leg.id}`,
      slot: "kind",
      field: "kind",
      value: "account_transfer",
      actorKind,
      actorId: actor.userId,
    })),
  );
  await repositoryQueries(tx).execute(
    moneyPatchSql(
      financialTransaction,
      [...replacements.values()].map(({ id, kind, proofTier }) => ({
        id,
        values: { kind, proofTier, updatedAt },
      })),
    ),
  );
  await logAuditEntries(
    tx,
    actor,
    unclassified.map((leg) => ({
      entityKind: "financialTransaction",
      entityId: leg.id,
      action: "update",
      changes: computeChanges(leg, replacements.get(leg.id)!, [
        "kind",
        "proofTier",
      ]),
    })),
  );
  const pinned = unclassified.flatMap((leg) =>
    leg.proofTier === replacements.get(leg.id)!.proofTier
      ? []
      : [
          `anomaly:large_assumed_charge:${leg.id}`,
          `missing-fact:row:${leg.id}`,
        ],
  );
  if (pinned.length) await dismissNeedsYouByDedupeKeys(tx, pinned);
  return legs.map((leg) => replacements.get(leg.id) ?? leg);
}

/**
 * Links two legs to `transferId` and promotes any `inferred` or `assumed`
 * leg to `proven`: the opposite leg on another household account is the
 * evidence. A `member_pinned` or already `proven` leg keeps its tier.
 * Returns each leg's audit changes.
 */
async function linkTransferLegs(
  tx: Database,
  transferId: LedgerTransferId,
  legs: readonly (typeof financialTransaction.$inferSelect)[],
): Promise<Map<string, Record<string, { from: unknown; to: unknown }>>> {
  const q = repositoryQueries(tx);
  const ids = legs.map((leg) => leg.id);
  const updatedAt = new Date();
  await q
    .update(financialTransaction)
    .set({ ledgerTransferId: transferId, updatedAt })
    .where(inArray(financialTransaction.id, ids));
  await q
    .update(financialTransaction)
    .set({ proofTier: "proven", updatedAt })
    .where(
      and(
        inArray(financialTransaction.id, ids),
        inArray(financialTransaction.proofTier, PROMOTABLE_PROOF_TIERS),
      ),
    );
  const promotable = new Set<string>(PROMOTABLE_PROOF_TIERS);
  return new Map(
    legs.map((leg) => [
      leg.id,
      {
        ledgerTransferId: { from: null, to: transferId },
        ...(promotable.has(leg.proofTier)
          ? { proofTier: { from: leg.proofTier, to: "proven" } }
          : {}),
      },
    ]),
  );
}

export type MatchTransferPairResult =
  | { kind: "noop"; reason: string }
  | {
      kind: "matched";
      transferId: string;
      transferShortcode: string;
      outflowId: string;
      inflowId: string;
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
 * The opposite leg an anchor pairs with among equal-amount eligible legs.
 * Legs of one amount, kind and owner are fungible: nothing but their dates
 * tells them apart, so the closest date wins, then the earlier date, then
 * the lower id. Every run derives the same pairing and no member is asked to
 * break the symmetry.
 */
export function pickFungibleTransferLeg<T extends { id: string }>(
  anchorDate: string,
  legs: readonly { leg: T; date: string }[],
): T | undefined {
  return [...legs].sort(
    (left, right) =>
      Math.abs(plainDateDaysBetween(anchorDate, left.date)) -
        Math.abs(plainDateDaysBetween(anchorDate, right.date)) ||
      (left.date < right.date ? -1 : left.date > right.date ? 1 : 0) ||
      (left.leg.id < right.leg.id ? -1 : left.leg.id > right.leg.id ? 1 : 0),
  )[0]?.leg;
}

async function completeOneSidedTransfer(
  tx: Database,
  input: {
    anchor: typeof financialTransaction.$inferSelect;
    anchorDate: string;
    actor: ActorContext;
  },
): Promise<MatchTransferPairResult> {
  const q = repositoryQueries(tx);
  const { anchor, anchorDate, actor } = input;
  const [anchorAccount] = await q
    .select()
    .from(financialAccount)
    .where(
      and(
        eq(financialAccount.id, anchor.accountId),
        notDeleted(financialAccount),
      ),
    )
    .limit(1);
  if (!anchorAccount?.ledgerPartyId) {
    return { kind: "noop", reason: "no_eligible_candidate" };
  }

  const absAmount = anchor.amount < 0n ? -anchor.amount : anchor.amount;
  const oppositeAmount = -anchor.amount;
  const isOutflow = anchor.amount > 0n;
  const transferMinDate = shiftPlainDate(anchorDate, -30);
  const transferMaxDate = shiftPlainDate(anchorDate, 30);

  const candidateTransfers = await q
    .select()
    .from(ledgerTransfer)
    .where(
      and(
        notDeleted(ledgerTransfer),
        eq(ledgerTransfer.amount, absAmount),
        gte(ledgerTransfer.date, transferMinDate),
        lte(ledgerTransfer.date, transferMaxDate),
        isOutflow
          ? eq(ledgerTransfer.fromPartyId, anchorAccount.ledgerPartyId)
          : eq(ledgerTransfer.toPartyId, anchorAccount.ledgerPartyId),
      ),
    );
  if (candidateTransfers.length === 0) {
    return { kind: "noop", reason: "no_eligible_candidate" };
  }

  const transferIds = candidateTransfers.map((t) => t.id);
  const linkedLegs = await q
    .select()
    .from(financialTransaction)
    .where(
      and(
        notDeleted(financialTransaction),
        inArray(financialTransaction.ledgerTransferId, transferIds),
      ),
    );

  const legsByTransfer = new Map<
    string,
    (typeof financialTransaction.$inferSelect)[]
  >();
  for (const leg of linkedLegs) {
    if (!leg.ledgerTransferId) continue;
    const list = legsByTransfer.get(leg.ledgerTransferId);
    if (list) list.push(leg);
    else legsByTransfer.set(leg.ledgerTransferId, [leg]);
  }

  const oneLegPairs = candidateTransfers.flatMap((transfer) => {
    const legs = legsByTransfer.get(transfer.id);
    if (!legs || legs.length !== 1) return [];
    const existingLeg = legs[0]!;
    if (
      existingLeg.id === anchor.id ||
      existingLeg.accountId === anchor.accountId ||
      existingLeg.amount !== oppositeAmount ||
      existingLeg.kind !== anchor.kind ||
      !["observed", "pending", "posted"].includes(existingLeg.status)
    ) {
      return [];
    }
    const existingDate = txDate(existingLeg) ?? transfer.date;
    if (
      Math.abs(plainDateDaysBetween(anchorDate, existingDate)) >
      TRANSFER_WINDOW_DAYS
    ) {
      return [];
    }
    return [{ transfer, existingLeg, existingDate }];
  });

  if (oneLegPairs.length === 0) {
    return { kind: "noop", reason: "no_eligible_candidate" };
  }

  const existingLegIds = oneLegPairs.map((p) => p.existingLeg.id);
  const existingAccountIds = [
    ...new Set(oneLegPairs.map((p) => p.existingLeg.accountId)),
  ];
  const [existingAccounts, distinctDecisions] = await Promise.all([
    q
      .select()
      .from(financialAccount)
      .where(
        and(
          inArray(financialAccount.id, existingAccountIds),
          notDeleted(financialAccount),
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
              existingLegIds.flatMap((cid) => [
                `transferPair:${cid}`,
                `financialTransaction:${cid}`,
              ]),
            ),
            inArray(
              decision.other,
              existingLegIds.map((cid) => `financialTransaction:${cid}`),
            ),
          ),
        ),
      )
      .orderBy(desc(decision.at), desc(decision.id)),
  ]);

  const existingAccountById = new Map(existingAccounts.map((a) => [a.id, a]));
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

  const eligiblePairs = oneLegPairs.filter(({ transfer, existingLeg }) => {
    const existingAccount = existingAccountById.get(existingLeg.accountId);
    const expectedPartyId = isOutflow
      ? transfer.toPartyId
      : transfer.fromPartyId;
    if (!existingAccount || existingAccount.ledgerPartyId !== expectedPartyId)
      return false;
    const outflow = isOutflow ? anchor : existingLeg;
    const inflow = isOutflow ? existingLeg : anchor;
    if (isDistinctPair(outflow.id, inflow.id)) return false;
    if (anchor.kind === "credit_card_payment") {
      const inflowAccount = isOutflow ? existingAccount : anchorAccount;
      if (inflowAccount.identity.kind !== "credit_card") return false;
    }
    return true;
  });

  if (eligiblePairs.length === 0) {
    return { kind: "noop", reason: "no_eligible_candidate" };
  }
  if (eligiblePairs.length > 1) {
    return { kind: "noop", reason: "ambiguous_one_sided_transfer" };
  }

  const {
    transfer: targetTransfer,
    existingLeg,
    existingDate,
  } = eligiblePairs[0]!;

  // Guard against competing unlinked legs on the same party's accounts within
  // the window (for example, a retried transfer where one outflow was returned).
  const partyAccounts = await q
    .select({ id: financialAccount.id })
    .from(financialAccount)
    .where(
      and(
        eq(financialAccount.ledgerPartyId, anchorAccount.ledgerPartyId),
        notDeleted(financialAccount),
      ),
    );
  const partyAccountIds = partyAccounts
    .map((a) => a.id)
    .filter((accId) => accId !== existingLeg.accountId);
  if (partyAccountIds.length > 0) {
    const peerMinDate = shiftPlainDate(existingDate, -TRANSFER_WINDOW_DAYS);
    const peerMaxDate = shiftPlainDate(existingDate, TRANSFER_WINDOW_DAYS);
    const competingRaw = await q
      .select()
      .from(financialTransaction)
      .where(
        and(
          notDeleted(financialTransaction),
          ne(financialTransaction.id, anchor.id),
          inArray(financialTransaction.accountId, partyAccountIds),
          eq(financialTransaction.kind, anchor.kind),
          eq(financialTransaction.status, "posted"),
          eq(financialTransaction.amount, anchor.amount),
          isNull(financialTransaction.ledgerTransferId),
          or(
            and(
              gte(financialTransaction.transactionDate, peerMinDate),
              lte(financialTransaction.transactionDate, peerMaxDate),
            ),
            and(
              isNull(financialTransaction.transactionDate),
              isNotNull(financialTransaction.postedDate),
              gte(financialTransaction.postedDate, peerMinDate),
              lte(financialTransaction.postedDate, peerMaxDate),
            ),
          ),
        ),
      );
    if (competingRaw.length > 0) {
      const competingIds = competingRaw.map((c) => c.id);
      const competingCodes = competingRaw.map((c) => c.shortcode);
      const [competingAllocs, competingBooked] = await Promise.all([
        q
          .select({
            transactionId: financialTransactionAllocation.transactionId,
          })
          .from(financialTransactionAllocation)
          .where(
            and(
              inArray(
                financialTransactionAllocation.transactionId,
                competingIds,
              ),
              isNull(financialTransactionAllocation.deletedAt),
            ),
          ),
        q
          .select({ code: expense.bookingTransactionCode })
          .from(expense)
          .where(
            and(
              inArray(expense.bookingTransactionCode, competingCodes),
              notDeleted(expense),
            ),
          ),
      ]);
      const allocSet = new Set(competingAllocs.map((a) => a.transactionId));
      const bookedSet = new Set(competingBooked.map((b) => b.code));
      const hasCompetingPeer = competingRaw.some((c) => {
        if (allocSet.has(c.id) || bookedSet.has(c.shortcode)) return false;
        const peerOutflowId = isOutflow ? c.id : existingLeg.id;
        const peerInflowId = isOutflow ? existingLeg.id : c.id;
        return !isDistinctPair(peerOutflowId, peerInflowId);
      });
      if (hasCompetingPeer) {
        return { kind: "noop", reason: "ambiguous_one_sided_transfer" };
      }
    }
  }

  const anchorChanges = await linkTransferLegs(tx, targetTransfer.id, [anchor]);
  const promotable = new Set<string>(PROMOTABLE_PROOF_TIERS);
  const existingPromoted = promotable.has(existingLeg.proofTier);
  if (existingPromoted) {
    await q
      .update(financialTransaction)
      .set({ proofTier: "proven", updatedAt: new Date() })
      .where(eq(financialTransaction.id, existingLeg.id));
  }

  const outflow = isOutflow ? anchor : existingLeg;
  const inflow = isOutflow ? existingLeg : anchor;

  await Promise.all([
    logAuditEntry(tx, actor, {
      entityKind: "financialTransaction",
      entityId: anchor.id,
      action: "update",
      changes: anchorChanges.get(anchor.id)!,
    }),
    ...(existingPromoted
      ? [
          logAuditEntry(tx, actor, {
            entityKind: "financialTransaction",
            entityId: existingLeg.id,
            action: "update",
            changes: {
              proofTier: { from: existingLeg.proofTier, to: "proven" },
            },
          }),
        ]
      : []),
    dismissNeedsYouForRecord(tx, "financialTransaction", anchor.id),
    dismissNeedsYouForRecord(tx, "financialTransaction", existingLeg.id),
  ]);

  return {
    kind: "matched",
    transferId: targetTransfer.id,
    transferShortcode: targetTransfer.shortcode,
    outflowId: outflow.id,
    inflowId: inflow.id,
  };
}

/**
 * Direct transactional replacement for `transferPair` reconciler (ADR 0036).
 * Matches opposite-sign posted transfer/card-payment legs under the money
 * lock: the anchor pairs with its `pickFungibleTransferLeg` among the
 * eligible legs, creating a `LedgerTransfer`, linking both legs, writing
 * `AuditLog` rows and dismissing any open question on either leg. When no
 * unlinked opposite leg matches, uniquely completes an existing one-sided
 * `LedgerTransfer` whose missing leg matches the anchor. Pairs a member marked
 * distinct are never eligible.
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
      return completeOneSidedTransfer(tx, { anchor, anchorDate, actor });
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
      // Do not steal the anchor onto an existing one-sided transfer when an
      // unlinked opposite-sign leg (for example, on a brokerage "other" account
      // or another party's account) is already waiting in the window.
      const hasCompetingUnlinkedOpposite = rawCandidates.some((other) => {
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
        const outflow = anchor.amount > 0n ? anchor : other;
        const inflow = anchor.amount < 0n ? anchor : other;
        return !isDistinctPair(outflow.id, inflow.id);
      });
      if (hasCompetingUnlinkedOpposite) {
        return { kind: "noop", reason: "ambiguous_one_sided_transfer" };
      }
      return completeOneSidedTransfer(tx, { anchor, anchorDate, actor });
    }

    const other = pickFungibleTransferLeg(
      anchorDate,
      eligible.map((leg) => ({ leg, date: txDate(leg)! })),
    )!;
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
        fromPartyId,
        toPartyId,
        amount,
        date,
        notes: null,
      }),
    );

    const legChanges = await linkTransferLegs(tx, created.id, [
      outflow,
      inflow,
    ]);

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
        changes: legChanges.get(outflow.id)!,
      }),
      logAuditEntry(tx, actor, {
        entityKind: "financialTransaction",
        entityId: inflow.id,
        action: "update",
        changes: legChanges.get(inflow.id)!,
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
    .select({
      bank: financialTransaction,
      partyId: ledgerParty.id,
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
        inArray(financialTransaction.id, [firstId, secondId]),
        notDeleted(financialTransaction),
      ),
    );
  if (rows.length !== 2) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Transfer evidence must name live financial transactions.",
    );
  }
  const outflow = rows.find((r) => r.bank.amount > 0n);
  const inflow = rows.find((r) => r.bank.amount < 0n);
  if (!outflow || !inflow || outflow.bank.amount !== -inflow.bank.amount) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Transfer legs must have equal and opposite amounts.",
    );
  }
  if (outflow.bank.accountId === inflow.bank.accountId) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Both legs are both on account ${outflow.accountShortcode}; a pair spans distinct accounts.`,
    );
  }
  for (const leg of [outflow, inflow]) {
    const problem = transferEvidenceLegProblem(leg);
    if (problem) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `${leg.bank.shortcode} ${problem}.`,
      );
    }
    if (!leg.partyId) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Account ${leg.accountShortcode} has no owner; set its owner before accepting this pair.`,
      );
    }
    if (leg.bank.ledgerTransferId) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `${leg.bank.shortcode} already evidences a ledger transfer.`,
      );
    }
  }
  // The movement happened when its first leg did, as an automatic pair dates it.
  const transferDate = [txDate(outflow.bank), txDate(inflow.bank)]
    .filter((date): date is string => date !== null)
    .sort()[0];
  if (!transferDate) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Transfer legs must carry a date.",
    );
  }

  const created = await repositoryTransaction(tx, async (innerTx) =>
    insertPayloadWithIdentity(innerTx, ledgerTransfer, "ledgerTransfer", {
      fromPartyId: outflow.partyId!,
      toPartyId: inflow.partyId!,
      amount: outflow.bank.amount,
      date: transferDate,
      notes: null,
    }),
  );

  const classified = await classifyTransferLegs(
    tx,
    [outflow.bank, inflow.bank],
    actor,
  );
  const legChanges = await linkTransferLegs(tx, created.id, classified);

  const pairKey = [outflow.bank.id, inflow.bank.id].sort().join("|");
  await Promise.all([
    logAuditEntry(tx, actor, {
      entityKind: "ledgerTransfer",
      entityId: created.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          fromPartyId: outflow.partyId,
          toPartyId: inflow.partyId,
          amount: outflow.bank.amount.toString(),
          date: transferDate,
        },
        ["fromPartyId", "toPartyId", "amount", "date"],
      ),
    }),
    logAuditEntry(tx, actor, {
      entityKind: "financialTransaction",
      entityId: outflow.bank.id,
      action: "update",
      changes: legChanges.get(outflow.bank.id)!,
    }),
    logAuditEntry(tx, actor, {
      entityKind: "financialTransaction",
      entityId: inflow.bank.id,
      action: "update",
      changes: legChanges.get(inflow.bank.id)!,
    }),
    dismissNeedsYouByDedupeKey(tx, `duplicate:transfer:${pairKey}`),
    dismissNeedsYouForRecord(tx, "financialTransaction", outflow.bank.id),
    dismissNeedsYouForRecord(tx, "financialTransaction", inflow.bank.id),
  ]);

  return {
    transferId: created.id,
    transferShortcode: created.shortcode,
    outflowId: outflow.bank.id,
    inflowId: inflow.bank.id,
  };
}
