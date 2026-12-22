import {
  needsYouAiSuggestionSchema,
  needsYouAnomalySchema,
  needsYouListResponseSchema,
  needsYouMissingFactSchema,
  needsYouQuestionWireSchema,
  shortcodeEntitySchema,
  type NeedsYouListResponse,
  type NeedsYouQuestionWire,
  type NeedsYouSummaryGroup,
} from "@cubby/schemas/needs-you";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import {
  countOpenNeedsYouQuestions,
  isOpenNeedsYouQuestion,
  needsYouQuestionNow,
} from "~/domains/needs-you/server/repo/needs-you";
import { repairQuestionView } from "~/domains/retailer-capture/server/repo/repair-ask";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  needsYouCandidates,
  needsYouQuestion,
  needsYouQuestionUrgency,
  type NeedsYouQuestionRow,
  type NeedsYouQuestionUrgency,
} from "~/server/db/tables/needs-you";

/** True for an open `alert` row; alerts sort ahead of missing facts. */
const isAlert = sql<boolean>`${needsYouQuestion.urgency} = ${sqlEnumConstant(needsYouQuestionUrgency, "alert")}`;

function parseEntityRef(entity: string, shortcode: string) {
  const parsedEntity = shortcodeEntitySchema.safeParse(entity);
  if (!parsedEntity.success) return null;
  return {
    entity: parsedEntity.data,
    id: shortcode,
  };
}

function toWireQuestion(
  row: NeedsYouQuestionRow,
  clusterCount: number,
): NeedsYouQuestionWire | null {
  const primaryRef = parseEntityRef(row.primaryEntity, row.primaryShortcode);
  if (!primaryRef) return null;

  const repair = repairQuestionView(row.metadata);
  const stored = row.actions.map((action) => ({
    id: action.id,
    kind: action.kind,
    label: action.label,
    standing: Boolean(action.payload.standing),
  }));
  const actions = repair?.actions ?? stored;

  const suggestion = needsYouAiSuggestionSchema.safeParse(
    row.metadata?.aiSuggestion,
  );
  const missingFact = needsYouMissingFactSchema.safeParse(
    row.metadata?.missingFact,
  );
  const anomaly = needsYouAnomalySchema.safeParse(row.metadata?.anomaly);
  const base = {
    id: row.id,
    clusterKey: row.clusterKey,
    clusterCount,
    prompt: repair?.prompt ?? row.prompt,
    createdAt: row.createdAt.toISOString(),
    primaryRef,
    actions,
    urgency: row.urgency,
    ...(missingFact.success ? { missingFact: missingFact.data } : {}),
    ...(anomaly.success ? { anomaly: anomaly.data } : {}),
    ...(suggestion.success &&
    actions.some((action) => action.id === suggestion.data.actionId)
      ? { aiSuggestion: suggestion.data }
      : {}),
  };

  if (row.kind === "duplicate_or_conflict") {
    const secondaryRef =
      row.secondaryEntity && row.secondaryShortcode
        ? parseEntityRef(row.secondaryEntity, row.secondaryShortcode)
        : null;
    const candidateRefs = needsYouCandidates(row.metadata).flatMap(
      (candidate) => {
        const ref = parseEntityRef(candidate.entity, candidate.shortcode);
        return ref ? [{ ...ref, label: candidate.label ?? null }] : [];
      },
    );
    // A card must name at least one compared record unless it is a grouped
    // duplicate-settlement overflow review (which surfaces ambiguity even when
    // bounded candidate enumeration returned zero subsets).
    const isGroupedDuplicateReview =
      typeof row.metadata?.duplicateSettlementReviewKey === "string" ||
      row.metadata?.subsetSearchOverflow === true;
    if (
      !secondaryRef &&
      candidateRefs.length === 0 &&
      !isGroupedDuplicateReview
    )
      return null;
    const parsed = needsYouQuestionWireSchema.safeParse({
      ...base,
      kind: "duplicate_or_conflict",
      secondaryRef,
      ...(candidateRefs.length > 0 ? { candidateRefs } : {}),
    });
    return parsed.success ? parsed.data : null;
  }

  const parsed = needsYouQuestionWireSchema.safeParse({
    ...base,
    kind: row.kind,
    secondaryRef: null,
    ...(repair && { parts: repair.parts }),
  });
  return parsed.success ? parsed.data : null;
}

function visibilityFilter(memberPartyId?: string | null) {
  if (!memberPartyId) return undefined;
  return or(
    isNull(needsYouQuestion.memberPartyId),
    eq(needsYouQuestion.memberPartyId, memberPartyId),
  );
}

/**
 * Reads open `NeedsYouQuestion` rows directly from Postgres (ADR 0036).
 * - Without `clusterKey`: returns one representative per cluster, plus summary
 *   groups with exact per-cluster counts. Clusters holding an `alert` come
 *   first, then `missing_fact` clusters; oldest first within each band.
 * - With `clusterKey`: returns individual open rows in that cluster, alerts
 *   first, oldest first.
 * - `urgency` narrows rows to one band. `totalCount` and `clusterCount` count
 *   the narrowed view; `alertCount` and `missingFactCount` always count every
 *   open visible row so both band tabs can show their totals.
 */
export async function readNeedsYouQuestions(
  db: Database,
  options?: {
    memberPartyId?: string | null;
    questionId?: string;
    clusterKey?: string | null;
    urgency?: NeedsYouQuestionUrgency | null;
    limit?: number;
    offset?: number;
  },
): Promise<NeedsYouListResponse> {
  const q = repositoryQueries(db);
  const conditions = [isOpenNeedsYouQuestion(options?.memberPartyId)];
  const vis = visibilityFilter(options?.memberPartyId);
  if (vis) conditions.push(vis);
  if (options?.urgency)
    conditions.push(eq(needsYouQuestion.urgency, options.urgency));
  const baseWhere = and(...conditions);

  const [bandCounts, clusterRows] = await Promise.all([
    countOpenNeedsYouQuestions(db, options?.memberPartyId),
    q
      .select({
        clusterKey: needsYouQuestion.clusterKey,
        count: sql<number>`count(*)::int`,
        hasAlert: sql<boolean>`bool_or(${isAlert})`,
      })
      .from(needsYouQuestion)
      .where(baseWhere)
      .groupBy(needsYouQuestion.clusterKey)
      .orderBy(
        sql`bool_or(${isAlert}) DESC`,
        sql`coalesce(min(${needsYouQuestion.createdAt}) FILTER (WHERE ${isAlert}), min(${needsYouQuestion.createdAt})) ASC`,
        asc(needsYouQuestion.clusterKey),
      ),
  ]);

  const clusterByKey = new Map<
    string,
    { count: number; urgency: NeedsYouQuestionUrgency }
  >();
  let totalCount = 0;
  for (const row of clusterRows) {
    clusterByKey.set(row.clusterKey, {
      count: row.count,
      urgency: row.hasAlert
        ? needsYouQuestionUrgency.enum.alert
        : needsYouQuestionUrgency.enum.missing_fact,
    });
    totalCount += row.count;
  }
  const counts = {
    totalCount,
    alertCount: bandCounts.alertCount,
    missingFactCount: bandCounts.missingFactCount,
    clusterCount: clusterRows.length,
  };

  const limit = Math.max(1, Math.min(options?.limit ?? 50, 100));
  const offset = Math.max(0, options?.offset ?? 0);

  if (options?.clusterKey || options?.questionId) {
    const rows = await q
      .select(needsYouQuestionNow())
      .from(needsYouQuestion)
      .where(
        and(
          baseWhere,
          options.clusterKey
            ? eq(needsYouQuestion.clusterKey, options.clusterKey)
            : undefined,
          options.questionId
            ? eq(needsYouQuestion.id, options.questionId)
            : undefined,
        ),
      )
      .orderBy(
        desc(isAlert),
        asc(needsYouQuestion.createdAt),
        asc(needsYouQuestion.id),
      )
      .limit(limit)
      .offset(offset);

    const cluster = rows[0] && clusterByKey.get(rows[0].clusterKey);
    const clusterCount = cluster?.count ?? rows.length;
    const items = rows
      .map((row) => toWireQuestion(row, clusterCount))
      .filter((item): item is NeedsYouQuestionWire => item !== null);
    const groups: NeedsYouSummaryGroup[] = items[0]
      ? [
          {
            clusterKey: items[0].clusterKey,
            kind: items[0].kind,
            urgency: cluster?.urgency ?? items[0].urgency,
            count: clusterCount,
            sample: items[0],
          },
        ]
      : [];

    return needsYouListResponseSchema.parse({ ...counts, items, groups });
  }

  // One representative per cluster: its oldest row in the cluster's band.
  const page = clusterRows.slice(offset, offset + limit);
  const pageRows = await q
    .select(needsYouQuestionNow())
    .from(needsYouQuestion)
    .where(
      and(
        baseWhere,
        inArray(
          needsYouQuestion.clusterKey,
          page.map((row) => row.clusterKey),
        ),
      ),
    )
    .orderBy(asc(needsYouQuestion.createdAt), asc(needsYouQuestion.id));

  const representativeByCluster = new Map<string, NeedsYouQuestionWire>();
  for (const row of pageRows) {
    if (representativeByCluster.has(row.clusterKey)) continue;
    const cluster = clusterByKey.get(row.clusterKey);
    if (cluster && row.urgency !== cluster.urgency) continue;
    const wire = toWireQuestion(row, cluster?.count ?? 1);
    if (wire) representativeByCluster.set(row.clusterKey, wire);
  }
  const pagedItems = page.flatMap((cluster) => {
    const wire = representativeByCluster.get(cluster.clusterKey);
    return wire ? [wire] : [];
  });

  const groups: NeedsYouSummaryGroup[] = pagedItems.map((sample) => ({
    clusterKey: sample.clusterKey,
    kind: sample.kind,
    urgency: clusterByKey.get(sample.clusterKey)?.urgency ?? sample.urgency,
    count: sample.clusterCount,
    sample,
  }));

  return needsYouListResponseSchema.parse({
    ...counts,
    items: pagedItems,
    groups,
  });
}

/** Reads open `NeedsYouQuestion` items directly attached to one record. */
export async function readNeedsYouForRecord(
  db: Database,
  input: {
    entity: string;
    entityId: string;
    memberPartyId?: string | null;
  },
): Promise<NeedsYouQuestionWire[]> {
  const vis = visibilityFilter(input.memberPartyId);
  const recordMatch = or(
    and(
      eq(needsYouQuestion.primaryEntity, input.entity),
      eq(needsYouQuestion.primaryEntityId, input.entityId),
    ),
    and(
      eq(needsYouQuestion.secondaryEntity, input.entity),
      eq(needsYouQuestion.secondaryEntityId, input.entityId),
    ),
    // Multi-candidate duplicate cards list compared records in metadata.
    sql`${needsYouQuestion.metadata}->'candidates' @> ${JSON.stringify([
      { entity: input.entity, id: input.entityId },
    ])}::jsonb`,
  );
  const where = and(
    isOpenNeedsYouQuestion(input.memberPartyId),
    vis,
    recordMatch,
  );

  const rows = await repositoryQueries(db)
    .select(needsYouQuestionNow())
    .from(needsYouQuestion)
    .where(where)
    .orderBy(asc(needsYouQuestion.createdAt), asc(needsYouQuestion.id))
    .limit(20);

  return rows
    .map((row) => toWireQuestion(row, 1))
    .filter((item): item is NeedsYouQuestionWire => item !== null);
}
