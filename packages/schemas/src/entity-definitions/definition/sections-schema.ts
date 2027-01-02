import { z } from "zod";
import { reportSlot } from "../../entity-report-slots";
import { SECTION_ACTION_IDS } from "../../entity-section-actions";
import { sortDirection } from "../../pagination";
import {
  PAGE_LIMITS,
  PAGE_SURFACES,
  SECTION_WEIGHTS,
  type FigureOutputKey,
  type OutputKey,
  type SectionCreateSpec,
  type SectionWhen,
} from "../../record-page";
import { createSeedMapSchema, createSeedScalarSchema } from "../relation-plan";
import { flag, orNull, type SchemaPrimitives } from "./primitives";

const sectionWhenPathRegex =
  /^[A-Za-z_]\w*(?:\[\d+\])*(?:\.[A-Za-z_]\w*(?:\[\d+\])*)*$/u;

const sectionWhenPath = z
  .string()
  .regex(sectionWhenPathRegex, { error: "must be a dotted record path" });

/** Declarative stored-record applicability predicate evaluated on the server. */
export const sectionWhenSchema: z.ZodType<SectionWhen, SectionWhen> = z.lazy(
  () =>
    z.union([
      z.strictObject({
        path: sectionWhenPath,
        op: z.enum(["eq", "neq"]),
        value: createSeedScalarSchema,
      }),
      z.strictObject({
        path: sectionWhenPath,
        op: z.enum(["in", "notIn"]),
        values: z.array(createSeedScalarSchema).min(1),
      }),
      z.strictObject({
        path: sectionWhenPath,
        op: z.enum(["gt", "gte", "lt", "lte"]),
        value: z.number().finite(),
      }),
      z.strictObject({
        path: sectionWhenPath,
        op: z.enum(["truthy", "falsy", "nonEmpty", "empty"]),
      }),
      z.strictObject({ all: z.array(sectionWhenSchema).min(1) }),
      z.strictObject({ any: z.array(sectionWhenSchema).min(1) }),
      z.strictObject({ not: sectionWhenSchema }),
    ]),
);

/** Declarative scoped create action for a report section. */
const sectionCreateSpecSchema: z.ZodType<SectionCreateSpec, SectionCreateSpec> =
  z.strictObject({
    entity: z.string().min(1),
    intent: z.string().min(1).optional(),
    label: z.string().min(1).optional(),
    seed: createSeedMapSchema,
  });

/** The record page's `presentation.sections`. Guide: `SECTIONS.md` beside this file. */
export const buildSectionSchemas = (p: SchemaPrimitives) => {
  const { nonEmptyString, list } = p;
  const name = z.string().min(1);

  const fieldOutput = z.templateLiteral(["field:", name]);
  const relationOutput = z.templateLiteral(["relation:", name]);
  const reportOutput = z.templateLiteral(["report:", reportSlot]);
  const recordsOutput = z.templateLiteral(["records:", name]);
  const chartOutput = z.templateLiteral(["chart:", name]);
  const figureOutputKey: z.ZodType<FigureOutputKey, FigureOutputKey> = z.union(
    [fieldOutput, relationOutput, reportOutput, recordsOutput, chartOutput],
    {
      error:
        "figures can only show field:, relation:, records:, chart: or report:",
    },
  );
  const outputKey: z.ZodType<OutputKey, OutputKey> = z.union(
    [
      fieldOutput,
      relationOutput,
      reportOutput,
      recordsOutput,
      chartOutput,
      z.templateLiteral(["view:", name]),
      z.enum(["timeline", "photos", "documents"]),
    ],
    {
      error:
        "must be field:, relation:, records:, chart:, report: or view: plus a key, or timeline, photos or documents",
    },
  );

  const base = {
    /** Kebab-case. The link target, the web anchor and a custom section's component key. */
    id: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/u, { error: "must be a kebab-case id" }),
    title: nonEmptyString(),
    /** Omitted: every surface. */
    surfaces: z.array(z.enum(PAGE_SURFACES)).min(1).optional(),
    /** Omitted: `reference` for figures and facts, `content` for the rest. */
    weight: z.enum(SECTION_WEIGHTS).optional(),
    /** Omitted: evidence starts folded, everything else open. */
    fold: z.enum(["open", "folded"]).optional(),
    /** `always`: its own tab from the start, never on the overview. */
    tab: z.literal("always").optional(),
    /** An `answer` section's own overview limit; `all` never holds rows back. */
    rows: z.union([z.number().int().positive(), z.literal("all")]).optional(),
    /** The action that keeps this section on the page with nothing recorded. */
    whenEmpty: z
      .union([z.enum(SECTION_ACTION_IDS), z.templateLiteral(["create:", name])])
      .optional(),
    /** Stored-record applicability rule evaluated on the server. */
    when: sectionWhenSchema.optional(),
  };

  /**
   * Only for a section that starts folded and whose outputs only its own
   * component can read. `true`: the component reports its state, so it mounts
   * and reads while closed, and the page can hide it when empty. `false`: the
   * section always shows, and reads nothing until it is opened.
   */
  const selfReporting = z.boolean().optional();

  /**
   * Only for a section that starts closed and whose reports grow with the
   * record's history. The page reads them when the section opens, so until
   * then it always shows. Any other closed section's reports load with the
   * page, which hides it when empty and draws its digest.
   */
  const loadOnOpen = z
    .strictObject({
      reason: nonEmptyString(),
      /** Fields that stand in for the digest while it is closed. */
      summary: list(nonEmptyString()),
    })
    .optional();

  const relationSpec = {
    selfReporting,
    relation: nonEmptyString("must name a declared relation"),
    /** Facts drawn above this table. */
    contextFields: list(nonEmptyString()),
    /** Web label for the scoped create action. */
    createLabel: nonEmptyString().optional(),
    /** The target's id filter that scopes its list to this record. */
    filter: z.strictObject({ descriptor: nonEmptyString() }),
    columns: orNull(z.array(nonEmptyString()).min(1)),
    /** The create field to prefill, when the filter does not name it. */
    prefill: orNull(
      z.strictObject({
        field: nonEmptyString(),
        intent: nonEmptyString().optional(),
      }),
    ),
    /** Additional create-form fields seeded from parent record paths or literals. */
    createSeed: createSeedMapSchema.optional(),
    sort: orNull(
      z.strictObject({ field: nonEmptyString(), direction: sortDirection }),
    ),
    limit: orNull(z.number().int().positive()),
    /** The target's `model.grouping` field the table opens grouped by. */
    groupBy: orNull(nonEmptyString()),
    /** Replaces "No <plural> yet." */
    empty: orNull(nonEmptyString()),
    /** Set by the generator, never by hand. */
    derived: flag(false),
  };

  const sectionSchema = z
    .discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("figures"),
        id: base.id,
        title: base.title,
        surfaces: base.surfaces,
        /** Figures only render at the top of the side column. */
        weight: z.literal("reference").optional(),
        whenEmpty: base.whenEmpty,
        when: base.when,
        figures: z
          .array(
            z.strictObject({
              title: nonEmptyString(),
              show: figureOutputKey,
              /**
               * The self-relation this count also covers (a category's
               * `children`): the label says so, and the table of direct
               * records stays a separate fact.
               */
              including: nonEmptyString().optional(),
              /**
               * The section with the detail. Required when that section
               * draws the same output: the figure is then its digest.
               */
              jump: nonEmptyString().optional(),
            }),
          )
          .min(1)
          .max(PAGE_LIMITS.figures),
      }),
      z.strictObject({
        kind: z.literal("facts"),
        ...base,
        /** `stored-updates`: every stored editable field no other section owns. */
        fields: z.union([
          z.literal("stored-updates"),
          z.array(nonEmptyString()).min(1),
        ]),
      }),
      z.strictObject({ kind: z.literal("relation"), ...base, ...relationSpec }),
      z.strictObject({
        kind: z.literal("report"),
        ...base,
        selfReporting,
        loadOnOpen,
        report: reportSlot,
        /** The computed field whose Why applies to this report. */
        explains: orNull(nonEmptyString()),
        /** Promote strong warning notes in this report to a page notice. */
        raiseWarnings: z.boolean().optional(),
        /** Quality check ids this report already states in its own words. */
        statedChecks: z.array(nonEmptyString()).min(1).optional(),
        /** Scoped create action offered alongside this report. */
        create: sectionCreateSpecSchema.optional(),
      }),
      z.strictObject({
        kind: z.literal("chart"),
        ...base,
        /** `relation:<key>` or a curated connection view leading to Expense. */
        view: nonEmptyString(),
      }),
      z.strictObject({
        kind: z.literal("timeline"),
        ...base,
        mode: z.enum(["events", "lifecycles"]).optional().default("events"),
      }),
      z.strictObject({
        kind: z.literal("custom"),
        ...base,
        selfReporting,
        loadOnOpen,
        /** Every output the component shows. */
        draws: z.array(outputKey).min(1),
        /** Outputs it needs but does not show. The page loads each of them. */
        reads: list(outputKey),
        /**
         * One owner that stays mounted while the record changes state. It
         * needs the main column or a tab: a side section's full view is a
         * second place, and moving there would lose its drafts.
         */
        workflow: flag(false),
        explains: orNull(nonEmptyString()),
      }),
    ])
    .superRefine((section, context) => {
      if (
        section.kind === "custom" &&
        section.workflow &&
        section.weight === "reference" &&
        section.tab === undefined
      )
        context.addIssue({
          code: "custom",
          path: ["workflow"],
          message:
            'a workflow cannot sit in the side column. Give it a main-column weight, or tab: "always"',
        });
      if (
        section.kind === "custom" &&
        section.workflow &&
        section.when !== undefined
      )
        context.addIssue({
          code: "custom",
          path: ["when"],
          message:
            "a workflow cannot declare when; it stays mounted in every state",
        });
      if (
        "rows" in section &&
        section.rows !== undefined &&
        section.weight !== "answer"
      )
        context.addIssue({
          code: "custom",
          path: ["rows"],
          message: 'needs weight "answer"; other sections share one limit',
        });
    });

  return {
    sections: z.array(sectionSchema).superRefine((sections, context) => {
      for (const surface of PAGE_SURFACES) {
        const count = sections.reduce(
          (sum, section) =>
            "figures" in section &&
            (section.surfaces ?? PAGE_SURFACES).includes(surface)
              ? sum + section.figures.length
              : sum,
          0,
        );
        if (count > PAGE_LIMITS.figures) {
          context.addIssue({
            code: "custom",
            message: `can show at most ${PAGE_LIMITS.figures} figures on the ${surface} surface (got ${count})`,
          });
        }
      }
    }),
    /**
     * Groups of outputs that state the same thing under different names (a
     * report and the block another report repeats). A section drawing one
     * owns the group.
     */
    sameOutput: list(z.array(outputKey).min(2)),
    /**
     * Outputs deliberately missing from a surface, with the reason. Every
     * report, relation and timeline needs an owner on each surface or an
     * entry here.
     */
    leftOut: list(
      z.strictObject({
        output: outputKey,
        surfaces: z.array(z.enum(PAGE_SURFACES)).min(1),
        reason: nonEmptyString(),
      }),
    ),
  };
};

type SectionSchemas = ReturnType<typeof buildSectionSchemas>;
/** One declared section, defaults applied. */
export type DeclaredSection = z.output<SectionSchemas["sections"]>[number];
export type DeclaredRelationSection = Extract<
  DeclaredSection,
  { kind: "relation" }
>;
