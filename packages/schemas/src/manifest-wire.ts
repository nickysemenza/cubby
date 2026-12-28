/** The native manifest wire contract drives JSON validation and generated Swift Codable.
 * `?` allows omission; `~` carries null. Neither supplies a decode default. The bundled JSON
 * also leaves out a struct's required member at its `wireDefault`. Initializer defaults are
 * separate. Keep catalog data bundled as JSON to avoid the Release/WMO COWArrayOpt stall.
 */
export const structuredTextFormats = [
  "uri",
  "date",
  "uuid",
  "email",
  "opaque",
] as const;

/**
 * Display facts native reads under their declared key. A declared
 * `display` key listed here reaches the Swift descriptor and catalog JSON with
 * no other edit; web reads every declared key without being listed.
 */
export const fieldDisplayWire = {
  detailOrder: "integer~",
  listOrder: "integer~",
  referencePreviewLimit: "integer~",
  listHidden: "boolean",
  width: "string~",
  priority: "string~",
  format: "string~",
  readPath: "string~",
  labelPath: "string~",
  emptyLabel: "string~",
  detailLabelPath: "string~",
  itemsPath: "string~",
  inlineEdit: "boolean~",
} as const;

/**
 * The value a struct's required member decodes to when the bundled JSON leaves it out: `false`
 * for a `boolean`, empty for a list or map. The manifest renderer omits a member holding exactly
 * this value and the generated Swift decoder restores it. Optional members have none: absent
 * already decodes as nil.
 */
export const wireDefault = (
  type: string,
): false | readonly [] | Readonly<Record<string, never>> | undefined => {
  if (type.endsWith("?") || type.endsWith("~")) return undefined;
  if (type === "boolean") return false;
  if (type.startsWith("[string:")) return {};
  if (type.startsWith("[")) return [];
  return undefined;
};

const codable = ["Codable", "Sendable"] as const;
const hashable = [...codable, "Hashable"] as const;
const identifiable = [...hashable, "Identifiable"] as const;
type RecordOptions = {
  conformances?: readonly string[];
  defaults?: Readonly<Record<string, string>>;
  wireOnly?: Readonly<Record<string, string>>;
};
const record = <const F extends Readonly<Record<string, string>>>(
  fields: F,
  options: RecordOptions = {},
) => ({
  kind: "struct" as const,
  fields,
  conformances: options.conformances ?? hashable,
  defaults: options.defaults,
  wireOnly: options.wireOnly,
});
const raw = <const C extends Readonly<Record<string, string>>>(
  cases: C,
  conformances: readonly string[] = hashable,
) => ({ kind: "raw" as const, cases, conformances });
const tagged = <
  const C extends Readonly<Record<string, Readonly<Record<string, string>>>>,
>(
  cases: C,
  conformances: readonly string[] = hashable,
  indirect = false,
) => ({ kind: "enum" as const, cases, conformances, indirect });

export const manifestWire = {
  CollectionActionScope: raw({ section: "section", row: "row" }, codable),
  LabeledOption: record(
    {
      value: "string",
      label: "string",
      color: "string?",
      role: "string?",
      glyph: "CubbyIcon?",
      quiet: "boolean?",
      closed: "boolean?",
      phase: "EntityPhase?",
      stage: "KernelStage?",
      explanation: "OptionExplanation?",
    },
    {
      defaults: {
        color: "nil",
        role: "nil",
        glyph: "nil",
        quiet: "nil",
        closed: "nil",
        phase: "nil",
        stage: "nil",
        explanation: "nil",
      },
    },
  ),
  /** Where a state option leaves its record (`ENTITY_PHASES`). */
  EntityPhase: raw({ needs: "needs", active: "active", finished: "finished" }),
  /** The stage word a state option draws as (`kernelStage`). */
  KernelStage: raw({
    ended: "ended",
    stuck: "stuck",
    working: "working",
    needsYou: "needs_you",
    waiting: "waiting",
    done: "done",
  }),
  /** What choosing a kind option does, shown where a record explains its kind. */
  OptionExplanation: record({
    targets: "string",
    exclusions: "string",
    effects: "string",
    dependencies: "string",
    cost: "string",
    recovery: "string",
  }),
  FieldReference: record({
    entity: "EntityKey",
    multiple: "boolean",
    scope: "[FieldReferenceScope]",
    filters: "[FieldReferenceFilter]",
  }),
  FieldReferenceScope: record({ sourceField: "string", targetField: "string" }),
  FieldReferenceFilter: record({ field: "string", values: "[string]" }),
  FieldExplanationDependency: record({ path: "string", label: "string" }),
  FieldExplanation: record(
    {
      ruleId: "string",
      version: "integer",
      description: "string",
      readPath: "string~",
      resolver: "string",
      projections: "[string:string]",
      scopeFilters: "[string:string]~",
      sourceDependencies: "[FieldExplanationDependency]",
    },
    { conformances: codable },
  ),
  FieldSuggestionDescriptor: record(
    {
      allowNone: "boolean~",
      apply: "string~",
      fillOnly: "boolean~",
      undecided: "string?",
      basis: "[string]",
      backedBy: "Json?",
      mode: "string~",
      rules: "[string]?",
      financeReview: "FieldFinanceReview?",
    },
    { conformances: codable },
  ),
  FieldFinanceReview: record({ context: "string" }, { conformances: codable }),
  FieldResolutionDescriptor: record(
    {
      reset: "[string:Json]",
      none: "[string:Json]~",
      redundancy: "string",
      confirm: "[string:Json]~",
      labels: "FieldResolutionLabels~",
    },
    { conformances: codable },
  ),
  FieldResolutionLabels: record({
    none: "string~",
    unresolved: "string~",
    defaultLabel: "string~",
  }),
  FieldCollectionPrimary: record({ key: "string", scope: "[string]" }),
  FieldCollection: record({
    key: "[string]",
    primary: "FieldCollectionPrimary~",
  }),
  FieldApplicability: record({
    readPath: "string",
    byValue: "[string:boolean]",
    otherwise: "boolean",
    reason: "string",
  }),
  FieldDescriptor: record(
    {
      key: "string",
      columnId: "string~",
      readKey: "string~",
      valueOptions: "[LabeledOption]~",
      label: "string",
      columnLabel: "string~",
      icon: "CubbyIcon",
      kind: "EntityFieldKind",
      dateRangeSemantics: "string~",
      nullable: "boolean",
      reference: "FieldReference~",
      explanation: "FieldExplanation~",
      applicability: "[FieldApplicability]?",
      resolution: "FieldResolutionDescriptor~",
      controlKind: "EntityControlKind~",
      controlRenderer: "ControlRendererID~",
      controlWidth: "string~",
      controlOptions: "[LabeledOption]~",
      suggestion: "FieldSuggestionDescriptor~",
      placeholder: "string~",
      initial: "string~",
      initialValue: "Json~",
      controlRequired: "boolean~",
      valueSchema: "ValueSchema~",
      collection: "FieldCollection~",
      inCreate: "boolean",
      requiredOnCreate: "boolean",
      inUpdate: "boolean",
      showInList: "boolean",
      showInDetail: "boolean",
      ...fieldDisplayWire,
      listRenderer: "ListRendererID~",
      detailRenderer: "DetailRendererID~",
      mobileSlot: "string~",
      mobilePriority: "integer~",
      mobileInteractive: "boolean",
    },
    { conformances: codable },
  ),
  FilterWire: tagged({
    param: { name: "string" },
    range: { from: "string", to: "string", presence: "string~" },
  }),
  FilterDescriptor: record(
    {
      columnId: "string",
      urlKey: "string",
      kind: "EntityFilterKind",
      icon: "CubbyIcon",
      placeholder: "string",
      label: "string~",
      options: "[LabeledOption]~",
      sentinels: "[LabeledOption]~",
      presenceParam: "string~",
      matchParam: "string~",
      excludeParam: "string~",
      subtreeParam: "string~",
      currentMember: "boolean",
      singleValue: "boolean~",
      wire: "FilterWire",
      targetEntity: "EntityKey~",
    },
    { conformances: codable },
  ),
  SectionGroup: raw({
    card: "card",
    standalone: "standalone",
  }),
  SectionSort: record({ field: "string", direction: "SectionSort.Direction" }),
  "SectionSort.Direction": raw({ asc: "asc", desc: "desc" }),
  RelationSectionSpec: record({
    contextFields: "[string]",
    relation: "string",
    plan: "RelationSectionPlan",
    filterDescriptor: "string",
    prefill: "RelationSectionPrefill~",
    columns: "[string]~",
    sort: "SectionSort~",
    groupBy: "string~",
    limit: "integer~",
    empty: "string~",
  }),
  RelationSectionPlan: record({
    target: "EntityKey",
    descriptorId: "string",
    filterKey: "string",
    urlKey: "string",
    subtree: "string~",
    seed: "RelationSectionSeed~",
    seedMultiple: "boolean",
    columns: "[string]~",
    sort: "SectionSort",
    limit: "integer~",
    pageSize: "integer",
    groupBy: "string~",
    backReferenceColumn: "string~",
    derived: "boolean",
  }),
  RelationSectionSeed: record({
    intent: "string",
    field: "string",
    fields: "[string]",
  }),
  RelationSectionPrefill: record({ field: "string" }),
  TimelineSectionMode: raw({ events: "events", lifecycles: "lifecycles" }),
  DetailSection: record(
    {
      id: "string",
      title: "string~",
      group: "SectionGroup",
      explanationField: "string~",
      leadsRunConsole: "boolean",
      kind: "DetailSection.Kind",
    },
    { conformances: identifiable },
  ),
  "DetailSection.Kind": tagged({
    fields: { _0: "[string]" },
    relation: { _0: "RelationSectionSpec" },
    timeline: { mode: "TimelineSectionMode" },
    slot: {},
  }),
  SectionWeight: raw({
    answer: "answer",
    content: "content",
    evidence: "evidence",
    reference: "reference",
  }),
  /** `ResolvedFigure`: a digest or an owned figure, by `jump`. */
  RecordPageFigure: record({
    title: "string",
    qualifier: "string~",
    jump: "string~",
    kind: "DetailSummarySlot.Kind",
  }),
  /** `ResolvedSection` on the native surface. */
  RecordPageSection: record(
    {
      id: "string",
      title: "string",
      weight: "SectionWeight",
      folded: "boolean",
      tab: "boolean",
      limit: "integer~",
      draws: "[string]",
      reads: "[string]",
      emptyKeep: "string~",
      emptyOffer: "[string]",
      body: "RecordPageSection.Body",
    },
    { conformances: identifiable },
  ),
  "RecordPageSection.Body": tagged({
    figures: { _0: "[RecordPageFigure]" },
    facts: { fields: "[string]" },
    relation: { _0: "RelationSectionSpec" },
    report: { slot: "string", explains: "string~" },
    chart: { viewKey: "string" },
    timeline: { mode: "TimelineSectionMode" },
    custom: { id: "string", workflow: "boolean", explains: "string~" },
    details: { fields: "[string]" },
    connected: { relations: "[string]" },
    photos: {},
    documents: {},
    activity: {},
  }),
  /** Where a quality check is answered: its section, and its field when it has one. */
  RecordPageQuality: record({ section: "string", field: "string~" }),
  /** The resolved record page (`packages/schemas/src/record-page.ts`), native sections only. */
  RecordPageSpec: record({
    headerDraws: "[string]",
    sections: "[RecordPageSection]",
    quality: "[string:RecordPageQuality]",
  }),
  DetailVariant: raw({ standard: "standard", journal: "journal" }),
  DetailLens: raw({ summary: "summary", record: "record" }),
  DetailSummaryLayout: raw({
    editorial: "editorial",
    passport: "passport",
    receipt: "receipt",
    atlas: "atlas",
    fieldNote: "fieldNote",
    shelf: "shelf",
    dossierBrief: "dossierBrief",
    recipe: "recipe",
    project: "project",
    meal: "meal",
  }),
  BoardCap: record({
    field: "string",
    value: "string",
    limit: "integer",
    orderBy: "string?",
    direction: "string?",
  }),
  BoardSort: record({ orderBy: "string", direction: "string" }),
  BoardReorder: record({ operation: "string" }),
  BoardListSpec: record({
    id: "string",
    label: "string",
    groupBy: "string",
    groupings: "[string]",
    cardFields: "[string]",
    filters: "[string:Json]",
    pageSize: "integer",
    caps: "[BoardCap]",
    sort: "[BoardSort]",
    reorder: "BoardReorder~",
  }),
  ListView: tagged(
    {
      table: {},
      shelf: {},
      timeline: {},
      board: { _0: "BoardListSpec" },
      slot: { id: "string", label: "string", searchKeys: "[string]" },
    },
    identifiable,
  ),
  TimelineLifecycle: record({
    start: "[string]",
    milestones: "[string]",
    end: "string~",
  }),
  EditVisibilityRule: record({
    field: "string",
    present: "boolean",
    fields: "[string]",
  }),
  EditSection: record(
    {
      id: "string",
      title: "string~",
      fields: "[string]",
    },
    { conformances: identifiable },
  ),
  ConnectedViewSpec: record(
    {
      key: "string",
      title: "string",
      target: "EntityKey",
      evidence: "boolean",
    },
    { conformances: identifiable, defaults: {} },
  ),
  HeroWhen: record({
    field: "string",
    label: "string~",
    futureLabel: "string~",
  }),
  DetailSummarySlot: record(
    { id: "string", title: "string", kind: "DetailSummarySlot.Kind" },
    { conformances: identifiable },
  ),
  "DetailSummarySlot.Kind": tagged({
    fields: { fields: "[string]" },
    records: { viewKey: "string" },
    report: { slot: "string" },
    chart: { viewKey: "string" },
  }),
  ActivityRelation: record({ relation: "string", dateField: "string" }),
  /** `presentation.state`: the record's one state badge and its phase inputs. */
  RecordStateSpec: record({
    field: "string",
    reason: "string~",
    wait: "string~",
    stalled: "string~",
    recentDays: "integer~",
  }),
  /** `presentation.progress`: a `ProgressValue` field and its note. */
  RecordProgressSpec: record({ field: "string", note: "string~" }),
  /** One `detail.lines` entry under the record title. */
  DetailLine: record({ label: "string", field: "string" }),
  /** `list.tree`: nesting under the declared parent, and the batch fold. */
  ListTreeSpec: record({
    toggle: "boolean",
    defaultNested: "boolean",
    batchBy: "string~",
  }),
  ListRail: record({ field: "string", sub: "string?", total: "string?" }),
  ListSwipe: record({ leading: "[string]?", trailing: "[string]?" }),
  EntityPresentation: record({
    page: "RecordPageSpec",
    detailVariant: "DetailVariant",
    detailDefaultLens: "DetailLens",
    detailSummaryLayout: "DetailSummaryLayout",
    heroChip: "string~",
    summarySlots: "[DetailSummarySlot]",
    heroBreadcrumb: "string~",
    heroWhen: "HeroWhen~",
    heroImages: "boolean",
    heroActions: "[EntityHeroActionID]",
    detailQuickActions: "[EntityHeroActionID]?",
    detailQuickFields: "[string]?",
    detailHeroMedia: "string?",
    recordState: "RecordStateSpec~",
    recordProgress: "RecordProgressSpec~",
    recordKind: "string~",
    detailLines: "[DetailLine]",
    detailAISummary: "string~",
    detailNeeds: "string~",
    activityRelations: "[ActivityRelation]",
    detailSections: "[DetailSection]",
    connectedViews: "[ConnectedViewSpec]",
    listViews: "[ListView]",
    listTotals: "[ListTotalDescriptor]",
    shelfSubtitle: "[string]",
    titleSubtitle: "boolean",
    listLayoutRevision: "integer?",
    listTree: "ListTreeSpec~",
    listActions: "[EntityListActionID]",
    listQuickActions: "[string]?",
    listRail: "[ListRail]?",
    listRowCommand: "string?",
    listSwipe: "ListSwipe?",
    listSwipeDisabled: "boolean?",
    listMergeOnWeb: "boolean?",
    timelineFields: "[string]",
    lifecycle: "TimelineLifecycle~",
    editSections: "[EditSection]",
    hiddenWhen: "[EditVisibilityRule]",
    initialFilters: "[SavedViewFilter]",
    savedViews: "[SavedView]",
  }),
  SavedViewFilter: record({
    id: "string",
    values: "[string]",
  }),
  SavedViewSort: record({ id: "string", desc: "boolean" }),
  SavedViewFlow: record({ kind: "string", label: "string" }),
  SavedViewPinLink: record({
    entity: "EntityKey",
    view: "string",
    label: "string",
  }),
  SavedViewPin: record({
    surface: "string",
    order: "integer",
    links: "[SavedViewPinLink]?",
  }),
  ListGroupDimension: record(
    { key: "string", level: "integer?", bucket: "string?" },
    { defaults: { level: "nil", bucket: "nil" } },
  ),
  SavedView: record(
    {
      id: "string",
      label: "string",
      description: "string",
      filters: "[SavedViewFilter]",
      sort: "[SavedViewSort]",
      flow: "SavedViewFlow~",
      columnVisibility: "[string:boolean]",
      view: "string~",
      groupBy: "[ListGroupDimension]",
      pin: "SavedViewPin~",
    },
    { conformances: identifiable },
  ),
  AttributeSection: raw({
    core: "core",
    related: "related",
    dates: "dates",
    quality: "quality",
  }),
  SortFieldPresentation: record({
    label: "string",
    icon: "CubbyIcon",
  }),
  GroupChoiceFilter: record({
    columnId: "string",
    noValue: "boolean",
    subtree: "string~",
  }),
  GroupChoice: record(
    {
      id: "string",
      listed: "boolean",
      menuKey: "string?",
      label: "string",
      icon: "CubbyIcon",
      section: "AttributeSection",
      noValueLabel: "string",
      reason: "string~",
      filter: "GroupChoiceFilter~",
      levels: "integer",
      levelReason: "string~",
      buckets: "[string]",
    },
    { conformances: identifiable, defaults: { menuKey: "nil" } },
  ),
  ListTotalFormat: raw({
    currency: "currency",
    currencyRange: "currencyRange",
    integer: "integer",
  }),
  ListTotalDescriptor: record(
    {
      id: "string",
      label: "string",
      keys: "[string]",
      format: "ListTotalFormat",
    },
    { conformances: identifiable, defaults: {} },
  ),
  RelationCardinality: raw({ one: "one", many: "many" }),
  RelationDescriptor: record({
    key: "string",
    label: "string",
    target: "EntityKey",
    icon: "CubbyIcon",
    cardinality: "RelationCardinality",
  }),
  EntityTimelineMode: raw({ default: "default", custom: "custom" }),
  PrimarySearchDescriptor: record({ key: "string", placeholder: "string" }),
  /** Option value → icon for a record without an emoji or image. */
  RecordGlyph: record({ field: "string", symbols: "[string:CubbyIcon]" }),
  RecordFactFormat: raw({
    currency: "currency",
    date: "date",
    timestamp: "timestamp",
  }),
  /** The one self-explaining value a record pill shows after its name. */
  RecordFact: record({ field: "string", format: "RecordFactFormat" }),
  EntityEmptyState: record({
    title: "string",
    description: "string",
    actionLabel: "string?",
  }),
  EntityDescriptor: record(
    {
      key: "EntityKey",
      singular: "string",
      plural: "string",
      basePath: "string",
      shortcodePrefix: "string~",
      titleField: "string",
      sortFields: "[string]",
      sortPresentation: "[string:SortFieldPresentation]",
      grouping: "[GroupChoice]",
      domain: "WayfindingDomain~",
      icon: "CubbyIcon",
      emoji: "string",
      recordEmojiField: "string~",
      recordIconEntityField: "string~",
      recordGlyph: "RecordGlyph~",
      recordQualifierField: "string~",
      recordFact: "RecordFact~",
      searchable: "boolean",
      nativeBrowse: "boolean",
      hasRelatedness: "boolean",
      emptyState: "EntityEmptyState",
      primarySearch: "PrimarySearchDescriptor~",
      timeline: "EntityTimelineMode~",
      fields: "[FieldDescriptor]",
      filters: "[FilterDescriptor]",
      relations: "[RelationDescriptor]",
      presentation: "EntityPresentation",
    },
    { conformances: codable },
  ),
  ValueSchema: record(
    {
      nullable: "boolean",
      node: "ValueSchema.Node",
      createOnly: "boolean?",
      notice: "string?",
      layout: "ValueSchema.Layout?",
    },
    {
      defaults: {
        nullable: "false",
        createOnly: "nil",
        notice: "nil",
        layout: "nil",
      },
    },
  ),
  /** `pair`: an object's first two drawn values read as one equation, `A = B` (a unit mapping). */
  "ValueSchema.Layout": raw({ pair: "pair" }),
  "ValueSchema.Node": tagged(
    {
      text: { format: "StructuredTextFormat~" },
      number: { integer: "boolean" },
      boolean: {},
      enum: { options: "[LabeledOption]" },
      reference: { entity: "EntityKey" },
      amount: { upper: "boolean" },
      constant: { value: "Json" },
      object: { fields: "[ValueSchema.Field]" },
      array: { item: "ValueSchema" },
      map: { keys: "[LabeledOption]", value: "ValueSchema" },
      variant: { discriminator: "string", cases: "[ValueSchema.Case]" },
    },
    hashable,
    true,
  ),
  "ValueSchema.Field": record(
    {
      key: "string",
      label: "string",
      required: "boolean",
      schema: "ValueSchema",
      readPath: "string?",
    },
    { defaults: { readPath: "nil" } },
  ),
  "ValueSchema.Case": record({
    value: "string",
    label: "string",
    fields: "[ValueSchema.Field]",
  }),
} as const;

import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import type { z } from "zod";

export type ManifestWireName = keyof typeof manifestWire;
type DeepReadonly<T> = T extends readonly (infer V)[]
  ? readonly DeepReadonly<V>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

type Definition<N extends ManifestWireName> = (typeof manifestWire)[N];
type Fields<F> = keyof F extends never
  ? Readonly<Record<string, never>>
  : {
      readonly [
        K in keyof F as F[K] extends `${string}?` ? never : K
      ]: F[K] extends string ? WireValue<F[K]> : never;
    } & {
      readonly [
        K in keyof F as F[K] extends `${string}?` ? K : never
      ]?: F[K] extends `${infer T}?` ? WireValue<T> : never;
    };
export type WireValue<T extends string> = T extends `${infer V}~`
  ? WireValue<V> | null
  : T extends `${infer V}?`
    ? WireValue<V> | undefined
    : T extends `[string:${infer V}]`
      ? { readonly [key: string]: WireValue<V> }
      : T extends `[${infer V}]`
        ? readonly WireValue<V>[]
        : T extends "StructuredTextFormat"
          ? (typeof structuredTextFormats)[number]
          : T extends
                | "string"
                | "EntityKey"
                | "EntityFieldKind"
                | "EntityControlKind"
                | "ControlRendererID"
                | "ListRendererID"
                | "DetailRendererID"
                | "EntityFilterKind"
                | "EntityHeroActionID"
                | "EntityListActionID"
                | "WayfindingDomain"
            ? string
            : T extends "CubbyIcon"
              ? CrossPlatformIconName
              : T extends "integer"
                ? number
                : T extends "boolean"
                  ? boolean
                  : T extends "Json"
                    ? DeepReadonly<z.core.util.JSONType>
                    : T extends ManifestWireName
                      ? ManifestWire<T>
                      : never;

export type ManifestWire<N extends ManifestWireName> =
  Definition<N> extends { readonly kind: "struct"; readonly fields: infer F }
    ? Fields<F>
    : Definition<N> extends { readonly kind: "raw"; readonly cases: infer C }
      ? C[keyof C]
      : Definition<N> extends { readonly kind: "enum"; readonly cases: infer C }
        ? {
            [K in keyof C]: { readonly [P in K]: Fields<C[K]> };
          }[keyof C]
        : never;
