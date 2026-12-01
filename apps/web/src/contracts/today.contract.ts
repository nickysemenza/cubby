import { z } from "zod";

import { ENTITY_ROOT_TAGS, type CacheTag } from "~/contracts/cache-policy";
import { defineContract, query } from "~/contracts/define";

/** Every kind of row the Today report lists; the kind filter chips are its values. */
export const todayKind = z
  .enum([
    "overdue_task",
    "aging_evidence",
    "booking",
    "statement_match",
    "transfer_pair",
    "product_merge",
    "duplicate_claim",
    "suggestion",
    "member_hold",
    "shelf_triage",
  ])
  .meta({ id: "TodayKind" });
export type TodayKind = z.infer<typeof todayKind>;

/** Order key: overdue, then money, then other. */
export const todayTier = z
  .enum(["overdue", "money", "other"])
  .meta({ id: "TodayTier" });
export type TodayTier = z.infer<typeof todayTier>;

/**
 * `accept` is offered only where the existing write is safe as one key (a plain
 * field Suggestion, completing an overdue task); money and identity kinds offer
 * `edit`, `open` and `skip`. `reject` only where an existing dismiss exists.
 * `skip` is client-only.
 */
const todayAction = z
  .enum(["accept", "reject", "edit", "open", "skip"])
  .meta({ id: "TodayAction" });
export type TodayAction = z.infer<typeof todayAction>;

/**
 * Shelf triage scope carried into the existing workbench, named as its route
 * search (`/inventory/triage`): an import Run, a Product category, a spend floor.
 */
const todayTriageFilters = z
  .strictObject({
    run: z.string().min(1).nullable(),
    categoryId: z.string().min(1).nullable(),
    minSpend: z.number().positive().nullable(),
  })
  .meta({ id: "TodayTriageFilters" });

/**
 * The existing record an action uses. Exactly one key names it; the client
 * routes each to its existing command or editor.
 */
const todayRowSource = z
  .union([
    /** `fingerprint` is `suggestion.review`'s `expectedFingerprint`: an accept applies exactly what `effect` showed. */
    z.strictObject({
      suggestionId: z.string().min(1),
      fingerprint: z.string().min(1),
    }),
    z.strictObject({ taskId: z.string().min(1) }),
    z.strictObject({ purchaseId: z.string().min(1) }),
    z.strictObject({ financialTransactionId: z.string().min(1) }),
    z.strictObject({ transferPairKey: z.string().min(1) }),
    z.strictObject({ mergeKey: z.string().min(1) }),
    /** A machinery Needs you cluster key (`machinery.needsYou`). */
    z.strictObject({ cluster: z.string().min(1) }),
    z.strictObject({ triage: todayTriageFilters }),
  ])
  .meta({ id: "TodayRowSource" });

/** Where `e` or `open` goes: the existing editor or route. */
const todayOpen = z
  .strictObject({
    to: z.string().min(1),
    search: z.record(z.string(), z.unknown()).optional(),
    hash: z.string().min(1).optional(),
  })
  .meta({ id: "TodayOpen" });

const todayRow = z
  .strictObject({
    /** Stable across reads, e.g. `suggestion:SUG-…`. */
    id: z.string().min(1),
    kind: todayKind,
    tier: todayTier,
    since: z.iso.datetime({ offset: true }),
    /** `entity` is the entity key (`task`, `product`, …); `id` its shortcode. */
    subject: z
      .strictObject({
        entity: z.string().min(1),
        id: z.string().min(1),
        label: z.string(),
      })
      .meta({ id: "TodaySubject" })
      .nullable(),
    title: z.string().min(1),
    detail: z.string().nullable(),
    /** Plain lines saying exactly what accepting writes; empty when accepting only opens an editor. */
    effect: z.array(z.string().min(1)),
    actions: z.array(todayAction),
    open: todayOpen.nullable(),
    source: todayRowSource,
  })
  .meta({ id: "TodayRow" });
export type TodayRow = z.infer<typeof todayRow>;

export const todayNeedsYouInput = z
  .strictObject({
    kind: z.array(todayKind).min(1).optional(),
    cursor: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(50).default(30),
  })
  .meta({ id: "TodayNeedsYouInput" });

const todayNeedsYouOutput = z
  .object({
    rows: z.array(todayRow),
    /** Every kind, counted after member filtering and before the kind filter and paging. */
    counts: z.record(todayKind, z.number().int().nonnegative()),
    /** Rows matching the kind filter, across every page. */
    total: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).nullable(),
    generatedAt: z.iso.datetime({ offset: true }),
  })
  .meta({ id: "TodayNeedsYouPage" });
export type TodayNeedsYouOutput = z.infer<typeof todayNeedsYouOutput>;

/** The report composes every record root, Suggestions and the work queue. */
const TODAY_TAGS: readonly CacheTag[] = [
  ...ENTITY_ROOT_TAGS,
  ["problems"],
  ["workQueue"],
  ["suggestions"],
];

export const todayContract = defineContract(
  "today",
  {
    needsYou: query({
      note: "Member Today list; agents read machinery.needsYou and workQueue.queue",
      description:
        "One flat, ordered page of what a member decides today: overdue Tasks, aging evidence, money and identity reviews, pending Suggestions, member holds and shelf triage. Overdue first, then money, then oldest; ties break on id.",
      input: todayNeedsYouInput,
      output: todayNeedsYouOutput,
      cache: { tags: TODAY_TAGS, profile: "live-status" },
    }),
  },
  { exposure: "view" },
);
