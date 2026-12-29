import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { orderBookingInput } from "~/domains/purchase-money/server/policy/order-booking";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import type {
  expense as expenseRow,
  sourceOrderObservation,
} from "~/server/db/retained-tables";
import { entityIdentity, expense, purchase } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

type SavedExpense = typeof expenseRow.$inferSelect;

const preservedExpense = (row: SavedExpense): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(row).filter(
        ([field]) => field !== "purchaseId" && field !== "updatedAt",
      ),
    ),
    (_field, value) => (typeof value === "bigint" ? value.toString() : value),
  );

export type ReimportDecision = {
  channel: "assignment" | "rejection";
  kind: "set" | "reject";
  subject: string;
  field?: string;
  value?: typeof decision.$inferInsert.value;
};

type Proof = {
  scopeKey: string;
  observationId: string;
  priorPurchaseId: PurchaseId;
  expenses: { id: SavedExpense["id"]; cost: bigint | null; snapshot: string }[];
};

const reimportPurchaseValueSchema = z.object({
  purchaseId: z.string(),
  observationId: z.string(),
  priorPurchaseId: z.string(),
});

function parseReimportPurchaseValue(value: unknown): {
  purchaseId: PurchaseId;
  observationId: string;
  priorPurchaseId: string;
} | null {
  const parsed = reimportPurchaseValueSchema.safeParse(value);
  if (!parsed.success) return null;
  return {
    purchaseId: parseEntityId("purchase", parsed.data.purchaseId),
    observationId: parsed.data.observationId,
    priorPurchaseId: parsed.data.priorPurchaseId,
  };
}

/**
 * Runs inside the import commit's money lock; records an explicit `reimport`
 * Decision when an observation's prior accepted Purchase was soft-deleted
 * (not merged) and captures spending proofs for any detached proven items.
 */
export async function prepareDeletedPurchaseReimport(
  db: Database,
  observations: readonly (typeof sourceOrderObservation.$inferSelect)[],
): Promise<{ decisions: ReimportDecision[]; proofs: Proof[] }> {
  const decisions: ReimportDecision[] = [];
  const proofs: Proof[] = [];
  if (!observations.length) return { decisions, proofs };
  const q = getDb(db);

  const scopesByObs = new Map<string, string>();
  const scopeSubjects: string[] = [];
  for (const obs of observations) {
    const scopeKey = orderEventKey(obs);
    scopesByObs.set(obs.id, scopeKey);
    scopeSubjects.push(`purchaseEvent:${scopeKey}`);
  }

  const scopeDecisions = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        inArray(decision.subject, [...new Set(scopeSubjects)]),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  const reimportOwnersByObs = new Map<string, PurchaseId[]>();
  const seenLineRecords = new Set<string>();
  const lineRecordByScope = new Map<string, Map<string, string>>();
  for (const row of scopeDecisions) {
    if (row.field === "reimport-purchase" && row.kind === "set") {
      const parsed = parseReimportPurchaseValue(row.value);
      if (parsed) {
        const list = reimportOwnersByObs.get(parsed.observationId) ?? [];
        list.push(parsed.purchaseId);
        reimportOwnersByObs.set(parsed.observationId, list);
      }
    } else if (row.field?.startsWith("line-record:")) {
      const key = JSON.stringify([row.subject, row.field]);
      if (seenLineRecords.has(key)) continue;
      seenLineRecords.add(key);
      if (row.kind !== "set" || typeof row.value !== "string") continue;
      const scopeKey = row.subject.slice("purchaseEvent:".length);
      let map = lineRecordByScope.get(scopeKey);
      if (!map) {
        map = new Map();
        lineRecordByScope.set(scopeKey, map);
      }
      map.set(row.field, row.value);
    }
  }

  const allCandidatePurchaseIds = [
    ...new Set(
      observations.flatMap((obs) => [
        ...(reimportOwnersByObs.get(obs.id) ?? []),
        ...(obs.purchaseId ? [obs.purchaseId] : []),
      ]),
    ),
  ];
  if (!allCandidatePurchaseIds.length) return { decisions, proofs };

  const purchaseRows = await q
    .select({
      id: purchase.id,
      date: purchase.date,
      deletedAt: purchase.deletedAt,
      mergedIntoId: entityIdentity.mergedIntoId,
    })
    .from(purchase)
    .leftJoin(entityIdentity, eq(entityIdentity.id, purchase.id))
    .where(inArray(purchase.id, allCandidatePurchaseIds));

  const mergedTargets = purchaseRows
    .map((r) => r.mergedIntoId)
    .filter((id): id is string => id !== null);
  const mergedLiveSet = new Set<string>();
  if (mergedTargets.length) {
    const liveMerged = await q
      .select({ id: purchase.id })
      .from(purchase)
      .where(
        and(
          inArray(
            purchase.id,
            mergedTargets.map((id) => parseEntityId("purchase", id)),
          ),
          notDeleted(purchase),
        ),
      );
    for (const row of liveMerged) mergedLiveSet.add(row.id);
  }

  const purchaseById = new Map(purchaseRows.map((row) => [row.id, row]));

  const allLineExpenseIds = [
    ...new Set(
      [...lineRecordByScope.values()].flatMap((m) =>
        [...m.values()].map((id) => parseEntityId("expense", id)),
      ),
    ),
  ];
  const liveLineExpenses = allLineExpenseIds.length
    ? await q
        .select()
        .from(expense)
        .where(and(inArray(expense.id, allLineExpenseIds), notDeleted(expense)))
    : [];
  const expenseById = new Map(liveLineExpenses.map((row) => [row.id, row]));

  for (const observation of observations) {
    const scopeKey = scopesByObs.get(observation.id)!;
    if (proofs.some((row) => row.scopeKey === scopeKey)) continue;

    // Candidate owners newest first (reimport-purchase rows, then original observation.purchaseId).
    const owners = [
      ...(reimportOwnersByObs.get(observation.id) ?? []),
      ...(observation.purchaseId ? [observation.purchaseId] : []),
    ];
    if (!owners.length) continue;

    // If any owner (or its merge survivor) is still live, this is a normal replay.
    const hasLiveOwner = owners.some((id) => {
      const row = purchaseById.get(id);
      if (!row) return false;
      if (row.deletedAt === null) return true;
      return row.mergedIntoId !== null && mergedLiveSet.has(row.mergedIntoId);
    });
    if (hasLiveOwner) continue;

    // Pick the newest soft-deleted, non-merged owner.
    const latestDeleted = owners
      .map((id) => purchaseById.get(id))
      .find(
        (row) => row && row.deletedAt !== null && row.mergedIntoId === null,
      );
    if (!latestDeleted) continue;

    decisions.push({
      channel: "assignment",
      kind: "set",
      subject: `purchaseEvent:${scopeKey}`,
      field: "reimport",
      value: {
        priorPurchaseId: latestDeleted.id,
        observationId: observation.id,
      },
    });

    const booking = orderBookingInput(observation, {
      purchaseDate: latestDeleted.date,
      receivedAt: null,
    });
    if (!booking.policy.writesLines || booking.refund) continue;

    const lineRecords = lineRecordByScope.get(scopeKey);
    if (!lineRecords?.size) continue;

    const matched = booking.lines.map((line) => {
      const field = `line-record:${line.binding?.stableLineId ?? line.lineIndex}`;
      const expId = lineRecords.get(field);
      return expId
        ? expenseById.get(parseEntityId("expense", expId))
        : undefined;
    });
    const scopeLiveExpenses = [...lineRecords.values()]
      .map((id) => expenseById.get(parseEntityId("expense", id)))
      .filter((row): row is SavedExpense => row !== undefined);

    const reclaimed = reclaimableLineRecords(
      matched,
      booking.lines.length,
      scopeLiveExpenses.length,
    );
    if (!reclaimed) continue;

    proofs.push({
      scopeKey,
      observationId: observation.id,
      priorPurchaseId: latestDeleted.id,
      expenses: reclaimed.map((item) => ({
        id: item.id,
        cost: item.cost,
        snapshot: preservedExpense(item),
      })),
    });
  }

  return { decisions, proofs };
}

/** Refuse publication unless the replacement retained every proven Expense and cent. */
export async function verifyDeletedPurchaseReimport(
  db: Database,
  proofs: readonly Proof[],
): Promise<void> {
  if (!proofs.length) return;
  const q = getDb(db);
  const rows = await q
    .select()
    .from(expense)
    .where(
      inArray(
        expense.id,
        proofs.flatMap((proof) => proof.expenses.map((item) => item.id)),
      ),
    );
  const reimportRows = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        eq(decision.field, "reimport-purchase"),
        eq(decision.kind, "set"),
        inArray(
          decision.subject,
          proofs.map((proof) => `purchaseEvent:${proof.scopeKey}`),
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  for (const proof of proofs) {
    const replacementDecision = reimportRows
      .map((r) => parseReimportPurchaseValue(r.value))
      .find(
        (v) =>
          v !== null &&
          v.observationId === proof.observationId &&
          v.priorPurchaseId === proof.priorPurchaseId,
      );
    const replacementPurchaseId = replacementDecision?.purchaseId ?? null;
    if (
      !replacementPurchaseId ||
      proof.expenses.some(
        (item) =>
          !rows.some(
            (row) =>
              row.id === item.id &&
              row.cost === item.cost &&
              preservedExpense(row) === item.snapshot &&
              row.purchaseId === replacementPurchaseId &&
              row.deletedAt === null,
          ),
      )
    ) {
      throw new Error(
        "Reimport must preserve the proven Expense identities and spending",
      );
    }
  }
}

/**
 * A reimport may reclaim its prior item spending only when every line maps to
 * its own live Expense that no Purchase holds, and the scope has no extra live
 * line records. Returns the reclaimed Expenses in line order, or null.
 */
export function reclaimableLineRecords<
  T extends { id: string; purchaseId: string | null },
>(
  matched: readonly (T | undefined)[],
  lineCount: number,
  liveCount: number,
): T[] | null {
  const reclaimed = matched.filter(
    (item): item is T => item !== undefined && item.purchaseId === null,
  );
  return reclaimed.length === matched.length &&
    new Set(reclaimed.map((item) => item.id)).size === lineCount &&
    liveCount === lineCount
    ? reclaimed
    : null;
}
