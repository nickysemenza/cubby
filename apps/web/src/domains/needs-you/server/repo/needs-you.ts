import { entityRoster, shortcodeEntities } from "@cubby/schemas/entity-roster";
import type { NeedsYouDomain } from "@cubby/schemas/needs-you";
import {
  and,
  eq,
  getTableColumns,
  gte,
  inArray,
  like,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";

import { openRepairAsks } from "~/domains/retailer-capture/server/repo/repair-ask";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  isRepairQuestion,
  openQuestionForMember,
  needsYouQuestion,
  needsYouQuestionStatus,
  needsYouQuestionUrgency,
  type NeedsYouQuestionAction,
  type NeedsYouQuestionKind,
  type NeedsYouQuestionRow,
  type NeedsYouQuestionUrgency,
} from "~/server/db/tables/needs-you";

export type UpsertNeedsYouQuestionInput = {
  dedupeKey: string;
  kind: NeedsYouQuestionKind;
  /** Badge band; defaults to the quiet `missing_fact`. */
  urgency?: NeedsYouQuestionUrgency;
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
  const urgency = input.urgency ?? needsYouQuestionUrgency.enum.missing_fact;
  const rows = await repositoryQueries(db)
    .insert(needsYouQuestion)
    .values({
      dedupeKey: input.dedupeKey,
      kind: input.kind,
      status: needsYouQuestionStatus.enum.open,
      urgency,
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
        urgency,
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

/**
 * The `dedupeKey`s among `keys` that already name a question in any status,
 * so a sweep spends its budget only on questions it has never asked. With
 * `openSince`, an open question last written before it is left out.
 */
export async function existingNeedsYouDedupeKeys(
  db: Database,
  keys: readonly string[],
  openSince?: Date,
): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await repositoryQueries(db)
    .select({ dedupeKey: needsYouQuestion.dedupeKey })
    .from(needsYouQuestion)
    .where(
      and(
        inArray(needsYouQuestion.dedupeKey, [...keys]),
        openSince &&
          or(
            ne(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
            gte(needsYouQuestion.updatedAt, openSince),
          ),
      ),
    );
  return new Set(rows.map((row) => row.dedupeKey));
}

/** Closes an open question automatically when later evidence settles it. */
export async function dismissNeedsYouByDedupeKey(
  db: Database,
  dedupeKey: string,
): Promise<number> {
  return dismissNeedsYouByDedupeKeys(db, [dedupeKey]);
}
export async function dismissNeedsYouByDedupeKeys(
  db: Database,
  keys: readonly string[],
): Promise<number> {
  return (await closeNeedsYouQuestions(db, keys)).length;
}

/** Closes the open ones and says which, for {@link reopenNeedsYouQuestion}. */
export async function closeNeedsYouQuestions(
  db: Database,
  keys: readonly string[],
) {
  const rows = await repositoryQueries(db)
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(
      and(
        sql`${needsYouQuestion.dedupeKey} = ANY(${textArrayParam(keys)})`,
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    )
    .returning({
      id: needsYouQuestion.id,
      updatedAt: needsYouQuestion.updatedAt,
    });
  return rows.map(({ id, updatedAt }) => ({
    id,
    updatedAt: updatedAt.toISOString(),
  }));
}

/**
 * Notes the open questions about these records. The returned step says which
 * a write has closed since, for {@link reopenNeedsYouQuestion}.
 */
export async function watchNeedsYouQuestions(
  db: Database,
  recordIds: readonly string[],
) {
  const read = (
    which: SQL | undefined,
    status: NeedsYouQuestionRow["status"],
  ) =>
    repositoryQueries(db)
      .select({
        id: needsYouQuestion.id,
        updatedAt: needsYouQuestion.updatedAt,
      })
      .from(needsYouQuestion)
      .where(and(which, eq(needsYouQuestion.status, status)));
  const open = await read(
    or(
      inArray(needsYouQuestion.primaryEntityId, [...recordIds]),
      inArray(needsYouQuestion.secondaryEntityId, [...recordIds]),
    ),
    needsYouQuestionStatus.enum.open,
  );
  return async () =>
    (
      await read(
        inArray(
          needsYouQuestion.id,
          open.map(({ id }) => id),
        ),
        needsYouQuestionStatus.enum.dismissed,
      )
    ).map(({ id, updatedAt }) => ({ id, updatedAt: updatedAt.toISOString() }));
}

/** Undoes that close, unless the question changed since. */
export async function reopenNeedsYouQuestion(
  db: Database,
  closed: { id: string; updatedAt: string },
) {
  await repositoryQueries(db)
    .update(needsYouQuestion)
    .set({ status: needsYouQuestionStatus.enum.open, updatedAt: new Date() })
    .where(
      and(
        eq(needsYouQuestion.id, closed.id),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.dismissed),
        eq(needsYouQuestion.updatedAt, new Date(closed.updatedAt)),
      ),
    );
}

/**
 * Closes the open questions targeting a specific entity record. On a
 * `financialTransaction`, reconciliation (an order match, a transfer pair)
 * settles only its own reconciliation cards: a `world_anomaly` or other
 * `alert` row and a material missing-fact card (`metadata.missingFact`) stay
 * open unless the caller opts in with `includeAlerts` / `includeMissingFacts`.
 * Every other entity closes all of its open questions.
 */
export async function dismissNeedsYouForRecord(
  db: Database,
  entity: string,
  entityId: string,
  options: { includeAlerts?: boolean; includeMissingFacts?: boolean } = {},
): Promise<number> {
  const guarded = entity === "financialTransaction";
  const includeAlerts = options.includeAlerts ?? !guarded;
  const includeMissingFacts = options.includeMissingFacts ?? !guarded;
  const conditions = [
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
  ];
  if (!includeAlerts)
    conditions.push(
      ne(needsYouQuestion.kind, "world_anomaly"),
      ne(needsYouQuestion.urgency, needsYouQuestionUrgency.enum.alert),
    );
  if (!includeMissingFacts)
    conditions.push(
      sql`NOT coalesce(${needsYouQuestion.metadata} ? 'missingFact', false)`,
    );
  const rows = await repositoryQueries(db)
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(and(...conditions))
    .returning({ id: needsYouQuestion.id });
  return rows.length;
}

/** A question as it reads now, with what a repair question still asks. */
export const needsYouQuestionNow = () => ({
  ...getTableColumns(needsYouQuestion),
  metadata: sql<
    NeedsYouQuestionRow["metadata"]
  >`CASE WHEN ${isRepairQuestion} THEN ${needsYouQuestion.metadata}
    || jsonb_build_object('open', ${openRepairAsks()}) ELSE ${needsYouQuestion.metadata} END`,
});

/** Which open questions a member's read or answer covers. */
export type NeedsYouScope = {
  /** The household member; without one, only shared questions are covered. */
  memberPartyId?: string | null;
  /** Only questions whose primary record belongs to this domain. */
  domain?: NeedsYouDomain | null;
};

/**
 * Open questions inside a scope: shared ones and the member's own, narrowed
 * to one domain. A repair question is always its member's, and only while
 * something it asks is unsettled. Lists, counts and answers all share this,
 * so none covers a question another hides. Reconcilers close questions by
 * record or `dedupeKey` instead, whoever they belong to.
 */
export const openNeedsYouInScope = ({ memberPartyId, domain }: NeedsYouScope) =>
  and(
    openQuestionForMember(memberPartyId, sql`${openRepairAsks()} IS NOT NULL`),
    domain
      ? inArray(
          needsYouQuestion.primaryEntity,
          shortcodeEntities.filter(
            (entity) => entityRoster[entity].domain === domain,
          ),
        )
      : undefined,
  );

export type OpenNeedsYouCounts = {
  /** Badge count: open `alert` rows only. */
  count: number;
  alertCount: number;
  missingFactCount: number;
  totalCount: number;
  clusterCount: number;
};

/**
 * Counts open `NeedsYouQuestion` rows visible to the member (shared rows only
 * without one) by urgency band, within one domain when given.
 * `count` is the badge number and counts `alert` rows only; quiet
 * `missing_fact` rows are reported separately.
 */
export async function countOpenNeedsYouQuestions(
  db: Database,
  memberPartyId?: string | null,
  domain?: NeedsYouDomain | null,
): Promise<OpenNeedsYouCounts> {
  const [row] = await repositoryQueries(db)
    .select({
      totalCount: sql<number>`count(*)::int`,
      alertCount: sql<number>`(count(*) FILTER (WHERE ${needsYouQuestion.urgency} = ${sqlEnumConstant(needsYouQuestionUrgency, "alert")}))::int`,
      clusterCount: sql<number>`count(DISTINCT ${needsYouQuestion.clusterKey})::int`,
    })
    .from(needsYouQuestion)
    .where(openNeedsYouInScope({ memberPartyId, domain }));
  const totalCount = row?.totalCount ?? 0;
  const alertCount = row?.alertCount ?? 0;
  return {
    count: alertCount,
    alertCount,
    missingFactCount: totalCount - alertCount,
    totalCount,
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

export function purchaseSettlementReviews(tx: Database, purchaseId: string) {
  const candidate = JSON.stringify({
    candidates: [{ entity: "purchase", id: purchaseId }],
  });
  return repositoryQueries(tx)
    .select({
      transactionId: needsYouQuestion.primaryEntityId,
      metadata: needsYouQuestion.metadata,
    })
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        eq(needsYouQuestion.primaryEntity, "financialTransaction"),
        like(needsYouQuestion.dedupeKey, "settlement:purchase:%"),
        sql`${needsYouQuestion.metadata} @> ${candidate}::jsonb`,
      ),
    );
}
