import { z } from "zod";

import { plainDate } from "./base-entity";
import { eventSource } from "./event-source";
import { sortDirection } from "./pagination";

/**
 * `resources.<entity>.timeline`: the entity's dated history over a list
 * scope. `filters` are the entity's own list filters (flattened onto the
 * query string), `ids` narrows to specific records (a detail page mounts the
 * timeline with `ids: [record.id]`), `from`/`to` bound the window, and the
 * input's `pagination` (beside the window) selects one page of records.
 */
const entityTimelineOrder = sortDirection.meta({ id: "EntityTimelineOrder" });
export type EntityTimelineOrder = z.infer<typeof entityTimelineOrder>;

export const entityTimelineWindowFor = <Id extends z.ZodType<string>>(id: Id) =>
  z.object({
    ids: z.array(id).min(1).max(500).optional(),
    from: plainDate.optional(),
    to: plainDate.optional(),
    order: entityTimelineOrder.default("desc"),
  });
/** Timeline pages are bounded like list pages; a page is a set of records (rows). */
const ENTITY_TIMELINE_MAX_PAGE_SIZE = 500;
export const ENTITY_TIMELINE_DEFAULT_PAGE_SIZE = 200;

/**
 * The entity-list kernel's `pagination` shape. Each implementation pages the
 * records its rows and events come from in a deterministic order, and
 * reports the full scope in `meta.totalCount`.
 */
export const entityTimelinePagination = z
  .object({
    pageIndex: z.number().int().min(0).default(0),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(ENTITY_TIMELINE_MAX_PAGE_SIZE)
      .default(ENTITY_TIMELINE_DEFAULT_PAGE_SIZE),
  })
  .prefault({});
export type EntityTimelinePagination = z.output<
  typeof entityTimelinePagination
>;

/**
 * Where an event or row links to: an entity record, or a bare path.
 */
const entityTimelineLink = z
  .object({
    entity: z.string().min(1),
    id: z.string().min(1),
  })
  .meta({ id: "EntityTimelineLink" });

export const ENTITY_TIMELINE_KIND_LABELS = {
  acquired: "Acquired",
  exited: "Exited",
  discarded: "Discarded",
  adjusted: "Price adjusted",
  unknown: "Unknown",
  linked: "Linked purchase",
  "audit:create": "Created",
  "audit:update": "Updated",
  "audit:delete": "Deleted",
} as const satisfies Record<string, string>;

const entityTimelineEvent = z
  .object({
    id: z.string().min(1),
    /** `audit:<action>`, `field:<key>`, or a custom implementation's own kind. */
    kind: z.string().min(1),
    label: z.string().min(1),
    /** Signed USD money: positive spent, negative recovered; never an inventory quantity. */
    amount: z.number().nullable().optional(),
    link: entityTimelineLink.nullable().optional(),
    detail: z.string().nullable().optional(),
    /** What reported or made the change; absent when the record does not say. */
    source: eventSource.optional(),
  })
  .meta({ id: "EntityTimelineEvent" });
export type EntityTimelineEvent = z.infer<typeof entityTimelineEvent>;

const entityTimelineGroup = z
  .object({
    key: z.string().min(1),
    date: plainDate.nullable(),
    label: z.string().nullable().optional(),
    link: entityTimelineLink.nullable().optional(),
    events: z.array(entityTimelineEvent),
  })
  .meta({ id: "EntityTimelineGroup" });
export type EntityTimelineGroup = z.infer<typeof entityTimelineGroup>;

/**
 * One record's lifecycle: intervals it was "live" plus dated markers.
 */
const entityTimelineRow = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    /** Navigation target when this row represents a record; synthetic rows may omit it. */
    link: entityTimelineLink.nullable().optional(),
    imageUrl: z.string().nullable().optional(),
    intervals: z.array(
      z.object({
        start: plainDate,
        end: plainDate.nullable().optional(),
        /** False when the interval's bounds are inferred rather than recorded. */
        confident: z.boolean(),
      }),
    ),
    markers: z.array(
      z.object({
        date: plainDate,
        kind: z.string().min(1),
        link: entityTimelineLink.nullable().optional(),
      }),
    ),
  })
  .meta({ id: "EntityTimelineRow" });
export type EntityTimelineRow = z.infer<typeof entityTimelineRow>;

const entityTimelineStat = z
  .object({
    key: z.string().min(1),
    label: z.string().min(1),
    value: z.string(),
  })
  .meta({ id: "EntityTimelineStat" });

const entityTimelineMeta = z
  .object({
    /** Records in scope across every page. */
    totalCount: z.number().int().nonnegative(),
    pageIndex: z.number().int().nonnegative(),
    pageSize: z.number().int().positive().max(ENTITY_TIMELINE_MAX_PAGE_SIZE),
  })
  .meta({ id: "EntityTimelineMeta" });
export type EntityTimelineMeta = z.infer<typeof entityTimelineMeta>;

export const entityTimelineOut = z.object({
  groups: z.array(entityTimelineGroup),
  /** Present only when the entity declares `list.timeline.lifecycle` or a custom implementation supplies rows. */
  rows: z.array(entityTimelineRow).optional(),
  stats: z.array(entityTimelineStat),
  /** Human-readable caveats (truncation, inferred bounds). */
  notes: z.array(z.string()),
  extent: z.object({ from: plainDate, to: plainDate }).optional(),
  meta: entityTimelineMeta,
});
export type EntityTimelineOut = z.infer<typeof entityTimelineOut>;
