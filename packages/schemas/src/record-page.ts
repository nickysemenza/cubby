import type {
  CompiledRelationSectionPlan,
  CreateSeedValue,
} from "./entity-definitions/relation-plan";
import type { reportSlot } from "./entity-report-slots";
import { fieldEnvelopeFor, fieldValueOf } from "./field-envelope";

type SectionWhenScalar = string | number | boolean | null;

/**
 * Declarative stored-record applicability predicate evaluated on the server
 * against the detail record (transparently unwrapping `fields[key]` envelopes).
 * Client-visit predicates such as `opening !== "live"` stay on the client.
 */
export type SectionWhen =
  | {
      readonly path: string;
      readonly op: "eq" | "neq";
      readonly value: SectionWhenScalar;
    }
  | {
      readonly path: string;
      readonly op: "in" | "notIn";
      readonly values: readonly SectionWhenScalar[];
    }
  | {
      readonly path: string;
      readonly op: "gt" | "gte" | "lt" | "lte";
      readonly value: number;
    }
  | {
      readonly path: string;
      readonly op: "truthy" | "falsy" | "nonEmpty" | "empty";
    }
  | { readonly all: readonly SectionWhen[] }
  | { readonly any: readonly SectionWhen[] }
  | { readonly not: SectionWhen };

/** Declarative scoped create action for a report section. */
export interface SectionCreateSpec {
  readonly entity: string;
  readonly intent?: string;
  readonly label?: string;
  readonly seed: Readonly<Record<string, CreateSeedValue>>;
}

/**
 * The resolved record page: what the generator emits for every entity after
 * giving each output one owner. Web, the Swift manifest, data-quality
 * placement, link targets and the server's reads all use this shape; none of
 * them works out ownership again. Authoring guide:
 * `entity-definitions/definition/SECTIONS.md`.
 */

/** Where a section can be drawn: the full record page, the side pane, the native apps. */
export const PAGE_SURFACES = ["page", "inspector", "native"] as const;
export type PageSurface = (typeof PAGE_SURFACES)[number];

/**
 * How much a section matters, which decides its column and fold.
 * `answer` leads the main column, `content` follows, `evidence` comes last and
 * starts folded, `reference` is the side column.
 */
export const SECTION_WEIGHTS = [
  "answer",
  "content",
  "evidence",
  "reference",
] as const;
export type SectionWeight = (typeof SECTION_WEIGHTS)[number];

/**
 * One thing a page can draw or read.
 *
 * - `field:<key>`: a field of the record.
 * - `relation:<key>`: a direct relation, as a table or as its count.
 * - `records:<view>`: the count of a curated indirect connection view.
 * - `chart:<view>`: monthly spend over a connection view.
 * - `report:<entity>.<slot>`: a server report.
 * - `view:<id>`: data only one custom section reads.
 */
export type FigureOutputKey =
  | `field:${string}`
  | `relation:${string}`
  | `records:${string}`
  | `chart:${string}`
  | `report:${string}`;

export type OutputKey =
  | FigureOutputKey
  | `view:${string}`
  | "timeline"
  | "photos"
  | "documents"
  | "activity";

/** The generic sections: each draws what no declared section owns. */
export const GENERIC_SECTION_IDS = [
  "details",
  "connected",
  "photos",
  "documents",
  "activity",
] as const;
export type GenericSectionId = (typeof GENERIC_SECTION_IDS)[number];

/** What "How Cubby knows this" holds; a link to either opens it. */
export const PAGE_MACHINERY_IDS = ["provenance", "operator"] as const;

/** Fragments written before the generic sections took their own ids. */
export const RETAINED_SECTION_ALIASES = {
  images: "photos",
  relations: "connected",
} as const satisfies Readonly<Record<string, GenericSectionId>>;

/** The page header's id in `quality` and in ownership errors. */
export const PAGE_HEADER = "header";

/** DOM ids the page draws for itself, beside one `tab-<view>` per tab. */
export const PAGE_DOM_IDS = {
  tabPanel: "tabpanel",
  sideDetails: "side-details",
} as const;
export const TAB_DOM_ID_PREFIX = "tab-";

/** Section ids taken by page navigation, generic remainders, machinery, retained aliases or DOM ids. */
const RESERVED_SECTION_IDS: ReadonlySet<string> = new Set([
  PAGE_HEADER,
  "overview",
  "all",
  "similar",
  ...GENERIC_SECTION_IDS,
  ...PAGE_MACHINERY_IDS,
  ...Object.keys(RETAINED_SECTION_ALIASES),
  ...Object.values(PAGE_DOM_IDS),
]);

/** A section's id is also its DOM id, so it may not be one the page uses itself. */
export const isReservedSectionId = (id: string): boolean =>
  RESERVED_SECTION_IDS.has(id) || id.startsWith(TAB_DOM_ID_PREFIX);

/**
 * Reports only their own section loads: a page at a time, or, for a cookbook's
 * import progress, once a member asks, because it reads the whole stored book.
 * The page never reads them itself, so it cannot put one in a figure or
 * another section's `reads`.
 */
const PAGED_REPORTS: ReadonlySet<string> = new Set([
  "run.changes",
  "run.ai-usage",
  "cookbook.import-progress",
] satisfies (typeof reportSlot.options)[number][]);
export const isPagedReport = (slot: string): boolean => PAGED_REPORTS.has(slot);

/**
 * Whether the record graph counts a relation exactly. The generator refuses a
 * figure over any other relation, and the page reads the same set in one batch.
 */
export const isCountedRelation = ({
  graph,
  filtered,
  provenance,
}: {
  /** The entity is in the record graph. */
  graph: boolean;
  /** Its list uses another filter, so the graph would count other records. */
  filtered: boolean;
  /** How each of the relation's sources is found. */
  provenance: readonly string[];
}): boolean =>
  graph &&
  !filtered &&
  provenance.every((kind) => kind === "local-path" || kind === "query");

/**
 * Whether the page itself can load an output. Only the component that draws
 * them knows the rest: its own `view:`, a paged report, an uncounted relation.
 */
export const isPageRead = (
  output: OutputKey,
  counted: (relation: string) => boolean,
): boolean => {
  if (output.startsWith("view:")) return false;
  if (output.startsWith("report:"))
    return !isPagedReport(output.slice("report:".length));
  if (output.startsWith("relation:"))
    return counted(output.slice("relation:".length));
  return true;
};

/** Overview limits, baked into each resolved section so no client restates them. */
export const PAGE_LIMITS = {
  figures: 3,
  rows: 6,
  photos: 12,
  photoStrip: 4,
  lines: 10,
  /** Overview included; later tabs go in More. */
  tabs: 5,
} as const;

export interface ResolvedFigure {
  title: string;
  output: FigureOutputKey;
  /** Says what the number counts when that is wider than the page's own table. */
  qualifier: string | null;
  /** The section holding the detail behind this figure. */
  jump: string | null;
}

export interface ResolvedRelation {
  relation: string;
  contextFields: readonly string[];
  createLabel?: string;
  filter: { descriptor: string };
  columns: readonly string[] | null;
  prefill: { field: string; intent?: string } | null;
  createSeed?: Readonly<Record<string, CreateSeedValue>>;
  sort: { field: string; direction: "asc" | "desc" } | null;
  limit: number | null;
  groupBy: string | null;
  empty: string | null;
  /** The generator added this table because nobody declared the relation. */
  derived: boolean;
  plan: CompiledRelationSectionPlan;
}

export type SectionBody =
  | { kind: "figures"; figures: readonly ResolvedFigure[] }
  | { kind: "facts"; fields: readonly string[] }
  | ({ kind: "relation" } & ResolvedRelation)
  | {
      kind: "report";
      report: string;
      explains: string | null;
      raiseWarnings?: boolean;
      statedChecks?: readonly string[];
      create?: SectionCreateSpec;
    }
  | { kind: "chart"; view: string }
  | { kind: "timeline"; mode: "events" | "lifecycles" }
  | {
      kind: "custom";
      /**
       * One long-lived owner of a workflow: always placed, never unmounted.
       * Never in the side column, whose full view is drawn elsewhere.
       */
      workflow: boolean;
      explains: string | null;
    }
  /** The remainder. Its fields and relations are in `remainder[surface]`. */
  | { kind: "details" }
  | { kind: "connected" }
  | { kind: "photos" }
  | { kind: "documents" }
  | { kind: "activity" };

export interface ResolvedSection {
  /** The link target, the web DOM id and the custom component's key. */
  id: string;
  title: string;
  body: SectionBody;
  /** Outputs this section owns. */
  draws: readonly OutputKey[];
  /** Other outputs its body needs. Sharing a read is always allowed. */
  reads: readonly OutputKey[];
  surfaces: readonly PageSurface[];
  weight: SectionWeight;
  folded: boolean;
  /** Declarative stored-record applicability rule evaluated on the server. */
  when?: SectionWhen;
  /**
   * Its body says how far its read has got, so it stays mounted while folded
   * or hidden. Any other closed section mounts, and reads, when opened.
   */
  selfReporting: boolean;
  /**
   * Its reports grow with the record's history, so they are read only once it
   * is opened. Until then it always shows, with `summary`'s fields in place of
   * a digest. Null: they load with the page.
   */
  loadOnOpen: { summary: readonly string[] } | null;
  /** Always its own tab, never on the overview. */
  tab: boolean;
  /** Rows, tiles or lines on the overview; null is unlimited. */
  limit: number | null;
  empty: {
    /** Declared `whenEmpty`: the section stays in place while this action is allowed. */
    keep: string | null;
    /** Other actions that still apply with nothing recorded; they put the section in More. */
    offer: readonly string[];
  };
}

export interface PageRemainder {
  /** Detail fields without an owner, in model order. */
  fields: readonly string[];
  /** Direct relations without an owner. Sibling relations to one record type stay separate. */
  relations: readonly string[];
  /** Indirect connection views (`records:<view>`) without an owner on this surface. */
  indirect?: readonly OutputKey[];
}

export interface ResolvedRecordPage {
  /** Title, state, breadcrumb and lines: an owner like any section. */
  header: { draws: readonly OutputKey[] };
  /** Record verbs, in order. */
  actions: readonly string[];
  /** Declared sections, derived relation tables, then the generic remainder. */
  sections: readonly ResolvedSection[];
  remainder: Readonly<Record<PageSurface, PageRemainder>>;
  /** Data-quality check to the section (or header) that shows its evidence. */
  quality: Readonly<
    Record<string, Readonly<Record<PageSurface, string | null>>>
  >;
}

export const sectionsOn = (
  page: Pick<ResolvedRecordPage, "sections">,
  surface: PageSurface,
): readonly ResolvedSection[] =>
  page.sections.filter((section) => section.surfaces.includes(surface));

/** Every output a section shows on `surface`: what decides whether it is empty. */
export const sectionShows = (
  page: Pick<ResolvedRecordPage, "remainder">,
  section: ResolvedSection,
  surface: PageSurface,
): readonly OutputKey[] => {
  switch (section.body.kind) {
    case "figures":
      return section.body.figures.map((figure) => figure.output);
    case "details":
      return page.remainder[surface].fields.map(
        (key) => `field:${key}` as const,
      );
    case "connected":
      return [
        ...page.remainder[surface].relations.map(
          (key) => `relation:${key}` as const,
        ),
        // Links reached through another record, resolved per surface.
        ...(page.remainder[surface].indirect ?? section.draws),
      ];
    default:
      return section.draws;
  }
};

/** The connection views whose monthly spend a page charts, in page order. */
export const pageChartViews = (
  page: Pick<ResolvedRecordPage, "sections">,
): readonly string[] => [
  ...new Set(
    page.sections.flatMap((section) => {
      if (section.body.kind === "chart") return [section.body.view];
      if (section.body.kind !== "figures") return [];
      return section.body.figures.flatMap(({ output }) =>
        output.startsWith("chart:") ? [output.slice("chart:".length)] : [],
      );
    }),
  ),
];

const WHEN_PATH_SEGMENT = /([A-Za-z_]\w*)|\[(\d+)\]/gu;

function readSectionWhenPath(record: unknown, path: string): unknown {
  let current: unknown = record;
  for (const match of path.matchAll(WHEN_PATH_SEGMENT)) {
    if (current === null || current === undefined) return undefined;
    if (match[2] !== undefined) {
      current = Array.isArray(current) ? current[Number(match[2])] : undefined;
      continue;
    }
    const key = match[1]!;
    const envelope = fieldEnvelopeFor(current, key);
    if (envelope) {
      current = fieldValueOf(envelope);
    } else if (
      typeof current === "object" &&
      !Array.isArray(current) &&
      Object.hasOwn(current, key)
    ) {
      current = (current as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return current;
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNonEmptyValue = (value: unknown): boolean =>
  (Array.isArray(value) || typeof value === "string") && value.length > 0;

const isEmptyValue = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  ((Array.isArray(value) || typeof value === "string") && value.length === 0);

type SectionWhenLeaf = Exclude<
  SectionWhen,
  | { readonly all: readonly SectionWhen[] }
  | { readonly any: readonly SectionWhen[] }
  | { readonly not: SectionWhen }
>;

function evaluateSectionWhenLeaf(when: SectionWhenLeaf, raw: unknown): boolean {
  const normalized = raw === undefined ? null : raw;
  switch (when.op) {
    case "eq":
      return normalized === when.value;
    case "neq":
      return normalized !== when.value;
    case "in":
      return when.values.includes(normalized as SectionWhenScalar);
    case "notIn":
      return !when.values.includes(normalized as SectionWhenScalar);
    case "gt":
      return isFiniteNumber(raw) && raw > when.value;
    case "gte":
      return isFiniteNumber(raw) && raw >= when.value;
    case "lt":
      return isFiniteNumber(raw) && raw < when.value;
    case "lte":
      return isFiniteNumber(raw) && raw <= when.value;
    case "truthy":
      return Boolean(raw);
    case "falsy":
      return !raw;
    case "nonEmpty":
      return isNonEmptyValue(raw);
    case "empty":
      return isEmptyValue(raw);
  }
}

/**
 * Evaluates a section's declarative `when` predicate against a loaded detail
 * record. Omitted (`null`/`undefined`) predicates always apply.
 */
export function evaluateSectionWhen(
  when: SectionWhen | null | undefined,
  detail: unknown,
): boolean {
  if (when === null || when === undefined) return true;
  if ("all" in when)
    return when.all.every((child) => evaluateSectionWhen(child, detail));
  if ("any" in when)
    return when.any.some((child) => evaluateSectionWhen(child, detail));
  if ("not" in when) return !evaluateSectionWhen(when.not, detail);
  return evaluateSectionWhenLeaf(when, readSectionWhenPath(detail, when.path));
}
