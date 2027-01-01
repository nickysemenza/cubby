import type { ActorContext } from "@cubby/schemas/context";
import { purchaseSeparationPreview } from "@cubby/schemas/financial-booking";
import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import {
  validateSavepoint,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decision } from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import { readCurrentAssignmentValue } from "./current-assignment-value";
import { decisionActor } from "./itemization-undo";

export type PurchaseSeparationTarget = {
  survivorPurchaseId: PurchaseId;
} & (
  | { kind: "merge"; receiptId: string }
  | { kind: "fold"; reconcileId: string }
);

export type PurchaseSeparationInverse = {
  /** Read the exact receipt and its relevant revision under the lock. */
  prepare: (tx: Database) => Promise<{
    /** Include every affected pre-existing Purchase, even retired donors. */
    donorPurchaseIds: readonly PurchaseId[];
    revision: unknown;
  }>;
  /** Run the existing inverse on the supplied, transaction-bound handle. */
  run: (tx: Database) => Promise<{
    /** Any ID outside the prepared scope must be a newly created Purchase. */
    restoredPurchaseIds: readonly PurchaseId[];
    replayed: boolean;
    /** Stable outcome details beyond the Purchase, Expense and allocation rows. */
    revision?: unknown;
  }>;
};

type PurchaseSeparationPreview = z.output<typeof purchaseSeparationPreview>;

const committedSeparation = purchaseSeparationPreview.extend({
  actor: z.hash("sha256"),
  restoredPurchaseIds: z.array(
    z.uuid().transform((id) => parseEntityId("purchase", id)),
  ),
});

type SeparationCommit = Omit<z.output<typeof committedSeparation>, "actor"> & {
  replayed: boolean;
};

const stale = (
  message = "This purchase separation changed since preview. Review the current result before separating.",
) => createAppError("RECORD_WORK_STALE", message);
const hash = (value: unknown) => sha256CanonicalJson(jsonSnapshot.parse(value));

// The HTTP mutation can gain a receiptRunId after its unkeyed preview.
// Use the verified identity shared by both calls.
const hashActor = (actor: ActorContext) =>
  hash({
    userId: actor.userId,
    channel: actor.channel,
    agentId: actor.agentId ?? null,
    oauthClientId: actor.oauthClientId,
    deviceId: actor.deviceId,
    deviceInstallId: actor.deviceInstallId,
    runId: actor.runId,
    generation: actor.generation ?? null,
  });

type PurchaseState = {
  id: PurchaseId;
  live: boolean;
  purchase: string;
  expenses: string;
  allocations: string;
  minor: string;
};

/**
 * Keep PostgreSQL's exact numeric values as text. The before image includes
 * write times. The after image excludes write times and normalizes generated
 * identities for the standalone booking an open-order join can recreate.
 */
async function readPurchaseState(
  db: Database,
  fixedIds: readonly PurchaseId[],
  freshIds?: readonly PurchaseId[],
): Promise<PurchaseState[]> {
  const before = freshIds === undefined;
  const q = repositoryQueries(db);
  const result = await q.execute<PurchaseState>(sql`
    SELECT p.id, ${notDeleted("p")} AS live,
      (CASE WHEN ${before} THEN to_jsonb(p)
        WHEN p.id = ANY(${columnArrayParam(freshIds ?? [])})
          THEN to_jsonb(p) - ${textArrayParam(["id", "shortcode", "createdAt", "updatedAt", "deletedAt"])}
        ELSE to_jsonb(p) - ARRAY['createdAt', 'updatedAt', 'deletedAt']
      END)::text AS purchase,
      coalesce(lines.state, '[]') AS expenses,
      coalesce(allocations.state, '[]') AS allocations,
      CASE WHEN ${notDeleted("p")} THEN lines.minor ELSE '0' END AS minor
    FROM "Purchase" p
    CROSS JOIN LATERAL (
      SELECT
        jsonb_agg(line.state ORDER BY line.state)::text AS state,
        coalesce(sum(line.cost) FILTER (WHERE line.actual), 0)::text AS minor
      FROM (
        SELECT e."costMinor" AS cost, ${sql.raw(actualExpenseSql("e"))} AS actual,
          CASE WHEN ${before} THEN to_jsonb(e)
            WHEN p.id = ANY(${columnArrayParam(freshIds ?? [])})
              THEN to_jsonb(e) - ${textArrayParam(["id", "shortcode", "purchaseId", "createdAt", "updatedAt"])}
            ELSE to_jsonb(e) - ARRAY['createdAt', 'updatedAt']
          END AS state
        FROM "Expense" e
        WHERE e."purchaseId" = p.id AND ${notDeleted("e")}
      ) line
    ) lines
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(allocation.state ORDER BY allocation.state)::text AS state
      FROM (
        SELECT CASE WHEN ${before} THEN to_jsonb(a)
          WHEN p.id = ANY(${columnArrayParam(freshIds ?? [])})
            THEN to_jsonb(a) - ARRAY['id', 'purchaseId', 'createdAt', 'updatedAt']
          ELSE to_jsonb(a) - ARRAY['createdAt', 'updatedAt']
        END AS state
        FROM "FinancialTransactionAllocation" a
        WHERE a."purchaseId" = p.id AND ${notDeleted("a")}
      ) allocation
    ) allocations
    -- includes-deleted: a separation may restore retired donor purchases.
    WHERE p.id = ANY(${columnArrayParam([...fixedIds, ...(freshIds ?? [])])})
    ORDER BY p.id
  `);
  return result.rows;
}

const total = (rows: readonly PurchaseState[]) =>
  rows.reduce((sum, row) => sum + BigInt(row.minor), 0n).toString();

const completionField = "purchaseSeparation";
const completionSlot = (target: PurchaseSeparationTarget) =>
  `${target.kind}:${target.kind === "merge" ? target.receiptId : target.reconcileId}`;
const completionSubject = (target: PurchaseSeparationTarget) =>
  `${completionField}:${target.survivorPurchaseId}`;

async function readCompletion(db: Database, target: PurchaseSeparationTarget) {
  const value = await readCurrentAssignmentValue(
    db,
    completionSubject(target),
    completionSlot(target),
  );
  return value === undefined ? undefined : committedSeparation.parse(value);
}

async function evaluate(
  tx: Database,
  target: PurchaseSeparationTarget,
  actorHash: string,
  inverse: PurchaseSeparationInverse,
  expectedState?: string,
) {
  const { donorPurchaseIds, revision } = await inverse.prepare(tx);
  const fixedIds = [
    ...new Set([target.survivorPurchaseId, ...donorPurchaseIds]),
  ].sort();
  const before = await readPurchaseState(tx, fixedIds);
  if (!before.some((row) => row.id === target.survivorPurchaseId && row.live))
    throw stale("The surviving purchase is no longer live.");

  const beforeMinor = total(before);
  const prefix = `v1.${await hash([target, actorHash, fixedIds, revision, before, beforeMinor])}.`;
  if (expectedState !== undefined && !expectedState.startsWith(prefix))
    throw stale();

  const outcome = await inverse.run(tx);
  if (outcome.replayed)
    throw stale("This purchase separation was already applied.");
  await validateSavepoint(tx);

  const restoredPurchaseIds = [...new Set(outcome.restoredPurchaseIds)].sort();
  const freshIds = restoredPurchaseIds.filter((id) => !fixedIds.includes(id));
  const after = await readPurchaseState(tx, fixedIds, freshIds);
  const liveIds = new Set(after.filter((row) => row.live).map((row) => row.id));
  if (restoredPurchaseIds.some((id) => !liveIds.has(id)))
    throw stale("The inverse did not restore all reported purchases.");

  const stable = after.filter((row) => fixedIds.includes(row.id));
  const fresh = await Promise.all(
    after
      .filter((row) => freshIds.includes(row.id))
      .map(({ purchase, expenses, allocations, minor }) =>
        hash([purchase, expenses, allocations, minor]),
      ),
  );
  const restoredFixedIds = restoredPurchaseIds.filter((id) =>
    fixedIds.includes(id),
  );
  const afterMinor = total(after);
  const suffix = await hash([
    stable,
    fresh.sort(),
    restoredFixedIds,
    outcome.revision,
    afterMinor,
  ]);
  const preview = { beforeMinor, afterMinor, expectedState: prefix + suffix };
  if (expectedState !== undefined && expectedState !== preview.expectedState)
    throw stale();
  return { ...preview, restoredPurchaseIds };
}

/** Run and validate the real inverse, discarding its rows and commit effects. */
export function previewPurchaseSeparation(
  db: Database,
  target: PurchaseSeparationTarget,
  actor: ActorContext,
  inverse: PurchaseSeparationInverse,
): Promise<PurchaseSeparationPreview> {
  return withMoneyLock(db, async (locked) => {
    const actorHash = await hashActor(actor);
    const rolledBack = new Error("Purchase separation preview completed");
    let preview: PurchaseSeparationPreview | undefined;
    try {
      await withTransactionDatabase(locked, async (tx) => {
        const { beforeMinor, afterMinor, expectedState } = await evaluate(
          tx,
          target,
          actorHash,
          inverse,
        );
        preview = { beforeMinor, afterMinor, expectedState };
        throw rolledBack;
      });
    } catch (error) {
      if (error === rolledBack && preview) return preview;
      throw error;
    }
    throw new Error("Purchase separation preview did not roll back");
  });
}

/**
 * Recheck the preview and commit the inverse and its completion together.
 * A managed savepoint also protects callers that catch a stale error inside
 * their own money-lock transaction.
 */
export function commitPurchaseSeparation(
  db: Database,
  target: PurchaseSeparationTarget,
  actor: ActorContext,
  expectedState: string,
  inverse: PurchaseSeparationInverse,
): Promise<SeparationCommit> {
  return withMoneyLock(db, async (locked) => {
    const actorHash = await hashActor(actor);
    const completed = await readCompletion(locked, target);
    if (completed) {
      const { actor: completedActor, ...result } = completed;
      if (
        completedActor !== actorHash ||
        result.expectedState !== expectedState
      )
        throw stale("This purchase separation was already applied.");
      return { ...result, replayed: true };
    }
    return withTransactionDatabase(locked, async (tx) => {
      const result = await evaluate(
        tx,
        target,
        actorHash,
        inverse,
        expectedState,
      );
      // Keep retry metadata out of Purchase assignment slots: an earlier merge
      // or fold may still have a dependency check on the Purchase's decisions.
      await repositoryQueries(tx)
        .insert(decision)
        .values({
          ...decisionActor(actor),
          channel: "assignment",
          kind: "set",
          subject: completionSubject(target),
          slot: completionSlot(target),
          field: completionField,
          value: { ...result, actor: actorHash },
        });
      return { ...result, replayed: false };
    });
  });
}
