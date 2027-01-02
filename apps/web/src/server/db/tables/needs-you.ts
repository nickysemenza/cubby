import {
  duplicateListRankSchema,
  LIKELY_DUPLICATES_CLUSTER_KEY,
} from "@cubby/schemas/duplicates";
import {
  needsYouActionKindSchema,
  needsYouKindSchema,
  needsYouUrgencySchema,
} from "@cubby/schemas/needs-you";
import { and, eq, isNull, not, or, type SQL, sql } from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";

import { baseTimestamps, pkUuid } from "~/server/db/schema-primitives";

import { sqlEnumConstant, sqlEnumList } from "../sql-enum";

export type NeedsYouQuestionKind = z.infer<typeof needsYouKindSchema>;

/**
 * `alert` drives badges; `missing_fact` stays quiet until the member looks.
 * Re-exported from `@cubby/schemas/needs-you`.
 */
export const needsYouQuestionUrgency = needsYouUrgencySchema;
export type NeedsYouQuestionUrgency = z.infer<typeof needsYouQuestionUrgency>;

export const needsYouQuestionStatus = z.enum(["open", "answered", "dismissed"]);
type NeedsYouQuestionStatus = z.infer<typeof needsYouQuestionStatus>;

export type NeedsYouQuestionAction = {
  id: string;
  label: string;
  kind: z.infer<typeof needsYouActionKindSchema>;
  payload: Record<string, unknown>;
};

/**
 * One compared record on a multi-candidate `duplicate_or_conflict` card,
 * stored in `metadata.candidates`. `id` is the record UUID.
 */
const needsYouCandidateSchema = z.object({
  entity: z.string().min(1),
  id: z.string().min(1),
  shortcode: z.string().min(1),
  label: z.string().nullable().optional(),
});
type NeedsYouCandidate = z.infer<typeof needsYouCandidateSchema>;

/** Reads `metadata.candidates`, dropping malformed entries. */
export function needsYouCandidates(
  metadata: Record<string, unknown> | null | undefined,
): NeedsYouCandidate[] {
  const raw = metadata?.candidates;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const parsed = needsYouCandidateSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Direct member-question table replacing `ScopeState.gaps` + `WorkItem` for
 * the `Needs you` contract (ADR 0036):
 * 1. `unmapped_account` — brand-new bank account never mapped before
 * 2. `duplicate_or_conflict` — non-1:1 duplicate/conflict. One card per
 *    primary record: a single compared record fills the secondary columns;
 *    several leave them null and list `metadata.candidates`, with one
 *    `merge_same` action per candidate carrying its secondary reference.
 * 3. `ambiguous_purchaser` — truly ambiguous purchaser on an order/email
 * 4. `triage_decision` — how to classify one record (kind or ignore),
 *    usually with `metadata.aiSuggestion`
 * 5. `world_anomaly` — a real-world anomaly (`metadata.anomaly`) to acknowledge
 * 6. `vendor_sender` — confirm whether an unmapped email sender belongs to a
 *    candidate `Vendor` (always per-card, never bulk-confirmed)
 *
 * `urgency` splits the queue: `alert` rows drive badge counts; `missing_fact`
 * rows (with `metadata.missingFact`) stay quiet.
 */
export const needsYouQuestion = pgTable(
  "NeedsYouQuestion",
  {
    id: pkUuid(),
    dedupeKey: text("dedupeKey").notNull(),
    kind: text("kind").$type<NeedsYouQuestionKind>().notNull(),
    status: text("status")
      .$type<NeedsYouQuestionStatus>()
      .notNull()
      .default("open"),
    urgency: text("urgency")
      .$type<NeedsYouQuestionUrgency>()
      .notNull()
      .default("missing_fact"),
    clusterKey: text("clusterKey").notNull(),
    prompt: text("prompt").notNull(),
    primaryEntity: text("primaryEntity").notNull(),
    primaryEntityId: uuid("primaryEntityId").notNull(),
    primaryShortcode: text("primaryShortcode").notNull(),
    secondaryEntity: text("secondaryEntity"),
    secondaryEntityId: uuid("secondaryEntityId"),
    secondaryShortcode: text("secondaryShortcode"),
    memberPartyId: uuid("memberPartyId"),
    actions: jsonb("actions").$type<NeedsYouQuestionAction[]>().notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    answeredActionId: text("answeredActionId"),
    answeredByUserId: text("answeredByUserId"),
    answeredAt: timestamp("answeredAt", { mode: "date" }),
    ...baseTimestamps(),
  },
  (table) => [
    uniqueIndex("NeedsYouQuestion_dedupeKey_uidx").on(table.dedupeKey),
    index("NeedsYouQuestion_open_created_idx")
      .on(table.createdAt, table.id)
      .where(
        sql`${table.status} = ${sqlEnumConstant(needsYouQuestionStatus, "open")}`,
      ),
    index("NeedsYouQuestion_open_cluster_idx")
      .on(table.clusterKey, table.createdAt)
      .where(
        sql`${table.status} = ${sqlEnumConstant(needsYouQuestionStatus, "open")}`,
      ),
    index("NeedsYouQuestion_open_urgency_idx")
      .on(table.urgency, table.createdAt)
      .where(
        sql`${table.status} = ${sqlEnumConstant(needsYouQuestionStatus, "open")}`,
      ),
    index("NeedsYouQuestion_open_primary_idx")
      .on(table.primaryEntity, table.primaryEntityId)
      .where(
        sql`${table.status} = ${sqlEnumConstant(needsYouQuestionStatus, "open")}`,
      ),
    check(
      "NeedsYouQuestion_kind_check",
      sql`${table.kind} IN (${sqlEnumList(needsYouKindSchema)})`,
    ),
    check(
      "NeedsYouQuestion_status_check",
      sql`${table.status} IN (${sqlEnumList(needsYouQuestionStatus)})`,
    ),
    check(
      "NeedsYouQuestion_urgency_check",
      sql`${table.urgency} IN (${sqlEnumList(needsYouQuestionUrgency)})`,
    ),
    check(
      "NeedsYouQuestion_secondary_pair_check",
      sql`(${table.kind} <> ${sqlEnumConstant(needsYouKindSchema, "duplicate_or_conflict")}) OR (${table.secondaryEntity} IS NOT NULL AND ${table.secondaryEntityId} IS NOT NULL AND ${table.secondaryShortcode} IS NOT NULL) OR (${table.secondaryEntity} IS NULL AND ${table.secondaryEntityId} IS NULL AND ${table.secondaryShortcode} IS NULL)`,
    ),
    check(
      "NeedsYouQuestion_secondary_all_or_none_check",
      sql`num_nonnulls(${table.secondaryEntity}, ${table.secondaryEntityId}, ${table.secondaryShortcode}) IN (0, 3)`,
    ),
  ],
);

/**
 * What a repair Run asks a purchase's member. It is that member's alone and
 * closes by itself, so only the Needs you reads, which check both, show it.
 */
export const isRepairQuestion = sql<boolean>`coalesce(${needsYouQuestion.metadata} ? 'repairAsk' OR ${needsYouQuestion.metadata} ? 'repairAsks', false)`;

/**
 * Low-confidence `possible` rows stored for the shared Likely duplicates list.
 * Readable via `duplicates.list`, but excluded from every Work / Needs you
 * count, badge, notification, and "next item" query.
 */
const isPossibleDuplicateQuestion = sql<boolean>`coalesce(${needsYouQuestion.metadata}->'duplicateList'->>'rank' = ${sqlEnumConstant(duplicateListRankSchema, "possible")}, false)`;

/** Raw-SQL form of {@link isPossibleDuplicateQuestion} for aliased queries. */
export const isPossibleDuplicateQuestionSql = (alias: string): SQL<boolean> =>
  sql<boolean>`coalesce(${sql.identifier(alias)}.metadata->'duplicateList'->>'rank' = ${sqlEnumConstant(duplicateListRankSchema, "possible")}, false)`;

/** Retired pre-list Purchase duplicate cluster; hidden immediately and dismissed on sweep. */
const RETIRED_PURCHASE_DUPLICATE_CLUSTER = "purchaseDuplicate";

const isRetiredPurchaseDuplicateQuestion = eq(
  needsYouQuestion.clusterKey,
  RETIRED_PURCHASE_DUPLICATE_CLUSTER,
);

/** Raw-SQL form of {@link isRetiredPurchaseDuplicateQuestion} for aliased queries. */
export const isRetiredPurchaseDuplicateQuestionSql = (
  alias: string,
): SQL<boolean> =>
  sql<boolean>`${sql.identifier(alias)}."clusterKey" = ${RETIRED_PURCHASE_DUPLICATE_CLUSTER}`;

/**
 * Open `proof` or `likely` row in the shared Likely duplicates list that
 * references `orderPurchaseId` (as pair member, group target, or group donor).
 * `possible` rows never match.
 */
export const openListedPurchaseDuplicateForOrder = (orderPurchaseId: string) =>
  and(
    eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
    eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
    eq(needsYouQuestion.primaryEntity, "purchase"),
    sql`${needsYouQuestion.metadata} ? 'duplicateList'`,
    not(isPossibleDuplicateQuestion),
    or(
      eq(needsYouQuestion.primaryEntityId, orderPurchaseId),
      eq(needsYouQuestion.secondaryEntityId, orderPurchaseId),
      sql`jsonb_path_exists(${needsYouQuestion.metadata}->'duplicateList'->'members', '$.** ? (@ == $id)', jsonb_build_object('id', ${orderPurchaseId}::text))`,
    ),
  );

/**
 * An older duplicate card whose records the Likely duplicates list already
 * shows, so a member is asked in one place only.
 */
const isAskedInDuplicateList = sql<boolean>`(
  ${needsYouQuestion.kind} = ${sqlEnumConstant(needsYouKindSchema, "duplicate_or_conflict")}
  AND NOT coalesce(${needsYouQuestion.metadata} ? 'duplicateList', false)
  AND EXISTS (
    SELECT 1 FROM ${needsYouQuestion} listed
    WHERE listed.status = ${sqlEnumConstant(needsYouQuestionStatus, "open")}
      AND listed."primaryEntity" = ${needsYouQuestion.primaryEntity}
      AND listed.metadata ? 'duplicateList'
      AND NOT ${isPossibleDuplicateQuestionSql("listed")}
      AND jsonb_path_exists(listed.metadata->'duplicateList'->'members', '$.** ? (@ == $id)', jsonb_build_object('id', ${needsYouQuestion.primaryEntityId}::text))
      AND EXISTS (
        SELECT 1 FROM (
          SELECT ${needsYouQuestion.secondaryEntityId}::text AS id
          UNION ALL
          SELECT compared->>'id' FROM jsonb_array_elements(coalesce(${needsYouQuestion.metadata}->'candidates', '[]'::jsonb)) compared
        ) other
        WHERE jsonb_path_exists(listed.metadata->'duplicateList'->'members', '$.** ? (@ == $id)', jsonb_build_object('id', other.id))
      )
  )
)`;

/**
 * Open questions this viewer may see. `directMember` says the member is acting
 * (`isDirectMember`), which opens every ordinary question in the household;
 * without it a viewer gets shared questions and `memberPartyId`'s own. Repair
 * asks stay private to their member, whose signed-in browser the repair uses,
 * and require a live resolution check.
 */
export const openQuestionForMember = (
  memberPartyId?: string | null,
  pendingRepair?: SQL,
  directMember = false,
  options?: { includePossibleDuplicates?: boolean },
) => {
  const own = memberPartyId
    ? eq(needsYouQuestion.memberPartyId, memberPartyId)
    : undefined;
  return and(
    eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
    options?.includePossibleDuplicates
      ? undefined
      : not(isPossibleDuplicateQuestion),
    not(isRetiredPurchaseDuplicateQuestion),
    not(isAskedInDuplicateList),
    or(
      and(
        not(isRepairQuestion),
        own && directMember
          ? undefined
          : or(isNull(needsYouQuestion.memberPartyId), own),
      ),
      own && pendingRepair
        ? and(isRepairQuestion, own, pendingRepair)
        : undefined,
    ),
  );
};

/**
 * Questions about one record: as their primary or secondary record, or as one
 * of the compared records a multi-candidate card lists in its metadata.
 */
export const needsYouMentionsRecord = (entity: string, entityId: string) =>
  or(
    and(
      eq(needsYouQuestion.primaryEntity, entity),
      eq(needsYouQuestion.primaryEntityId, entityId),
    ),
    and(
      eq(needsYouQuestion.secondaryEntity, entity),
      eq(needsYouQuestion.secondaryEntityId, entityId),
    ),
    sql`${needsYouQuestion.metadata}->'candidates' @> ${JSON.stringify([
      { entity, id: entityId },
    ])}::jsonb`,
  );

export type NeedsYouQuestionRow = typeof needsYouQuestion.$inferSelect;
