import type { ActorContext } from "@cubby/schemas/context";
import type {
  FinancialAccountId,
  SourceTransactionRecordId,
} from "@cubby/schemas/identifiers";
import type {
  SourceTransactionRecordDisposition,
  SourceTransactionRecordDispositionReason,
} from "@cubby/schemas/source-transaction-record-fields";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { isEqual } from "es-toolkit";

import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import {
  sourceObservationColumns,
  sourceObservationFacts,
  sourceObservationsForPage,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction, unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  sourceTransactionRecord,
  financialTransaction,
  financialAccount,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";

export type SourceJudgmentPatch = {
  accountId?: FinancialAccountId | null;
  disposition?: SourceTransactionRecordDisposition;
  dispositionReason?: SourceTransactionRecordDispositionReason | null;
  dispositionNote?: string | null;
  supersededByRowId?: SourceTransactionRecordId | null;
  notes?: string | null;
};

/** Explicit replacement decisions need cycle protection, never owner/state inheritance. */
async function replacementDecisionClosure(
  tx: DrizzleTransaction,
  ids: readonly SourceTransactionRecordId[],
) {
  if (!ids.length) return [];
  const rows = await unwrapDb(tx).execute<{
    id: SourceTransactionRecordId;
    eventId: string | null;
  }>(
    sql`
    WITH RECURSIVE decisions AS (
      SELECT r.id, r."eventId", r."supersededByRowId", ARRAY[r.id] AS visited FROM ${sourceObservationFacts} r
      WHERE r.id = ANY(${uuidArrayParam(ids)})
      UNION ALL
      SELECT r.id, r."eventId", r."supersededByRowId", decisions.visited || r.id
      FROM decisions JOIN ${sourceObservationFacts} r ON r.id = decisions."supersededByRowId"
      WHERE NOT r.id = ANY(decisions.visited)
    ) SELECT DISTINCT id, "eventId" FROM decisions`,
    "objects",
  );
  return rows;
}

/** Member annotations and occurrence judgments are independent decision slots. */
export async function updateSourceObservationJudgments(
  tx: DrizzleTransaction,
  ids: readonly SourceTransactionRecordId[],
  patch: SourceJudgmentPatch,
  actor: ActorContext,
): Promise<{ affected: number }> {
  if (!ids.length || Object.values(patch).every((value) => value === undefined))
    return { affected: 0 };
  return withMoneyLock(databaseForTransaction(tx), async (database) => {
    const q = unwrapDb(database);
    const selected = await q
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          inArray(sourceTransactionRecord.id, [...ids]),
          isNull(sourceTransactionRecord.deletedAt),
        ),
      );
    if (selected.length !== new Set(ids).size)
      throw createAppError(
        "REFERENCED_RECORD_MISSING",
        "A source observation is no longer live.",
      );
    const owners = await q
      .select()
      .from(sourceTransactionRecord)
      .where(
        inArray(sourceTransactionRecord.id, [
          ...new Set(selected.map((row) => row.eventId)),
        ]),
      );
    const [successor] = patch.supersededByRowId
      ? await q
          .select()
          .from(sourceTransactionRecord)
          .where(
            and(
              eq(sourceTransactionRecord.id, patch.supersededByRowId),
              isNull(sourceTransactionRecord.deletedAt),
            ),
          )
      : [];
    if (
      patch.supersededByRowId &&
      (!successor || selected.some((row) => row.source !== successor.source))
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "A replacement observation must be live and belong to the same source.",
      );
    if (successor) {
      const restoresVersion = selected.some(
        (row) => row.eventId === successor.eventId,
      );
      // Choosing a version releases its outgoing observation and owner replacements.
      const chain = restoresVersion
        ? []
        : await replacementDecisionClosure(tx, [successor.id]);
      const crossOwnerIds = new Set(
        selected.flatMap((row) =>
          row.eventId === successor.eventId ? [] : [row.eventId],
        ),
      );
      // Follow persisted owner edges independently of per-observation annotations.
      const ownerChain =
        !restoresVersion && crossOwnerIds.size
          ? await q.execute<{ id: SourceTransactionRecordId }>(
              sql`
            WITH RECURSIVE owners(id) AS (
              SELECT ${successor.eventId}::uuid
              UNION
              SELECT r."supersededByEventId"
              FROM ${sourceTransactionRecord} r JOIN owners ON owners.id = r.id
              WHERE r."supersededByEventId" IS NOT NULL
            ) SELECT id FROM owners`,
              "objects",
            )
          : [];
      if (
        selected.some(
          (row) =>
            row.id === successor.id ||
            chain.some((member) => member.id === row.id),
        ) ||
        ownerChain.some(({ id }) => crossOwnerIds.has(id))
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Source replacement cannot link to itself or form a cycle.",
        );
    }
    if (patch.accountId !== undefined) {
      if (patch.accountId) {
        const [account] = await q
          .select({ id: financialAccount.id })
          .from(financialAccount)
          .where(
            and(
              eq(financialAccount.id, patch.accountId),
              isNull(financialAccount.deletedAt),
            ),
          );
        if (!account)
          throw createAppError(
            "REFERENCED_RECORD_MISSING",
            "The source account is no longer live.",
          );
      }
      const acceptedIds = owners.flatMap((owner) =>
        owner.acceptedTransactionId ? [owner.acceptedTransactionId] : [],
      );
      const accepted = acceptedIds.length
        ? await q
            .select()
            .from(financialTransaction)
            .where(inArray(financialTransaction.id, acceptedIds))
        : [];
      if (accepted.some((row) => row.accountId !== patch.accountId))
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Detach accepted source evidence before changing its resolved account.",
        );
    }
    const before = await q
      .select(sourceObservationColumns)
      .from(
        sql`${sourceObservationsForPage([...ids])} "SourceTransactionRecord"`,
      );
    const actorKind =
      actor.channel === "system"
        ? ("system" as const)
        : actor.agentId
          ? ("agent" as const)
          : ("member" as const);
    const actorId = actor.agentId ?? actor.userId;
    const decisions: (typeof decision.$inferInsert)[] = [];
    for (const owner of owners) {
      const values = {
        accountId: patch.accountId,
        disposition: patch.disposition,
        dispositionReason: patch.dispositionReason,
        dispositionNote: patch.dispositionNote,
        ...(patch.supersededByRowId !== undefined
          ? successor?.eventId === owner.id
            ? {
                currentObservationId: successor.id,
                reviewState:
                  owner.reviewState === "revision_order_unknown"
                    ? "ready"
                    : undefined,
                supersededByRowId: null,
              }
            : { supersededByRowId: successor?.id ?? null }
          : {}),
      };
      for (const [field, value] of Object.entries(values))
        if (value !== undefined)
          decisions.push({
            channel: "assignment",
            kind: "set",
            subject: `bank:${owner.id}`,
            slot: field,
            field,
            value,
            other: null,
            actorKind,
            actorId,
          });
    }
    for (const row of selected) {
      if (patch.notes !== undefined)
        decisions.push({
          channel: "assignment",
          kind: "set",
          subject: `sourceObservation:${row.id}`,
          slot: "notes",
          field: "notes",
          value: patch.notes,
          other: null,
          actorKind,
          actorId,
        });
      if (successor?.eventId === row.eventId)
        decisions.push({
          channel: "assignment",
          kind: "set",
          subject: `sourceObservation:${row.id}`,
          slot: "supersededByObservationId",
          field: "supersededByObservationId",
          value: successor.id,
          other: null,
          actorKind,
          actorId,
        });
    }
    // A version chosen again, or released, is no longer replaced by the one
    // that once stood for it.
    const restored =
      patch.supersededByRowId === null
        ? selected.map((row) => row.id)
        : successor && owners.some((owner) => owner.id === successor.eventId)
          ? [successor.id]
          : [];
    if (restored.length)
      for (const { subject } of await q
        .select({ subject: decisionCurrentState.subject })
        .from(decisionCurrentState)
        .where(
          and(
            inArray(
              decisionCurrentState.subject,
              restored.map((id) => `sourceObservation:${id}`),
            ),
            eq(decisionCurrentState.channel, "assignment"),
            eq(decisionCurrentState.slot, "supersededByObservationId"),
            eq(decisionCurrentState.kind, "set"),
          ),
        ))
        decisions.push({
          channel: "assignment",
          kind: "none",
          subject,
          slot: "supersededByObservationId",
          field: "supersededByObservationId",
          value: null,
          other: null,
          actorKind,
          actorId,
        });
    if (decisions.length) {
      await q.insert(decision).values(decisions);
    }
    const resolutions = owners
      .map((owner) => {
        const same = successor?.eventId === owner.id;
        const values = {
          accountId: patch.accountId,
          disposition: patch.disposition,
          dispositionReason: patch.dispositionReason,
          dispositionNote: patch.dispositionNote,
          ...(patch.supersededByRowId !== undefined
            ? same
              ? {
                  currentObservationId: successor.id,
                  supersededByEventId: null,
                  replacementObservationId: null,
                  reviewState:
                    owner.reviewState === "revision_order_unknown"
                      ? "ready"
                      : undefined,
                }
              : {
                  supersededByEventId: successor?.eventId ?? null,
                  replacementObservationId: successor?.id ?? null,
                }
            : {}),
        };
        const set = Object.fromEntries(
          Object.entries(values).filter(([, value]) => value !== undefined),
        );
        return { owner, set };
      })
      .filter(({ owner, set }) => {
        const before = new Map(Object.entries(owner));
        return Object.entries(set).some(
          ([field, value]) => before.get(field) !== value,
        );
      });
    for (const { owner, set } of resolutions)
      await q
        .update(sourceTransactionRecord)
        .set({ ...set, version: owner.version + 1 })
        .where(eq(sourceTransactionRecord.id, owner.id));
    for (const owner of owners) {
      const targetObsId =
        patch.supersededByRowId !== undefined && successor?.eventId === owner.id
          ? successor.id
          : (owner.currentObservationId ?? owner.id);
      await reconcileBankTransaction(database, targetObsId, { actor });
    }
    const after = await q
      .select(sourceObservationColumns)
      .from(
        sql`${sourceObservationsForPage([...ids])} "SourceTransactionRecord"`,
      );
    return {
      affected: after.filter((row) => {
        const previous = before.find((value) => value.id === row.id);
        return !isEqual(previous, row);
      }).length,
    };
  });
}
