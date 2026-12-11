import { relatedRecordSignalSchema } from "../related-record-signals";
import { optionalFieldResolutionsSchema } from "../field-resolution";
import { storedProjectionVersionsSchema } from "../field-envelope";
import {
  detailSummarySchema,
  detailSurfacesSchema,
} from "../entity-detail-summary";
import { displayImageQualityCheck } from "./data-quality-image";
import {
  colorTokenSchema,
  enumIconSchema,
  enumRoles,
} from "@cubby/shared/enum-palette";
import type { ShortcodeFor, ShortcodeType } from "@cubby/shared";
import { z } from "zod";
import { dataQuality } from "../data-quality-shape";
import { recordStage as kernelStage } from "../field-provenance";
import { sortDirection, listGroupByDimensionsSchema } from "../pagination";
import {
  dataQualityCheckKind,
  dataQualityFacetName,
} from "../data-quality-facets";
import { fieldPolicyValue } from "../field-policy-fields";
import { photoCategoryKeys } from "../photo-categories";
import { listGroupMetricKeys } from "./list-group-metrics";
import { createRelationships } from "./relationships";
import { entitySchema } from "../entity-core";
import {
  edgeDefinitionSchema,
  edgeRelationship,
  fkEdge,
  type EdgeDefinition,
} from "./edges";
import { entityRelationMetadataSchema } from "./relationship-shape";

/** The scalar shapes the entity compiler can persist and project. */
/** One `model.derived.<key>.stored.inputs` row (ADR 0021), for shared input lists. */
type DerivedStoredPathStep = {
  table: string;
  from: string;
  to: string;
  jsonKey?: string;
  fromJsonKey?: string;
  where?: Record<string, string>;
  /** Columns that must start with the given text, so a partial index on that prefix applies. */
  prefix?: Record<string, string>;
  /** Include the start IDs and walk this hierarchy edge up to its declared depth. */
  recursive?: { maxDepth: number };
};
export type DerivedStoredInput = {
  table: string;
  match: Record<string, string>;
  /** Stop new source capture while preserving this input's pending-ticket interpretation. */
  capture?: false;
  columns?: string[];
  where?: Record<string, string>;
  except?: string[];
  path?: DerivedStoredPathStep[];
  /** Parallel paths contribute one union of dependent IDs. */
  paths?: DerivedStoredPathStep[][];
  json?: { array?: string[]; key: string };
  /** Fixed target rows selected during deferred fanout, never inside the source save. */
  targetWhere?: Record<string, string | null>;
  /** Canonical discovery plus references in this target's retained publication. */
  selection?: {
    key: string;
    path?: DerivedStoredPathStep[];
    retained: { array: string[]; key: string };
  };
};

export const entityFieldKinds = [
  "text",
  "text-array",
  "number",
  "boolean",
  "date",
  "timestamp",
  "dateRange",
  "enum",
  "json",
  "identifier",
] as const;
export type EntityFieldKind = (typeof entityFieldKinds)[number];

/** Controls that a declaration may expose to generic entity editing. */
export const entityFieldControlKinds = [
  "text",
  "textarea",
  "checkbox",
  "select",
  "date",
  "dateRange",
  "number",
  "specialized",
] as const;

/** Database-default strategies supported by declared storage columns. */
const entityStorageDefaultKinds = [
  "none",
  "generated",
  "now",
  "literal",
] as const;
export type EntityStorageDefaultKind =
  (typeof entityStorageDefaultKinds)[number];

/**
 * The seven wayfinding lines. Declared here so `presentation.domain` is a
 * closed vocabulary the browser shell and the native app both derive from.
 */
export const WAYFINDING_DOMAINS = [
  "plan",
  "cook",
  "pantry",
  "garden",
  "house",
  "purchases",
  "finance",
] as const;
export type WayfindingDomain = (typeof WAYFINDING_DOMAINS)[number];

/**
 * What each line is called and drawn as. The web shell reads `label`; the
 * Swift `WayfindingDomain.title`/`.sfSymbol` are generated from this table
 * (`Generated/SharedConstants.swift`). The group glyph is used where a domain
 * itself is the subject (a Browse header, a Mac sidebar row), not one entity
 * within it.
 */
export const WAYFINDING_DOMAIN_PRESENTATION = {
  cook: { label: "Cook", sfSymbol: "fork.knife" },
  pantry: { label: "Inventory", sfSymbol: "shippingbox" },
  plan: { label: "Plan", sfSymbol: "hammer" },
  garden: { label: "Garden", sfSymbol: "leaf" },
  house: { label: "House", sfSymbol: "house" },
  purchases: { label: "Purchases", sfSymbol: "bag" },
  finance: { label: "Finance", sfSymbol: "creditcard" },
} as const satisfies Record<
  WayfindingDomain,
  { label: string; sfSymbol: string }
>;

/**
 * The closed vocabulary of table-filter shapes. Schema-free (unlike most of
 * this file) so `compile.ts`, the web `FilterKind` type, and the Swift
 * catalog generator can all read the same list without importing each other.
 */
export const FILTER_KINDS = [
  "text",
  "multiselect",
  "presence",
  "boolean",
  "idMulti",
  "range",
] as const;
export type FilterKind = (typeof FILTER_KINDS)[number];
export type EntityPresentation = z.output<
  ReturnType<typeof buildMetadataSchemas>["presentation"]
>;
type EntityListTimeline = NonNullable<EntityPresentation["list"]["timeline"]>;
type EntityTimelineLifecycle = NonNullable<EntityListTimeline["lifecycle"]>;

/**
 * `presentation` as the compiler emits it: the two hero defaults that depend
 * on other declaration facts (`images` on the gallery capability, `actions`
 * on the update contract) are resolved, so both renderers read one shape.
 * `list.timeline.lifecycle.start` is normalised to an ordered array — a
 * declared single key becomes a one-element array — so every consumer reads
 * one shape regardless of how the declaration spelled it.
 */
/** One compiled editor section; the untitled `main` section has `title: null`. */
export type CompiledEditSection = {
  id: string;
  title: string | null;
  fields: readonly string[];
  collapsed: boolean;
};

/** Option value → glyph pair, resolved from the declared enum options. */
export type CompiledRecordGlyph = {
  field: string;
  glyphs: Readonly<Record<string, { phosphor: string; sfSymbol: string }>>;
};

export const detailLensSchema = z.enum(["summary", "record"]);
export type DetailLens = z.infer<typeof detailLensSchema>;

const detailSummaryLayoutSchema = z.enum([
  "editorial",
  "passport",
  "receipt",
  "atlas",
  "fieldNote",
  "shelf",
  "dossierBrief",
  "recipe",
  "project",
  "meal",
]);
export type DetailSummaryLayout = z.infer<typeof detailSummaryLayoutSchema>;

export type CompiledEntityPresentation = Omit<
  EntityPresentation,
  "detail" | "list" | "edit" | "recordGlyph"
> & {
  recordGlyph: CompiledRecordGlyph | null;
  edit: Omit<EntityPresentation["edit"], "sections"> & {
    /** Every controlled roster field, each in exactly one section. */
    sections: readonly CompiledEditSection[];
  };
  detail: Omit<
    EntityPresentation["detail"],
    "hero" | "sections" | "defaultLens" | "summaryLayout"
  > & {
    defaultLens: DetailLens;
    summaryLayout: DetailSummaryLayout;
    sections: Array<
      NonNullable<EntityPresentation["detail"]["sections"]>[number] & {
        plan?: import("./relation-plan").CompiledRelationSectionPlan;
      }
    >;
    /** Field keys declaring `display.preview`, in model order. */
    preview: readonly string[];
    hero: Omit<EntityPresentation["detail"]["hero"], "images" | "actions"> & {
      images: boolean;
      actions: readonly string[];
    };
  };
  // `scope` and `scopes` compile into the server's list fields only.
  list: Omit<
    EntityPresentation["list"],
    "timeline" | "shelf" | "actions" | "tree" | "scope" | "scopes"
  > & {
    actions: readonly string[];
    /** `list.tree` resolved against `model.hierarchy`. */
    tree:
      | (NonNullable<EntityPresentation["list"]["tree"]> & {
          parentField: string;
        })
      | null;
    /**
     * Every compiled list has a card presentation. Declarations may refine its
     * caption, while the compiler supplies a mobile-subtitle fallback.
     */
    shelf: { subtitle: readonly string[] };
    timeline:
      | (Omit<EntityListTimeline, "lifecycle"> & {
          lifecycle:
            | (Omit<EntityTimelineLifecycle, "start"> & {
                /** Ordered fallback: the first key with a non-null value starts the interval. */
                start: readonly string[];
              })
            | null;
        })
      | null;
  };
};
export type EntityListView = EntityPresentation["list"]["views"][number];
export type EntitySlotListView = Extract<EntityListView, { kind: "slot" }>;
export type EntityBoardListView = Extract<EntityListView, { kind: "board" }>;

/** Shared labels for the list presentation control on every platform. */
export const LIST_PRESENTATION_CHOICES = [
  { id: "table", view: "table", label: "List" },
  { id: "shelf", view: "shelf", label: "Cards" },
  // Compact is a local density of Cards, not a URL view.
  { id: "compact", view: "shelf", label: "Compact" },
] as const;

export const listPresentationLabel = (id: string): string | null =>
  LIST_PRESENTATION_CHOICES.find((choice) => choice.id === id)?.label ?? null;

/**
 * List/detail cell formatters a field may declare (`display.format`). Each
 * platform's renderer switches on the same names:
 *
 * - `currency`, `signedCurrency`, `plainDate`, `timestamp`, `external-link`,
 *   `amount`: one value, formatted.
 * - `presence`: whether a value (a boolean, or anything non-empty) is there,
 *   as a labelled pill (`display.valueOptions` `yes`/`no` rosters the labels).
 * - `bytes`: a byte count as a human size.
 * - `join`: a string array, comma-joined (an empty list reads as none).
 * - `count`: a known non-negative count; `0` renders as `0`, never a dash.
 * - `arrayCount`: the length of an array value, rendered as a `count`.
 * - `resolvedList`: `resolvedListSchema` items, comma-joined, each linking its
 *   record and marked when only inherited.
 */
const displayFormats = [
  "currency",
  "signedCurrency",
  "plainDate",
  "timestamp",
  "external-link",
  "amount",
  "presence",
  "bytes",
  "join",
  "arrayCount",
  "count",
  "resolvedList",
] as const;

/** Built-in string renderers; configured renderers carry their own discriminant. */
const BUILT_IN_LIST_VIEWS = ["table", "shelf", "timeline"] as const;
export const isSlotListView = (
  view: EntityListView,
): view is EntitySlotListView =>
  typeof view === "object" && view.kind === "slot";
/** The id a view is addressed by in `?view=`. */
export const listViewId = (view: EntityListView): string =>
  typeof view === "object" ? view.id : view;

/**
 * Executable entity declarations deliberately carry Zod instances.  This
 * schema validates the surrounding serializable metadata without parsing,
 * cloning, or reconstructing those instances, so defaults and refinements
 * continue to belong to their declaration modules.
 */
// Metadata vocabularies, never stored in SQL. `no-raw-enum-literal-in-sql` reads
// inline `z.enum([...])` lists as stored values, so these stay named tuples.
const columnWidths = ["xs", "sm", "md", "lg", "xl"] as const;
/**
 * The native list's column budget: an `optional` column leaves its default
 * set. Web tables never drop a column for width; they scroll sideways.
 */
const COLUMN_PRIORITIES = ["essential", "default", "optional"] as const;
/**
 * Where a state option leaves its record: waiting on a member (`needs`),
 * under way (`active`) or over (`finished`). An option without `phase` is
 * `finished` when `closed` and `active` otherwise; `needs` is always declared.
 */
const ENTITY_PHASES = ["needs", "active", "finished"] as const;
export type EntityPhase = (typeof ENTITY_PHASES)[number];
/**
 * The phase grouping's values in list order. `older` is a finished record
 * outside `presentation.state.recentDays`; the default view filters it out.
 */
export const LIST_PHASES = [...ENTITY_PHASES, "older"] as const;
export type ListPhase = (typeof LIST_PHASES)[number];
/** Each phase's group and filter label. */
export const LIST_PHASE_LABELS = {
  needs: "Needs you",
  active: "Active",
  finished: "Recently finished",
  older: "Older",
} as const satisfies Record<ListPhase, string>;
/**
 * The grouping and filter key `presentation.state` compiles: each row's
 * `ListPhase`, from the state field's declared option phases and `stalled`.
 */
export const PHASE_GROUPING_KEY = "phase";
/**
 * Every `resolution.inherit` field compiles one filter over whether the
 * row's own value decides (`set`) or its sources do (`inherited`).
 */
export const INHERITANCE_SOURCE_LABELS = {
  inherited: "Inherited",
  set: "Set here",
} as const;
export const INHERITANCE_SOURCES = [
  "inherited",
  "set",
] as const satisfies readonly (keyof typeof INHERITANCE_SOURCE_LABELS)[];
export const inheritanceSource = z.enum(INHERITANCE_SOURCES);
/** The filter key an inherited field compiles: `assigneeId` → `assigneeSource`. */
export const inheritanceSourceKey = (field: string): string =>
  `${field.replace(/Id$/, "")}Source`;
export const optionPhase = (option: {
  readonly phase?: EntityPhase;
  readonly closed?: true;
}): EntityPhase => option.phase ?? (option.closed ? "finished" : "active");
/** At most this many `detail.lines` sit under a record's title. */
const MAX_DETAIL_LINES = 3;
const pivotShares = ["count", "row", "column", "total"] as const;
const exceptionPolicies = ["inherit", "forbidden"] as const;
const timelineModes = ["default", "custom"] as const;

/** An optional declaration fact that reads as null when left out. */
const orNull = <T extends z.ZodType>(schema: T) =>
  schema.nullable().optional().default(null);
/** An optional switch with its declared default. */
const flag = (defaultValue: boolean) =>
  z.boolean({ error: "must be a boolean" }).optional().default(defaultValue);

const buildMetadataSchemas = () => {
  const declaredZodSchema = z.instanceof(z.ZodType, {
    error: "must be a Zod schema",
  });

  const nonEmptyString = (message = "must be a non-empty string") =>
    z.string({ error: message }).min(1, { error: message });
  const bool = () => z.boolean({ error: "must be a boolean" });
  const optText = () => nonEmptyString().nullable().optional();
  const list = <T extends z.ZodType>(item: T) =>
    z.array(item).optional().default([]);

  const entityFieldValidationMetadataSchema = z.strictObject({
    read: orNull(declaredZodSchema),
    publicRead: declaredZodSchema.optional(),
    create: orNull(declaredZodSchema),
    update: orNull(declaredZodSchema),
  });

  const entityFieldReferenceMetadataSchema = z.strictObject({
    entity: nonEmptyString(),
    multiple: flag(false),
    /**
     * Values from the owning record that constrain a dependent reference
     * picker.  `sourceField` is read from the editor form and `targetField`
     * is the corresponding field/filter on the referenced entity.
     */
    scope: z
      .array(
        z.strictObject({
          sourceField: nonEmptyString(),
          targetField: nonEmptyString(),
        }),
      )
      .optional()
      .default([]),
    filters: z
      .array(
        z.strictObject({
          field: nonEmptyString(),
          values: z.array(nonEmptyString()).min(1),
        }),
      )
      .optional()
      .default([]),
  });

  /** One glyph for web (Phosphor component name) and Apple (SF Symbol). */
  const enumOptionIconSchema = enumIconSchema;
  /** Option facts shared by select controls and display rosters. */
  const enumOptionStateFields = {
    /** The state phase this option places its record in; see `ENTITY_PHASES`. */
    phase: z.enum(ENTITY_PHASES).optional(),
    /** The stage word a state option draws as (ADR 0029 section 10); `StateBadge` never reads colour. */
    stage: kernelStage.optional(),
    /** What choosing a kind does, shown where the record explains its kind. */
    explanation: z
      .strictObject({
        targets: nonEmptyString(),
        exclusions: nonEmptyString(),
        effects: nonEmptyString(),
        dependencies: nonEmptyString(),
        cost: nonEmptyString(),
        recovery: nonEmptyString(),
      })
      .optional(),
  };

  const entityFieldControlMetadataSchema = z
    .strictObject({
      kind: z.enum(entityFieldControlKinds),
      renderer: orNull(nonEmptyString()),
      options: orNull(
        z.array(
          z.strictObject({
            value: nonEmptyString(),
            label: nonEmptyString(),
            /** What choosing this option means, shown where it is displayed. */
            description: nonEmptyString().optional(),
            /** Named design token; compilation emits the client color. */
            color: colorTokenSchema.optional(),
            /** Contextual glyph, or the explicitly selected status tone's default. */
            glyph: enumOptionIconSchema.optional(),
            /** Explicit option role, otherwise the declared roster role. */
            role: z.enum(enumRoles).optional(),
            /** The expected value native rows leave unsaid; one per roster. */
            quiet: z.literal(true).optional(),
            /** A terminal value (a task's Done): the record's work is over, so a passed
             * deadline no longer reads as overdue. */
            closed: z.literal(true).optional(),
            ...enumOptionStateFields,
          }),
        ),
      ),
      /** A short field the generic editor pairs with the next consecutive
       * `"half"` field on one row (`SideBySideFields`), instead of the
       * default full-width control. */
      width: orNull(z.literal("half")),
      /** Editor placeholder text, generic-editor only. */
      placeholder: orNull(nonEmptyString()),
      /**
       * A create-only initial value the generic editor uses at draft time
       * instead of the field's record/schema default: `"today"` (the
       * household's local calendar date) or a literal `{ value }`.
       */
      initial: orNull(
        z.union([
          z.literal("today"),
          z.strictObject({
            value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
          }),
        ]),
      ),
      /**
       * Whether the editor refuses a blank value. `null` derives it from the
       * create schema (required there means required here); `true` requires
       * a value the schema merely allows (a brandName); `false` exempts a
       * value the schema requires but a more specific validator reports.
       */
      required: orNull(bool()),
      /**
       * A field whose value the decision tier infers from the named
       * sibling fields (`basis`, model field keys of the same entity). The
       * browser editor auto-fills it while untouched and offers a one-tap
       * apply once a value already exists.
       *
       * `mode: "fill"` (default) proposes a value for an enum, singular
       * reference, or nullable text target. `mode: "prune"` targets a
       * text-array and proposes *removals* — entries that restate sibling
       * fields; the target itself is then an implicit basis (its current
       * entries are the thing being judged), which the compiler allows only
       * for prune.
       */
      suggest: orNull(
        z.strictObject({
          basis: z.array(nonEmptyString()).min(1),
          backedBy: z
            .array(
              z.union([
                z.strictObject({ column: nonEmptyString() }),
                z.strictObject({
                  entity: nonEmptyString(),
                  column: nonEmptyString(),
                  via: nonEmptyString(),
                }),
              ]),
            )
            .optional(),
          rules: z.array(nonEmptyString()).optional(),
          allowNone: flag(false),
          mode: z.enum(["fill", "prune"]).optional().default("fill"),
          /**
           * Who decides once Cubby is confident. `auto`: Cubby saves it.
           * `review`: it waits in the queue for a member. `offer`: it waits
           * as the picker's guess and is never written automatically.
           */
          apply: z.enum(["auto", "review", "offer"]).optional().default("auto"),
          /**
           * Other records inherit this value, so Cubby fills it when empty
           * but never replaces its own earlier value: one flip would move
           * every inheriting record at once.
           */
          fillOnly: flag(false),
          /**
           * A stored value that records no decision, such as a required
           * enum's placeholder default. Cubby treats it as empty when it
           * decides whether the field is open to automatic fill.
           */
          undecided: nonEmptyString().optional(),
          /**
           * Saved-record spending review: the proposal carries an evidence
           * fingerprint and applies through the fenced finance writer.
           * `finance` reviews a Purchase/Expense category from its lines;
           * `vendor` reviews a Vendor's defaults from its purchases.
           */
          financeReview: z
            .strictObject({ context: z.enum(["finance", "vendor"]) })
            .optional(),
        }),
      ),
    })
    .transform(
      ({
        kind,
        renderer,
        options,
        width,
        placeholder,
        initial,
        required,
        suggest,
      }) => ({
        kind,
        renderer,
        options,
        width,
        placeholder,
        initial,
        required,
        suggest,
      }),
    );

  const entityFieldDisplayMetadataSchema = z
    .strictObject({
      list: bool().optional(),
      detail: bool().optional(),
      columnId: orNull(nonEmptyString()),
      standard: orNull(z.enum(["name", "image"])),
      /**
       * Orders generated list columns independently of model order (which
       * also drives form field order, so it cannot be re-sequenced). Ordered
       * columns come first, ascending; the rest keep model order.
       */
      listOrder: orNull(z.number().int().nonnegative()),
      /**
       * List column width bucket; the shared table maps it to a class and the
       * Mac table to a width range. `xl` is for long prose such as notes.
       */
      width: orNull(z.enum(columnWidths)),
      /** Native list column budget; see `COLUMN_PRIORITIES`. */
      priority: orNull(z.enum(COLUMN_PRIORITIES)),
      /**
       * Where a field with no flat read key (`readKey: null`) is read
       * from on a list or detail row: a dotted path with `[n]` indexing and
       * an optional `[]` projection over an array (`quantityLedger.locationCount`,
       * `sourceRefs[].source`, `category.path[0].name`).
       */
      readPath: orNull(nonEmptyString()),
      /** Additional canonical envelopes consumed by the list renderer. */
      readFields: z.array(nonEmptyString()).optional(),
      /**
       * Where a list row carries the human-readable text of this field's
       * value, in `readPath`'s grammar (a `[]` projection joins its strings
       * with ", "). A server-composed figure (`quantityLedger.expectedLabel`)
       * or the display name of a reference (`recipes[].recipe.name`): clients
       * print it instead of re-deriving the figure, so a computed cell has one
       * rule. The field's own value stays the sort and filter value.
       */
      labelPath: orNull(nonEmptyString()),
      /** An explained absence may be Unknown rather than an undifferentiated dash. */
      emptyLabel: orNull(nonEmptyString()),
      /**
       * Where the detail record carries this field's human-readable text, in
       * `readPath`'s grammar: the detail-surface twin of `labelPath` for a
       * structured value whose list cell stays a count or a chip (the text may
       * span lines). Clients print it instead of re-deriving the sentence from
       * the structure.
       */
      detailLabelPath: orNull(nonEmptyString()),
      /**
       * Where the detail record carries a list of display items
       * (`displayItems`: a record each, or plain text) the field shows as rows,
       * each linking to its record when it names one. The server composes the
       * titles and figures, so a client draws a reference list without
       * restating the structure.
       */
      itemsPath: orNull(nonEmptyString()),
      /** List cell formatter chosen by the shared column compiler. */
      format: orNull(z.enum(displayFormats)),
      /** Cell semantics can differ from storage and from a presence filter. */
      value: z
        .discriminatedUnion("kind", [
          z.strictObject({
            kind: z.literal("record"),
            entity: nonEmptyString(),
            multiple: flag(false),
          }),
          z.strictObject({
            kind: z.enum([
              "text",
              "choice",
              "boolean",
              "date",
              "number",
              "money",
              "count",
              "images",
              "structured",
            ]),
          }),
        ])
        .optional(),
      /**
       * Semantic renderer ids for values whose presentation cannot be derived
       * from kind/reference/format alone. The manifest chooses the renderer;
       * each platform keeps the executable component in its typed registry.
       */
      renderer: orNull(
        z.strictObject({
          list: optText().default(null),
          detail: optText().default(null),
        }),
      ),
      /** Mobile card placement for the list column. */
      mobile: orNull(
        z.strictObject({
          slot: nonEmptyString(),
          priority: z.number().int().nonnegative(),
          interactive: bool().optional(),
        }),
      ),
      /**
       * Hidden by default in the generated column's initial visibility, but
       * still toggleable via the View menu — the one per-field fact the old
       * per-page `initialColumnVisibility` literal actually carried; everything
       * else in those objects was a plain columnId echo of `display.list`.
       */
      referencePreviewLimit: orNull(z.number().int().positive()),
      listHidden: flag(false),
      /** `false` keeps a simple field out of native tap-to-edit on detail. */
      inlineEdit: z.literal(false).nullable().optional().default(null),
      /**
       * A table header's short form when the label is longer than its
       * column's values ("Itemized" for "Itemization coverage"). The label
       * stays the header's accessible name and tooltip, and names the field
       * everywhere else.
       */
      columnLabel: orNull(nonEmptyString().max(14)),
      /** Optional thematic column band; identical labels form one movable group. */
      columnGroup: orNull(nonEmptyString()),
      /** Supplement the numeric value with a shared loaded-row magnitude scale. */
      columnBar: flag(false),
      /**
       * Roster (label, tone) for the enum-like value this field renders when
       * it has no select control of its own: a derived status, or the
       * `kind`/`status` member of a JSON field. Enum fields with a select
       * control keep declaring `control.options`.
       */
      valueOptions: orNull(
        z.array(
          z.strictObject({
            value: nonEmptyString(),
            label: nonEmptyString(),
            color: colorTokenSchema.optional(),
            glyph: enumOptionIconSchema.optional(),
            /** Explicit option role, otherwise the declared roster role. */
            role: z.enum(enumRoles).optional(),
            /** The expected value native rows leave unsaid; one per roster. */
            quiet: z.literal(true).optional(),
            /** A terminal value (a task's Done): the record's work is over, so a passed
             * deadline no longer reads as overdue. */
            closed: z.literal(true).optional(),
            ...enumOptionStateFields,
          }),
        ),
      ),
      /**
       * Whether this field's roster reads as states (`status`: tinted fill and
       * a glyph) or kinds (`category`: quiet tint and semantic glyph). Every
       * roster declares this here or on its shared options.
       */
      optionRole: orNull(z.enum(enumRoles)),
      /** Explicit defaults shared by this field's choices; individual options may override. */
      optionColor: orNull(colorTokenSchema),
      optionGlyph: orNull(enumIconSchema),
      /**
       * A fact on the entity's hover preview card. An entity that declares
       * any shows exactly those, in model order; one that declares none falls
       * back to its hero stats and first detail section.
       */
      preview: flag(false),
    })
    .transform(({ columnId, listOrder, ...display }) => ({
      ...display,
      columnId: columnId,
      listOrder: listOrder,
    }));

  const entityFieldProvenanceSourceMetadataSchema = z.union([
    z.strictObject({
      entity: nonEmptyString(),
      relation: orNull(nonEmptyString()),
    }),
    z.strictObject({ label: nonEmptyString() }),
  ]);

  const entityFieldProvenanceMetadataSchema = z.strictObject({
    kind: z.enum(["relation", "derived"]),
    sources: z.array(entityFieldProvenanceSourceMetadataSchema).min(1),
  });

  const entityFieldMetadataSchema = z
    .strictObject({
      key: nonEmptyString(),
      kind: z.enum(entityFieldKinds),
      /** Raw record membership; storage-only and write-only fields explicitly opt out. */
      output: flag(true),
      /** Writable fields audit by default; retained source facts can opt in explicitly. */
      audit: z.boolean().optional(),
      /** One public value backed by existing calendar-date columns. */
      dateRange: orNull(
        z.strictObject({
          start: nonEmptyString(),
          end: nonEmptyString(),
          semantics: z.enum(["deadline", "period"]),
        }),
      ),
      /** Identity or owned-resource semantics; these values cannot be shared by bulk assignment. */
      semanticRole: z.enum(["externalIdentifier", "attachment"]).optional(),
      nullable: flag(false),
      label: nonEmptyString().optional(),
      description: orNull(nonEmptyString()),
      readKey: optText(),
      /** Existing DerivedValue key supplying this public field snapshot. */
      storedKey: nonEmptyString().optional(),
      /** Typed object or scalar member of the stored snapshot supplying this field. */
      storedPath: z.array(nonEmptyString()).min(1).optional(),
      /** A cheap scope projection supplies its value with the owning result revision. */
      storedProjection: z.literal(true).optional(),
      reference: orNull(entityFieldReferenceMetadataSchema),
      provenance: orNull(entityFieldProvenanceMetadataSchema),
      /**
       * A collection field `entity.update` can patch item by item
       * (`@cubby/schemas/entity-collection`). `key` names the item identity:
       * `"value"` for whole-item equality, or the
       * identity fields of a record collection (the entity repository
       * applies normal patches, keeping its slot and uniqueness rules). Bulk
       * list patches are resolved generically. `readPath` supplies their
       * authoritative value when detail and input use different shapes.
       */
      collection: orNull(
        z.strictObject({
          key: z.union([z.literal("value"), z.array(nonEmptyString()).min(1)]),
          readPath: nonEmptyString().optional(),
          primary: z
            .strictObject({
              key: nonEmptyString(),
              scope: z.array(nonEmptyString()).min(1),
            })
            .optional(),
        }),
      ),
      explanation: orNull(
        z.strictObject({
          /** Selects reusable source/contributor evidence behavior for lazy explanations. */
          evidence: z
            .object({
              kind: z.enum([
                "ownership",
                "acquisitionPurchase",
                "yield",
                "policy",
                "category",
                "contextProject",
                "contextTrade",
                "owners",
                "price",
                "policyAggregate",
                "scalar",
              ]),
              inheritField: nonEmptyString().optional(),
              allocated: z.boolean().optional(),
            })
            .optional(),
          ruleId: nonEmptyString(),
          version: z.number().int().positive().default(1),
          description: nonEmptyString(),
          readPath: nonEmptyString().optional(),
          resolver: z
            .enum([
              "field",
              "productValuation",
              "imageRepresentation",
              "imageCapture",
              "productQuantity",
              "recipeTotals",
              "locationValuation",
              "merchantVendorInference",
              "expenseAttribution",
            ])
            .default("field"),
          projections: z
            .strictObject({
              list: nonEmptyString().optional(),
              detail: nonEmptyString().optional(),
              summary: nonEmptyString().optional(),
            })
            .optional(),
          /** Map a contextual record kind to its existing singular list filter. */
          scopeFilters: z.record(z.string(), nonEmptyString()).optional(),
          sourceDependencies: z
            .array(
              z.strictObject({
                path: nonEmptyString(),
                label: nonEmptyString(),
              }),
            )
            .optional(),
        }),
      ),
      /** Declarative assignment semantics for fields whose effective read value
       * may differ from stored intent. UI cleanup actions execute these exact
       * ordinary update patches; `inherit` declares the effective value that
       * reads, filters, sorts and groups compile (`effectiveFieldSql`), and
       * repositories own internal resolver evidence. */
      resolution: z
        .strictObject({
          /** Absent for a field that only inherits: clients get no actions. */
          reset: z.record(z.string(), z.json()).optional(),
          /** Canonical resolution evaluated over the declared reset patch. */
          resetSource: z
            .enum([
              "vendorEvidence",
              "purchaseEvidence",
              "transactionEvidence",
              "expenseCategory",
              "expenseInheritance",
              "inventoryOwnership",
              "inventoryAcquisitionPurchase",
              "productPrice",
              "recipeYield",
            ])
            .optional(),
          /**
           * The fallback chain. Without `mode`, NULL inherits. With `mode`,
           * the row's stored value wins unless the mode field holds
           * `inherit`; a `none` mode value reads as NULL, and
           * `explicitIfSet` lets a non-NULL stored value win in any mode.
           * `from` is ordered and the first source that decides (a value or
           * an explicit None) ends the chain: `"hierarchy"` is the nearest
           * live ancestor whose own value decides (cycle-guarded, capped at
           * `model.hierarchy.maxDepth`); `{ hierarchy: { whileSame } }` is
           * that walk, stopped at the first ancestor whose effective
           * `whileSame` field differs from the row's; `{ path }` is the
           * effective value of the field a to-one path ends at. A reference
           * along a path that is itself inherited reads effective.
           */
          inherit: z
            .strictObject({
              mode: z
                .strictObject({
                  field: nonEmptyString(),
                  inherit: nonEmptyString(),
                  none: z.array(nonEmptyString()).min(1).optional(),
                  explicitIfSet: z.literal(true).optional(),
                })
                .optional(),
              from: z
                .array(
                  z.union([
                    z.literal("hierarchy"),
                    z.strictObject({
                      hierarchy: z.strictObject({
                        whileSame: nonEmptyString(),
                      }),
                    }),
                    z.strictObject({
                      path: nonEmptyString(),
                      when: z
                        .strictObject({
                          field: nonEmptyString(),
                          value: nonEmptyString(),
                        })
                        .optional(),
                    }),
                  ]),
                )
                .min(1),
            })
            .optional(),
          /**
           * A guarded policy chain: the ordered rungs a repository resolver
           * reads when a plain fallback (`inherit`) cannot express its
           * eligibility rules. The first rung that decides wins. Each rung
           * names the record it reads (`reads`: `"self"`, or a dotted path of
           * to-one references, optionally walking the last record's
           * `hierarchy`), the stored `field` it reads there, and the
           * `label` an explanation shows. A `blocks` rung reads a boolean that,
           * when true, decides a deliberate empty value. `explain` picks the
           * record an explanation names: the record read, or the record the
           * field references.
           * The generator compiles the paths; runtime helpers render the
           * precedence, the "inherited from" label and record, and the set
           * of rows a change to any record on a path can reach. Eligibility
           * guards stay in the repository and may read only records on a
           * declared path.
           */
          chain: z
            .strictObject({
              rungs: z
                .array(
                  z.strictObject({
                    key: nonEmptyString(),
                    reads: nonEmptyString(),
                    hierarchy: z.literal(true).optional(),
                    field: nonEmptyString(),
                    label: nonEmptyString(),
                    labelWhen: z
                      .strictObject({
                        field: nonEmptyString(),
                        value: nonEmptyString(),
                        label: nonEmptyString(),
                      })
                      .optional(),
                    blocks: z.literal(true).optional(),
                    explain: z.enum(["record", "reference"]).optional(),
                  }),
                )
                .min(1),
            })
            .optional(),
          none: orNull(z.record(z.string(), z.json())),
          redundancy: z.enum(["eligible", "intentional"]).default("eligible"),
          /** "Keep this value" pins the selected effective value: this patch plus
           * the current result under the field key. Absent = no action. */
          confirm: orNull(z.record(z.string(), z.json())),
          /** What a null value reads as, per resolution mode (`none` is a
           * deliberate empty; `unresolved` an inherit with no fallback). */
          labels: orNull(
            z.strictObject({
              none: nonEmptyString().optional(),
              unresolved: nonEmptyString().optional(),
            }),
          ),
        })
        .nullable()
        .optional()
        .default(null),
      control: orNull(entityFieldControlMetadataSchema),
      display: entityFieldDisplayMetadataSchema.prefault({}),
      validation: entityFieldValidationMetadataSchema.prefault({}),
    })
    .transform(
      ({ key, kind, nullable, label, description, readKey, ...field }) => ({
        key,
        kind,
        nullable,
        label: label,
        description,
        readKey: readKey,
        ...field,
      }),
    );

  const sourceRefMetadataSchema = z.strictObject({
    module: nonEmptyString(),
    export: nonEmptyString(),
  });

  const entityStorageMetadataSchema = z.union([
    nonEmptyString().transform((key) => ({
      key,
      nullable: undefined,
      default: undefined,
      defaultValue: undefined,
      reference: undefined,
      specialized: undefined,
    })),
    z
      .strictObject({
        key: nonEmptyString(),
        nullableOverride: bool().optional(),
        defaultOverride: z.enum(entityStorageDefaultKinds).optional(),
        defaultValue: z
          .union([z.string(), z.number(), z.boolean(), z.null()])
          .optional(),
        reference: optText(),
        referenceOptions: z
          .strictObject({
            column: nonEmptyString(),
            onDelete: z
              .enum([
                "cascade",
                "restrict",
                "no action",
                "set null",
                "set default",
              ])
              .optional(),
            onUpdate: z
              .enum([
                "cascade",
                "restrict",
                "no action",
                "set null",
                "set default",
              ])
              .optional(),
          })
          .optional(),
        defaultSql: nonEmptyString().optional(),
        /** The stored value type; array wraps the referenced item type once. */
        type: sourceRefMetadataSchema
          .extend({ array: z.literal(true).optional() })
          .optional(),
        enum: z
          .strictObject({ values: z.array(nonEmptyString()).min(1) })
          .optional(),
        specialized: optText(),
      })
      .transform(
        ({
          key,
          nullableOverride,
          defaultOverride,
          defaultValue,
          reference,
          referenceOptions,
          defaultSql,
          type,
          enum: storageEnum,
          specialized,
        }) => ({
          key,
          nullable: nullableOverride,
          default: defaultOverride,
          defaultValue,
          reference,
          referenceOptions,
          defaultSql,
          type,
          enum: storageEnum,
          specialized,
        }),
      ),
  ]);

  /**
   * `fields` names model fields, `model.derived` keys, or `related:<view>`
   * related-view columns.
   */
  const entityFieldModelSortMetadataSchema = z
    .strictObject({
      fields: z.array(nonEmptyString()).min(1),
      /** Defaults to `createdAt` when sortable, otherwise the first field. */
      defaultOverride: nonEmptyString().optional(),
      /** Text and enum defaults open ascending; other fields open descending. */
      directionOverride: sortDirection.optional(),
    })
    .transform(({ defaultOverride, directionOverride, ...sort }) => ({
      ...sort,
      default: defaultOverride,
      direction: directionOverride,
    }));

  /**
   * Editing intents: named field fragments the browser editor exposes, plus
   * the ordered intent names each operation accepts (the first is the
   * default). `editorFields` lists editor-only pseudo fields (for example a
   * flattened discriminated identity) that intents may name without a model
   * field.
   */
  const entityFieldModelIntentsMetadataSchema = z.strictObject({
    fields: z.record(nonEmptyString(), z.array(nonEmptyString()).min(1)),
    create: z.array(nonEmptyString()),
    update: z.array(nonEmptyString()).min(1),
    editorFields: list(nonEmptyString()),
    /**
     * Fields an intent's editor refuses to leave blank although the
     * canonical contract allows it (`schedule` needs its `dueDate`).
     */
    required: z
      .record(nonEmptyString(), z.array(nonEmptyString()).min(1))
      .optional()
      .default({}),
  });

  const derivedKey = nonEmptyString().regex(
    /^[A-Za-z_][A-Za-z0-9_]*$/,
    "must be an identifier",
  );
  /**
   * A list field that is not a table column, or the value a stored field
   * orders and groups by. `via` is a related path of relation keys,
   * optionally ending in a field of the last entity, or a `model.rows` row
   * set and one terminal (its column, or an entity its row references); the
   * list compiler builds it. A `rollup` is a correlated aggregate over a
   * relation path that the compiler also builds. `type` is a value whose SQL the repository passes to `listScaffold`;
   * a `dateInterval` is the two-part `[start, end]` (NULL `end` is open)
   * that range filters test for overlap and a one-date filter for
   * containment.
   * `predicate` is a filter-only declared exception and carries its reason;
   * it reads only the values it receives, so a value filter's generated
   * Exclude key is its negation.
   */
  /**
   * A stored derived value (ADR 0021): the drain recomputes it through the
   * server compute adapter `compute` and lists read it from `DerivedValue`.
   * `inputs` are the rows whose changes mark it dirty: `match` pairs one
   * column of `table` with the entity column it equals (`{ id: "id" }` is
   * the entity's own row; `{ productId: "id" }` marks the referenced record;
   * `{ id: "productId" }` marks every record whose `productId` is the changed
   * row, expanded by the drain, never inside the save). `columns` limits the
   * columns that matter; absent, any change except `updatedAt` does.
   * `dependsOn` names other stored values it reads, matched the same way.
   */
  const derivedMatchSchema = z
    .record(nonEmptyString(), nonEmptyString())
    .refine((match) => Object.keys(match).length === 1, "one column pair");
  const derivedTargetWhereSchema = z
    .record(nonEmptyString(), nonEmptyString().nullable())
    .refine(
      (where) => Object.keys(where).length > 0,
      "targetWhere needs at least one column",
    );
  /**
   * A join path the drain walks from changed values to the records to mark:
   * each step selects `to` from `table` rows whose `from` is in the previous
   * step's values. Walked set-based outside the save, never in a trigger.
   */
  const derivedPathSchema = z
    .array(
      z
        .strictObject({
          table: nonEmptyString(),
          from: nonEmptyString(),
          to: nonEmptyString(),
          /** Read a UUID from this key of the `to` JSON object. */
          jsonKey: nonEmptyString().optional(),
          /** Compare a UUID from this key of the `from` JSON object. */
          fromJsonKey: nonEmptyString().optional(),
          /** Only rows holding these column values continue the path. */
          where: z.record(nonEmptyString(), nonEmptyString()).optional(),
          /** Only rows whose column starts with this text continue; matches a partial index. */
          prefix: z.record(nonEmptyString(), nonEmptyString()).optional(),
          recursive: z
            .strictObject({ maxDepth: z.number().int().positive() })
            .optional(),
        })
        .refine(
          (step) => !step.recursive || (!step.jsonKey && !step.fromJsonKey),
          "recursive paths require ordinary UUID columns",
        ),
    )
    .min(1);
  const derivedInputSchema = z
    .strictObject({
      table: nonEmptyString(),
      match: derivedMatchSchema,
      columns: z.array(nonEmptyString()).min(1).optional(),
      /** Only rows whose column holds this value count (a link kind). */
      where: z.record(nonEmptyString(), nonEmptyString()).optional(),
      /**
       * Without `columns`: columns whose change never matters besides
       * `updatedAt`, such as a value's own output column on its own row.
       */
      except: z.array(nonEmptyString()).min(1).optional(),
      /** From the matched column's value to this entity's ids; `match` then names `{ column: "id" }`. */
      path: derivedPathSchema.optional(),
      paths: z.array(derivedPathSchema).min(1).optional(),
      targetWhere: derivedTargetWhereSchema.optional(),
      capture: z.literal(false).optional(),
      selection: z
        .strictObject({
          key: nonEmptyString(),
          path: derivedPathSchema.optional(),
          retained: z.strictObject({
            array: z.array(nonEmptyString()).min(1),
            key: nonEmptyString(),
          }),
        })
        .optional(),
      /**
       * The matched column is JSON: read `key` from the object, or from each
       * element at `array` (a mail-import Run's `input.sources`).
       */
      json: z
        .strictObject({
          array: z.array(nonEmptyString()).min(1).optional(),
          key: nonEmptyString(),
        })
        .optional(),
    })
    .refine(
      (input) => !input.paths || (!input.path && !input.targetWhere),
      "paths cannot be combined with path or targetWhere",
    )
    .refine(
      (input) =>
        !input.selection || (input.targetWhere && !input.path && !input.paths),
      "selection requires targetWhere and cannot be combined with path or paths",
    );
  const derivedStoreSchema = z.strictObject({
    compute: nonEmptyString(),
    reconciler: nonEmptyString().optional(),
    snapshotSource: z
      .strictObject({
        table: nonEmptyString(),
        value: z.union([
          nonEmptyString(),
          z.record(nonEmptyString(), nonEmptyString()),
        ]),
        computedAt: nonEmptyString(),
        decidedBy: nonEmptyString().optional(),
        sort: nonEmptyString().optional(),
        storage: z.enum(["json", "number", "text"]).optional(),
        view: z.boolean().optional(),
      })
      .optional(),
    rebuildPhase: z
      .enum(["facts", "quality", "search", "diagnostics"])
      .optional(),
    clock: z.literal("householdDay").optional(),
    inputs: z.array(derivedInputSchema).min(1),
    dependsOn: z
      .array(
        z.union([
          z.strictObject({
            entity: nonEmptyString(),
            key: derivedKey,
            targetWhere: derivedTargetWhereSchema,
          }),
          z.strictObject({
            entity: nonEmptyString(),
            key: derivedKey,
            match: derivedMatchSchema,
          }),
          /** From the changed record's id along a join path to the records to mark. */
          z.strictObject({
            entity: nonEmptyString(),
            key: derivedKey,
            path: derivedPathSchema,
          }),
          /** Through a link table: `source` holds the changed record, `dependent` the record to mark. */
          z.strictObject({
            entity: nonEmptyString(),
            key: derivedKey,
            through: z.strictObject({
              table: nonEmptyString(),
              source: nonEmptyString(),
              dependent: nonEmptyString(),
              where: z.record(nonEmptyString(), nonEmptyString()).optional(),
            }),
          }),
        ]),
      )
      .optional()
      .default([]),
  });
  const entityDerivedFieldMetadataSchema = z.union([
    z.strictObject({
      via: nonEmptyString(),
      /** An unmatched row set is unresolved until this result is available. */
      requiresResult: derivedKey.optional(),
    }),
    /**
     * A correlated aggregate the list compiler builds from a declared
     * relation path: `count` of the related records, or `sum`/`min`/`max` of
     * the path's terminal stored field (`"expenses.cost"`). Every step reads
     * live rows; `absent` keeps only related rows whose listed stored fields
     * are NULL (an unpriced line count). The repository passes no SQL.
     */
    z.strictObject({
      // Literals, not z.enum: aggregate names are SQL words, not schema
      // vocabulary for no-raw-enum-literal-in-sql.
      rollup: z.union([
        z.literal("count"),
        z.literal("sum"),
        z.literal("min"),
        z.literal("max"),
      ]),
      via: nonEmptyString(),
      absent: z.array(nonEmptyString()).min(1).optional(),
      stored: derivedStoreSchema.optional(),
    }),
    z.strictObject({
      type: z.enum([
        "text",
        "number",
        "date",
        "dateInterval",
        "boolean",
        "enum",
      ]),
      options: z.array(nonEmptyString()).min(1).optional(),
      stored: derivedStoreSchema.optional(),
      /** A scalar projection of one atomically published typed result. */
      fromResult: z
        .strictObject({
          key: derivedKey,
          path: z.array(nonEmptyString()).min(1),
        })
        .optional(),
      /** A contextual SQL value whose membership needs this published result. */
      requiresResult: derivedKey.optional(),
      /** Group list views by this derived SQL value even when a physical column shares the key. */
      groupFromDerived: z.boolean().optional(),
    }),
    z.strictObject({
      predicate: z.enum([
        "text",
        "multiselect",
        "idMulti",
        "boolean",
        "presence",
        "range",
      ]),
      options: z.array(nonEmptyString()).min(1).optional(),
      reason: nonEmptyString(),
      /** The predicate returns SQL NULL while its required result is unavailable. */
      requiresResult: derivedKey.optional(),
    }),
  ]);

  /**
   * A self-reference that makes the entity a tree. Filters on a reference to
   * it include every descendant (cycle-guarded, not depth-capped). `maxDepth`
   * is the depth a well-formed tree reaches: it bounds tree displays and the
   * hierarchy levels Group by offers.
   */
  const entityHierarchyMetadataSchema = z.strictObject({
    parentField: nonEmptyString(),
    maxDepth: z.number().int().positive(),
  });

  /**
   * A to-many set of rows a `via` may start at (`<row>.<column>`, or
   * `<row>.<entity>` for a reference the row holds). It is not an entity: it
   * has no shortcode, manifest entry, or relation section. `path` walks
   * foreign-key edges to a child or shared table, narrowed by `where` column
   * equalities on the row table; `json` reads a JSONB array of records on the
   * row; `repository` is a relation the repository passes to `listScaffold`
   * as SQL selecting `"owner"` (the list row's id) and each declared column
   * (a reference column holds the referenced record's id), optionally from a
   * `listPrepare`. `relation` names a stored-path relation to an entity, whose
   * stored fields are the row's columns, so its filters share one related
   * record. Every include filter through one row set matches the same row;
   * independent matching needs a second row set over the same storage.
   */
  const entityRowSetMetadataSchema = z.union([
    z.strictObject({
      label: nonEmptyString(),
      path: z
        .array(
          z.strictObject({
            edge: nonEmptyString(),
            direction: z.enum(["incoming", "outgoing"]),
          }),
        )
        .min(1),
      where: z.record(nonEmptyString(), nonEmptyString()).optional(),
    }),
    z.strictObject({ label: nonEmptyString(), json: nonEmptyString() }),
    z.strictObject({ label: nonEmptyString(), relation: nonEmptyString() }),
    z.strictObject({
      label: nonEmptyString(),
      repository: z.record(
        derivedKey,
        z.union([
          z.enum(["text", "number", "date", "boolean"]),
          z.strictObject({
            reference: nonEmptyString(),
            connection: z.boolean().optional(),
          }),
        ]),
      ),
    }),
  ]);

  const entityFieldModelMetadataSchema = z
    .strictObject({
      fields: z.array(entityFieldMetadataSchema),
      storage: z.array(entityStorageMetadataSchema),
      /** Evidence-backed research may fill these ordinary editable fields. */
      research: z
        .strictObject({ fillFields: z.array(nonEmptyString()).min(1) })
        .optional(),
      sort: entityFieldModelSortMetadataSchema.optional(),
      derived: z
        .record(derivedKey, entityDerivedFieldMetadataSchema)
        .optional()
        .default({}),
      /**
       * Stored derived values that are not list fields (ADR 0021): outputs a
       * sink adapter writes to its own table, or a published value without a column.
       */
      stored: z
        .record(
          derivedKey,
          derivedStoreSchema.extend({
            /** Checked at generation; adapters validate the same payload before publication. */
            resultSchema: declaredZodSchema.optional(),
            /** A sink publication already stored on the entity's own row. */
            recordSource: z
              .strictObject({
                value: nonEmptyString(),
                computedAt: nonEmptyString(),
                freshAt: nonEmptyString().optional(),
              })
              .optional(),
            publishes: z
              .enum(["derivedValue", "ownTable"])
              .optional()
              .default("ownTable"),
          }),
        )
        .optional()
        .default({}),
      rows: z
        .record(derivedKey, entityRowSetMetadataSchema)
        .optional()
        .default({}),
      hierarchy: entityHierarchyMetadataSchema.optional(),
      /** Explicit menu order and opt-in text choices; bounded scalar and reference choices are inferred. */
      grouping: list(nonEmptyString()),
      intents: entityFieldModelIntentsMetadataSchema.optional(),
    })
    .transform((model) => ({
      ...model,
      create: model.fields
        .filter((field) => field.validation.create !== null)
        .map((field) => field.key),
      update: model.fields
        .filter((field) => field.validation.update !== null)
        .map((field) => field.key),
      output: model.fields
        .filter((field) => field.output)
        .map((field) => field.key),
      audit: model.fields
        .filter(
          (field) =>
            field.audit ??
            (field.validation.create !== null ||
              field.validation.update !== null),
        )
        .map((field) => field.key),
    }));

  /**
   * Browser route ownership. `list` / `detail` `true` generates the page
   * module (`routes/_authenticated/<stem>.index.tsx` / `.$<detailParam>.tsx`)
   * over the generic list/detail renderers; `null` keeps that file
   * hand-written. `detail.query` is `(shortcode: string) => queryOptions` for
   * an entity outside the kernel detail roster (image). `create` is how a
   * record is made from the list: a create contract and capture intent infer
   * `"dialog"`, putting `?create=true` in the list's search schema.
   * `createOverride: "page"` links a hand-written `<stem>.new.tsx` as
   * `routes.new`; `createOverride: null` omits the generic entry point.
   * `basePath` is one or more lowercase slug segments joined by `/`
   * (`garden/plantings`); route module filenames join them with `.`.
   */
  const entityRouteMetadataSchema = z
    .strictObject({
      basePath: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/u, {
          error: "must be lowercase slug segments joined by /",
        }),
      detailParamOverride: nonEmptyString().optional(),
      nativeRead: z.literal("usdaFood").optional(),
      /** Replaces the capture-dialog default; null opts out. */
      createOverride: z.enum(["dialog", "page"]).nullable().optional(),
      /**
       * Which list page renders: `true` the generated one (the default),
       * `null` a hand-written index route.
       */
      list: z.literal(true).nullable().optional().default(true),
      /** Specialist columns are imported only by this route component. */
      listColumns: sourceRefMetadataSchema.optional(),
      /** Pure list demand shared by SSR and a specialist browser roster. */
      listReadProjection: sourceRefMetadataSchema.optional(),
      /**
       * Which detail page renders: `true` the generic page over the kernel
       * `get` (the default), or `null` a hand-written detail route.
       */
      detail: z.literal(true).nullable().optional().default(true),
    })
    .transform(
      ({
        basePath,
        detailParamOverride,
        nativeRead,
        createOverride,
        list,
        listColumns,
        listReadProjection,
        detail,
      }) => ({
        basePath,
        detailParam: detailParamOverride,
        nativeRead,
        create: createOverride,
        list,
        listColumns,
        listReadProjection,
        detail,
      }),
    );

  const entityIdentifiersMetadataSchema = z.strictObject({
    brand: nonEmptyString().nullable(),
    shortcode: nonEmptyString().nullable(),
    /** References to this entity may select the requesting member. */
    currentMember: z.literal(true).optional(),
  });

  const fieldKey = nonEmptyString("must name a declared field");
  const actionKey = nonEmptyString("must name an action verb");
  const sectionId = z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/u, { error: "must be a kebab-case id" });
  /**
   * The native apps' detail band for a section: a `standalone` section renders
   * open between Properties and Relations, a `card` slot joins the closed
   * Evidence band. Web draws every section as a band in declared order; its
   * first `card` slot or timeline answers the `#evidence` anchor.
   */
  const sectionGroup = z
    .enum(["card", "standalone"])
    .optional()
    .default("card");
  const sectionBase = {
    id: sectionId,
    title: nonEmptyString(),
    group: sectionGroup,
    surfaces: detailSurfacesSchema,
  };
  /**
   * One detail section, in reading order. `fields` names `display.detail`
   * fields at most once across the sections (every one that is not
   * `listHidden` or shown by a summary slot must be named); `relation` renders the target entity's list
   * filtered by the named descriptor against this record; `timeline` mounts
   * the entity's timeline capability; `slot` is the one per-platform
   * hand-written fill, rendered only where a registry provides it.
   */
  const detailSectionSchema = z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("fields"),
      ...sectionBase,
      fields: z.array(fieldKey).min(1),
    }),
    z.strictObject({
      kind: z.literal("relation"),
      ...sectionBase,
      /** Scalar context displayed above this relation table. */
      contextFields: list(fieldKey),
      relation: nonEmptyString("must name a declared relation"),
      /** Web section-header label for the existing scoped create action. */
      createLabel: nonEmptyString().optional(),
      filter: z.strictObject({ descriptor: nonEmptyString() }),
      columns: orNull(z.array(nonEmptyString()).min(1)),
      /** Explicit create-field prefill for relation sections whose target
       * reference is not named by the target filter descriptor (including
       * multiple-reference fields such as `plantingIds`). */
      prefill: orNull(
        z.strictObject({
          field: fieldKey,
          intent: nonEmptyString().optional(),
        }),
      ),
      sort: orNull(
        z.strictObject({
          field: nonEmptyString(),
          direction: sortDirection,
        }),
      ),
      limit: orNull(z.number().int().positive()),
      /**
       * The target's `model.grouping` field this section opens grouped by
       * (a Project's Tasks by status). Omitted, the section is ungrouped.
       */
      groupBy: orNull(nonEmptyString()),
      /** Section-specific empty-state copy, replacing the generic
       * "No <plural> yet." sentence both platforms otherwise render — for
       * a section whose target's plural name reads awkwardly or
       * uninformatively on its own (e.g. "No products yet." under "Kit
       * components"). */
      empty: orNull(nonEmptyString()),
      /** Set by the compiler on a section it derived from a `many`
       * relation nobody declared or omitted; never declared by hand. */
      derived: flag(false),
    }),
    z.strictObject({
      kind: z.literal("timeline"),
      ...sectionBase,
      mode: z.enum(["events", "lifecycles"]).optional().default("events"),
    }),
    z.strictObject({
      kind: z.literal("slot"),
      id: sectionId,
      title: orNull(nonEmptyString()),
      /** Declared computed field whose explanation applies to this slot. */
      explanationField: orNull(fieldKey),
      /** Native Run console only: this slot is the Run's next action, so it is
       * listed ahead of the other slots. */
      leadsRunConsole: flag(false),
      group: sectionGroup,
      surfaces: detailSurfacesSchema,
    }),
  ]);

  const boardListViewSchema = z.strictObject({
    kind: z.literal("board"),
    id: sectionId,
    label: nonEmptyString(),
    /** Web-only board: generated Swift omits it. */
    webOnly: z.boolean().optional(),
    groupBy: nonEmptyString(),
    groupings: z.array(nonEmptyString()).min(1),
    cardFields: z.array(fieldKey),
    filters: z.record(z.string(), z.unknown()).optional().default({}),
    pageSize: z.number().int().min(1).max(100).optional().default(50),
    caps: z
      .array(
        z.object({
          field: fieldKey,
          value: z.string(),
          limit: z.number().int().min(1).max(100),
          orderBy: fieldKey.optional(),
          direction: z.enum(["asc", "desc"]).optional(),
        }),
      )
      .optional()
      .default([]),
    sort: z
      .array(
        z.object({ orderBy: fieldKey, direction: z.enum(["asc", "desc"]) }),
      )
      .min(1),
    reorder: orNull(z.object({ operation: nonEmptyString() })),
  });
  const listViewSchema = z.union([
    boardListViewSchema,
    z.enum(BUILT_IN_LIST_VIEWS),
    z.strictObject({
      kind: z.literal("slot"),
      id: sectionId,
      label: nonEmptyString(),
      /** Route-only search keys the slot view reads (`urlStringParam`). */
      searchKeys: list(nonEmptyString()),
    }),
  ]);

  // Everything a generic surface needs to present an entity — and nothing a
  // surface computes. Kept data-only (strings and enums) so the eager client
  // roster and the Swift catalog can carry it verbatim; one declaration, two
  // renderers.
  const entityPresentationMetadataSchema = z.strictObject({
    titleField: nonEmptyString(),
    /** Ordered disambiguating list fields for Cmd+K and full search; no fallbacks. */
    searchFacts: z.array(nonEmptyString()).max(2).default([]),
    /**
     * The wayfinding line an entity's records live on, or `null` for one
     * that belongs to no line (image). Drives nav grouping, domain colours
     * and the native shell's sections.
     */
    domain: z.enum(WAYFINDING_DOMAINS).nullable(),
    /** One sentence for the records catalog and nav. */
    description: nonEmptyString(),
    /**
     * `false` keeps a web-only root (operator plumbing) out of native
     * Browse and the native sidebar; its records still open natively from
     * links. Web navigation ignores it.
     */
    nativeBrowse: flag(true),
    emptyState: z.strictObject({
      title: nonEmptyString(),
      description: nonEmptyString(),
      actionLabel: nonEmptyString().optional(),
    }),
    recordEmojiField: orNull(fieldKey),
    /**
     * A readable text field whose value this record's title usually repeats
     * as a prefix (an expense's vendor). Record pills cut it from the title
     * and draw it as the muted qualifier.
     */
    recordQualifierField: orNull(fieldKey),
    /** Read projection naming the entity whose standard glyph represents this record. */
    recordIconEntityField: orNull(fieldKey),
    /**
     * A record without an emoji or image takes the glyph of the `options`
     * enum option whose value the readable `field` holds.
     */
    recordGlyph: orNull(z.strictObject({ field: fieldKey, options: fieldKey })),
    /**
     * The record's state, drawn once as a badge in its list cell and detail
     * header and compiled into the `PHASE_GROUPING_KEY` grouping. `field` is a
     * status roster whose options declare `phase`; `reason` is muted text
     * after the label; `wait` is a run-wait value (kind, queue position,
     * estimate); a true `stalled` places the record in `needs`. `recentBy`
     * and `recentDays` bound the finished phase to that many days.
     */
    state: orNull(
      z.strictObject({
        field: fieldKey,
        reason: fieldKey.optional(),
        wait: fieldKey.optional(),
        stalled: fieldKey.optional(),
        recentBy: fieldKey.optional(),
        recentDays: z.number().int().positive().optional(),
      }),
    ),
    /** A `ProgressValue` field drawn as the record's progress, with an optional note. */
    progress: orNull(
      z.strictObject({ field: fieldKey, note: fieldKey.optional() }),
    ),
    /** The roster field naming what kind of record this is: a title tag, and its option `explanation`. */
    kind: orNull(z.strictObject({ field: fieldKey })),
    icons: z.strictObject({
      /** A `@phosphor-icons/react` export name; the browser registry resolves it. */
      phosphor: nonEmptyString(),
      /** An SF Symbol name for the native app. */
      sfSymbol: nonEmptyString(),
      /** Text fallback where an SF Symbol can't render: CLI output, notifications, share text. */
      emoji: nonEmptyString(),
    }),
    detail: z
      .strictObject({
        summary: detailSummarySchema.optional().default([]),
        /**
         * `journal`: the first (relation) section renders before the
         * supporting fields, with a "Log entry" create button prefilled
         * from its filter.
         */
        variantOverride: z
          .enum(["standard", "journal"])
          .optional()
          .default("standard"),
        /** Default lens when opening a detail page without `?lens=`. */
        defaultLens: detailLensSchema.optional(),
        /** Curated Summary presentation archetype shared across Web and Apple. */
        summaryLayout: detailSummaryLayoutSchema.optional(),
        hero: z
          .strictObject({
            /** An enum or boolean field rendered as the title chip. */
            chip: orNull(fieldKey),
            /**
             * The field the detail read's `breadcrumb` projection walks: a
             * reference (a location's ancestry, else the one record), or a
             * placement object carrying `locationId`.
             */
            breadcrumb: orNull(fieldKey),
            /**
             * A date or timestamp field recording when the thing happened,
             * shown before the ingest `createdAt`. `label` defaults to the
             * field's label; `futureLabel` replaces it while the value is
             * still ahead of today (a meal is "Planned", then "Eaten").
             */
            when: orNull(
              z.strictObject({
                field: fieldKey,
                label: z.string().optional(),
                futureLabel: z.string().optional(),
              }),
            ),
            /** Workflow verbs after the derived `edit` (present with an update contract). */
            extraActions: list(actionKey),
          })
          .prefault({})
          .transform(({ chip, breadcrumb, when, extraActions }) => ({
            chip,
            breadcrumb,
            when,
            actions: extraActions,
          })),
        /**
         * Up to four `hero.extraActions` verbs every client offers as the
         * record's leading buttons, ahead of the More menu.
         */
        quickActions: z.array(actionKey).max(4).optional().default([]),
        /**
         * Updatable fields offered as tonal action-bar tiles after the quick
         * actions (four tiles in all); each opens the field's inline editor.
         */
        quickFields: list(fieldKey),
        /** Native phone hero image: a tile beside the title, or a full-width banner. */
        heroMedia: z.enum(["tile", "banner"]).optional().default("tile"),
        /** Only these relations contribute dated records to merged activity. */
        activityRelations: z
          .array(
            z.strictObject({
              relation: nonEmptyString(),
              dateField: fieldKey,
            }),
          )
          .optional()
          .default([]),
        /**
         * Labelled lines under the record's title, in order. Each `field` is a
         * text, `labelField` or `displayItem` value; references stay links.
         */
        lines: z
          .array(z.strictObject({ label: nonEmptyString(), field: fieldKey }))
          .max(MAX_DETAIL_LINES)
          .optional()
          .default([]),
        /** A stored AI-written summary of the record, drawn under the lines. */
        aiSummary: orNull(fieldKey),
        /**
         * The detail side column. `needs` is a `displayItems` field listing
         * what waits on a member; the column also carries the summary facts
         * and the kind explanation.
         */
        side: orNull(z.strictObject({ needs: fieldKey.optional() })),
        /**
         * The detail page's authored reading order. Edit sections group a
         * form; these group a record for reading, so neither derives from
         * the other. Undeclared `many` relations append derived sections.
         */
        sections: z.array(detailSectionSchema, {
          error: "must author the detail page's sections",
        }),
        /** Ambiguous relation back-filters, keyed by relation name. */
        relationFilterOverrides: z
          .record(
            nonEmptyString(),
            z.strictObject({
              descriptor: nonEmptyString(),
              prefill: z
                .strictObject({
                  field: nonEmptyString(),
                  intent: nonEmptyString().optional(),
                })
                .nullable()
                .optional(),
            }),
          )
          .optional()
          .default({}),
        /**
         * `many` relations this page deliberately renders no table for,
         * each with the reason. Every other `many` relation onto a list
         * entity gets a derived relation section; a relation whose target
         * has no list is recorded here by the compiler.
         */
        omitRelations: z
          .record(nonEmptyString(), nonEmptyString("must give a reason"))
          .optional()
          .default({}),
      })
      .transform(
        ({
          sections,
          summary,
          activityRelations,
          lines,
          aiSummary,
          side,
          relationFilterOverrides,
          variantOverride,
          defaultLens,
          summaryLayout,
          hero,
          quickActions,
          quickFields,
          heroMedia,
          omitRelations,
        }) => ({
          variant: variantOverride,
          defaultLens,
          summaryLayout,
          summary,
          hero,
          quickActions,
          quickFields,
          heroMedia,
          sections,
          activityRelations,
          lines,
          aiSummary,
          side,
          relationFilterOverrides,
          omitRelations,
        }),
      ),
    list: z
      .strictObject({
        /** The first view is the default; `table` when omitted. */
        views: z.array(listViewSchema).min(1).optional().default(["table"]),
        /** URL-compatible aliases for retired view ids, mapped before rendering. */
        viewAliases: z
          .record(nonEmptyString(), nonEmptyString())
          .optional()
          .default({}),
        /** Full-filter server aggregates to present on every list client. */
        evidenceMetrics: z
          .array(
            z.strictObject({
              key: nonEmptyString(),
              label: nonEmptyString(),
              description: nonEmptyString(),
              format: z.enum(["currency", "integer"]),
              /** The contributor grain, used in coverage and average guidance. */
              unit: nonEmptyString(),
              /** Visible in the compact totals; all metrics remain in details. */
              summary: flag(true),
              rows: derivedKey,
              identity: derivedKey,
              value: derivedKey,
              /** Optional boolean column admitting a contributor to this metric. */
              where: derivedKey.optional(),
              /** Group key → contributor reference column, matched on the same row. */
              bindings: z
                .record(nonEmptyString(), derivedKey)
                .optional()
                .default({}),
            }),
          )
          .optional()
          .default([]),
        totals: z
          .array(
            z
              .strictObject({
                id: nonEmptyString(),
                label: nonEmptyString(),
                keys: z.union([
                  z.tuple([nonEmptyString()]),
                  z.tuple([nonEmptyString(), nonEmptyString()]),
                ]),
                format: z.enum(["currency", "currencyRange", "integer"]),
                /**
                 * Also sum the key per list group, over distinct records.
                 * Needs a canonical additive SQL value (Expense-derived for
                 * money).
                 */
                group: flag(false),
                /** Cached contributors required before this total is complete. */
                requiresResults: z.array(derivedKey).min(1).optional(),
              })
              .refine(
                (total) =>
                  (total.format === "currencyRange") ===
                  (total.keys.length === 2),
                "currencyRange requires two sum keys; other totals require one",
              ),
          )
          .optional()
          .default([]),
        /** Replaces the subtitle inferred from mobile card placement. */
        shelfSubtitleOverride: z.array(fieldKey).optional(),
        /**
         * The entity has a second row line: its `mobile.slot: "subtitle"`
         * fields. Native shows the first populated one; web single-line rows
         * draw only the name and two-line rows (Display › Rows) draw the
         * subtitle fields under it.
         */
        titleSubtitle: flag(false),
        /**
         * The filter a fresh list opens with, as column filters (`id` is a
         * field key, the value what its filter control would hold). Applies
         * only while the URL names no filter of its own; clearing it writes
         * `filters=none`, so the person's choice to see everything survives a
         * reload. Positive on purpose: to hide ephemeral runs, select the
         * triggers people start.
         */
        initialFilter: z
          .array(
            z.strictObject({
              id: fieldKey,
              value: z.union([z.string(), z.array(z.string()).min(1)]),
            }),
          )
          .optional()
          .default([]),
        /**
         * Named starting points for the list: pinned filters plus an
         * optional sort and curated column visibility. Applying one sets
         * real column-filter state, so a view and a shared link are the
         * same thing. The compiler checks every filter id and value against
         * `filters.descriptors` and every layout column against the
         * declared list columns. `problem` additionally publishes the view
         * as a Problems section.
         */
        savedViews: z
          .array(
            z.strictObject({
              id: nonEmptyString(),
              label: nonEmptyString(),
              description: nonEmptyString(),
              filters: z
                .array(
                  z.strictObject({
                    id: nonEmptyString(),
                    value: z.union([z.string(), z.array(z.string()).min(1)]),
                  }),
                )
                .min(1),
              /** A guided pass the view leads into. */
              flow: orNull(
                z.strictObject({
                  kind: z.literal("shelf-triage"),
                  label: nonEmptyString(),
                }),
              ),
              sort: orNull(
                z.array(
                  z.strictObject({
                    id: nonEmptyString(),
                    desc: bool(),
                  }),
                ),
              ),
              /** The list view (`table`, `shelf`, ...) the view opens in. */
              view: orNull(nonEmptyString()),
              /** The `model.grouping` field the view opens grouped by. */
              groupBy: listGroupByDimensionsSchema.optional().default([]),
              /** The Pivot cell share (`?share=`) the view opens with. */
              share: orNull(z.enum(pivotShares)),
              /**
               * A shortcut on another surface. `home` lists the view in
               * the home "Your views" row on web and Apple, by `order`.
               */
              pin: orNull(
                z.strictObject({
                  surface: z.literal("home"),
                  order: z.number().int().nonnegative(),
                }),
              ),
              /** Columns the view reveals (or hides) when applied. */
              layout: orNull(
                z.strictObject({
                  columnVisibility: z.record(nonEmptyString(), bool()),
                }),
              ),
            }),
          )
          .optional()
          .default([]),
        /** A declared filter column promoted to search, or a custom transport parameter (for example USDA nameFilter). */
        primarySearch: orNull(
          z.strictObject({
            key: nonEmptyString(),
            placeholder: nonEmptyString(),
          }),
        ),
        /**
         * Stored fields pinned to NULL on every list and count read: the
         * list's static row scope (an ingredient list holds standalone rows,
         * never a recipe's own). It shows no chip, and a request cannot
         * lift it.
         */
        scope: list(fieldKey),
        /**
         * Related scopes: a request key whose value is the `filters`
         * entity's own list filter record, matched through `via` (a path or
         * a row-set terminal that leads to that entity). A project page
         * scopes its task and expense lists by the projects its filters
         * select. A scope is not a filter descriptor: no chip, Exclude,
         * any-of, sort or group.
         */
        scopes: z
          .record(
            nonEmptyString(),
            z.strictObject({
              via: nonEmptyString(),
              filters: nonEmptyString(),
            }),
          )
          .optional()
          .default({}),
        /**
         * Nest the table under the declared `model.hierarchy`: each row
         * sits under its parent. The server pages the roots and each
         * parent's children (`nesting` on every list read); a row whose
         * parent does not match the filters stays a root, so filtering
         * never hides it. `toggle` offers a nested/flat switch whose
         * opening state is `defaultNested`.
         */
        tree: orNull(
          z.strictObject({
            toggle: flag(false),
            defaultNested: flag(true),
            /**
             * Folds sibling rows into one batch row per `by` value when a
             * request asks for `nesting.batches`. A row joins only while
             * every `when` filter matches, it is not member-started, and
             * its phase is not `needs`; a value needs two such rows.
             */
            batch: orNull(
              z.strictObject({
                by: fieldKey,
                when: z
                  .array(
                    z.strictObject({
                      id: fieldKey,
                      value: z.union([z.string(), z.array(z.string()).min(1)]),
                    }),
                  )
                  .min(1),
              }),
            ),
          }),
        ),
        /**
         * Bumped when a list's default layout changes enough that saved
         * native table layouts should start over; unset keeps them.
         */
        layoutRevision: orNull(z.number().int().positive()),
        /**
         * Workflow verbs from `action-verbs.ts`, ahead of the verbs derived
         * from eligible updates (`bulkEdit`) and capabilities (kernel `merge`, kernel `delete`).
         */
        extraActions: list(actionKey),
        /**
         * One or two `extraActions` verbs a row offers first: the leading
         * swipe and the first row-menu items.
         */
        quickActions: z.array(actionKey).max(2).optional().default([]),
        /**
         * Up to two aligned trailing columns on native rows (number, money,
         * amount or date fields), each with an optional secondary `sub` value.
         * `total: "sum"` adds the field to grouped metrics so group headers and
         * selections show server totals.
         */
        rail: z
          .array(
            z.strictObject({
              field: fieldKey,
              sub: fieldKey.optional(),
              total: z.literal("sum").optional(),
            }),
          )
          .max(2)
          .optional()
          .default([]),
        /** A list verb drawn as the row's leading control (a task's Done). */
        rowCommand: actionKey.nullable().optional().default(null),
        /**
         * Replaces the derived native swipe actions with these list verbs, or
         * `false` for none. Unset derives them from quick and one-tap verbs.
         */
        swipe: z
          .union([
            z.literal(false),
            z.strictObject({
              leading: z.array(actionKey).optional(),
              trailing: z.array(actionKey).optional(),
            }),
          ])
          .nullable()
          .optional()
          .default(null),
        links: z
          .array(
            z.strictObject({
              label: nonEmptyString(),
              path: nonEmptyString(),
            }),
          )
          .optional()
          .default([]),
        timeline: orNull(
          z.strictObject({
            /** Date fields the default timeline emits `field:<key>` events for. */
            fields: list(fieldKey),
            lifecycle: z
              .strictObject({
                /**
                 * An ordered fallback: the first key with a non-null value
                 * on a record starts its interval (e.g. a nursery-bought
                 * planting starts at `transplantedOn`, not `sowedOn`).
                 */
                start: z.union([
                  fieldKey.transform((key) => [key]),
                  z.array(fieldKey).min(1),
                ]),
                milestones: list(fieldKey),
                end: fieldKey.nullable().optional().default(null),
              })
              .nullable()
              .optional()
              .default(null),
          }),
        ),
      })
      .prefault({})
      .transform(
        ({
          extraActions,
          quickActions,
          rail,
          rowCommand,
          swipe,
          views,
          viewAliases,
          totals,
          evidenceMetrics,
          shelfSubtitleOverride,
          titleSubtitle,
          initialFilter,
          savedViews,
          primarySearch,
          scope,
          scopes,
          tree,
          layoutRevision,
          links,
          timeline,
        }) => ({
          savedViews,
          views,
          viewAliases,
          totals,
          evidenceMetrics,
          metrics: listGroupMetricKeys(totals, rail),
          shelf:
            shelfSubtitleOverride === undefined
              ? null
              : { subtitle: shelfSubtitleOverride },
          titleSubtitle,
          initialFilter,
          primarySearch,
          scope,
          scopes,
          tree,
          layoutRevision,
          actions: extraActions,
          quickActions,
          rail,
          rowCommand,
          swipe,
          links,
          timeline,
        }),
      ),
    edit: z
      .strictObject({
        /**
         * Titled editor sections, in order. Every controlled field no
         * section names joins the untitled `main` section, which leads
         * unless a bare `{ id: "main" }` entry places it.
         */
        sections: z
          .array(
            z
              .strictObject({
                id: sectionId,
                title: nonEmptyString().optional(),
                fields: z.array(fieldKey).min(1).optional(),
                /** Render the section's body behind a disclosure that
                 * starts closed (a rarely-used section, e.g. Nutrition). */
                collapsed: flag(false),
              })
              .superRefine((section, context) => {
                const named =
                  section.title !== undefined || section.fields !== undefined;
                if (section.id === "main" && named)
                  context.addIssue({
                    code: "custom",
                    message:
                      'main is reserved for the untitled remainder; place it with a bare { id: "main" }',
                  });
                if (
                  section.id !== "main" &&
                  (section.title === undefined || section.fields === undefined)
                )
                  context.addIssue({
                    code: "custom",
                    message: "needs a title and fields",
                  });
              })
              .transform(({ id, title, fields, collapsed }) =>
                title === undefined || fields === undefined
                  ? { id, title: null, fields: null, collapsed }
                  : { id, title, fields, collapsed },
              ),
          )
          .optional()
          .default([]),
        /**
         * Fields hidden from the generic editor while `field` is
         * present/absent in the **live form** (not the record), evaluated
         * reactively in create and update mode (e.g. hide `lineKind`
         * once `productId` is picked). "Present" means a non-empty
         * trimmed string / non-null id, mirroring `control.suggest`'s
         * basis-presence rule.
         */
        hiddenWhen: z
          .array(
            z.strictObject({
              field: fieldKey,
              present: bool(),
              fields: z.array(fieldKey).min(1),
            }),
          )
          .optional()
          .default([]),
      })
      .prefault({})
      .transform(({ sections, hiddenWhen }) => ({
        sections,
        hiddenWhen,
      })),
  });

  const entityDeleteMetadataSchema = z.strictObject({
    mode: z.enum(["soft", "hard"]),
    bulk: bool(),
  });

  /**
   * The kernel `resolve` action: names → live rows, matched case-insensitively
   * on the declared stored text columns (`text-array` columns by element).
   * `createMissing: false` refuses `create: true`; `candidates` is how many
   * contains-matches a miss offers; `scope` pins stored columns to NULL (an
   * ingredient resolves among standalone rows, never a recipe's own).
   */
  const entityResolveMetadataSchema = z.strictObject({
    match: z.array(nonEmptyString()).min(1),
    createMissing: bool(),
    candidates: z.number().int().positive().optional(),
    scope: list(nonEmptyString()),
  });

  /**
   * Image policy deliberately lives beside the entity declaration.  Storage,
   * display fallbacks and import routes are separate facts: a displayed image
   * must never become an implicit attachment or identity assertion.
   */
  const imageStorageMetadataSchema = z.union(
    [z.literal(false), z.enum(["gallery", "cover", "logo"])],
    { error: 'must be false, "gallery", "cover" or "logo"' },
  );
  const imageRelationPathSchema = z.array(nonEmptyString()).min(1);
  const imageDisplaySourceClassSchema = z.enum([
    "subject-evidence",
    "catalog-reference",
    "context",
    "brand-mark",
  ]);
  const imageDisplaySourceMetadataSchema = z.strictObject({
    ruleId: nonEmptyString().optional(),
    relationPath: imageRelationPathSchema,
    sourceClass: imageDisplaySourceClassSchema,
    ordering: z.enum(["declared", "newest", "oldest"]).default("declared"),
    orderByField: nonEmptyString().optional(),
    galleryEligible: z.boolean().optional(),
  });
  const imageVisualEvidenceMetadataSchema = z.strictObject({
    // An empty path is the record's own gallery images (no relation hop).
    relationPath: z.array(nonEmptyString()),
    priority: z.number().int().nonnegative(),
    ordering: z.enum(["declared", "newest", "oldest"]),
  });
  const imageIngressBindingValueSchema = z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
  ]);
  const imageIngressBindingMetadataSchema = z.discriminatedUnion("from", [
    z.strictObject({ field: nonEmptyString(), from: z.literal("source-id") }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("source-id-list"),
    }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("source-field"),
      sourceField: nonEmptyString(),
    }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("capture-date"),
    }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("constant"),
      value: imageIngressBindingValueSchema,
    }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("relation-items"),
      item: z.strictObject({
        field: nonEmptyString(),
        from: z.enum(["source-id", "source-field", "constant"]),
        sourceField: nonEmptyString().optional(),
        value: imageIngressBindingValueSchema.optional(),
      }),
    }),
  ]);
  /** `createSelf` has no source record, so its bindings may only draw from the photo itself. */
  const imageIngressSelfBindingMetadataSchema = z.discriminatedUnion("from", [
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("capture-date"),
    }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("constant"),
      value: imageIngressBindingValueSchema,
    }),
  ]);
  /**
   * A route's resolved order is normally a fixed enum. A conditional-primary route instead
   * promotes itself to primary only when a declared source-entity field matches one of a set
   * of values (e.g. a Location's `type`), falling back to `otherwise` when it does not. The
   * compiler enforces `field` is an enum field on the source entity and every value is a member
   * of it (`validateImageIngress` in `apps/web/generator/entities/compile.ts`).
   */
  const imageIngressConditionalChoiceMetadataSchema = z.strictObject({
    primary: z.strictObject({
      when: z.strictObject({
        field: nonEmptyString(),
        oneOf: z.array(nonEmptyString()).min(1),
      }),
    }),
    otherwise: z.enum(["alternate", "prompt"]),
  });
  const imageIngressChoiceMetadataSchema = z.union([
    z.enum(["primary", "alternate", "prompt"]),
    imageIngressConditionalChoiceMetadataSchema,
  ]);
  const imageIngressMetadataSchema = z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("self"),
      routeId: nonEmptyString(),
      /** How this storage route is resolved after the natural source record. */
      choice: imageIngressChoiceMetadataSchema.default("primary"),
    }),
    z.strictObject({
      kind: z.literal("existingRelated"),
      routeId: nonEmptyString(),
      relationPath: imageRelationPathSchema,
      choice: imageIngressChoiceMetadataSchema.default("alternate"),
    }),
    z.strictObject({
      kind: z.literal("createRelated"),
      routeId: nonEmptyString(),
      relationPath: imageRelationPathSchema,
      bindings: z.array(imageIngressBindingMetadataSchema).min(1),
      choice: imageIngressChoiceMetadataSchema.default("alternate"),
    }),
    z.strictObject({
      kind: z.literal("createSelf"),
      routeId: nonEmptyString(),
      /** Overrides the created record's own `imagePolicy.storage` for this route only; omit
       * to use the entity's declared storage (the common case — target === source here). */
      storage: imageStorageMetadataSchema.optional(),
      bindings: z.array(imageIngressSelfBindingMetadataSchema).default([]),
      enabled: bool(),
      /** Required exactly when `enabled` is false (`validateImageIngress` enforces this). */
      disabledReason: nonEmptyString().optional(),
      choice: imageIngressChoiceMetadataSchema.default("alternate"),
    }),
  ]);
  const imageRoutingMetadataSchema = z.strictObject({
    candidateFields: z.array(nonEmptyString()).default([]),
    temporalFields: z.array(nonEmptyString()).default([]),
    captureDayFilter: nonEmptyString().optional(),
    lifecycleFilters: z
      .array(
        z.union([
          z.strictObject({
            field: nonEmptyString(),
            equals: z.union([z.string(), z.boolean()]),
          }),
          z.strictObject({
            field: nonEmptyString(),
            oneOf: z.array(z.union([z.string(), z.boolean()])).min(1),
          }),
        ]),
      )
      .default([]),
    signals: z
      .strictObject({
        ocrFields: z.array(nonEmptyString()).default([]),
        classifierLabels: z.array(nonEmptyString()).default([]),
      })
      .default({ ocrFields: [], classifierLabels: [] }),
    /**
     * The photo category (`packages/schemas/src/photo-categories.ts`) this entity's
     * routing belongs to. Optional here — not because a routing entity may omit it, but
     * so a missing value reaches `validateImageRouting` (apps/web/generator/entities/compile.ts)
     * with the entity's key still in hand, for a message that names the entity instead of
     * a bare declaration index. An unrecognized value still fails here, at the enum.
     */
    category: z.enum(photoCategoryKeys).optional(),
    /**
     * Authoritative visual evidence for photo routing. This is deliberately
     * separate from borrowed display imagery, which can never become an
     * identity assertion by being displayed.
     */
    visualEvidence: z
      .array(imageVisualEvidenceMetadataSchema)
      .optional()
      .default([]),
    abstention: z.strictObject({
      minimumScore: z.number().min(0).max(1),
      minimumMargin: z.number().min(0).max(1),
    }),
  });
  const imagePolicyMetadataSchema = z
    .strictObject({
      storage: imageStorageMetadataSchema,
      /** Attachment purpose omitted from the ranked display chain. */
      excludedDisplayPurpose: orNull(z.literal("label")),
      /** The domain-shaped gallery keeps its own attachment fields. */
      preserveGalleryProjection: z.boolean().default(false),
      /**
       * Explicitly authorized, non-transitive related records whose own media
       * may be displayed or used as a cover fallback. Reaching a target never
       * inherits that target's own displaySources. Omitting defaults to [].
       */
      displaySources: z.array(imageDisplaySourceMetadataSchema).optional(),
      ingress: z.array(imageIngressMetadataSchema).optional().default([]),
      routing: orNull(imageRoutingMetadataSchema),
    })
    .transform(
      ({
        storage,
        displaySources,
        excludedDisplayPurpose,
        preserveGalleryProjection,
        ingress,
        routing,
      }) => ({
        storage,
        excludedDisplayPurpose,
        preserveGalleryProjection,
        displaySources: (displaySources ?? []).map((source, index) => ({
          ...source,
          orderByField: source.orderByField ?? null,
          galleryEligible:
            source.galleryEligible ?? source.sourceClass === "subject-evidence",
          // Directly owned images reserve rank zero in the shared resolver.
          priority: index + 1,
          // Borrowed display imagery can never become identity evidence.
          identityEvidence: false,
        })),
        ingress,
        routing:
          routing === null
            ? null
            : {
                ...routing,
                captureDayFilter: routing.captureDayFilter ?? null,
              },
      }),
    );

  const entityDataQualityCheckMetadataSchema = z.strictObject({
    /** Globally unique across entities; also the `dataGap` filter value. */
    id: z.string().regex(/^[a-z][a-z0-9_]*$/, "must be snake_case"),
    facet: dataQualityFacetName,
    kind: dataQualityCheckKind.optional().default("missing"),
    /** An `unscored` diagnostic alone never makes a record assessed. */
    scoring: z.enum(["weighted", "unscored"]).optional().default("weighted"),
    exceptions: z.enum(exceptionPolicies).optional().default("inherit"),
    /** Result wording when the check is satisfied, never the name of a defect. */
    satisfiedLabel: nonEmptyString(),
    /** One field or section owns the contribution; null keeps it in Quality. */
    placement: z
      .union([
        z.strictObject({ field: nonEmptyString() }),
        z.strictObject({ section: nonEmptyString() }),
      ])
      .nullable()
      .default(null),
    /** Filter-option label. */
    label: nonEmptyString(),
    /** `gap.message` shown beside the check. */
    message: nonEmptyString(),
    coverage: nonEmptyString().optional(),
  });

  const entityDataQualityMetadataSchema = z.strictObject({
    checks: z.array(entityDataQualityCheckMetadataSchema).min(1),
    /** Disable when quality measures evidence completeness independently of imagery. */
    displayImage: flag(true),
    /**
     * True where the entity may record `DataException` rows: durable member
     * waivers that hold until cleared.
     */
    exceptions: flag(false),
    /** Scored entities whose gaps roll up into this one (`relatedGaps`). */
    related: list(nonEmptyString()),
    /**
     * Rows the stored quality evaluation reads beyond the record's own row,
     * its waivers and its attachments (ADR 0021): a change marks the
     * record's stored quality for recompute.
     */
    inputs: z.array(derivedInputSchema).optional().default([]),
    /** Where the synthesized `dataQuality` list column sits; unordered = last. */
    listOrder: z.number().int().nonnegative().optional(),
    /** Leaves the `dataQuality` column out of the default columns; Display still offers it. */
    listHidden: flag(false),
  });

  const classificationFieldPolicyMetadataSchema = z.strictObject({
    /** A field of the classified (target) entity, or with `relation`, a
     * relation it may be linked through (a link kind or reference role). */
    field: nonEmptyString(),
    /**
     * `field` names a relation the classified record may take part in (a
     * Planting source, a project tool) rather than a stored field. Relation
     * entries never imply a classification.
     */
    relation: flag(false),
    /** The policy where the effective classifier value is a listed key. */
    byValue: z.record(z.string().min(1), fieldPolicyValue),
    /** The policy for every other value, and for no value at all. */
    otherwise: fieldPolicyValue,
    /** Actionable explanation shown when this policy refuses the field. */
    refusal: nonEmptyString().optional(),
    /** Public data-quality check id for same-record required/refused values. */
    gap: nonEmptyString().optional(),
  });

  /**
   * A fixed classification (an enum field on this entity) declares, per field
   * of the entity it classifies, whether a value is expected and whether it is
   * allowed. `fields` order is precedence: when evidence in two fields implies
   * different classifications, the earlier field wins.
   */
  const classificationPolicyMetadataSchema = z
    .strictObject({
      /** This entity's enum field whose (effective) value classifies. */
      classifier: nonEmptyString(),
      /** Omit target to classify fields on this same record. */
      target: z
        .strictObject({ entity: nonEmptyString(), reference: nonEmptyString() })
        .optional(),
      /**
       * Same-record policies only: generate a CHECK so every write path
       * refuses `not_allowed` and enforces `required`. Enabling it on existing
       * data needs a migration that first resolves violators.
       */
      enforced: flag(false),
      fields: z.array(classificationFieldPolicyMetadataSchema).min(1),
    })
    .superRefine((policy, ctx) => {
      if (policy.target) return;
      policy.fields.forEach((field, index) => {
        const statuses = [field.otherwise, ...Object.values(field.byValue)];
        if (
          !field.relation &&
          !field.refusal &&
          (statuses.includes("not_allowed") ||
            (policy.enforced && statuses.includes("required")))
        )
          ctx.addIssue({
            code: "custom",
            path: ["fields", index, "refusal"],
            message: "A refusal is required for this classification policy.",
          });
      });
    });

  const entityCapabilitiesMetadataSchema = z
    .strictObject({
      /** Writes land in the audit log; opt out with `false`. */
      auditable: flag(true),
      /** Member-facing creations eligible for unattended-result alerts. */
      backgroundResultAlert: z
        .object({
          amountField: z.string().optional(),
          group: z.object({ entity: z.string(), field: z.string() }).optional(),
        })
        .nullable()
        .optional()
        .default(null),
      /**
       * Direct image storage only. Display imagery is universal and resolved
       * independently from this storage declaration.
       */
      images: imagePolicyMetadataSchema,
      /** Contributes a live row count; opt out with `false`. */
      countable: flag(true),
      /** Rows carry `deletedAt`; opt out with `false`. */
      softDelete: flag(true),
      delete: entityDeleteMetadataSchema.nullable(),
      merge: bool(),
      /**
       * `specialized`: web merges through its own flow (a reviewed preview, a
       * domain merge operation or an extra rule) rather than the generic kernel
       * merge dialog, so native selections hand the merge to web instead of
       * running the kernel merge. Requires `merge`.
       */
      mergeFlow: z
        .enum(["generic", "specialized"])
        .optional()
        .default("generic"),
      /**
       * Who serves delete and merge. Derived as `kernel` for each declared
       * capability; declare it only when a workflow owns one (cookbook).
       */
      operationOwners: z
        .strictObject({
          delete: z.enum(["kernel", "workflow"]).nullable(),
          merge: z.enum(["kernel", "workflow"]).nullable(),
        })
        .optional(),
      /**
       * MCP operations, only for an entity without a kernel repository (USDA).
       * A kernel entity exposes every kernel action except `mcpExclude`.
       */
      mcp: z.array(nonEmptyString()).optional(),
      /** Kernel actions kept off MCP, each with the reason. */
      mcpExclude: z
        .record(nonEmptyString(), nonEmptyString("must give a reason"))
        .optional()
        .default({}),
      /**
       * `resources.<entity>.timeline`: `default` is the audit log plus the
       * declared date fields; `custom` binds `extensions.ports.timeline`.
       */
      timeline: orNull(z.enum(timelineModes)),
      /**
       * Review families this entity owes beyond its fields' own `control.suggest`:
       * a detector produces pending Suggestions touching these records, and the
       * record scope of the Suggestions list reads this.
       */
      suggestions: z
        .array(z.enum(["transfer_pair"]))
        .optional()
        .default([]),
      /**
       * `readOnly`: the kernel serves get/list/search only, whatever the
       * other capabilities say; writes stay with the entity's own workflows.
       */
      lifecycle: z.enum(["mutable", "readOnly"]).optional().default("mutable"),
      resolve: orNull(entityResolveMetadataSchema),
      /**
       * Data-quality checks: the compiler synthesizes the `dataQuality` and
       * `dataGaps` model fields, the `dataStatus`/`dataGap` filter descriptors
       * and the `dataQualityScore` sort from this one block; the web repo binds
       * each check id to SQL in `server/generic/data-quality/repo/checks`.
       */
      dataQuality: orNull(entityDataQualityMetadataSchema),
      /**
       * Field policies keyed by this entity's classifier values; compiled to
       * `classification-field-policies.gen.ts` and read by one evaluator
       * (`@cubby/schemas/classification-field-policy`).
       */
      classificationPolicies: z
        .array(classificationPolicyMetadataSchema)
        .optional()
        .default([]),
    })
    .transform(({ operationOwners, ...capabilities }) => ({
      ...capabilities,
      operationOwners: operationOwners ?? {
        delete: capabilities.delete === null ? null : ("kernel" as const),
        merge: capabilities.merge ? ("kernel" as const) : null,
      },
    }));

  const entityContractMetadataSchema = z.strictObject({
    create: sourceRefMetadataSchema.nullable().optional(),
    update: sourceRefMetadataSchema.nullable().optional(),
    output: sourceRefMetadataSchema.optional(),
    list: sourceRefMetadataSchema.optional(),
    detail: sourceRefMetadataSchema.optional(),
    mcpOutput: sourceRefMetadataSchema.optional(),
    mcpList: sourceRefMetadataSchema.optional(),
    mcpDetail: sourceRefMetadataSchema.optional(),
    embedded: z
      .array(
        z.strictObject({
          path: z.array(nonEmptyString()).min(1),
          entity: nonEmptyString(),
          recursive: z.boolean().optional(),
          projections: z
            .array(
              z.enum([
                "output",
                "list",
                "detail",
                "mcpOutput",
                "mcpList",
                "mcpDetail",
              ]),
            )
            .min(1),
        }),
      )
      .optional(),
  });

  const entityFilterDescriptorMetadataSchema = z.strictObject({
    columnId: nonEmptyString(),
    field: optText(),
    urlKey: optText(),
    /** A reference filter's independent descendant-mode parameter. */
    subtreeParam: nonEmptyString().optional(),
    kind: nonEmptyString(),
    placeholder: nonEmptyString(),
    options: z
      .array(
        z.strictObject({
          value: nonEmptyString(),
          label: nonEmptyString(),
          meta: bool().optional(),
          color: nonEmptyString().optional(),
          role: z.enum(enumRoles).optional(),
          /** A state roster's stage word; filters carry it with the option. */
          stage: kernelStage.optional(),
          glyph: enumIconSchema.optional(),
          /**
           * The filter fields this preset sets on a `range` descriptor
           * (`{ costMin: 500 }`); the generator turns the roster into the
           * descriptor's expander. Dynamic presets (today-relative dates,
           * open-ended counts) keep an `expandRef`.
           */
          expand: z
            .record(
              nonEmptyString(),
              z.union([z.string(), z.number(), z.boolean()]),
            )
            .optional(),
        }),
      )
      .nullable()
      .optional(),
    optionsRef: sourceRefMetadataSchema.nullable().optional(),
    optionsKey: optText(),
    /** Restricts a record roster to targets witnessed by this declared relation. */
    optionSource: z
      .strictObject({
        kind: z.literal("relation"),
        relationKey: nonEmptyString(),
      })
      .optional(),
    label: optText(),
    schemaDescription: optText(),
    deriveSchema: bool().optional(),
    schemaFromRead: bool().optional(),
    brandRef: z
      .strictObject({
        entity: nonEmptyString(),
        optionsKind: z
          .enum([
            "locationWithInventory",
            "ingredientWithProduct",
            "locationIdentityProduct",
          ])
          .optional(),
      })
      .nullable()
      .optional(),
    expandRef: sourceRefMetadataSchema.nullable().optional(),
    /** A named schema for select/multiselect values (an enum export). */
    schemaRef: sourceRefMetadataSchema.nullable().optional(),
    /**
     * The filter is the standard predicate over a stored column, so the
     * repository composes it from the declaration. A value filter that
     * derives its schema and whose `columnId` names a stored field gets
     * this binding without declaring it; declare it only for the object
     * form: `columns` names the stored field when the descriptor id is
     * virtual, `array` marks a multiselect over a `text-array` column
     * (overlap, not membership). A text filter declares `anyOf` instead.
     */
    stored: z
      .union([
        bool(),
        z.strictObject({
          columns: z.array(nonEmptyString()).min(1).optional(),
          array: bool().optional(),
        }),
      ])
      .optional(),
    /**
     * A text filter that matches when any of these list fields does: a
     * stored model field (its effective value when inherited, a `text[]`
     * field by element) or a `model.derived` key (a `via` path, to-many as
     * `EXISTS`, or a `type: "text"` value).
     */
    anyOf: z
      .array(
        nonEmptyString().regex(
          /^[A-Za-z_][A-Za-z0-9_]*$/,
          "must be an identifier",
        ),
      )
      .min(1)
      .optional(),
    /**
     * The filter compiles through a `model.derived` entry (a related path, a
     * repository value, or a declared predicate). An unbound value filter
     * binds to the entry keyed by its `columnId` without declaring it.
     * `true` names that entry where the inferred stored binding would win
     * (a stored field shares the key); a string names another entry when
     * the column's own key already orders by a different value.
     */
    derived: z
      .union([
        z.literal(true),
        nonEmptyString().regex(
          /^[A-Za-z_][A-Za-z0-9_]*$/,
          "must be an identifier",
        ),
      ])
      .optional(),
    /**
     * A text filter's term expander, an entry of the server's
     * `listTermExpanders`: the trimmed input becomes the terms the filter
     * ORs as contains-matches (a barcode in its other encodings).
     */
    terms: nonEmptyString().optional(),
    /** Range bounds; `kind` is inferred from the model field when omitted. */
    range: z
      .strictObject({
        kind: z.enum(["number", "date"]).optional(),
        int: bool().optional(),
        nonnegative: bool().optional(),
        /** MCP prose for the two bounds the range derives. */
        describe: z
          .strictObject({ lower: nonEmptyString(), upper: nonEmptyString() })
          .optional(),
      })
      .nullable()
      .optional(),
    /**
     * The Any value / No value request key of a hand-written value filter.
     * A compiled (`stored`/`derived`) filter over a nullable field gets it
     * generated (`<columnId>PresenceFilter`) and never declares it.
     */
    nullable: z
      .strictObject({ field: nonEmptyString(), label: nonEmptyString() })
      .nullable()
      .optional(),
    /**
     * A Ledger Party filter that also accepts `@me`, the signed-in member
     * (ADR 0018). Clients offer it as "Me"; the entity kernel resolves it.
     */
    currentMember: z.literal(true).optional(),
    /**
     * A declared exception to any-of: the filter accepts one value, and
     * `reason` says why (Email's scope record anchors `linkState`).
     * Clients pick one record. Filters naming the same `group` share that
     * one value: picking one clears the rest.
     */
    singleValue: z
      .strictObject({
        reason: nonEmptyString(),
        group: nonEmptyString().optional(),
      })
      .optional(),
    /**
     * Named states an `idMulti` filter accepts beside entity codes (an
     * Owner filter's `@household`). Clients offer each as a meta option;
     * the derived schema accepts each literal; the repository owns meaning.
     */
    sentinels: z
      .array(
        z.strictObject({ value: nonEmptyString(), label: nonEmptyString() }),
      )
      .min(1)
      .nullable()
      .optional(),
    /**
     * The list-route query parameter(s) the filter binds to. Compiled as
     * `field ?? columnId` (a range as `<columnId>From/To`); declared only
     * where the hand-written filter schema diverges from that rule.
     */
    wire: z
      .union([
        z.strictObject({ kind: z.literal("param"), name: nonEmptyString() }),
        z.strictObject({
          kind: z.literal("range"),
          from: nonEmptyString(),
          to: nonEmptyString(),
          presence: nonEmptyString().optional(),
        }),
      ])
      .nullable()
      .optional(),
  });

  /**
   * Everything about an entity's own table beyond its model columns, so the
   * generator emits canonical Drizzle `pgTable` definitions separately from
   * `relations()` (`generated/entity-table-definitions.gen.ts` and
   * `generated/entity-tables.gen.ts`). SQL strings
   * name columns as `{columnKey}`; the generator binds each to the table's
   * column (`${table.columnKey}`), so Drizzle renders them exactly as a
   * hand-written `sql` template would.
   *
   * Derived, never declared: the whole-table shortcode unique index, the
   * identity FK to `Entity(id, shortcode)`, and a `<Table>_<column>_idx` index
   * on every reference column that no declared full (non-partial) index
   * leads with (opt out with `unindexedReferences`).
   */
  const entityTableColumnMetadataSchema = z.strictObject({
    key: nonEmptyString(),
    kind: z.enum([
      "text",
      "text-array",
      "identifier",
      "integer",
      "timestamp",
      "timestamptz",
      "json",
    ]),
    notNull: z.literal(true).optional(),
    defaultValue: nonEmptyString().optional(),
    /** An entity key, declared child-table export, or `user`. */
    reference: nonEmptyString().optional(),
    /** The TypeScript type the column is narrowed to (`$type<T>()`). */
    type: sourceRefMetadataSchema.optional(),
  });

  const entityTableIndexMetadataSchema = z.union([
    /** `<Table>_<column>_gin_idx`: a trigram GIN index for ILIKE search. */
    z.strictObject({ trigram: nonEmptyString() }),
    z.strictObject({
      /** Defaults to `<Table>_<columns>_key` (unique) or `_idx`. */
      name: nonEmptyString().optional(),
      on: z
        .array(
          z.union([
            nonEmptyString().transform((column) => ({ column, desc: false })),
            z.strictObject({ column: nonEmptyString(), desc: z.literal(true) }),
            z.strictObject({ sql: nonEmptyString() }),
          ]),
        )
        .min(1),
      unique: z.literal(true).optional(),
      using: z.literal("gin").optional(),
      fastupdate: z.literal(false).optional(),
      where: nonEmptyString().optional(),
    }),
  ]);

  const entityTableCheckMetadataSchema = z.union([
    z.strictObject({ name: nonEmptyString(), sql: nonEmptyString() }),
    /**
     * `<Table>_<column>_check`: the column stays inside a closed value set.
     * Values default to the field's declared read enum. A CHECK already
     * admits NULL, so `nullClause` (a leading `col IS NULL OR`) and `bare`
     * (unqualified `"col"` rather than `"Table"."col"`) change only the
     * constraint's text — which Drizzle's snapshot compares, so existing
     * constraints keep the spelling they were created with.
     */
    z.strictObject({
      name: nonEmptyString().optional(),
      column: nonEmptyString(),
      values: z.array(nonEmptyString()).min(1).optional(),
      nullClause: z.literal(true).optional(),
      bare: z.literal(true).optional(),
    }),
  ]);

  /**
   * Drizzle relational-query relations, keyed by the name `with: {}` uses.
   * A string is a reference column: `one()` to the entity it references.
   * Targets name Drizzle table exports (`recipeSection`, `inventoryEntry`).
   */
  const entityTableRelationMetadataSchema = z.union([
    nonEmptyString().transform((field) => ({
      field,
      relationName: undefined,
    })),
    z.strictObject({ field: nonEmptyString(), relationName: nonEmptyString() }),
    z.strictObject({
      one: nonEmptyString(),
      field: nonEmptyString().optional(),
      references: nonEmptyString().optional(),
    }),
    z.strictObject({
      many: nonEmptyString(),
      relationName: nonEmptyString().optional(),
    }),
  ]);

  const tableIdentifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
  const foreignKeyActionSchema = z.enum([
    "cascade",
    "restrict",
    "no action",
    "set null",
    "set default",
  ]);
  const entityTableForeignKeySchema = z.strictObject({
    name: tableIdentifier,
    columns: z.array(tableIdentifier).min(1),
    table: tableIdentifier,
    references: z.array(tableIdentifier).min(1),
    onDelete: foreignKeyActionSchema.optional(),
    onUpdate: foreignKeyActionSchema.optional(),
  });

  const entityTableStorageMetadataSchema = z.strictObject({
    /** Operational columns no model field declares. */
    columns: z.array(entityTableColumnMetadataSchema).optional().default([]),
    indexes: z.array(entityTableIndexMetadataSchema).optional().default([]),
    checks: z.array(entityTableCheckMetadataSchema).optional().default([]),
    foreignKeys: z.array(entityTableForeignKeySchema).optional().default([]),
    uniqueKeys: z
      .array(
        z.strictObject({
          name: z.string().min(1),
          columns: z.array(z.string().min(1)).min(1),
        }),
      )
      .optional()
      .default([]),
    /** Reference column key → why it has no index of its own. */
    unindexedReferences: z
      .record(nonEmptyString(), nonEmptyString())
      .optional()
      .default({}),
    relations: z
      .record(nonEmptyString(), entityTableRelationMetadataSchema)
      .optional()
      .default({}),
  });

  const documentSearchPorts = {
    read: null,
    projection: {
      module: "~/server/generic/search/repo/search-document",
      export: "refreshSearchDocument",
    },
  };

  const entityExtensionsMetadataSchema = z.strictObject({
    relatednessSignals: z.array(relatedRecordSignalSchema).default([]),
    ports: z.strictObject({
      repository: orNull(sourceRefMetadataSchema),
      reports: orNull(sourceRefMetadataSchema),
      /** Pure final projection over selected envelopes and already loaded facts. */
      fieldEnvelope: orNull(
        sourceRefMetadataSchema.extend({
          dependencies: z
            .record(nonEmptyString(), z.array(nonEmptyString()))
            .default({}),
        }),
      ),
      references: z
        .strictObject({
          label: sourceRefMetadataSchema.nullable(),
          resolver: sourceRefMetadataSchema.nullable(),
        })
        .optional()
        .default({
          label: { module: "~/entity/entities", export: "entityLabel" },
          resolver: {
            module: "~/server/generic/shortcode/repo/shortcode-resolver",
            export: "resolveLiveShortcode",
          },
        }),
      filters: sourceRefMetadataSchema.nullable().optional().default({
        module: "~/entity/filter-manifest",
        export: "getEntityFilters",
      }),
      search: z
        .union([
          z.literal("document").transform(() => documentSearchPorts),
          z.strictObject({
            read: orNull(sourceRefMetadataSchema),
            projection: sourceRefMetadataSchema.nullable(),
          }),
        ])
        .optional()
        .default({
          read: null,
          projection: null,
        }),
      /** `(context, input) => EntityTimelineOut` for `capabilities.timeline: "custom"`. */
      timeline: orNull(sourceRefMetadataSchema),
    }),
  });

  /**
   * The compiler imports executable literals, so this schema covers every
   * stable declaration section before semantic cross-entity validation. The
   * relation, filter, and contract contents stay opaque here because their
   * diagnostic-rich semantic validation depends on the whole catalog.
   */
  const entityDeclarationMetadataSchema = z
    .strictObject({
      key: nonEmptyString(),
      names: z.strictObject({
        singular: nonEmptyString(),
        plural: nonEmptyString().nullable(),
      }),
      route: entityRouteMetadataSchema.nullable(),
      table: nonEmptyString().nullable(),
      identifiers: entityIdentifiersMetadataSchema,
      presentation: entityPresentationMetadataSchema,
      fields: entityContractMetadataSchema.nullable().optional(),
      readSchemas: z
        .strictObject({
          output: declaredZodSchema,
          list: declaredZodSchema,
          detail: declaredZodSchema,
        })
        .optional(),
      model: entityFieldModelMetadataSchema.optional(),
      storage: entityTableStorageMetadataSchema.optional(),
      filters: z.strictObject({
        audit: bool().optional(),
        schema: sourceRefMetadataSchema.nullable().optional(),
        descriptors: z.array(entityFilterDescriptorMetadataSchema),
      }),
      relations: z.array(entityRelationMetadataSchema),
      edges: z.array(edgeDefinitionSchema).optional().default([]),
      /**
       * `semantic`: lexical search plus an `EntityEmbedding` vector.
       * `lexical`: search without a vector (the financial entities, whose
       * money and settlement text carries no useful meaning to embed).
       * `false`: not searchable.
       */
      search: z
        .union([
          z.enum(["semantic", "lexical"]),
          z.literal(false),
          /**
           * With `inputs`: the related rows whose text the search document
           * also reads (ADR 0021), beyond the record's own row, attachments
           * and attached images.
           */
          z.strictObject({
            mode: z.enum(["semantic", "lexical"]),
            inputs: z.array(derivedInputSchema).min(1),
          }),
        ])
        .transform((search) => {
          const mode = typeof search === "object" ? search.mode : search;
          return {
            enabled: mode !== false,
            embedding: mode === "semantic",
            inputs: typeof search === "object" ? search.inputs : [],
          };
        }),
      capabilities: entityCapabilitiesMetadataSchema,
      extensions: entityExtensionsMetadataSchema,
    })
    .transform((declaration) => ({
      ...declaration,
      route:
        declaration.route === null
          ? null
          : {
              ...declaration.route,
              create:
                declaration.route.create === undefined
                  ? declaration.fields?.create !== null &&
                    declaration.fields !== null &&
                    declaration.model?.intents?.create.includes("capture")
                    ? ("dialog" as const)
                    : undefined
                  : (declaration.route.create ?? undefined),
            },
    }));

  return {
    declaration: entityDeclarationMetadataSchema,
    field: entityFieldMetadataSchema,
    fieldDisplay: entityFieldDisplayMetadataSchema,
    fieldModel: entityFieldModelMetadataSchema,
    storage: entityStorageMetadataSchema,
    presentation: entityPresentationMetadataSchema,
  };
};

// Built lazily (the schemas are large) and once: rebuilding them per parse
// made Zod re-JIT every object schema on each declaration.
let metadataSchemaCache: ReturnType<typeof buildMetadataSchemas> | undefined;
const metadataSchemas = () => (metadataSchemaCache ??= buildMetadataSchemas());

type EntityMetadataSchemas = ReturnType<typeof buildMetadataSchemas>;
/** The declared display block, with every default applied. */
export const defaultFieldDisplay = () =>
  metadataSchemas().fieldDisplay.parse({});
export type EntityFieldModelMetadata = z.output<
  EntityMetadataSchemas["fieldModel"]
>;
export type EntityDeclaration = z.input<EntityMetadataSchemas["declaration"]>;
export type EntityDeclarationMetadata = z.output<
  EntityMetadataSchemas["declaration"]
>;
const pathAt = (context: string, path: readonly PropertyKey[]) =>
  path.length === 0 ? context : `${context}.${path.join(".")}`;

const valueIsMissingAt = (value: unknown, path: readonly PropertyKey[]) => {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return true;
    const property = Object.getOwnPropertyDescriptor(current, key);
    if (property === undefined) return true;
    current = property.value;
  }
  return current === undefined;
};

/** Parse an executable declaration once before compiler-only semantic checks. */
export function parseEntityDeclarationMetadata(
  value: unknown,
  context: string,
): EntityDeclarationMetadata {
  const parsed = metadataSchemas().declaration.safeParse(value);
  if (parsed.success) return parsed.data;

  const issue = parsed.error.issues[0];
  if (issue === undefined) throw new Error(`${context} metadata is invalid.`);
  if (issue.code === "unrecognized_keys") {
    const key = issue.keys[0];
    throw new Error(`${pathAt(context, issue.path)}.${key} is not allowed.`);
  }
  const path = pathAt(context, issue.path);
  if (issue.code === "invalid_type" && valueIsMissingAt(value, issue.path))
    throw new Error(`${path} is required.`);
  throw new Error(`${path} ${issue.message}.`);
}

export type RawReadSchemas = Readonly<{
  output: z.ZodType;
  list: z.ZodType;
  detail: z.ZodType;
}>;

type OwnCheckId<D> = D extends {
  capabilities: {
    dataQuality: { checks: readonly { id: infer Id extends string }[] };
  };
}
  ? | Id
    | (D extends { capabilities: { dataQuality: { displayImage: false } } }
        ? never
        : D extends { key: infer K extends string }
          ? `${Lowercase<K>}_display_image`
          : never)
  : never;
export type ReadSchemaFacts<D> = Readonly<{
  ownDataCheck: z.ZodEnum<{ [Id in OwnCheckId<D>]: Id }>;
}>;
type BaseReadFields<D> = {
  storedProjectionVersions: typeof storedProjectionVersionsSchema;
  fieldResolutions: typeof optionalFieldResolutionsSchema;
} & (D extends ReadableDeclaration ? ReadFieldSchemas<D> : {}) &
  (D extends { capabilities: { dataQuality: object } }
    ? { dataQuality: typeof dataQuality }
    : {});
export type BaseReadSchema<D> = z.ZodObject<BaseReadFields<D>>;
type DefaultReadSchemas<D> = Readonly<{
  output: BaseReadSchema<D>;
  list: BaseReadSchema<D>;
  detail: BaseReadSchema<D>;
}>;

type ValidDeclaration<T> = T &
  (InvalidLabelPaths<NoInfer<T>> extends never
    ? unknown
    : { invalidLabelPath: InvalidLabelPaths<NoInfer<T>> }) &
  (InvalidReferenceFields<NoInfer<T>> extends never
    ? unknown
    : { invalidReferenceField: InvalidReferenceFields<NoInfer<T>> });

/** Own check ids are shared with canonical projections and the generated global catalog. */
function ownDataCheckSchema<
  const D extends Pick<EntityDeclaration, "key" | "capabilities">,
>(declaration: D): ReadSchemaFacts<D>["ownDataCheck"] {
  const quality = declaration.capabilities.dataQuality;
  const ids = quality
    ? [
        ...quality.checks.map((check) => check.id),
        ...(quality.displayImage !== false
          ? [displayImageQualityCheck(declaration.key).id]
          : []),
      ]
    : [];
  if (new Set(ids).size !== ids.length)
    throw new Error("capabilities.dataQuality.checks contains duplicate ids.");
  // SAFETY: ids combine the declaration's literal checks with its derived display-image check.
  return z.enum(ids) as ReadSchemaFacts<D>["ownDataCheck"];
}

/** One constructor owns the raw read object and its synthesized quality field. */
export function defaultReadSchemas<
  const D extends {
    model?: ReadableDeclaration["model"];
    capabilities?: { dataQuality?: unknown };
  },
>(declaration: D): DefaultReadSchemas<D> {
  const fields = declaration.model
    ? readFieldSchemas({ model: declaration.model })
    : {};
  // SAFETY: the validated keyed field map and raw quality capability exactly mirror BaseReadFields<D>; field instances are retained.
  const base = z.object({
    // Resolver evidence is internal to raw reads, never an entity field descriptor.
    fieldResolutions: optionalFieldResolutionsSchema,
    storedProjectionVersions: storedProjectionVersionsSchema,
    ...fields,
    ...(declaration.capabilities?.dataQuality ? { dataQuality } : {}),
  }) as BaseReadSchema<D>;
  return { output: base, list: base, detail: base };
}

type EntityInput = Omit<EntityDeclaration, "relations">;
type RelationshipInput = { edges: EdgeDefinition[] };
type DefinedEntity<T> = Omit<T, "relations" | "edges"> & {
  edges: EdgeDefinition[];
  relations: EntityDeclaration["relations"];
};

/** Source facts and read schemas are inferred independently of relationship graph construction. */
export function defineEntityModel<
  const T extends EntityInput,
  S extends RawReadSchemas,
>(
  declaration: T &
    (InvalidReferenceFields<NoInfer<T>> extends never
      ? unknown
      : { invalidReferenceField: InvalidReferenceFields<NoInfer<T>> }),
  compose: (
    base: BaseReadSchema<NoInfer<T>>,
    facts: ReadSchemaFacts<NoInfer<T>>,
  ) => S,
): { definition: T; readSchemas: S };
export function defineEntityModel<const T extends EntityInput>(
  declaration: ValidDeclaration<T>,
): { definition: T; readSchemas: DefaultReadSchemas<T> };
export function defineEntityModel<const T extends EntityInput>(
  declaration: T,
  compose?: (
    base: BaseReadSchema<T>,
    facts: ReadSchemaFacts<T>,
  ) => RawReadSchemas,
) {
  const schemas = defaultReadSchemas(declaration);
  return {
    definition: declaration,
    readSchemas: compose
      ? compose(schemas.output, {
          ownDataCheck: ownDataCheckSchema(declaration),
        })
      : schemas,
  };
}

const GALLERY_ATTACHMENT_COLUMN = "EntityAttachment.entityId";
/** Marks the attachment edge a gallery declaration implies. */
export const DERIVED_GALLERY_EDGE_NOTE =
  "Derived from capabilities.images.storage.";

/**
 * A gallery is a declaration: an entity that stores its own gallery images
 * and declares no attachment edge of its own gets the one every gallery
 * shares, so its edge override, delete policy, and image association follow
 * from `capabilities.images.storage` alone. An entity whose attachments need
 * different wording or a different disposition still declares the edge.
 */
const galleryAttachmentEdge = (declaration: EntityInput): EdgeDefinition[] => {
  if (declaration.capabilities?.images?.storage !== "gallery") return [];
  const edges = declaration.edges ?? [];
  if (
    edges.some(
      (edge) =>
        "storage" in edge &&
        edge.storage.kind === "foreign-key" &&
        edge.storage.column === GALLERY_ATTACHMENT_COLUMN,
    )
  )
    return [];
  const order =
    Math.max(
      -1,
      ...edges.flatMap((edge) =>
        "policies" in edge && "to" in edge.policies
          ? [edge.policies.to.delete, edge.policies.to.merge].map((policy) =>
              policy.kind === "disposition" ? policy.order : -1,
            )
          : [],
      ),
    ) + 1;
  const noun = declaration.names.singular.toLowerCase();
  return [
    fkEdge({
      column: GALLERY_ATTACHMENT_COLUMN,
      from: "row:EntityAttachment",
      to: entitySchema.parse(declaration.key),
      partitioned: true,
      note: DERIVED_GALLERY_EDGE_NOTE,
      toEnd: {
        role: "media",
        label: `${noun} photos`,
        description: `A photo attached to this ${noun}.`,
      },
      order,
      onDelete: {
        code: "soft-delete-association",
        effect: "soft-delete",
        description: `Image associations are soft-deleted with the ${noun}, and each file is deleted too unless something else still references it.`,
      },
    }),
  ];
};

/** Relationship compilation and read schemas meet only after their independent source types exist. */
export function defineEntity<
  const T extends EntityInput,
  S extends RawReadSchemas,
>(
  declaration: T &
    (InvalidReferenceFields<NoInfer<T>> extends never
      ? unknown
      : { invalidReferenceField: InvalidReferenceFields<NoInfer<T>> }),
  relationships: (
    self: ReturnType<typeof createRelationships<NoInfer<T>>>,
  ) => RelationshipInput,
  readSchemas: S,
): DefinedEntity<T> & { readSchemas: S };
export function defineEntity<const T extends EntityInput>(
  declaration: ValidDeclaration<T>,
  relationships: (
    self: ReturnType<typeof createRelationships<NoInfer<T>>>,
  ) => RelationshipInput,
): DefinedEntity<T> & { readSchemas: DefaultReadSchemas<T> };
export function defineEntity<const T extends EntityInput>(
  declaration: T,
  relationships: (
    self: ReturnType<typeof createRelationships<NoInfer<T>>>,
  ) => RelationshipInput,
  readSchemas?: RawReadSchemas,
) {
  const input = relationships(createRelationships(declaration));
  const edges = [
    ...(declaration.edges ?? []),
    ...galleryAttachmentEdge(declaration),
    ...input.edges,
  ];
  return {
    ...declaration,
    edges,
    relations: input.edges.flatMap(edgeRelationship),
    readSchemas: readSchemas ?? defaultReadSchemas(declaration),
  };
}

type ReferenceItem<E extends ShortcodeType> =
  | ShortcodeFor<E>
  | { id: ShortcodeFor<E> };

type ReferenceValue<F, E extends ShortcodeType> = F extends { kind: "number" }
  ? number
  : F extends { reference: { multiple: true } }
    ? readonly ReferenceItem<E>[]
    : ReferenceItem<E>;

type InvalidReferenceSchemas<F, E extends ShortcodeType> = F extends {
  key: infer Key extends string;
  validation: infer V;
}
  ? {
      [
        Mode in keyof V & ("read" | "create" | "update")
      ]: V[Mode] extends z.ZodType
        ? NonNullable<z.output<V[Mode]>> extends ReferenceValue<F, E>
          ? never
          : `${Key}.validation.${Mode}`
        : never;
    }[keyof V & ("read" | "create" | "update")]
  : never;

type InvalidReferenceField<F> = F extends {
  key: infer Key extends string;
  reference: { entity: infer E extends string };
}
  ? E extends ShortcodeType
    ? InvalidReferenceSchemas<F, E>
    : `${Key}.reference.entity`
  : never;

/** Keep the reference target, cardinality and public schema's branded identity correlated. */
type InvalidReferenceFields<D> = D extends {
  model: { fields: readonly (infer F)[] };
}
  ? InvalidReferenceField<F>
  : never;

type ReadableDeclaration = {
  model: {
    fields: readonly {
      key: string;
      readKey?: string | null;
      output?: boolean;
      validation?: { read?: z.ZodType | null; publicRead?: z.ZodType };
    }[];
  };
};
// Storage-only map helpers can widen their key to string and output flag to boolean.
// Exclude fields without read schemas before key remapping so they cannot add a never-valued string index.
type ReadFieldSchemas<D extends ReadableDeclaration> = {
  [
    F in D["model"]["fields"][number] as F extends {
      validation: { read: z.ZodType };
    }
      ? F extends { output: false }
        ? never
        : F extends { readKey: infer R extends string }
          ? R
          : F["key"]
      : never
  ]: F extends { validation: { read: infer S extends z.ZodType } } ? S : never;
};

/** Label paths end at readable scalars, including projections through arrays. */
type LabelValuePaths<T> =
  NonNullable<T> extends readonly (infer Item)[]
    ? NonNullable<Item> extends string
      ? "[]" | `[${number}]`
      : `[].${LabelValuePaths<Item>}` | `[${number}].${LabelValuePaths<Item>}`
    : NonNullable<T> extends object
      ? {
          [K in keyof NonNullable<T> & string]: NonNullable<
            NonNullable<T>[K]
          > extends string
            ? K
            : NonNullable<NonNullable<T>[K]> extends readonly unknown[]
              ? `${K}${LabelValuePaths<NonNullable<T>[K]>}`
              : `${K}.${LabelValuePaths<NonNullable<T>[K]>}`;
        }[keyof NonNullable<T> & string]
      : never;

type LabelFieldSchemas<D extends ReadableDeclaration> = {
  [
    F in D["model"]["fields"][number] as F extends {
      validation: { read: z.ZodType };
    }
      ? F extends { readKey: null }
        ? never
        : F extends { readKey: infer R extends string }
          ? R
          : F["key"]
      : never
  ]: F extends { validation: { read: infer S extends z.ZodType } } ? S : never;
};
type DeclarationLabelPaths<D> = D extends ReadableDeclaration
  ? LabelValuePaths<{
      [K in keyof LabelFieldSchemas<D>]: z.output<LabelFieldSchemas<D>[K]>;
    }>
  : string;
type InvalidFieldLabelPaths<F, D> = F extends { display: infer Display }
  ? {
      [K in "labelPath" | "detailLabelPath"]: K extends keyof Display
        ? Exclude<Display[K], DeclarationLabelPaths<D> | null | undefined>
        : never;
    }["labelPath" | "detailLabelPath"]
  : never;
type InvalidLabelPaths<D> = D extends ReadableDeclaration
  ? InvalidFieldLabelPaths<D["model"]["fields"][number], D>
  : never;

type MutableDeclaration = {
  model: {
    fields: readonly {
      key: string;
      validation?: {
        create?: z.ZodType | null;
        update?: z.ZodType | null;
      };
    }[];
  };
};
type ModeFieldSchemas<
  D extends MutableDeclaration,
  M extends "create" | "update",
> = {
  [
    F in D["model"]["fields"][number] as F extends {
      validation: { [K in M]: z.ZodType };
    }
      ? F["key"]
      : never
  ]: F extends { validation: { [K in M]: infer S extends z.ZodType } }
    ? S
    : never;
};

const modeFieldSchemas = <
  const D extends MutableDeclaration,
  M extends "create" | "update",
>(
  definition: D,
  mode: M,
): ModeFieldSchemas<D, M> => {
  const entries = definition.model.fields.flatMap((field) => {
    const schema = field.validation?.[mode];
    return schema ? [[field.key, schema]] : [];
  });
  // SAFETY: only fields with a concrete schema enter the map, under their declared key.
  return Object.fromEntries(entries) as ModeFieldSchemas<D, M>;
};

/**
 * The create/update/read field-schema maps a canonical module composes from.
 * Keyed by field identity rather than by field index, so inserting a field
 * mid-declaration cannot shift another field's schema, and the map hands
 * back the declaration's own Zod instances (the field-map-drift test relies
 * on that identity).
 */
export type FieldSchemas<D extends MutableDeclaration & ReadableDeclaration> = {
  create: ModeFieldSchemas<D, "create">;
  update: ModeFieldSchemas<D, "update">;
  read: ReadFieldSchemas<D> &
    (D extends { capabilities: { dataQuality: object } }
      ? { dataQuality: typeof dataQuality }
      : {});
};

export function fieldSchemasOf<
  const D extends MutableDeclaration & ReadableDeclaration,
>(definition: D): FieldSchemas<D> {
  return {
    create: modeFieldSchemas(definition, "create"),
    update: modeFieldSchemas(definition, "update"),
    read: defaultReadSchemas(definition).output.shape,
  };
}

type PublicReadFieldSchemas<D extends ReadableDeclaration> = {
  [
    F in D["model"]["fields"][number] as F extends {
      validation: { publicRead: z.ZodType };
    }
      ? F extends { readKey: infer K extends string }
        ? K
        : F extends { readKey: infer K extends string }
          ? K
          : F["key"]
      : never
  ]: F extends { validation: { publicRead: infer S extends z.ZodType } }
    ? S
    : never;
};

type FieldEnvelopeFieldEntrySpec = Readonly<{
  mode: "create" | "update";
  key: string;
}> | null;

type BuiltFieldEnvelopeFields<
  D extends MutableDeclaration & ReadableDeclaration,
  Spec extends Readonly<Record<string, FieldEnvelopeFieldEntrySpec>>,
> = {
  readonly [ReadKey in keyof Spec]: Spec[ReadKey] extends Readonly<{
    mode: infer Mode extends "create" | "update";
    key: infer Key extends string;
  }>
    ? FieldSchemas<D>[Mode][Key & keyof FieldSchemas<D>[Mode]]
    : null;
};

/** Build an entity's field-envelope schema map from its declaration and data-only field roster. */
export function buildFieldEnvelopeFields<
  const D extends MutableDeclaration & ReadableDeclaration,
  const Spec extends Readonly<Record<string, FieldEnvelopeFieldEntrySpec>>,
>(definition: D, spec: Spec): BuiltFieldEnvelopeFields<D, Spec> {
  const entries = Object.entries(spec);
  const stored = entries.some(([, entry]) => entry !== null)
    ? fieldSchemasOf(definition)
    : null;
  const out: Record<string, z.ZodType | null> = {};
  for (const [readKey, entry] of entries) {
    // SAFETY: `stored[entry.mode]` is a string-keyed map of Zod field schemas produced by `fieldSchemasOf`.
    const modeMap =
      entry === null
        ? null
        : (stored?.[entry.mode] as Record<string, z.ZodType> | undefined);
    out[readKey] = entry === null ? null : (modeMap?.[entry.key] ?? null);
  }
  // SAFETY: every entry matches `BuiltFieldEnvelopeFields<D, Spec>`.
  return out as BuiltFieldEnvelopeFields<D, Spec>;
}

/** Explicit outward projections leave repository calculation inputs intact. */
export function publicReadFieldSchemas<const D extends ReadableDeclaration>(
  definition: D,
): PublicReadFieldSchemas<D> {
  const entries = definition.model.fields.flatMap((field) =>
    field.validation?.publicRead
      ? [[field.readKey ?? field.key, field.validation.publicRead]]
      : [],
  );
  // SAFETY: only declared publicRead schemas enter the map, under their exact declared read key.
  return Object.fromEntries(entries) as PublicReadFieldSchemas<D>;
}

/** Compose domain projections from the same declared fields without importing generated code. */
export function readFieldSchemas<const D extends ReadableDeclaration>(
  definition: D,
): ReadFieldSchemas<D> {
  const entries = definition.model.fields.flatMap((field) => {
    if (field.output === false) return [];
    if (!field.validation?.read)
      throw new Error(`Missing declared read schema for ${field.key}`);
    return [[field.readKey ?? field.key, field.validation.read]];
  });
  // SAFETY: only output fields enter the map; every field retains its declared read schema.
  return Object.fromEntries(entries) as ReadFieldSchemas<D>;
}
