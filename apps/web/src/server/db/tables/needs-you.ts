import { sql } from "drizzle-orm";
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

import { sqlEnumConstant } from "../sql-enum";

const needsYouQuestionKind = z.enum([
  "unmapped_account",
  "duplicate_or_conflict",
  "ambiguous_purchaser",
  "triage_decision",
]);
export type NeedsYouQuestionKind = z.infer<typeof needsYouQuestionKind>;

export const needsYouQuestionStatus = z.enum(["open", "answered", "dismissed"]);
export type NeedsYouQuestionStatus = z.infer<typeof needsYouQuestionStatus>;

const needsYouQuestionActionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum([
    "map_account",
    "merge_same",
    "keep_distinct",
    "set_purchaser",
    "classify_kind",
    "approve_rule",
    "dismiss",
  ]),
  payload: z.record(z.string(), z.unknown()).default({}),
});
export type NeedsYouQuestionAction = z.infer<
  typeof needsYouQuestionActionSchema
>;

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
export type NeedsYouCandidate = z.infer<typeof needsYouCandidateSchema>;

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
 * 4. `triage_decision` — how to classify one record (kind, ignore, or approve
 *    a proposed StandingRule), usually with `metadata.aiSuggestion`
 */
export const needsYouQuestion = pgTable(
  "NeedsYouQuestion",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    dedupeKey: text("dedupeKey").notNull(),
    kind: text("kind").$type<NeedsYouQuestionKind>().notNull(),
    status: text("status")
      .$type<NeedsYouQuestionStatus>()
      .notNull()
      .default("open"),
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
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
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
    index("NeedsYouQuestion_open_primary_idx")
      .on(table.primaryEntity, table.primaryEntityId)
      .where(
        sql`${table.status} = ${sqlEnumConstant(needsYouQuestionStatus, "open")}`,
      ),
    check(
      "NeedsYouQuestion_kind_check",
      sql`${table.kind} IN (${sql.join(
        needsYouQuestionKind.options.map((v) =>
          sqlEnumConstant(needsYouQuestionKind, v),
        ),
        sql`, `,
      )})`,
    ),
    check(
      "NeedsYouQuestion_status_check",
      sql`${table.status} IN (${sql.join(
        needsYouQuestionStatus.options.map((v) =>
          sqlEnumConstant(needsYouQuestionStatus, v),
        ),
        sql`, `,
      )})`,
    ),
    check(
      "NeedsYouQuestion_secondary_pair_check",
      sql`(${table.kind} <> ${sqlEnumConstant(needsYouQuestionKind, "duplicate_or_conflict")}) OR (${table.secondaryEntity} IS NOT NULL AND ${table.secondaryEntityId} IS NOT NULL AND ${table.secondaryShortcode} IS NOT NULL) OR (${table.secondaryEntity} IS NULL AND ${table.secondaryEntityId} IS NULL AND ${table.secondaryShortcode} IS NULL)`,
    ),
  ],
);

export type NeedsYouQuestionRow = typeof needsYouQuestion.$inferSelect;
