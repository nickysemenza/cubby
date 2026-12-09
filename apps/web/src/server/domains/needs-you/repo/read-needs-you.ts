import {
  needsYouAiSuggestionSchema,
  needsYouListResponseSchema,
  needsYouQuestionWireSchema,
  shortcodeEntitySchema,
  type NeedsYouListResponse,
  type NeedsYouQuestionWire,
  type NeedsYouSummaryGroup,
} from "@cubby/schemas/needs-you";
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  needsYouCandidates,
  needsYouQuestion,
  needsYouQuestionStatus,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";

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

  const actions = row.actions.map((action) => ({
    id: action.id,
    kind: action.kind,
    label: action.label,
    standing: Boolean(action.payload.standing),
  }));

  const suggestion = needsYouAiSuggestionSchema.safeParse(
    row.metadata?.aiSuggestion,
  );
  const base = {
    id: row.id,
    clusterKey: row.clusterKey,
    clusterCount,
    prompt: row.prompt,
    createdAt: row.createdAt.toISOString(),
    primaryRef,
    actions,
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
    // A card must name at least one compared record.
    if (!secondaryRef && candidateRefs.length === 0) return null;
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
 * - Without `clusterKey`: returns one representative per cluster (oldest first),
 *   plus summary groups with exact per-cluster counts.
 * - With `clusterKey`: returns individual open rows in that cluster (oldest first).
 */
export async function readNeedsYouQuestions(
  db: Database,
  options?: {
    memberPartyId?: string | null;
    clusterKey?: string | null;
    limit?: number;
    offset?: number;
  },
): Promise<NeedsYouListResponse> {
  const q = repositoryQueries(db);
  const vis = visibilityFilter(options?.memberPartyId);
  const baseWhere = vis
    ? and(eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open), vis)
    : eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open);

  const clusterRows = await q
    .select({
      clusterKey: needsYouQuestion.clusterKey,
      count: sql<number>`count(*)::int`,
      firstCreatedAt: sql<Date>`min(${needsYouQuestion.createdAt})`,
    })
    .from(needsYouQuestion)
    .where(baseWhere)
    .groupBy(needsYouQuestion.clusterKey)
    .orderBy(
      sql`min(${needsYouQuestion.createdAt}) ASC`,
      asc(needsYouQuestion.clusterKey),
    );

  const countByCluster = new Map<string, number>();
  let totalCount = 0;
  for (const row of clusterRows) {
    countByCluster.set(row.clusterKey, row.count);
    totalCount += row.count;
  }

  const limit = Math.max(1, Math.min(options?.limit ?? 50, 100));
  const offset = Math.max(0, options?.offset ?? 0);

  if (options?.clusterKey) {
    const rows = await q
      .select()
      .from(needsYouQuestion)
      .where(
        and(baseWhere, eq(needsYouQuestion.clusterKey, options.clusterKey)),
      )
      .orderBy(asc(needsYouQuestion.createdAt), asc(needsYouQuestion.id))
      .limit(limit)
      .offset(offset);

    const clusterCount = countByCluster.get(options.clusterKey) ?? rows.length;
    const items = rows
      .map((row) => toWireQuestion(row, clusterCount))
      .filter((item): item is NeedsYouQuestionWire => item !== null);
    const groups: NeedsYouSummaryGroup[] = items[0]
      ? [
          {
            clusterKey: options.clusterKey,
            kind: items[0].kind,
            count: clusterCount,
            sample: items[0],
          },
        ]
      : [];

    return needsYouListResponseSchema.parse({
      totalCount,
      clusterCount: clusterRows.length,
      items,
      groups,
    });
  }

  // Distinct oldest row per cluster, ordered oldest first.
  const allOpenRows = await q
    .select()
    .from(needsYouQuestion)
    .where(baseWhere)
    .orderBy(asc(needsYouQuestion.createdAt), asc(needsYouQuestion.id));

  const seenClusters = new Set<string>();
  const clusterRepresentatives: NeedsYouQuestionWire[] = [];
  for (const row of allOpenRows) {
    if (seenClusters.has(row.clusterKey)) continue;
    seenClusters.add(row.clusterKey);
    const wire = toWireQuestion(row, countByCluster.get(row.clusterKey) ?? 1);
    if (wire) clusterRepresentatives.push(wire);
  }

  const pagedItems = clusterRepresentatives.slice(offset, offset + limit);
  const groups: NeedsYouSummaryGroup[] = pagedItems.map((sample) => ({
    clusterKey: sample.clusterKey,
    kind: sample.kind,
    count: sample.clusterCount,
    sample,
  }));

  return needsYouListResponseSchema.parse({
    totalCount,
    clusterCount: clusterRows.length,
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
  const where = vis
    ? and(
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        vis,
        recordMatch,
      )
    : and(
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        recordMatch,
      );

  const rows = await repositoryQueries(db)
    .select()
    .from(needsYouQuestion)
    .where(where)
    .orderBy(asc(needsYouQuestion.createdAt), asc(needsYouQuestion.id))
    .limit(20);

  return rows
    .map((row) => toWireQuestion(row, 1))
    .filter((item): item is NeedsYouQuestionWire => item !== null);
}
