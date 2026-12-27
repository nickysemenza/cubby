import { z } from "zod";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";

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
  json?: { array?: string[]; key: string } | { elements: true };
  /** Fixed target rows selected during deferred fanout, never inside the source save. */
  targetWhere?: Record<string, string | null>;
  /**
   * The compute adapter's `peers` lists which `targetWhere` rows a write
   * reaches, where no column path can; all of them when it cannot tell.
   */
  peers?: true;
  /**
   * What an INSERT to a whole-table (`targetWhere`, no `path`/`paths`) input
   * can affect: `"none"` until another row references it, `{ whenSet: [...] }`
   * only when at least one of those columns is non-empty on the inserted row,
   * or `"all"` for every matching target record.
   */
  onInsert?: "none" | "all" | { whenSet: string[] };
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
 * Swift `WayfindingDomain.title`/`.icon` are generated from this table
 * (`Generated/SharedConstants.swift`). The group glyph is used where a domain
 * itself is the subject (a Browse header, a Mac sidebar row), not one entity
 * within it.
 */
export const WAYFINDING_DOMAIN_PRESENTATION = {
  cook: { label: "Cook", icon: "cook" },
  pantry: { label: "Inventory", icon: "pantry" },
  plan: { label: "Plan", icon: "plan" },
  garden: { label: "Garden", icon: "garden" },
  house: { label: "House", icon: "house" },
  purchases: { label: "Purchases", icon: "purchases" },
  finance: { label: "Finance", icon: "finance" },
} as const satisfies Record<
  WayfindingDomain,
  { label: string; icon: CrossPlatformIconName }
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

/** One compiled editor section; the untitled `main` section has `title: null`. */
export type CompiledEditSection = {
  id: string;
  title: string | null;
  fields: readonly string[];
};

/** Option value → glyph pair, resolved from the declared enum options. */
export type CompiledRecordGlyph = {
  field: string;
  glyphs: Readonly<Record<string, CrossPlatformIconName>>;
};

export const detailLensSchema = z.enum(["summary", "record"]);
export type DetailLens = z.infer<typeof detailLensSchema>;

export const detailSummaryLayoutSchema = z.enum([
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
  needs: "Exceptions and reviews",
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
  set: "Direct",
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

export const entityStorageDefaultKindsList = entityStorageDefaultKinds;
export const displayFormatsList = displayFormats;
export const builtInListViewsList = BUILT_IN_LIST_VIEWS;
export const columnWidthsList = columnWidths;
export const columnPrioritiesList = COLUMN_PRIORITIES;
export const entityPhasesList = ENTITY_PHASES;
export const maxDetailLines = MAX_DETAIL_LINES;
export const pivotSharesList = pivotShares;
export const exceptionPoliciesList = exceptionPolicies;
export const timelineModesList = timelineModes;
export { orNull, flag };

export const createSchemaPrimitives = () => {
  const declaredZodSchema = z.instanceof(z.ZodType, {
    error: "must be a Zod schema",
  });

  const nonEmptyString = (message = "must be a non-empty string") =>
    z.string({ error: message }).min(1, { error: message });
  const bool = () => z.boolean({ error: "must be a boolean" });
  const optText = () => nonEmptyString().nullable().optional();
  const list = <T extends z.ZodType>(item: T) =>
    z.array(item).optional().default([]);

  const sourceRefMetadataSchema = z.strictObject({
    module: nonEmptyString(),
    export: nonEmptyString(),
  });

  const derivedKey = nonEmptyString().regex(
    /^[A-Za-z_][A-Za-z0-9_]*$/,
    "must be an identifier",
  );

  return {
    declaredZodSchema,
    nonEmptyString,
    bool,
    optText,
    list,
    sourceRefMetadataSchema,
    derivedKey,
  };
};

export type SchemaPrimitives = ReturnType<typeof createSchemaPrimitives>;
