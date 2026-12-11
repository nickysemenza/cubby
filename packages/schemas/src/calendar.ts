import {
  calendarSourceEntity,
  calendarSourceKind,
  type CalendarSourceKind,
} from "./calendar-kinds";
import { type MealOut } from "@cubby/schemas/entities/meal";
import { type ExpenseOut } from "@cubby/schemas/entities/expense";
import { type TaskOut, taskOut } from "@cubby/schemas/entities/task";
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
import { dataQuality } from "./data-quality";
import { money, moneyNullable } from "./money";
import {
  mealShortcode,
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
import { shipmentFilterFields } from "./shipment";
import { mealKindSchema, mealTypeSchema } from "./meal-classification";
import { measureEstimate } from "./nutrition";
import { plantingOut } from "@cubby/schemas/entities/planting";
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

const MAX_CALENDAR_RANGE_DAYS = 366;
const MILLISECONDS_PER_DAY = 86_400_000;

function calendarRangeDays(value: {
  startDate: string;
  endDateExclusive: string;
}): number {
  return (
    (Date.parse(`${value.endDateExclusive}T00:00:00Z`) -
      Date.parse(`${value.startDate}T00:00:00Z`)) /
    MILLISECONDS_PER_DAY
  );
}

const calendarItemKind = z
  .enum([
    "meal",
    "task",
    "expense",
    "purchase",
    "project",
    "planting",
    "shipment",
  ])
  .meta({ id: "CalendarItemKind" });
export type CalendarItemKind = z.infer<typeof calendarItemKind>;

export { calendarSourceEntity, type CalendarSourceKind };

const calendarInteraction = z
  .enum(["move", "read-only"])
  .meta({ id: "CalendarInteraction" });

const calendarItemBase = {
  startDate: plainDate,
  endDateExclusive: plainDate,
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
  projectName: z.string().nullable(),
  assignedProjectName: z.string().nullable().optional(),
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

const calendarParty = z.object({
  id: ledgerPartyShortcode,
  name: z.string(),
  inherited: z.boolean(),
});

const calendarSpendingContext = z.object({
  beneficiarySources: z.array(calendarBeneficiarySource),
  projectNames: z.array(z.string()),
  /** Effective spending-category allocations, largest share first. */
  spendingCategories: z.array(
    calendarCategoryShare.extend({ id: spendingCategoryShortcode }),
  ),
  /** Product categories of the event's lines, largest share first. */
  productCategories: z.array(
    calendarCategoryShare.extend({
      id: productCategoryShortcode,
      lineCount: z.number().int().positive(),
    }),
  ),
  parties: z.array(calendarParty),
});

export const calendarExpenseItem = z.object({
  kind: z.literal("expense"),
  id: expenseShortcode,
  title: z.string(),
  ...calendarItemBase,
  interaction: calendarInteraction,
  future: z.boolean(),
  cost: moneyNullable,
  source: calendarExpenseSource,
  projectName: z.string().nullable(),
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

export const calendarProjectItem = z.object({
  kind: z.literal("project"),
  id: projectShortcode,
  title: z.string(),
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
  .enum(["sowed", "transplanted", "finished"])
  .meta({ id: "CalendarPlantingMilestone" });
export type CalendarPlantingMilestone = z.infer<
  typeof calendarPlantingMilestone
>;

/** Shared between the calendar UI's metadata line and the garden ICS feed's
 * event summary, so the two never name a milestone differently. */
export const CALENDAR_PLANTING_MILESTONE_LABELS = {
  sowed: "Sowed",
  transplanted: "Transplanted",
  finished: "Finished",
} satisfies Record<CalendarPlantingMilestone, string>;

export const calendarPlantingItem = z.object({
  kind: z.literal("planting"),
  source: calendarPlantingSource,
  id: plantingShortcode,
  milestone: calendarPlantingMilestone,
  title: z.string(),
  locationName: z.string().nullable(),
  plannedWindow: z.string().nullable(),
  ...calendarItemBase,
  interaction: z.literal("read-only"),
});

const calendarShipmentStage = z.enum(["delivered", "eta"]);

export const calendarShipmentItem = z.object({
  kind: z.literal("shipment"),
  source: calendarShipmentSource,
  id: shipmentShortcode,
  title: z.string(),
  stage: calendarShipmentStage,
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
  ...calendarItemBase,
  interaction: z.literal("read-only"),
});

const calendarItem = z.discriminatedUnion("kind", [
  calendarMealItem,
  calendarTaskItem,
  calendarExpenseItem,
  calendarPurchaseItem,
  calendarProjectItem,
  calendarPlantingItem,
  calendarShipmentItem,
]);
export type CalendarItem = z.infer<typeof calendarItem>;

/** Entity identity owns links/media; occurrence identity owns layout/selection. */
export const calendarItemKey = (item: CalendarItem): string => {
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
 * Joint items involving 2+ members (e.g. a shared dinner or split expense) stay
 * visible whenever Shared OR any involved member is enabled — so soloing one
 * person keeps joint items they participate in while hiding the other person's
 * solo items and unassigned household items.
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
    })
    .strict()
    .optional(),
};

/** The combined calendar's declared sources and date projections. */
export const calendarSources = {
  meal: { dates: ["date"] },
  task: { dates: ["due"] },
  spending: { dates: ["date"] },
  project: { projection: "subtree-date-windows" },
  planting: { dates: ["season", "transplantedOn"] },
  shipment: { projection: "delivery-and-eta" },
} as const satisfies {
  meal: { dates: readonly (keyof MealOut)[] };
  task: { dates: readonly (keyof TaskOut)[] };
  spending: { dates: readonly (keyof ExpenseOut)[] };
  project: { projection: "subtree-date-windows" };
  planting: { dates: readonly (keyof z.infer<typeof plantingOut>)[] };
  shipment: { projection: "delivery-and-eta" };
};

const calendarFiltersInput = z
  .object(calendarFilterFields)
  .strict()
  .meta({ id: "CalendarFiltersInput" });
export type CalendarFiltersInput = z.infer<typeof calendarFiltersInput>;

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

export const calendarWindowInput = z
  .object({
    startDate: plainDate,
    endDateExclusive: plainDate,
    ...calendarKindFields,
    ...calendarMemberFields,
  })
  .strict()
  .refine((value) => value.startDate < value.endDateExclusive, {
    message: "endDateExclusive must be after startDate",
    path: ["endDateExclusive"],
  })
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
    /** Every item (any kind, plantings included) whose span covers this day. */
    itemIds: z.array(z.string()),
  })
  .meta({ id: "CalendarDaySummary" });
export type CalendarDaySummary = z.infer<typeof calendarDaySummary>;

export const calendarRangeOut = z.object({
  items: z.array(calendarItem),
  days: z.record(plainDate, calendarDaySummary),
});
export type CalendarRangeOut = z.infer<typeof calendarRangeOut>;

/** Schedule is a two-kind read. It uses the calendar range and project/task
 * filters, while meal, expense, and project-only filters do not constrain its
 * rows. Fully undated Tasks and Plantings remain visible in every window. */
export const calendarScheduleOut = z.object({
  tasks: z.array(taskOut),
  plantings: z.array(plantingOut),
});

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

const calendarFeedDocumentInspection = z.object({
  etag: z.string(),
  generatedAt: z.iso.datetime(),
  revision: z.number().int().nonnegative(),
  itemCount: z.number().int().nonnegative(),
  byteLength: z.number().int().nonnegative(),
});

const calDavCollectionSchema = z.enum([
  "tasks",
  "completed-tasks",
  "meals",
  "reminders",
  "my-reminders",
]);

export const calendarFeedInspectionOut = z.object({
  schemaVersion: z.literal(1),
  inspectedAt: z.iso.datetime(),
  runtime: z.literal("durable-object"),
  origin: z.url(),
  object: z.object({
    id: z.string().nullable(),
    jurisdiction: z.string().nullable(),
  }),
  tokenConfigured: z.boolean(),
  snapshot: z
    .object({
      revision: z.number().int().nonnegative(),
      changeSeq: z.number().int().nonnegative().optional(),
      generatedAt: z.iso.datetime().nullable(),
    })
    .nullable(),
  dirty: z
    .object({
      reason: z.string(),
      sequence: z.number().int().nonnegative(),
    })
    .nullable(),
  alarmAt: z.iso.datetime().nullable(),
  feeds: z.object({
    meals: calendarFeedDocumentInspection.nullable(),
    tasks: calendarFeedDocumentInspection.nullable(),
    all: calendarFeedDocumentInspection.nullable(),
  }),
  caldav: z
    .object({
      counts: z.object({
        tasks: z.number().int().nonnegative(),
        completedTasks: z.number().int().nonnegative(),
        meals: z.number().int().nonnegative(),
        reminders: z.number().int().nonnegative(),
        myReminders: z.number().int().nonnegative(),
      }),
      uncertainWrites: z.array(
        z.object({
          collection: calDavCollectionSchema,
          filename: z.string(),
          shortcode: z.string().nullable(),
          startedAt: z.iso.datetime(),
        }),
      ),
      refreshFailedAt: z.iso.datetime().nullable(),
      ready: z.boolean(),
    })
    .nullable()
    .optional(),
});
export type CalendarFeedInspection = z.infer<typeof calendarFeedInspectionOut>;
export type CalendarFeedDocumentInspection = z.infer<
  typeof calendarFeedDocumentInspection
>;

export const clearCalendarUncertainWriteInput = z.object({
  record: z
    .union([taskShortcode, mealShortcode])
    .optional()
    .describe("Leased record required for a delegated confirmation."),
  collection: calDavCollectionSchema,
  filename: z.string().min(1),
});

export type CalendarScheduleOut = z.infer<typeof calendarScheduleOut>;
