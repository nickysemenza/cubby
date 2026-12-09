import { and, asc, eq, isNull, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  needsYouQuestion,
  needsYouQuestionStatus,
  type NeedsYouQuestionAction,
  type NeedsYouQuestionKind,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";

export type UpsertNeedsYouQuestionInput = {
  dedupeKey: string;
  kind: NeedsYouQuestionKind;
  clusterKey: string;
  prompt: string;
  primaryEntity: string;
  primaryEntityId: string;
  primaryShortcode: string;
  secondaryEntity?: string | null;
  secondaryEntityId?: string | null;
  secondaryShortcode?: string | null;
  memberPartyId?: string | null;
  actions: readonly NeedsYouQuestionAction[];
  metadata?: Record<string, unknown> | null;
};

/**
 * Idempotently opens or refreshes a `NeedsYouQuestion` by `dedupeKey`.
 * Never re-opens a question that a member has already answered or dismissed.
 */
export async function upsertNeedsYouQuestion(
  db: Database,
  input: UpsertNeedsYouQuestionInput,
): Promise<NeedsYouQuestionRow | null> {
  const rows = await repositoryQueries(db)
    .insert(needsYouQuestion)
    .values({
      dedupeKey: input.dedupeKey,
      kind: input.kind,
      status: needsYouQuestionStatus.enum.open,
      clusterKey: input.clusterKey,
      prompt: input.prompt,
      primaryEntity: input.primaryEntity,
      primaryEntityId: input.primaryEntityId,
      primaryShortcode: input.primaryShortcode,
      secondaryEntity: input.secondaryEntity ?? null,
      secondaryEntityId: input.secondaryEntityId ?? null,
      secondaryShortcode: input.secondaryShortcode ?? null,
      memberPartyId: input.memberPartyId ?? null,
      actions: [...input.actions],
      metadata: input.metadata ?? null,
    })
    .onConflictDoUpdate({
      target: needsYouQuestion.dedupeKey,
      set: {
        clusterKey: input.clusterKey,
        prompt: input.prompt,
        primaryEntity: input.primaryEntity,
        primaryEntityId: input.primaryEntityId,
        primaryShortcode: input.primaryShortcode,
        secondaryEntity: input.secondaryEntity ?? null,
        secondaryEntityId: input.secondaryEntityId ?? null,
        secondaryShortcode: input.secondaryShortcode ?? null,
        memberPartyId: input.memberPartyId ?? null,
        actions: [...input.actions],
        metadata: input.metadata ?? null,
        updatedAt: new Date(),
      },
      setWhere: eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
    })
    .returning();
  return rows[0] ?? null;
}

/** Closes an open question automatically when later evidence settles it. */
export async function dismissNeedsYouByDedupeKey(
  db: Database,
  dedupeKey: string,
): Promise<number> {
  const rows = await repositoryQueries(db)
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(needsYouQuestion.dedupeKey, dedupeKey),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    )
    .returning({ id: needsYouQuestion.id });
  return rows.length;
}

/** Closes every open question targeting a specific entity record. */
export async function dismissNeedsYouForRecord(
  db: Database,
  entity: string,
  entityId: string,
): Promise<number> {
  const rows = await repositoryQueries(db)
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        or(
          and(
            eq(needsYouQuestion.primaryEntity, entity),
            eq(needsYouQuestion.primaryEntityId, entityId),
          ),
          and(
            eq(needsYouQuestion.secondaryEntity, entity),
            eq(needsYouQuestion.secondaryEntityId, entityId),
          ),
        ),
      ),
    )
    .returning({ id: needsYouQuestion.id });
  return rows.length;
}

/** Reads open `NeedsYouQuestion` rows visible to the calling member, oldest first. */
export async function listOpenNeedsYouQuestions(
  db: Database,
  options?: {
    memberPartyId?: string | null;
    clusterKey?: string | null;
    limit?: number;
    offset?: number;
  },
): Promise<NeedsYouQuestionRow[]> {
  const conditions = [
    eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
  ];
  if (options?.memberPartyId) {
    conditions.push(
      or(
        isNull(needsYouQuestion.memberPartyId),
        eq(needsYouQuestion.memberPartyId, options.memberPartyId),
      )!,
    );
  }
  if (options?.clusterKey) {
    conditions.push(eq(needsYouQuestion.clusterKey, options.clusterKey));
  }
  return repositoryQueries(db)
    .select()
    .from(needsYouQuestion)
    .where(and(...conditions))
    .orderBy(asc(needsYouQuestion.createdAt), asc(needsYouQuestion.id))
    .limit(options?.limit ?? 100)
    .offset(options?.offset ?? 0);
}

/** Counts open `NeedsYouQuestion` rows and distinct clusters visible to the member. */
export async function countOpenNeedsYouQuestions(
  db: Database,
  memberPartyId?: string | null,
): Promise<{ count: number; clusterCount: number }> {
  const conditions = [
    eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
  ];
  if (memberPartyId) {
    conditions.push(
      or(
        isNull(needsYouQuestion.memberPartyId),
        eq(needsYouQuestion.memberPartyId, memberPartyId),
      )!,
    );
  }
  const [row] = await repositoryQueries(db)
    .select({
      count: sql<number>`count(*)::int`,
      clusterCount: sql<number>`count(DISTINCT ${needsYouQuestion.clusterKey})::int`,
    })
    .from(needsYouQuestion)
    .where(and(...conditions));
  return {
    count: row?.count ?? 0,
    clusterCount: row?.clusterCount ?? 0,
  };
}

/** Marks a question answered by a member. */
export async function markNeedsYouAnswered(
  db: Database,
  input: {
    id: string;
    actionId: string;
    userId: string;
  },
): Promise<NeedsYouQuestionRow | null> {
  const [row] = await repositoryQueries(db)
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.answered,
      answeredActionId: input.actionId,
      answeredByUserId: input.userId,
      answeredAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(needsYouQuestion.id, input.id),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    )
    .returning();
  return row ?? null;
}
