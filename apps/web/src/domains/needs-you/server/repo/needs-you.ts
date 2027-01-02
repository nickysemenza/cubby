import { entityRoster, shortcodeEntities } from "@cubby/schemas/entity-roster";
import type { NeedsYouDomain } from "@cubby/schemas/needs-you";
import {
  and,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNull,
  like,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";

import { openRepairAsk } from "~/domains/retailer-capture/server/repo/repair-ask";
import { reconcilePublishedWorkPriorities } from "~/domains/work/server/repo/work-priority";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { boundTransaction } from "~/server/db/helpers/core";
import {
  repositoryQueries,
  repositoryTransactionOn,
  repositoryTryEnrollBeforeCommitValidation,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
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
  /**
   * Also re-opens a question the system dismissed, for producers whose evidence
   * can settle and later return.
   */
  reopenSystemDismissed?: boolean;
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
  const question = {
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
  };
  const rows = await repositoryQueries(db)
    .insert(needsYouQuestion)
    .values({
      ...question,
      dedupeKey: input.dedupeKey,
      kind: input.kind,
      status: needsYouQuestionStatus.enum.open,
    })
    .onConflictDoUpdate({
      target: needsYouQuestion.dedupeKey,
      set: {
        ...question,
        status: needsYouQuestionStatus.enum.open,
        updatedAt: new Date(),
      },
      setWhere: or(
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        input.reopenSystemDismissed
          ? and(
              eq(
                needsYouQuestion.status,
                needsYouQuestionStatus.enum.dismissed,
              ),
              isNull(needsYouQuestion.answeredByUserId),
              isNull(needsYouQuestion.answeredActionId),
            )
          : undefined,
      ),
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

export async function dismissOpenNeedsYouByIds(
  db: Database,
  ids: readonly string[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const dismissed = await repositoryQueries(db)
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(
      and(
        inArray(needsYouQuestion.id, [...ids]),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    )
    .returning({ id: needsYouQuestion.id });
  return dismissed.length;
}

const closedRepairTarget = {
  repair: isRepairQuestion,
  primaryEntity: needsYouQuestion.primaryEntity,
  primaryEntityId: needsYouQuestion.primaryEntityId,
};

async function settleClosedRepairQuestions(
  tx: RepositoryQueryTransaction,
  rows: readonly {
    repair: boolean;
    primaryEntity: string;
    primaryEntityId: string;
  }[],
) {
  const purchases = rows.flatMap((row) =>
    row.repair && row.primaryEntity === "purchase" ? [row.primaryEntityId] : [],
  );
  if (!purchases.length) return;
  // A repair can replace an old question in the same transaction. Recheck
  // after its final set of follow-ups has been written.
  const enrolled = repositoryTryEnrollBeforeCommitValidation(tx, {
    key: "work-priority-repair-questions",
    items: purchases,
    flush: settlePurchasePriorities,
  });
  if (!enrolled) await settlePurchasePriorities(tx, purchases);
}

const settlePurchasePriorities = (
  tx: RepositoryQueryTransaction,
  purchases: readonly string[],
) => reconcilePublishedWorkPriorities(tx, "purchase", [...new Set(purchases)]);

async function dismissOpenQuestions(db: Database, match: SQL | undefined) {
  return repositoryTransactionOn(boundTransaction(db) ?? db, async (tx) => {
    const rows = await tx
      .update(needsYouQuestion)
      .set({
        status: needsYouQuestionStatus.enum.dismissed,
        updatedAt: new Date(),
      })
      .where(
        and(
          match,
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      )
      .returning({
        id: needsYouQuestion.id,
        updatedAt: needsYouQuestion.updatedAt,
        ...closedRepairTarget,
      });
    await settleClosedRepairQuestions(tx, rows);
    return rows;
  });
}

/** Closes the open ones and says which, for {@link reopenNeedsYouQuestion}. */
export async function closeNeedsYouQuestions(
  db: Database,
  keys: readonly string[],
) {
  if (!keys.length) return [];
  const rows = await dismissOpenQuestions(
    db,
    sql`${needsYouQuestion.dedupeKey} = ANY(${textArrayParam(keys)})`,
  );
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
  options: {
    includeAlerts?: boolean;
    includeMissingFacts?: boolean;
    excludeClusterKeys?: readonly string[];
  } = {},
): Promise<number> {
  const guarded = entity === "financialTransaction";
  const includeAlerts = options.includeAlerts ?? !guarded;
  const includeMissingFacts = options.includeMissingFacts ?? !guarded;
  const conditions = [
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
  if (options.excludeClusterKeys?.length) {
    conditions.push(
      notInArray(needsYouQuestion.clusterKey, [...options.excludeClusterKeys]),
    );
  }
  if (!includeAlerts)
    conditions.push(
      ne(needsYouQuestion.kind, "world_anomaly"),
      ne(needsYouQuestion.urgency, needsYouQuestionUrgency.enum.alert),
    );
  if (!includeMissingFacts)
    conditions.push(
      sql`NOT coalesce(${needsYouQuestion.metadata} ? 'missingFact', false)`,
    );
  return (await dismissOpenQuestions(db, and(...conditions))).length;
}

/** Which open questions a member's read or answer covers. */
export type NeedsYouScope = {
  /** The household member; without one, only shared questions are covered. */
  memberPartyId?: string | null;
  /**
   * The member is acting directly (`isDirectMember`), so every member's
   * ordinary questions are covered. Without it only shared ones and the
   * member's own are.
   */
  directMember?: boolean;
  /** Only questions whose primary record belongs to this domain. */
  domain?: NeedsYouDomain | null;
  /**
   * Include low-confidence `possible` duplicate rows (only for the Likely
   * duplicates list and its keep-separate answer path; defaults to `false`).
   */
  includePossibleDuplicates?: boolean;
};

/**
 * Open questions inside a scope, narrowed to one domain: the whole
 * household's for a direct member, else shared ones and the member's own. A
 * repair question is always its member's, and only while what it asks is
 * unsettled. Lists, counts and answers in one scope share this, so none
 * covers a question another hides. Reconcilers close questions by record or
 * `dedupeKey` instead, whoever they belong to.
 */
export const openNeedsYouInScope = ({
  memberPartyId,
  directMember,
  domain,
  includePossibleDuplicates,
}: NeedsYouScope) =>
  and(
    openQuestionForMember(memberPartyId, openRepairAsk(), directMember, {
      includePossibleDuplicates,
    }),
    domain
      ? inArray(
          needsYouQuestion.primaryEntity,
          shortcodeEntities.filter(
            (entity) => entityRoster[entity].domain === domain,
          ),
        )
      : undefined,
  );

type OpenNeedsYouCounts = {
  /** Badge count: open `alert` rows only. */
  count: number;
  alertCount: number;
  missingFactCount: number;
  totalCount: number;
  clusterCount: number;
};

/**
 * Counts the open `NeedsYouQuestion` rows in a scope by urgency band.
 * `count` is the badge number and counts `alert` rows only; quiet
 * `missing_fact` rows are reported separately.
 */
export async function countOpenNeedsYouQuestions(
  db: Database,
  memberPartyId?: string | null,
  domain?: NeedsYouDomain | null,
  directMember?: boolean,
): Promise<OpenNeedsYouCounts> {
  const [row] = await repositoryQueries(db)
    .select({
      totalCount: sql<number>`count(*)::int`,
      alertCount: sql<number>`(count(*) FILTER (WHERE ${needsYouQuestion.urgency} = ${sqlEnumConstant(needsYouQuestionUrgency, "alert")}))::int`,
      clusterCount: sql<number>`count(DISTINCT ${needsYouQuestion.clusterKey})::int`,
    })
    .from(needsYouQuestion)
    .where(openNeedsYouInScope({ memberPartyId, directMember, domain }));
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

/** Records a member's answer or dismissal of a question. */
export async function markNeedsYouAnswered(
  db: Database,
  input: {
    id: string;
    actionId: string;
    userId: string;
    status?: "answered" | "dismissed";
  },
): Promise<NeedsYouQuestionRow | null> {
  return repositoryTransactionOn(boundTransaction(db) ?? db, async (tx) => {
    const [closed] = await tx
      .update(needsYouQuestion)
      .set({
        status: input.status ?? needsYouQuestionStatus.enum.answered,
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
      .returning({
        ...getTableColumns(needsYouQuestion),
        repair: isRepairQuestion,
      });
    if (!closed) return null;
    await settleClosedRepairQuestions(tx, [closed]);
    const { repair: _repair, ...row } = closed;
    return row;
  });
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
