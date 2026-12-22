import { plainDate } from "@cubby/schemas/base-entity";
import { costTypeSchema } from "@cubby/schemas/expense-fields";
import {
  expenseShortcode,
  imageShortcode,
  projectShortcode,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import { money, positiveMoney } from "@cubby/schemas/money";
import { tradeSchema } from "@cubby/schemas/task-fields";
import { z } from "zod";

/**
 * The project report: figures Cubby folds from the ledger for every project,
 * plus two optional saved drafts an assistant writes from the exported packet.
 * A draft holds judgement (phases, quantities, prices); every total beside it
 * is computed from the ledger or from the draft's lines, never accepted.
 */

export const projectReportDraftKindSchema = z.enum(["outline", "estimate"]);
export type ProjectReportDraftKind = z.infer<
  typeof projectReportDraftKindSchema
>;

export const workedByValues = [
  "self",
  "mostly_self",
  "shared",
  "hired",
] as const;
export const workedBySchema = z.enum(workedByValues);
export type WorkedBy = z.infer<typeof workedBySchema>;
export const WORKED_BY_LABELS = {
  self: "You",
  mostly_self: "Mostly you",
  shared: "Shared",
  hired: "Hired",
} as const satisfies Record<WorkedBy, string>;

const draftKey = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,39}$/u,
    "Use a short lowercase key like rough-in",
  );
const shortText = z.string().trim().min(1).max(200);
/** A day that exists, so the report's month axis always runs forward. */
const phaseDay = plainDate.refine(
  (value) => z.iso.date().safeParse(value).success,
  "Expected a real calendar day",
);
const longText = z.string().trim().min(1).max(2_000);

const draftSource = z.object({
  key: draftKey,
  label: shortText,
  url: z
    .url({ protocol: /^https$/u })
    .max(2_000)
    .nullable()
    .default(null),
  note: z.string().trim().max(1_000).nullable().default(null),
});

export const projectReportPhase = z.object({
  key: draftKey,
  name: shortText,
  startDate: phaseDay,
  endDate: phaseDay,
  trades: z
    .array(tradeSchema)
    .max(20)
    .describe("Trades whose spend in this window belongs to the phase"),
  workedBy: workedBySchema,
  description: longText,
  quantities: z
    .array(z.object({ label: shortText, value: shortText }))
    .max(20)
    .default([])
    .describe(
      "Measured amounts that drive the price, such as Drywall: 25 sheets. Leave out dates, small counts and anything the description says",
    ),
  expenseIds: z
    .array(expenseShortcode)
    .max(200)
    .default([])
    .describe(
      "Expenses this phase owns whatever their trade or date, for spend the trades and dates would place elsewhere",
    ),
  imageIds: z.array(imageShortcode).max(12).default([]),
});
export type ProjectReportPhase = z.infer<typeof projectReportPhase>;

const uniqueBy = <T>(rows: readonly T[], key: (row: T) => string) =>
  new Set(rows.map(key)).size === rows.length;

export const projectReportOutline = z
  .object({
    lead: z
      .string()
      .trim()
      .min(1)
      .max(400)
      .describe("One or two plain sentences for the report cover"),
    phases: z.array(projectReportPhase).min(1).max(30),
    photos: z
      .object({
        hero: imageShortcode.nullable().default(null),
        before: imageShortcode.nullable().default(null),
        during: imageShortcode.nullable().default(null),
        after: imageShortcode.nullable().default(null),
      })
      .default({ hero: null, before: null, during: null, after: null }),
    labor: z
      .object({
        hoursLow: z.number().nonnegative(),
        hoursHigh: z.number().nonnegative(),
        basis: longText,
      })
      .refine(
        (row) => row.hoursLow <= row.hoursHigh,
        "hoursLow exceeds hoursHigh",
      )
      .nullable()
      .default(null)
      .describe("The household's own estimated labor; never spend"),
    sources: z.array(draftSource).max(40).default([]),
  })
  .refine(
    (outline) => uniqueBy(outline.phases, (phase) => phase.key),
    "Phase keys must be unique",
  )
  .refine(
    (outline) =>
      outline.phases.every((phase) => phase.startDate <= phase.endDate),
    "A phase ends before it starts",
  )
  .refine(
    (outline) =>
      uniqueBy(
        outline.phases.flatMap((phase) => phase.expenseIds),
        (id) => id,
      ),
    "Two phases claim the same expense",
  );
export type ProjectReportOutline = z.infer<typeof projectReportOutline>;

const ordered = (row: { low: number; likely: number; high: number }) =>
  row.low <= row.likely && row.likely <= row.high;

const projectReportEstimateLine = z
  .object({
    phaseKey: draftKey
      .nullable()
      .default(null)
      .describe("A key from the saved outline, or null"),
    trade: tradeSchema.describe(
      "Never appliances: those cost the same either way and are added from the ledger",
    ),
    description: shortText,
    quantity: z.number().positive().nullable().default(null),
    unit: z.string().trim().max(40).nullable().default(null),
    low: positiveMoney,
    likely: positiveMoney.describe(
      "Installed price from a contractor, labor and materials, before any general contractor markup",
    ),
    high: positiveMoney,
    materials: positiveMoney
      .nullable()
      .default(null)
      .describe(
        "The part of `likely` that is materials at the contractor's price, markup included. The rest is services",
      ),
    reasoning: z.string().trim().min(1).max(600),
    sourceKeys: z.array(draftKey).max(12).default([]),
  })
  .refine(ordered, "Expected low <= likely <= high")
  .refine(
    (line) => line.materials === null || line.materials <= line.likely,
    "Materials exceed the likely price",
  )
  .refine(
    (line) => line.trade !== "appliances",
    "Leave appliances and furniture out: the report adds their real cost to both sides",
  );

export const projectReportEstimate = z
  .object({
    basis: z.object({
      location: shortText,
      pricedAsOf: shortText.describe("When the prices apply, such as mid-2024"),
      notes: longText.nullable().default(null),
    }),
    lines: z.array(projectReportEstimateLine).min(1).max(80),
    gcMarkup: z
      .object({
        low: z.number().min(0).max(100),
        likely: z.number().min(0).max(100),
        high: z.number().min(0).max(100),
        reasoning: longText,
        sourceKeys: z.array(draftKey).max(12).default([]),
      })
      .refine(ordered, "Expected low <= likely <= high")
      .describe("General contractor markup, in percent of the lines"),
    sources: z.array(draftSource).max(80).default([]),
    caveats: z.array(longText).max(20).default([]),
  })
  .refine(
    (estimate) => uniqueBy(estimate.sources, (source) => source.key),
    "Source keys must be unique",
  )
  .refine((estimate) => {
    const known = new Set(estimate.sources.map((source) => source.key));
    return [...estimate.lines, estimate.gcMarkup].every((row) =>
      row.sourceKeys.every((key) => known.has(key)),
    );
  }, "A line cites a source that is not listed");
export type ProjectReportEstimate = z.infer<typeof projectReportEstimate>;

const draftRevision = z.number().int().positive();
const savedDraft = <Content extends z.ZodTypeAny>(content: Content) =>
  z.object({ revision: draftRevision, savedAt: z.string(), content });

const range = z.object({ low: money, likely: money, high: money });
export type ProjectReportRange = z.infer<typeof range>;

const tradeRow = z.object({
  trade: tradeSchema.nullable(),
  label: z.string(),
  materials: money,
  services: money,
  tools: money,
  net: money,
  /** Net by month, aligned to `months`; undated spend is in `undated`. */
  byMonth: z.array(money),
  undated: money,
  topVendor: z
    .object({ id: vendorShortcode, name: z.string(), net: money })
    .nullable(),
  /** Null without a saved estimate line for the trade. */
  handsOff: range.nullable(),
});
export type ProjectReportTrade = z.infer<typeof tradeRow>;

const costSplit = z.object({
  materials: money,
  services: money,
  tools: money,
  net: money,
});
export type ProjectReportCostSplit = z.infer<typeof costSplit>;

const phaseRow = costSplit.extend({
  key: draftKey,
  /** Who the phase's money went to, largest first; they sum to `net`. */
  vendors: z.array(
    costSplit.extend({
      id: vendorShortcode.nullable(),
      name: z.string().nullable(),
    }),
  ),
  outsideDates: money.describe(
    "The part of `net` dated outside the phase, placed by trade alone",
  ),
  handsOff: range
    .nullable()
    .describe(
      "The phase's estimate lines, plus its appliances and furniture at their real cost",
    ),
  handsOffMaterials: money
    .nullable()
    .describe(
      "Materials within `handsOff.likely`; null when a line does not split them",
    ),
});
export type ProjectReportPhaseSpend = z.infer<typeof phaseRow>;

export const projectReportInput = z.object({ projectId: projectShortcode });

export const projectReportOut = z.object({
  projectId: projectShortcode,
  net: money.describe("Paid so far, net of credits"),
  committed: money.describe("Planned and not yet paid; in no other figure"),
  /** Every "yyyy-MM" from the first dated spend to the last. */
  months: z.array(z.string()),
  /** Net per month, aligned to `months`. */
  monthly: z.array(money),
  undated: money,
  trades: z.array(tradeRow),
  outline: savedDraft(projectReportOutline).nullable(),
  estimate: savedDraft(projectReportEstimate).nullable(),
  unreadable: z
    .array(
      z.object({ kind: projectReportDraftKindSchema, revision: draftRevision }),
    )
    .describe("Saved drafts an older Cubby wrote that no longer parse"),
  phases: z
    .array(phaseRow)
    .describe("Spend allocated to the outline's phases by trade and date"),
  unphased: money.describe("Net spend no phase claims"),
  unphasedHandsOff: range
    .nullable()
    .describe("Estimate lines naming no current phase"),
  comparison: z
    .object({
      lines: range,
      passThrough: money.describe("Appliances and furniture, same either way"),
      tools: money.describe("The part of `paid` that bought tools"),
      direct: range.describe("Hiring each trade directly"),
      gcMarkup: range,
      withGc: range,
      paid: money.describe(
        "Paid on the same scope: trades with an estimate line, plus appliances",
      ),
      savedAfterTools: range,
      savedBeforeTools: range,
      uncovered: z
        .array(z.object({ label: z.string(), net: money }))
        .describe("Trades paid for but not priced; left out of both sides"),
    })
    .nullable(),
});
export type ProjectReportOut = z.infer<typeof projectReportOut>;

export const projectReportPacketOut = z.object({
  projectId: projectShortcode,
  markdown: z.string(),
});

const replacesRevision = draftRevision
  .nullable()
  .describe(
    "The revision this replaces, from projectReport; null for a first draft. Refused when it is not current.",
  );

export const saveProjectReportDraftInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("outline"),
    projectId: projectShortcode,
    replacesRevision,
    content: projectReportOutline,
  }),
  z.object({
    kind: z.literal("estimate"),
    projectId: projectShortcode,
    replacesRevision,
    content: projectReportEstimate,
  }),
]);
export type SaveProjectReportDraftInput = z.infer<
  typeof saveProjectReportDraftInput
>;

export const undoProjectReportDraftInput = z.object({
  projectId: projectShortcode,
  kind: projectReportDraftKindSchema,
  revision: draftRevision.describe("The current revision to remove"),
});

export const projectReportDraftOut = z.object({
  projectId: projectShortcode,
  kind: projectReportDraftKindSchema,
  /** The revision now current; null once the last one is undone. */
  revision: draftRevision.nullable(),
});

/** One Expense's share under one trade and cost type, the grain every report figure folds from. */
export const projectReportCell = z.object({
  expenseId: expenseShortcode,
  name: z.string(),
  trade: tradeSchema.nullable(),
  costType: costTypeSchema.nullable(),
  date: plainDate.nullable(),
  planned: z.boolean(),
  vendorId: vendorShortcode.nullable(),
  vendorName: z.string().nullable(),
  net: money,
});
export type ProjectReportCell = z.infer<typeof projectReportCell>;
