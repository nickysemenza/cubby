import {
  type CalendarItemKind,
  calendarSourceEntity,
  calendarSourceKind,
  type CalendarSourceKind,
  type EntityCalendarItemKind,
  type EntityCalendarSourceKind,
  type GoogleCalendarKind,
  googleCalendarKindSchema,
  type GoogleCalendarReceiptStatus,
  googleCalendarReceiptStatusSchema,
  type GoogleCalendarSyncMode,
  type GoogleCalendarSyncTrigger,
} from "./calendar-kinds";
import { taskFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.task.gen";
import { expenseBeneficiaryResult } from "./expense-beneficiaries";
import { fieldResolutionsSchema } from "./field-resolution";
import {
  matchesIncludeExclude,
  valueListFilterFields,
} from "./filter-sentinel-fields";
import { withFieldEnvelopes } from "./field-envelope";
import {
  mealFieldEnvelopeFields,
  mealPublicReadFields,
} from "./generated/entity-field-envelope-fields.meal.gen";
import {
  taskFieldEnvelopeFields,
  taskPublicReadFields,
} from "./generated/entity-field-envelope-fields.task.gen";
import {
  expenseFieldEnvelopeFields,
  expensePublicReadFields,
} from "./generated/entity-field-envelope-fields.expense.gen";
import {
  projectFieldEnvelopeFields,
  projectPublicReadFields,
} from "./generated/entity-field-envelope-fields.project.gen";
import { displayImageSummary, displayImagesField } from "./display-images";
import { expenseLineKindSchema } from "./expense-line-kind";
import { storedDateRangeSchema } from "./date-range";
import { z } from "zod";
import { calDavCollectionSchema } from "./calendar-feed-inspection";
import { shipmentEstimateBounds } from "./shipment-evidence";
import { cents, dollars } from "@cubby/schemas/values/money";
import { epochDayOf } from "@cubby/schemas/values/calendar-layout/days";
import { ORDER_SCOPES } from "@cubby/schemas/values/filter";
import { MAX_CALENDAR_RANGE_DAYS } from "@cubby/schemas/values/calendar-layout/period";
import { dataQuality } from "./data-quality";
import { money, moneyNullable } from "./money";
import {
  locationShortcode,
  mealShortcode,
  outingShortcode,
  placeShortcode,
  plantShortcode,
  plantingShortcode,
  projectShortcode,
  expenseShortcode,
  purchaseShortcode,
  shipmentShortcode,
  taskShortcode,
  ledgerPartyShortcode,
  productShortcode,
  productCategoryShortcode,
  spendingCategoryShortcode,
  vendorShortcode,
} from "./identifiers";
import { mealFilterFields } from "./meal";
import { plantingFilterFields } from "./planting";
import { outingFilterFields } from "@cubby/schemas/entity-contracts/outing";
import { shipmentFilterFields } from "@cubby/schemas/entity-contracts/shipment";
import { outingKindSchema } from "./outing-fields";
import { mealKindSchema, mealTypeSchema } from "./meal-classification";
import { measureEstimate } from "./nutrition";
import { plantingFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.planting.gen";
import {
  plainDate,
  taskFilterFields,
  expenseFilterFields,
  projectFilterFields,
  projectKindSchema,
  projectStatusSchema,
  taskStatusSchema,
  tradeSchema,
} from "./project";

const taskOut = taskFieldEnvelopeSchemas.output;
const plantingOut = plantingFieldEnvelopeSchemas.output;

function calendarRangeDays(value: {
  startDate: string;
  endDateExclusive: string;
}): number {
  return epochDayOf(value.endDateExclusive) - epochDayOf(value.startDate);
}

export {
  type CalendarItemKind,
  calendarSourceEntity,
  type CalendarSourceKind,
  type EntityCalendarItemKind,
  type EntityCalendarSourceKind,
};

const calendarInteraction = z
  .enum(["move", "read-only"])
  .meta({ id: "CalendarInteraction" });

const calendarItemDates = {
  startDate: plainDate,
  endDateExclusive: plainDate,
};

/** How a card's figure reads: planned spend in warning ink, overdue planned in destructive, refunds positive, active deliveries in accent. */
const calendarCardTone = z
  .enum(["default", "muted", "accent", "warning", "destructive", "positive"])
  .meta({ id: "CalendarCardTone" });
export type CalendarCardTone = z.infer<typeof calendarCardTone>;

/** The mark that leads a card's figure; each client draws its own symbol. */
const calendarCardIcon = z
  .enum(["delivered", "warning"])
  .meta({ id: "CalendarCardIcon" });
export type CalendarCardIcon = z.infer<typeof calendarCardIcon>;

/** How tentative a delivery estimate reads. */
const calendarCardTentative = z
  .enum(["future", "today", "late"])
  .meta({ id: "CalendarCardTentative" });

/**
 * A calendar card's words, written by the server on the household's today
 * (`domains/calendar/server/policy/calendar-card.ts`). Clients display them and
 * map tone and icon ids to their own colours and symbols; they reload when the
 * household day changes. Lateness, images and people stay structural fields.
 */
const calendarCardText = z
  .object({
    /** Spoken with the item's mark: a Task's or Project's status, "Recurring". */
    statusLabel: z.string().nullable(),
    money: z
      .object({
        text: z.string(),
        tone: calendarCardTone,
        icon: calendarCardIcon.nullable(),
      })
      .meta({ id: "CalendarCardMoney" })
      .nullable(),
    /** Line 2, short enough for a narrow cell. */
    context: z.string().nullable(),
    /** `context` in full, when `context` shortens it (a tracking number). */
    contextFull: z.string().nullable(),
    detail: z.string().nullable(),
    /** What the record still lacks ("2 gaps"). */
    gap: z.string().nullable(),
    tentative: calendarCardTentative.nullable(),
  })
  .meta({ id: "CalendarCardText" });
export type CalendarCardText = z.infer<typeof calendarCardText>;

const calendarItemBase = {
  ...calendarItemDates,
  /** Set by `calendar.range` and `calendar.detail` only. */
  card: calendarCardText.optional(),
};

/** Current source facts are distinct from the occurrence's layout coordinates. */
export const rawCalendarMealSource = z.object({
  id: mealShortcode,
  name: z.string().nullable(),
  date: plainDate,
  mealType: mealTypeSchema.nullable(),
  mealKind: mealKindSchema.nullable(),
  recipeNames: z.array(z.string()),
  dataQuality: dataQuality.optional(),
  displayImages: displayImagesField.default([]),
});
export const rawCalendarTaskSource = z.object({
  // Keep resolver provenance through occurrence assembly; public envelopes consume it.
  fieldResolutions: fieldResolutionsSchema.optional(),
  id: taskShortcode,
  trade: tradeSchema.nullable(),
  displayImages: displayImagesField.default([]),
});
export const rawCalendarExpenseSource = z.object({
  // Keep resolver provenance through occurrence assembly; public envelopes consume it.
  fieldResolutions: fieldResolutionsSchema.optional(),
  id: expenseShortcode,
  trade: tradeSchema.nullable(),
  vendor: z.string().nullable(),
  displayImages: displayImagesField.default([]),
});
export const rawCalendarProjectSource = z.object({
  id: projectShortcode,
  kind: projectKindSchema.nullable(),
  displayImages: displayImagesField.default([]),
});
export const rawCalendarPurchaseSource = z.object({
  id: purchaseShortcode,
  displayImages: displayImagesField.default([]),
});
export const rawCalendarPlantingSource = z.object({
  id: plantingShortcode,
  displayImages: displayImagesField.default([]),
});
export const rawCalendarShipmentSource = z.object({
  id: shipmentShortcode,
  displayImages: displayImagesField.default([]),
});
export const rawCalendarOutingSource = z.object({
  id: outingShortcode,
  displayImages: displayImagesField.default([]),
});
export const calendarMealSource = withFieldEnvelopes(
  rawCalendarMealSource,
  {
    mealType: mealFieldEnvelopeFields.mealType,
    mealKind: mealFieldEnvelopeFields.mealKind,
    recipeNames: mealFieldEnvelopeFields.recipeNames,
    dataQuality: mealFieldEnvelopeFields.dataQuality,
    displayImages: null,
  },
  mealPublicReadFields,
);
export const calendarTaskSource = withFieldEnvelopes(
  rawCalendarTaskSource,
  { trade: taskFieldEnvelopeFields.trade, displayImages: null },
  taskPublicReadFields,
);
export const calendarExpenseSource = withFieldEnvelopes(
  rawCalendarExpenseSource,
  {
    trade: expenseFieldEnvelopeFields.trade,
    vendor: expenseFieldEnvelopeFields.vendor,
    displayImages: null,
  },
  expensePublicReadFields,
);
export const calendarProjectSource = withFieldEnvelopes(
  rawCalendarProjectSource,
  { kind: projectFieldEnvelopeFields.kind, displayImages: null },
  projectPublicReadFields,
);
export const calendarPurchaseSource = withFieldEnvelopes(
  rawCalendarPurchaseSource,
  { displayImages: null },
);
export const calendarPlantingSource = withFieldEnvelopes(
  rawCalendarPlantingSource,
  { displayImages: null },
);
export const calendarShipmentSource = withFieldEnvelopes(
  rawCalendarShipmentSource,
  { displayImages: null },
);
export const calendarOutingSource = withFieldEnvelopes(
  rawCalendarOutingSource,
  { displayImages: null },
);

/** The two figures a calendar meal shows; the full totals stay on the meal. */
const calendarMealTotals = z.object({
  cost: measureEstimate,
  kcal: measureEstimate,
});

export const calendarMealItem = z.object({
  kind: z.literal("meal"),
  id: mealShortcode,
  title: z.string(),
  name: z.string().nullable(),
  ...calendarItemBase,
  interaction: z.literal("move"),
  sortOrder: z.number().int().nullable(),
  source: calendarMealSource,
  mealTotals: calendarMealTotals,
});

export const calendarTaskItem = z.object({
  kind: z.literal("task"),
  id: taskShortcode,
  title: z.string(),
  ...calendarItemBase,
  interaction: z.literal("move"),
  /** Raw nullable task boundaries; start/end above are normalized for layout. */
  due: storedDateRangeSchema.nullable(),
  status: taskStatusSchema,
  source: calendarTaskSource,
  projectId: projectShortcode.nullable().optional(),
  projectName: z.string().nullable(),
  assignedProjectName: z.string().nullable().optional(),
  subjectProductId: productShortcode.nullable().optional(),
  subjectProductName: z.string().nullable(),
});

export const calendarBeneficiarySource = withFieldEnvelopes(
  z.object({
    id: expenseShortcode,
    name: z.string(),
    effectiveBeneficiaries: expenseBeneficiaryResult.shape.portions.nullable(),
  }),
  { effectiveBeneficiaries: null },
);

/** A category's share of one spending event; `amount` is null when any share is unpriced. */
const calendarCategoryShare = z.object({
  name: z.string(),
  emoji: z.string().nullable(),
  amount: z.number().nullable(),
});

const calendarParty = z
  .object({
    id: ledgerPartyShortcode,
    name: z.string(),
    inherited: z.boolean(),
  })
  .meta({ id: "CalendarParty" });

const calendarSpendingContext = z
  .object({
    beneficiarySources: z.array(calendarBeneficiarySource),
    projectNames: z.array(z.string()),
    /** Effective spending-category allocations, largest share first. */
    spendingCategories: z.array(
      calendarCategoryShare.extend({
        id: spendingCategoryShortcode,
        /** Present when any of the amount rests on an AI suggestion. */
        suggested: z.literal(true).optional(),
      }),
    ),
    /** Product categories of the event's lines, largest share first. */
    productCategories: z.array(
      calendarCategoryShare.extend({
        id: productCategoryShortcode,
        lineCount: z.number().int().positive(),
      }),
    ),
    parties: z.array(calendarParty),
  })
  .meta({ id: "CalendarSpendingContext" });

export const calendarExpenseItem = z.object({
  kind: z.literal("expense"),
  id: expenseShortcode,
  title: z.string(),
  ...calendarItemBase,
  interaction: calendarInteraction,
  future: z.boolean(),
  cost: moneyNullable,
  source: calendarExpenseSource,
  projectId: projectShortcode.nullable().optional(),
  projectName: z.string().nullable(),
  productId: productShortcode.nullable().optional(),
  productName: z.string().nullable(),
  spendingContext: calendarSpendingContext.optional(),
});

export const calendarPurchaseItem = z.object({
  kind: z.literal("purchase"),
  source: calendarPurchaseSource,
  id: purchaseShortcode,
  title: z.string(),
  ...calendarItemBase,
  interaction: z.literal("read-only"),
  occurrence: z.enum(["original", "refund"]),
  cost: moneyNullable,
  ledgerAmount: money,
  vendor: z.string().nullable(),
  basis: z.enum(["stated_total", "expense_lines", "settlement", "unknown"]),
  dateBasis: z.string(),
  evidenceNote: z.string().optional(),
  purchaser: calendarParty.nullable(),
  spendingContext: calendarSpendingContext.optional(),
  lines: z.array(
    z.object({
      id: expenseShortcode,
      name: z.string(),
      cost: moneyNullable,
      lineKind: expenseLineKindSchema,
      productId: productShortcode.nullable(),
      productName: z.string().nullable(),
      productQuantity: z.number().nullable(),
      productImage: displayImageSummary.nullable(),
    }),
  ),
});

const calendarProjectTaskProgress = z
  .object({
    done: z.number().int().min(0),
    total: z.number().int().min(0),
  })
  .meta({ id: "CalendarProjectTaskProgress" });

export const calendarProjectItem = z.object({
  kind: z.literal("project"),
  id: projectShortcode,
  title: z.string(),
  emoji: z.string().nullable().optional(),
  taskProgress: calendarProjectTaskProgress.nullable().optional(),
  ...calendarItemBase,
  interaction: z.literal("read-only"),
  status: projectStatusSchema,
  source: calendarProjectSource,
});

/**
 * A planting's lifecycle milestones, in the order they occur. Each populated
 * milestone date becomes its own read-only calendar item — see
 * `loadCalendarPlantings`/`mapPlantingItems` in repo/calendar-plantings.ts.
 */
const calendarPlantingMilestone = z
  .enum(["sowed", "planned_transplant", "transplanted", "finished"])
  .meta({ id: "CalendarPlantingMilestone" });
export type CalendarPlantingMilestone = z.infer<
  typeof calendarPlantingMilestone
>;

/** Shared between the calendar UI's metadata line and the garden ICS feed's
 * event summary, so the two never name a milestone differently. */
export const CALENDAR_PLANTING_MILESTONE_LABELS = {
  sowed: "Sowed",
  planned_transplant: "Planned transplant",
  transplanted: "Transplanted",
  finished: "Finished",
} satisfies Record<CalendarPlantingMilestone, string>;

export const calendarPlantingItem = z.object({
  kind: z.literal("planting"),
  source: calendarPlantingSource,
  id: plantingShortcode,
  milestone: calendarPlantingMilestone,
  title: z.string(),
  plantId: plantShortcode.nullable().optional(),
  locationId: locationShortcode.nullable().optional(),
  locationName: z.string().nullable(),
  plannedWindow: z.string().nullable(),
  ...calendarItemBase,
  interaction: z.literal("read-only"),
});

const calendarShipmentStage = z.enum(["delivered", "eta"]);

const calendarShipmentStatus = z
  .enum([
    "delivered",
    "out_for_delivery",
    "in_transit",
    "delayed",
    "exception",
    "pending",
  ])
  .meta({ id: "CalendarShipmentStatus" });

export const calendarShipmentItem = z.object({
  kind: z.literal("shipment"),
  source: calendarShipmentSource,
  id: shipmentShortcode,
  title: z.string(),
  stage: calendarShipmentStage,
  status: calendarShipmentStatus.optional(),
  reportOnly: z.boolean().optional(),
  carrierId: vendorShortcode.nullable(),
  carrierName: z.string().nullable(),
  carrierImage: displayImageSummary.nullable(),
  vendorName: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  purchaseId: purchaseShortcode.nullable(),
  purchaser: calendarParty.nullable(),
  productNames: z.array(z.string()),
  statusLabel: z.string().nullable(),
  etaWindow: z.string().nullable(),
  etaBounds: shipmentEstimateBounds.nullable().optional(),
  ...calendarItemBase,
  interaction: z.literal("read-only"),
});

export const calendarOutingItem = z.object({
  kind: z.literal("outing"),
  source: calendarOutingSource,
  id: outingShortcode,
  title: z.string(),
  outingKind: outingKindSchema,
  placeId: placeShortcode.nullable().optional(),
  placeName: z.string().nullable(),
  setCount: z.number().int().min(0),
  memberIds: z.array(ledgerPartyShortcode),
  ...calendarItemBase,
  interaction: z.literal("read-only"),
});

/** @public One Google calendar an event occurrence appears on. */
export const calendarEventCalendarRef = z
  .object({
    /** The `GoogleCalendarSource` id. */
    id: z.string().min(1),
    name: z.string(),
    /** The calendar's Google background colour, `#rrggbb`. */
    color: z.string(),
    /** The household member this calendar belongs to, when assigned. */
    memberId: ledgerPartyShortcode.nullable(),
  })
  .meta({ id: "CalendarEventCalendarRef" });
/** @public */
export type CalendarEventCalendarRef = z.infer<typeof calendarEventCalendarRef>;

/**
 * @public One Google Calendar occurrence, read-only. The same event on several
 * enabled calendars (matched by iCalUID and start) arrives once, listing every
 * calendar. `startDate`/`endDateExclusive` are household-local layout days even
 * for timed events; `startAt`/`endAt` carry the instants for timed ones.
 */
export const calendarEventItem = z.object({
  kind: z.literal("event"),
  /** Stable occurrence key; not a Cubby shortcode. */
  id: z.string().min(1),
  title: z.string(),
  ...calendarItemBase,
  interaction: z.literal("read-only"),
  allDay: z.boolean(),
  recurring: z.boolean(),
  startAt: z.iso.datetime().nullable(),
  endAt: z.iso.datetime().nullable(),
  timeZone: z.string().nullable(),
  location: z.string().nullable(),
  htmlLink: z.string().nullable(),
  calendars: z.array(calendarEventCalendarRef).min(1),
  /** Members of every listed calendar; empty when none is assigned. */
  memberIds: z.array(ledgerPartyShortcode),
  /** Listed on more than one member's calendar, or on an unassigned one. */
  shared: z.boolean(),
});
/** @public */
export type CalendarEventItem = z.infer<typeof calendarEventItem>;

const calendarItem = z.discriminatedUnion("kind", [
  calendarMealItem,
  calendarTaskItem,
  calendarExpenseItem,
  calendarPurchaseItem,
  calendarProjectItem,
  calendarPlantingItem,
  calendarShipmentItem,
  calendarOutingItem,
  calendarEventItem,
]);
export type CalendarItem = z.infer<typeof calendarItem>;
/** A calendar item backed by a Cubby entity: everything but Google events. */
export type EntityCalendarItem = Exclude<CalendarItem, { kind: "event" }>;

export const isEntityCalendarItem = (
  item: CalendarItem,
): item is EntityCalendarItem => item.kind !== "event";

/**
 * How many days an open commitment is past due on `today`, or null when it is
 * not late. A Task is late once its last due day has passed and it is not
 * done; a planned Expense is late once its date has passed and it is still
 * planned (`future`), the same "unpaid planned" the cash-flow projection
 * carries forward as overdue. Nothing else is ever late.
 *
 * The range read buckets late items on `rollForwardTo`; a client reading a
 * window without today uses this to style them late on their own date.
 */
export function calendarItemLateDays(
  item: CalendarItemLateFacts,
  today: string,
): number | null {
  const lastDay =
    item.kind === "task" && item.status !== "done"
      ? epochDayOf(item.endDateExclusive) - 1
      : item.kind === "expense" && item.future
        ? epochDayOf(item.startDate)
        : null;
  if (lastDay === null) return null;
  const late = epochDayOf(today) - lastDay;
  return late > 0 ? late : null;
}

/** What lateness reads: a rich item and a compact overview item both carry it. */
export type CalendarItemLateFacts = {
  kind: CalendarItemKind;
  startDate: string;
  endDateExclusive: string;
  status?: string;
  future?: boolean;
};

/** What occurrence identity reads, from a rich or a compact item. */
export type CalendarItemKeyFacts = {
  kind: CalendarItemKind;
  id: string;
  startDate: string;
  occurrence?: string;
  milestone?: string;
};

/** Entity identity owns links/media; occurrence identity owns layout/selection. */
export const calendarItemKey = (item: CalendarItemKeyFacts): string => {
  const base = `${item.kind}:${item.id}`;
  if (item.kind === "purchase")
    return `${base}:${item.occurrence}:${item.startDate}`;
  if (item.kind === "planting") return `${base}:${item.milestone}`;
  return base;
};

/** Each source uses its ordinary list filter contract. Active source filters
 * intersect source membership: a task filter excludes non-task sources. */
const calendarListFilterFields = <T extends z.ZodTypeAny>(idSchema: T) => ({
  searchQuery: z.string().trim().min(1).max(100).optional(),
  ids: z.array(idSchema).max(500).optional(),
});

/** Which kinds show: `kinds` (absent = every kind) minus `kindsExclude`.
 * Excluding every kind is an empty read, never an error. */
const calendarKindFields = valueListFilterFields(
  "kinds",
  z.array(calendarSourceKind).nonempty().optional(),
);

/** Sentinel for household-wide or unattributed items in the calendar member filter. */
export const CALENDAR_SHARED_MEMBER = "shared" as const;

export const calendarMemberFilterValue = z.union([
  ledgerPartyShortcode,
  z.literal(CALENDAR_SHARED_MEMBER),
]);
export type CalendarMemberFilterValue = z.infer<
  typeof calendarMemberFilterValue
>;

/** Which household members show: `members` (absent = every member + shared) minus `membersExclude`. */
const calendarMemberFields = valueListFilterFields(
  "members",
  z.array(calendarMemberFilterValue).nonempty().optional(),
);

/**
 * Whether an item attributed to `itemMemberIds` (individual household member
 * shortcodes; empty = household-wide/unattributed) passes the member filter.
 *
 * Purchases, shipments and purchase-backed expenses are attributed to who
 * bought them (empty / Shared when unknown), never who they are for. Joint
 * items involving 2+ members (e.g. a shared dinner or a split standalone
 * expense) stay visible whenever Shared OR any involved member is enabled — so
 * soloing one person keeps joint items they participate in while hiding the
 * other person's solo items and unassigned household items.
 */
export function matchesCalendarMembers(
  itemMemberIds: readonly string[],
  householdMemberIds: readonly string[],
  include?: readonly string[],
  exclude?: readonly string[],
): boolean {
  if (!include?.length && !exclude?.length) return true;
  const householdSet = new Set(householdMemberIds);
  const allValues = [...householdMemberIds, CALENDAR_SHARED_MEMBER];
  const visible = new Set<string>(
    allValues.filter((value) => matchesIncludeExclude(value, include, exclude)),
  );
  const members = itemMemberIds.filter((id) => householdSet.has(id));
  if (members.length === 0) return visible.has(CALENDAR_SHARED_MEMBER);
  if (members.length === 1) return visible.has(members[0]!);
  return (
    visible.has(CALENDAR_SHARED_MEMBER) || members.some((id) => visible.has(id))
  );
}

const calendarFilterFields = {
  ...calendarKindFields,
  ...calendarMemberFields,
  /** Narrows purchases, expenses and shipments only. Omitted is `everyone`;
   * a member filter replaces it. */
  orders: z.enum(ORDER_SCOPES).optional(),
  filters: z
    .object({
      meal: z
        .object({
          ...mealFilterFields,
          ...calendarListFilterFields(mealShortcode),
        })
        .strict()
        .optional(),
      task: z
        .object({
          ...taskFilterFields,
          ...calendarListFilterFields(taskShortcode),
        })
        .strict()
        .optional(),
      spending: z
        .object({
          ...expenseFilterFields,
          ...calendarListFilterFields(expenseShortcode),
        })
        .strict()
        .optional(),
      project: z
        .object({
          ...projectFilterFields,
          ...calendarListFilterFields(projectShortcode),
        })
        .strict()
        .optional(),
      planting: z
        .object({
          ...plantingFilterFields,
          ...calendarListFilterFields(plantingShortcode),
        })
        .strict()
        .optional(),
      shipment: z
        .object({
          ...shipmentFilterFields,
          ...calendarListFilterFields(shipmentShortcode),
        })
        .strict()
        .optional(),
      outing: z
        .object({
          ...outingFilterFields,
          ...calendarListFilterFields(outingShortcode),
        })
        .strict()
        .optional(),
    })
    .strict()
    .optional(),
};

const calendarFiltersInput = z
  .object(calendarFilterFields)
  .strict()
  .meta({ id: "CalendarFiltersInput" });
export type CalendarFiltersInput = z.infer<typeof calendarFiltersInput>;

/**
 * Google Calendar event filters. They sit beside `kinds`, never inside
 * `filters`, so they narrow events without hiding any other kind.
 */
const calendarEventFilterFields = {
  ...valueListFilterFields(
    "calendars",
    z.array(z.string().min(1)).nonempty().optional(),
  ),
  includeTimed: z
    .boolean()
    .optional()
    .describe("Include timed Google Calendar events. Default true."),
  includeRecurring: z
    .boolean()
    .optional()
    .describe("Include recurring Google Calendar occurrences. Default true."),
};

export const calendarSourceMatches = (
  kind: CalendarSourceKind,
  input: CalendarFiltersInput,
): boolean =>
  matchesIncludeExclude(kind, input.kinds, input.kindsExclude) &&
  Object.entries(input.filters ?? {}).every(
    ([source, filters]) =>
      source === kind ||
      !filters ||
      !Object.entries(filters).some(
        ([key, value]) => value !== undefined && !key.startsWith("includeSub"),
      ),
  );

const calendarWindowBounds = {
  startDate: plainDate,
  endDateExclusive: plainDate,
};

const orderedCalendarBounds = (value: {
  startDate: string;
  endDateExclusive: string;
}) => value.startDate < value.endDateExclusive;
const calendarBoundsOrderError = {
  message: "endDateExclusive must be after startDate",
  path: ["endDateExclusive"],
};

export const calendarWindowInput = z
  .object({
    ...calendarWindowBounds,
    ...calendarKindFields,
    ...calendarMemberFields,
    orders: calendarFilterFields.orders,
    ...calendarEventFilterFields,
    rollForwardTo: plainDate
      .optional()
      .describe(
        "The household's today. When it falls inside the window, open Tasks and planned Expenses that are past due are bucketed on this day in `days`, and those dated before the window are also read. Each item keeps its true dates. Omit it to leave every item on its own date.",
      ),
  })
  .strict()
  .refine(orderedCalendarBounds, calendarBoundsOrderError)
  .refine((value) => calendarRangeDays(value) <= MAX_CALENDAR_RANGE_DAYS, {
    message: `calendar range cannot exceed ${MAX_CALENDAR_RANGE_DAYS} days`,
    path: ["endDateExclusive"],
  });
/** Web calendar queries additionally intersect the ordinary source filters. */
export const calendarRangeInput = calendarWindowInput.safeExtend({
  filters: calendarFilterFields.filters,
});
export type CalendarRangeInput = z.infer<typeof calendarRangeInput>;

const calendarDaySummary = z
  .object({
    actualSpend: money,
    plannedSpend: money,
    /** The day's meals' combined calories. */
    mealKcal: measureEstimate,
    taskCount: z.number().int(),
    /** Tasks counted in `taskCount` that are not done. */
    openTaskCount: z.number().int(),
    /** Every meal on the day, whatever its slot. */
    mealCount: z.number().int(),
    /** Meals typed dinner. A day with at least one has its dinner planned. */
    dinnerCount: z.number().int(),
    /** Meals with no meal type, which may or may not be the day's dinner. */
    unslottedMealCount: z.number().int(),
    /**
     * Every item (any kind, plantings included) whose span covers this day.
     * With `rollForwardTo`, a late item is listed on that day only.
     */
    itemIds: z.array(z.string()),
  })
  .meta({ id: "CalendarDaySummary" });
export type CalendarDaySummary = z.infer<typeof calendarDaySummary>;

/** The day figures `sumCalendarDays` adds: a rich summary or a compact overview day. */
export type CalendarDayTotals = Pick<
  CalendarDaySummary,
  | "actualSpend"
  | "plannedSpend"
  | "taskCount"
  | "openTaskCount"
  | "mealCount"
  | "dinnerCount"
  | "unslottedMealCount"
>;

/**
 * Totals over any run of days: a week's gutter, a dragged range, a month row.
 * The server sends no week summary; clients sum the day summaries they hold.
 */
export function sumCalendarDays(days: readonly CalendarDayTotals[]) {
  let actualCents = 0;
  let plannedCents = 0;
  const total = {
    dayCount: days.length,
    taskCount: 0,
    openTaskCount: 0,
    mealCount: 0,
    /** Days with at least one dinner: the x in "Dinners x/7". */
    dinnerDays: 0,
    unslottedMealCount: 0,
  };
  for (const day of days) {
    actualCents += cents(day.actualSpend);
    plannedCents += cents(day.plannedSpend);
    total.taskCount += day.taskCount;
    total.openTaskCount += day.openTaskCount;
    total.mealCount += day.mealCount;
    total.dinnerDays += day.dinnerCount > 0 ? 1 : 0;
    total.unslottedMealCount += day.unslottedMealCount;
  }
  return {
    ...total,
    actualSpend: dollars(actualCents),
    plannedSpend: dollars(plannedCents),
  };
}

/**
 * What a selected run of days says about itself. Mirrored by Swift
 * `CalendarRangeTotals`; `golden-vectors/calendar-range-totals.json` holds
 * both to the same figures and words.
 *
 * Meals count on days up to `today`, since a planned meal is not logged yet. A
 * multi-day task contributes to every day it covers, so summing completed
 * tasks would count it more than once; days that show one are counted instead.
 */
export function calendarRangeTotals(
  days: readonly { day: string; totals: CalendarDayTotals }[],
  today: string,
) {
  const { actualSpend, plannedSpend } = sumCalendarDays(
    days.map(({ totals }) => totals),
  );
  return {
    actualSpend,
    plannedSpend,
    loggedMealCount: sumCalendarDays(
      days.filter(({ day }) => day <= today).map(({ totals }) => totals),
    ).mealCount,
    completedTaskDays: days.filter(
      ({ totals }) => totals.taskCount > totals.openTaskCount,
    ).length,
  };
}

/**
 * A planting's time in the ground, so a season bar draws in months that hold
 * none of its milestones. Not a calendar item: it is never in `days`.
 */
const calendarPlantingSeason = z
  .object({
    id: plantingShortcode,
    title: z.string(),
    locationName: z.string().nullable(),
    /** The sow date, or the transplant date when it was never sown here. */
    startDate: plainDate,
    /** The day after the finish date; the window's end when `openEnded`. */
    endDateExclusive: plainDate,
    /** No finish date is recorded: the season runs on past the window. */
    openEnded: z.boolean(),
  })
  .meta({ id: "CalendarPlantingSeason" });
export type CalendarPlantingSeason = z.infer<typeof calendarPlantingSeason>;

/** Present only when the read rolled late items forward. */
const calendarRollForward = z
  .object({
    date: plainDate,
    /** Keys of the late items bucketed on `date`, oldest first. */
    itemIds: z.array(z.string()),
    /** Late items dated before the window that the read left out. */
    overflowCount: z.number().int().nonnegative(),
  })
  .meta({ id: "CalendarRollForward" });

export const calendarRangeOut = z.object({
  items: z.array(calendarItem),
  days: z.record(plainDate, calendarDaySummary),
  /** Every planting whose season overlaps the window, when plantings are read. */
  plantingSeasons: z.array(calendarPlantingSeason).optional(),
  rollForward: calendarRollForward.optional(),
});
export type CalendarRangeOut = z.infer<typeof calendarRangeOut>;

/** Schedule is a two-kind read. It uses the calendar range and project/task
 * filters, while meal, expense, and project-only filters do not constrain its
 * rows. Fully undated Tasks and Plantings remain visible in every window. */
export const calendarScheduleOut = z.object({
  tasks: z.array(taskOut),
  plantings: z.array(plantingOut),
});

// --- Web-only compact calendar views ----------------------------------------

/**
 * The long period a compact overview window draws, from its length: about a
 * quarter, half a year, or a year. Thresholds leave room for week padding.
 */
type CalendarOverviewScale = "quarter" | "half-year" | "year";
export function calendarOverviewScale(value: {
  startDate: string;
  endDateExclusive: string;
}): CalendarOverviewScale {
  const days = calendarRangeDays(value);
  return days <= 130 ? "quarter" : days <= 250 ? "half-year" : "year";
}

/**
 * Recorded spend under these absolute amounts never takes a line of a long
 * period's grid; it stays in the day figures, the Spend shade and the day's
 * detail. Planned and rolled-forward spend always draws. The overview read
 * leaves these out of `items`, and the grid applies the same floors.
 */
export const CALENDAR_OVERVIEW_SPEND_FLOOR = {
  quarter: { expense: 60, purchase: 0 },
  "half-year": { expense: 150, purchase: 100 },
  year: { expense: 400, purchase: 250 },
} as const satisfies Record<
  CalendarOverviewScale,
  { expense: number; purchase: number }
>;

/** Shipments draw in quarters and half years, never in a year. */
export const calendarOverviewDrawsShipments = (scale: CalendarOverviewScale) =>
  scale !== "year";

const calendarOverviewItemBase = {
  title: z.string(),
  ...calendarItemDates,
};

/** One Google calendar a compact event appears on, as a label and stripe need it. */
const calendarOverviewEventCalendar = calendarEventCalendarRef.omit({
  memberId: true,
});

/**
 * A record as a long period draws it: identity, dates, title and only the
 * facts its line, icon, ordering and interaction read. Meals never draw as
 * lines, so they appear only in the day figures and `kindCounts`.
 */
const calendarOverviewItem = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("task"),
      id: taskShortcode,
      ...calendarOverviewItemBase,
      status: taskStatusSchema,
    }),
    z.object({
      kind: z.literal("expense"),
      id: expenseShortcode,
      ...calendarOverviewItemBase,
      future: z.boolean(),
      cost: moneyNullable,
    }),
    z.object({
      kind: z.literal("purchase"),
      id: purchaseShortcode,
      ...calendarOverviewItemBase,
      occurrence: z.enum(["original", "refund"]),
      ledgerAmount: money,
    }),
    z.object({
      kind: z.literal("project"),
      id: projectShortcode,
      ...calendarOverviewItemBase,
    }),
    z.object({
      kind: z.literal("planting"),
      id: plantingShortcode,
      ...calendarOverviewItemBase,
      milestone: calendarPlantingMilestone,
    }),
    z.object({
      kind: z.literal("shipment"),
      id: shipmentShortcode,
      ...calendarOverviewItemBase,
      stage: calendarShipmentStage,
    }),
    z.object({
      kind: z.literal("outing"),
      id: outingShortcode,
      ...calendarOverviewItemBase,
      outingKind: outingKindSchema,
    }),
    z.object({
      kind: z.literal("event"),
      /** The occurrence key `calendar.range` uses for the same event. */
      id: z.string().min(1),
      ...calendarOverviewItemBase,
      allDay: z.boolean(),
      recurring: z.boolean(),
      startAt: z.iso.datetime().nullable(),
      calendars: z.array(calendarOverviewEventCalendar).min(1),
    }),
  ])
  .meta({ id: "CalendarOverviewItem" });
export type CalendarOverviewItem = z.infer<typeof calendarOverviewItem>;

/**
 * One day of an overview: the figures `sumCalendarDays` adds, plus exact
 * counts in place of the rich read's per-day item keys.
 */
const calendarOverviewDay = z
  .object({
    ...calendarDaySummary.omit({ mealKcal: true, itemIds: true }).shape,
    /**
     * Every record whose span covers the day, meals and plantings included:
     * the length of `calendar.range`'s `itemIds` for the same day.
     */
    itemCount: z.number().int().nonnegative(),
    /**
     * The Busy shade's figure: records other than meals and all-day events,
     * each counted on the day it shows first. A late record counts on the
     * roll-forward day; a span counts on its start day, never while it
     * continues, so a span that began before the window does not count.
     */
    busyCount: z.number().int().nonnegative(),
  })
  .meta({ id: "CalendarOverviewDay" });
export type CalendarOverviewDay = z.infer<typeof calendarOverviewDay>;

export const calendarOverviewOut = z.object({
  days: z.record(plainDate, calendarOverviewDay),
  /**
   * The records a long period of this window's length can draw, in the rich
   * read's order: meals, recorded spend under the period's floor and, in a
   * year, shipments are left out. Day figures and counts include them.
   */
  items: z.array(calendarOverviewItem),
  plantingSeasons: z.array(calendarPlantingSeason).optional(),
  rollForward: calendarRollForward.optional(),
  /**
   * Distinct records per source in the window, after every filter: the same
   * count `calendar.range` items would give. Sources the input does not read
   * are absent.
   */
  kindCounts: z.partialRecord(
    calendarSourceKind,
    z.number().int().nonnegative(),
  ),
});
export type CalendarOverviewOut = z.infer<typeof calendarOverviewOut>;

/** A Task as the Schedule timeline lays it out. */
const calendarTimelineTask = z.object({
  id: taskShortcode,
  name: z.string(),
  due: storedDateRangeSchema.nullable(),
  status: taskStatusSchema,
  projectId: projectShortcode.nullable(),
  projectName: z.string().nullable(),
});
/** A Planting as the Schedule timeline lays it out. */
const calendarTimelinePlanting = z.object({
  finished: z.boolean(),
  id: plantingShortcode,
  displayName: z.string(),
  locationId: locationShortcode.nullable(),
  locationName: z.string().nullable(),
  plannedWindow: z.string().nullable(),
  /** Sowed to finished, as on the Planting. */
  season: storedDateRangeSchema.nullable(),
  plannedTransplantOn: plainDate.nullable(),
  transplantedOn: plainDate.nullable(),
});

/**
 * The Schedule timeline: dated Tasks and Plantings that overlap the window
 * (a planting season straddling it included) and every undated one.
 */
export const calendarTimelineOut = z.object({
  tasks: z.array(calendarTimelineTask),
  plantings: z.array(calendarTimelinePlanting),
});
export type CalendarTimelineOut = z.infer<typeof calendarTimelineOut>;

/**
 * Some days inside an overview's window, read in full under the overview's
 * own rules: its filters, its roll-forward day and its pre-window late cap.
 */
export const calendarDetailInput = z
  .object({
    parent: calendarRangeInput,
    ...calendarWindowBounds,
  })
  .strict()
  .refine(orderedCalendarBounds, calendarBoundsOrderError)
  .refine(
    (value) =>
      value.startDate >= value.parent.startDate &&
      value.endDateExclusive <= value.parent.endDateExclusive,
    {
      message: "detail days must fall inside the parent window",
      path: ["startDate"],
    },
  );
export type CalendarDetailInput = z.infer<typeof calendarDetailInput>;

export const calendarFeedOut = z.object({ token: z.string().nullable() });
export const calendarRotateFeedOut = z.object({ token: z.string() });

/**
 * A Calendar app password is intentionally separate from the bearer token used
 * by read-only subscriptions. The password itself is never readable after its
 * one-time creation response.
 */
export const calendarCredentialOut = z.object({
  configured: z.boolean(),
  username: z.string(),
  createdAt: z.iso.datetime().nullable(),
});
export type CalendarCredential = z.infer<typeof calendarCredentialOut>;

export const calendarRotateCredentialOut = z.object({
  username: z.string(),
  password: z.string(),
  createdAt: z.iso.datetime(),
});
export type CalendarRotateCredential = z.infer<
  typeof calendarRotateCredentialOut
>;

export const calendarRevokeCredentialOut = z.object({ revoked: z.boolean() });

export const clearCalendarUncertainWriteInput = z.object({
  record: z
    .union([taskShortcode, mealShortcode])
    .optional()
    .describe("Leased record required for a delegated confirmation."),
  collection: calDavCollectionSchema,
  filename: z.string().min(1),
});

export type CalendarScheduleOut = z.infer<typeof calendarScheduleOut>;

// --- Google Calendar sources -------------------------------------------------

export type {
  GoogleCalendarKind,
  GoogleCalendarReceiptStatus,
  GoogleCalendarSyncMode,
  GoogleCalendarSyncTrigger,
};

const googleCalendarSyncState = z
  .object({
    lastSuccessAt: z.iso.datetime().nullable(),
    lastAttemptAt: z.iso.datetime().nullable(),
    lastErrorCode: z.string().nullable(),
    lastErrorMessage: z.string().nullable(),
    /** A sync currently holds the source's lease. */
    syncing: z.boolean(),
  })
  .meta({ id: "GoogleCalendarSyncState" });

/** @public */
export const googleCalendarSourceOut = z
  .object({
    id: z.string().min(1),
    /** Better Auth `account.id`. */
    accountId: z.string().nullable(),
    remoteCalendarId: z.string(),
    kind: googleCalendarKindSchema,
    name: z.string(),
    color: z.string(),
    timeZone: z.string().nullable(),
    accessRole: z.string().nullable(),
    primary: z.boolean(),
    /** Cubby's own published feed, subscribed back into Google. */
    isCubbySubscription: z.boolean(),
    enabled: z.boolean(),
    memberId: ledgerPartyShortcode.nullable(),
    /** Google stopped listing the calendar for its account. */
    unavailableAt: z.iso.datetime().nullable(),
    sync: googleCalendarSyncState.nullable(),
  })
  .meta({ id: "GoogleCalendarSource" });
/** @public */
export type GoogleCalendarSourceOut = z.infer<typeof googleCalendarSourceOut>;

/** @public */
export const googleCalendarConnectionOut = z
  .object({
    /** Better Auth `account.id`. */
    accountId: z.string(),
    email: z.string().nullable(),
    /** Linked household member owning this Google account, when linked. */
    ledgerPartyShortcode: ledgerPartyShortcode.nullable().optional(),
    /**
     * The viewer owns this connection and may sync or manage its calendars.
     */
    canManage: z.boolean(),
    /**
     * True when a direct household member session may edit/enable calendars on
     * this connection (including another household member's account).
     */
    canEdit: z.boolean().optional(),
    /** The account granted `calendar.readonly`; false means reconnect. */
    calendarScopeGranted: z.boolean(),
    sources: z.array(googleCalendarSourceOut),
  })
  .meta({ id: "GoogleCalendarConnection" });
/** @public */
export type GoogleCalendarConnectionOut = z.infer<
  typeof googleCalendarConnectionOut
>;

export const listGoogleCalendarsOut = z.object({
  connections: z.array(googleCalendarConnectionOut),
});
/** @public */
export type ListGoogleCalendarsOut = z.infer<typeof listGoogleCalendarsOut>;

export const updateGoogleCalendarInput = z
  .object({
    id: z.string().min(1),
    enabled: z.boolean().optional(),
    /** Assign to a household member, or null for shared. */
    memberId: ledgerPartyShortcode.nullable().optional(),
  })
  .strict()
  .refine(
    (value) => value.enabled !== undefined || value.memberId !== undefined,
    { message: "Provide enabled or memberId" },
  );
/** @public */
export type UpdateGoogleCalendarInput = z.infer<
  typeof updateGoogleCalendarInput
>;

export const syncGoogleCalendarsInput = z
  .object({
    /** Limit the sync to these sources; absent = every enabled source. */
    sourceIds: z.array(z.string().min(1)).nonempty().optional(),
    /** Discard sync tokens and resync from scratch. */
    full: z.boolean().optional(),
  })
  .strict();
/** @public */
export type SyncGoogleCalendarsInput = z.infer<typeof syncGoogleCalendarsInput>;

export const syncGoogleCalendarsOut = z.object({
  results: z.array(
    z.object({
      sourceId: z.string(),
      status: googleCalendarReceiptStatusSchema,
      eventsUpserted: z.number().int().nonnegative(),
      eventsDeleted: z.number().int().nonnegative(),
      errorCode: z.string().nullable(),
      errorMessage: z.string().nullable(),
    }),
  ),
});
/** @public */
export type SyncGoogleCalendarsOut = z.infer<typeof syncGoogleCalendarsOut>;

/** Reminders keep completed Tasks this long. */
export const REMINDER_COMPLETED_WINDOW_DAYS = 30;
