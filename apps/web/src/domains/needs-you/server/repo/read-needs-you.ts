import {
  needsYouActionKindSchema,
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
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  countOpenNeedsYouQuestions,
  openNeedsYouInScope,
  type NeedsYouScope,
} from "~/domains/needs-you/server/repo/needs-you";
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

function parseActionRef(payload: Record<string, unknown>) {
  const raw = payload.product;
  if (
    typeof raw === "object" &&
    raw !== null &&
    "entity" in raw &&
    "id" in raw &&
    typeof raw.entity === "string" &&
    typeof raw.id === "string"
  ) {
    return parseEntityRef(raw.entity, raw.id);
  }
  return null;
}

function toWireQuestion(
  row: NeedsYouQuestionRow,
  clusterCount: number,
): NeedsYouQuestionWire | null {
  const primaryRef = parseEntityRef(row.primaryEntity, row.primaryShortcode);
  if (!primaryRef) return null;

  const actions = row.actions.flatMap((action) => {
    const kind = needsYouActionKindSchema.safeParse(action.kind);
    if (!kind.success) return [];
    const ref = parseActionRef(action.payload);
    return [
      {
        id: action.id,
        kind: kind.data,
        label: action.label,
        standing: Boolean(action.payload.standing),
        ...(ref ? { ref } : {}),
      },
    ];
  });

  // Strip any retired keys stored in metadata on older rows.
  const suggestion = z
    .object(needsYouAiSuggestionSchema.shape)
    .safeParse(row.metadata?.aiSuggestion);
  const missingFact = needsYouMissingFactSchema.safeParse(
    row.metadata?.missingFact,
  );
  const anomaly = needsYouAnomalySchema.safeParse(row.metadata?.anomaly);
  const reason =
    typeof row.metadata?.reason === "string" && row.metadata.reason.length > 0
      ? row.metadata.reason
      : undefined;
  const base = {
    id: row.id,
    clusterKey: row.clusterKey,
    clusterCount,
    prompt: row.prompt,
    ...(reason ? { reason } : {}),
    createdAt: row.createdAt.toISOString(),
    primaryRef,
    actions,
    urgency: row.urgency,
    ...(missingFact.success ? { missingFact: missingFact.data } : {}),
    ...(anomaly.success ? { anomaly: anomaly.data } : {}),
    ...(row.metadata?.unrankedActions === true
      ? { unrankedActions: true }
      : {}),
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

  if (row.kind === "vendor_sender") {
    const secondaryRef =
      row.secondaryEntity && row.secondaryShortcode
        ? parseEntityRef(row.secondaryEntity, row.secondaryShortcode)
        : null;
    const senderAddress =
      typeof row.metadata?.senderAddress === "string" &&
      row.metadata.senderAddress.length > 0
        ? row.metadata.senderAddress
        : null;
    if (!secondaryRef || !senderAddress) return null;
    const vendorName =
      typeof row.metadata?.vendorName === "string" &&
      row.metadata.vendorName.length > 0
        ? row.metadata.vendorName
        : null;
    const emailSubject =
      typeof row.metadata?.emailSubject === "string" &&
      row.metadata.emailSubject.length > 0
        ? row.metadata.emailSubject
        : null;
    const parsed = needsYouQuestionWireSchema.safeParse({
      ...base,
      kind: "vendor_sender",
      primaryRef: {
        ...base.primaryRef,
        ...(emailSubject ? { label: emailSubject } : {}),
      },
      secondaryRef: {
        ...secondaryRef,
        ...(vendorName ? { label: vendorName } : {}),
      },
      senderAddress,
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
 * - `domain` narrows everything, both band counts included, to questions
 *   whose primary record belongs to that domain, before grouping and paging.
 */
export async function readNeedsYouQuestions(
  db: Database,
  options?: NeedsYouScope & {
    questionId?: string;
    clusterKey?: string | null;
    urgency?: NeedsYouQuestionUrgency | null;
    limit?: number;
    offset?: number;
  },
): Promise<NeedsYouListResponse> {
  const q = repositoryQueries(db);
  const { memberPartyId, directMember, domain } = options ?? {};
  const baseWhere = and(
    openNeedsYouInScope({ memberPartyId, directMember, domain }),
    options?.urgency
      ? eq(needsYouQuestion.urgency, options.urgency)
      : undefined,
  );

  const [bandCounts, clusterRows] = await Promise.all([
    countOpenNeedsYouQuestions(db, memberPartyId, domain, directMember),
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
      .select()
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

  // The oldest readable alert represents the cluster, with a readable missing
  // fact as fallback when its stored alerts cannot be shown.
  const page = clusterRows.slice(offset, offset + limit);
  const pageRows = await q
    .select()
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
    .orderBy(
      desc(isAlert),
      asc(needsYouQuestion.createdAt),
      asc(needsYouQuestion.id),
    );

  const representativeByCluster = new Map<string, NeedsYouQuestionWire>();
  for (const row of pageRows) {
    if (representativeByCluster.has(row.clusterKey)) continue;
    const cluster = clusterByKey.get(row.clusterKey);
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
    directMember?: boolean;
  },
): Promise<NeedsYouQuestionWire[]> {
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
    openNeedsYouInScope({
      memberPartyId: input.memberPartyId,
      directMember: input.directMember,
    }),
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
