import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { assertManifestWire, renderManifestWire } from "./manifest-wire.ts";
import {
  assertAppleIcon,
  assertCrossPlatformIcon,
  entityIconName,
} from "../../icons.ts";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import {
  fieldDisplayWire,
  manifestWire,
  type ManifestWire,
  type ManifestWireName,
  wireDefault,
} from "@cubby/schemas/compiler/manifest-wire";
import type { RecordStage as KernelStage } from "@cubby/schemas/field-provenance";
import { capitalize } from "@cubby/schemas/values/text-case";
import {
  excludedFilterValue,
  FILTER_ALL,
  FILTER_ANY,
  FILTER_NONE,
} from "@cubby/schemas/filter-sentinel-fields";
import {
  entityFieldControlKinds,
  entityFieldKinds,
  FILTER_KINDS,
  LIST_PRESENTATION_CHOICES,
  WAYFINDING_DOMAINS,
} from "@cubby/schemas/entity-definitions/definition-constants";
import { isSlotListView } from "@cubby/schemas/entity-definitions/presentation-types";
import {
  createConnectionCatalog,
  type ConnectionCatalog,
  type RelationshipCatalog,
} from "@cubby/schemas/compiler/connected-view-definitions";
import {
  COLLECTION_ACTION_SCOPES,
  COLLECTION_ACTIONS,
} from "@cubby/schemas/entity-definitions/collection-actions";
import {
  type NativeCoverageEntry,
  type NativeHeroActionPlan,
  type NativeRecordActionPlan,
  nativeCollectionActionPlans,
  nativeCoverage,
  requireNativeCoverage,
  nativeHeroActionPlans,
  nativeRecordActionPlans,
  NATIVE_FLOWS,
} from "@cubby/schemas/compiler/native-coverage";
import {
  DETAIL_BAND_ANCHORS,
  onDetailSurface,
} from "@cubby/schemas/entity-detail-summary";
import {
  sectionsOn,
  type OutputKey,
  type ResolvedRecordPage,
  type ResolvedRelation,
  type ResolvedSection,
} from "@cubby/schemas/record-page";
import { SECTION_ACTION_IDS } from "@cubby/schemas/entity-section-actions";
import { presenceFilter } from "@cubby/schemas/pagination";
import { generatedHeader } from "../../artifacts.ts";
import { recordFact } from "./metadata.ts";
import { parseRangeBounds } from "@cubby/schemas/values/filter";
import { recordPageOf } from "../declaration-types.ts";
import {
  type CompiledEntity,
  dateRangeBounds,
  type EntityArtifacts,
} from "../declarations.ts";
import {
  entityPrefixLookup,
  valueSchemaForField,
} from "./structured-value-schemas.ts";
import type { EntityForPrefix } from "./value-schema.ts";

// Swift keywords that collide with values we mint case names from. The
// generated vocabulary only currently hits "enum" (an EntityFieldKind); a set so
// a future kind named after another keyword is expected with the backticks
// Swift requires.
const SWIFT_RESERVED_WORDS = new Set([
  "associatedtype",
  "class",
  "deinit",
  "enum",
  "extension",
  "fileprivate",
  "func",
  "import",
  "init",
  "inout",
  "internal",
  "let",
  "open",
  "operator",
  "private",
  "protocol",
  "public",
  "rethrows",
  "static",
  "struct",
  "subscript",
  "typealias",
  "var",
  "break",
  "case",
  "continue",
  "default",
  "defer",
  "do",
  "else",
  "fallthrough",
  "for",
  "guard",
  "if",
  "in",
  "repeat",
  "return",
  "switch",
  "where",
  "while",
  "as",
  "Any",
  "catch",
  "false",
  "is",
  "nil",
  "self",
  "Self",
  "super",
  "throw",
  "throws",
  "true",
  "try",
]);

/** Kebab/camel source identifier -> Swift camelCase (`usda-food` -> `usdaFood`). */
const swiftIdentifier = (raw: string): string =>
  raw
    .split(/[-.]/)
    .map((segment, index) =>
      index === 0
        ? segment.charAt(0).toLowerCase() + segment.slice(1)
        : capitalize(segment),
    )
    .join("");

/** A Swift enum case name for a source identifier, backtick-escaped when the
 * camelCased identifier collides with a Swift keyword. */
export const swiftCaseName = (raw: string): string => {
  const identifier = swiftIdentifier(raw);
  return SWIFT_RESERVED_WORDS.has(identifier)
    ? `\`${identifier}\``
    : identifier;
};

/** JS string literal syntax and Swift's overlap for every escape this
 * vocabulary produces, except `\uXXXX` (Swift requires `\u{XXXX}`). */
const swiftString = (value: string): string => {
  const json = JSON.stringify(value);
  if (json.includes("\\u")) {
    throw new Error(
      `swiftString: ${json} contains a \\u escape Swift cannot parse as written.`,
    );
  }
  return json;
};

/** Canonical `EntityAction` ordering; also the Swift enum's declaration order. */
const ACTION_ORDER = [
  "get",
  "list",
  "timeline",
  "search",
  "create",
  "update",
  "bulkUpdate",
  "delete",
  "merge",
] as const;

const swiftPresentationChoices = LIST_PRESENTATION_CHOICES.map((choice) => ({
  ...choice,
  swiftCase:
    choice.id === "table"
      ? "list"
      : choice.id === "shelf"
        ? "cards"
        : choice.id,
}));

/** One generated `String` vocabulary enum: cases in declaration order, each
 * `case camelCased = "raw"`, with an optional `label` switch. */
type VocabularyEnum = Readonly<{
  name: string;
  doc?: string;
  cases: readonly Readonly<{ name: string; raw: string; label?: string }>[];
}>;

const vocabularyCases = (rawValues: readonly string[]) =>
  rawValues.map((raw) => ({ name: swiftCaseName(raw), raw }));

const renderVocabularyEnum = ({ name, doc, cases }: VocabularyEnum) => {
  const lines = [
    ...(doc === undefined ? [] : doc.split("\n").map((line) => `/// ${line}`)),
    `public enum ${name}: String, CaseIterable, Codable, Sendable {`,
    ...cases.map(
      (entry) => `    case ${entry.name} = ${swiftString(entry.raw)}`,
    ),
  ];
  if (cases.some((entry) => entry.label !== undefined)) {
    lines.push(
      "",
      "    public var label: String {",
      "        switch self {",
      ...cases.map(
        (entry) =>
          `        case .${entry.name.replaceAll("`", "")}: ${swiftString(entry.label ?? entry.raw)}`,
      ),
      "        }",
      "    }",
    );
  }
  return `${lines.join("\n")}\n}\n`;
};

/** The entity keys the catalog declares, for cross-references (relations,
 * filter brands, field references) that must land on a Swift `EntityKey` case. */
type EntityKeyLookup = (raw: string, context: string) => string;

// The manifest JSON is shaped as Swift's synthesized `Codable` encodes the
// shared manifest-wire description: property names as keys, `String` enums as
// their raw value, an enum case with associated values as
// `{"case": {"label": value}}` (`_0` for an unlabelled one), a payload-less
// case as `{"case": {}}`. Nullable fields use `null`; optional members can be absent.
// `renderEntityManifest` leaves both out of the bundled JSON (`compactWire`), along with a
// struct member at its `wireDefault`, which the generated decoders restore.

const options = (
  values:
    | readonly {
        value: string;
        label: string;
        color?: string;
        role?: "status" | "category";
        quiet?: true;
        closed?: true;
        glyph?: CrossPlatformIconName;
        phase?: "needs" | "active" | "finished";
        stage?: KernelStage;
        explanation?: ManifestWire<"OptionExplanation">;
      }[]
    | null,
) =>
  values === null
    ? null
    : values.map(
        ({
          value,
          label,
          color,
          role,
          glyph,
          quiet,
          closed,
          phase,
          stage,
          explanation,
        }) => ({
          value,
          label,
          color,
          role,
          glyph,
          quiet,
          closed,
          phase,
          stage,
          explanation: explanation && { ...explanation },
        }),
      );

const filterJSON = (
  filter: CompiledEntity["filterDescriptors"][number],
  presentation: CompiledEntity["listFields"]["presentation"],
  entityKey: EntityKeyLookup,
  context: string,
) => ({
  columnId: filter.columnId,
  urlKey: filter.urlKey,
  kind: filter.kind,
  icon: assertCrossPlatformIcon(
    presentation[filter.columnId]?.icon ?? "choice",
    `${context}.filters.${filter.columnId}.icon`,
  ),
  placeholder: filter.placeholder,
  label: filter.label ?? null,
  options: options(filter.options),
  sentinels: options(filter.sentinels),
  presenceParam: filter.nullable?.field ?? null,
  matchParam: filter.match?.field ?? null,
  excludeParam: filter.exclude?.field ?? null,
  subtreeParam: filter.subtreeDefault === false ? null : filter.subtree,
  currentMember: filter.currentMember,
  singleValue: filter.singleValue !== null,
  // Filter metadata steers web-only rendering.
  wire:
    filter.wire.kind === "param"
      ? { param: { name: filter.wire.name } }
      : {
          range: {
            from: filter.wire.from,
            to: filter.wire.to,
            presence: filter.wire.presence ?? null,
          },
        },
  targetEntity:
    filter.brandRef === null
      ? null
      : entityKey(
          filter.brandRef.entity,
          `${context}.filters.${filter.columnId}.brandRef`,
        ),
});

type Field = CompiledEntity["fieldModel"]["fields"][number];

/** An inherit-only resolution has no client actions; its chain stays server-side. */
const resolutionJSON = (
  resolution: CompiledEntity["fieldModel"]["fields"][number]["resolution"],
) => {
  if (resolution?.reset === undefined) return null;
  const {
    inherit: _inherit,
    chain: _chain,
    resetSource: _resetSource,
    labels,
    reset,
    ...rest
  } = resolution;
  return {
    ...rest,
    reset,
    labels: labels
      ? {
          none: labels.none ?? null,
          unresolved: labels.unresolved ?? null,
          defaultLabel: labels.default ?? null,
        }
      : null,
  };
};

const explanationJSON = (explanation: Field["explanation"]) =>
  explanation === null
    ? null
    : {
        ruleId: explanation.ruleId,
        version: explanation.version,
        description: explanation.description,
        readPath: explanation.readPath ?? null,
        resolver: explanation.resolver,
        projections: { ...explanation.projections },
        scopeFilters: explanation.scopeFilters ?? null,
        sourceDependencies: (explanation.sourceDependencies ?? []).map(
          ({ path, label }) => ({ path, label }),
        ),
      };

const referenceJSON = (
  reference: Field["reference"],
  entityKey: EntityKeyLookup,
  where: string,
) =>
  reference === null
    ? null
    : {
        entity: entityKey(reference.entity, `${where}.reference`),
        multiple: reference.multiple,
        scope: reference.scope.map(({ sourceField, targetField }) => ({
          sourceField,
          targetField,
        })),
        filters: reference.filters.map(({ field, values }) => ({
          field,
          values: [...values],
        })),
      };

const fieldControlJSON = (control: Field["control"]) => ({
  controlKind: control?.kind ?? null,
  controlRenderer: control?.renderer ?? null,
  controlWidth: control?.width ?? null,
  controlOptions: options(control?.options ?? null),
});

const fieldControlInputJSON = (control: Field["control"]) => ({
  suggestion: control?.suggest ?? null,
  placeholder: control?.placeholder ?? null,
  initial: control?.initial === "today" ? "today" : null,
  initialValue:
    control?.initial != null && control.initial !== "today"
      ? control.initial.value
      : null,
  controlRequired: control?.required ?? null,
});

// SAFETY: every `fieldDisplayWire` key is a declared display key, and a compiled key left out when unset is null on the wire.
const sharedDisplayJSON = (display: Field["display"]) =>
  Object.fromEntries(
    Object.keys(fieldDisplayWire).map((key) => [
      key,
      display[key as keyof typeof fieldDisplayWire] ?? null,
    ]),
  ) as Pick<ManifestWire<"FieldDescriptor">, keyof typeof fieldDisplayWire>;

const fieldDisplayJSON = (display: Field["display"]) => ({
  showInList: display.list,
  showInDetail: display.detail,
  ...sharedDisplayJSON(display),
  listRenderer: display.renderer?.list ?? null,
  detailRenderer: display.renderer?.detail ?? null,
  mobileSlot: display.mobile?.slot ?? null,
  mobilePriority: display.mobile?.priority ?? null,
  mobileInteractive: display.mobile?.interactive ?? false,
});

const fieldJSON = (
  field: Field,
  fieldModel: CompiledEntity["fieldModel"],
  presentation: CompiledEntity["listFields"]["presentation"],
  classificationPolicies: CompiledEntity["classificationPolicies"],
  entityKey: EntityKeyLookup,
  entityForPrefix: EntityForPrefix,
  context: string,
): ManifestWire<"FieldDescriptor"> => {
  const where = `${context}.fields.${field.key}`;
  return {
    key: field.key,
    columnId: field.display.columnId ?? null,
    readKey: field.readKey,
    valueOptions: options(field.display.valueOptions ?? null),
    label: field.label,
    columnLabel: field.display.columnLabel ?? null,
    icon: assertCrossPlatformIcon(
      presentation[field.key]?.icon ?? "text",
      `${where}.icon`,
    ),
    kind: field.kind,
    dateRangeSemantics: field.dateRange?.semantics ?? null,
    nullable: field.nullable,
    reference: referenceJSON(field.reference, entityKey, where),
    applicability: classificationPolicies.flatMap((policy) => {
      if (policy.target !== undefined) return [];
      const subject = policy.fields.find(
        (candidate) => candidate.field === field.key && !candidate.relation,
      );
      if (!subject || !subject.refusal) return [];
      const classifier = fieldModel.fields.find(
        (candidate) => candidate.key === policy.classifier,
      );
      return [
        {
          readPath: classifier?.display.readPath ?? policy.classifier,
          byValue: Object.fromEntries(
            Object.entries(subject.byValue).map(([value, status]) => [
              value,
              status !== "not_allowed",
            ]),
          ),
          otherwise: subject.otherwise !== "not_allowed",
          reason: subject.refusal,
        },
      ];
    }),
    explanation: explanationJSON(field.explanation),
    resolution: resolutionJSON(field.resolution),
    ...fieldControlJSON(field.control),
    ...fieldControlInputJSON(field.control),
    valueSchema:
      field.control?.renderer === "structured-field" &&
      requireNativeCoverage("structuredField", `${context}.${field.key}`)
        .status === "handoff"
        ? null
        : valueSchemaForField(context, field, where, entityForPrefix),
    collection:
      field.collection && field.collection.key !== "value"
        ? {
            key: [...field.collection.key],
            primary: field.collection.primary
              ? {
                  key: field.collection.primary.key,
                  scope: [...field.collection.primary.scope],
                }
              : null,
          }
        : null,
    inCreate: fieldModel.create.includes(field.key),
    // Required when the create schema rejects `undefined` (the same rule as
    // `requiredOnCreate` in `entity-field-model.gen.ts`).
    requiredOnCreate:
      field.validation.create !== null &&
      !field.validation.create.safeParse(undefined).success,
    inUpdate: fieldModel.update.includes(field.key),
    ...fieldDisplayJSON(field.display),
  };
};

type DetailSection = CompiledEntity["inspector"]["detail"]["sections"][number];

const relationSpecJSON = (section: ResolvedRelation) => ({
  relation: section.relation,
  plan: section.plan,
  contextFields: [...section.contextFields],
  filterDescriptor: section.filter.descriptor,
  prefill: section.prefill === null ? null : { field: section.prefill.field },
  columns: section.columns === null ? null : [...section.columns],
  sort:
    section.sort === null
      ? null
      : { field: section.sort.field, direction: section.sort.direction },
  groupBy: section.groupBy,
  limit: section.limit,
  empty: section.empty,
});

/** SECTIONS-SHIM: the old native section. */
const detailSectionJSON = (entity: string, section: DetailSection) => {
  const kind = () => {
    switch (section.kind) {
      case "fields":
        return { fields: { _0: [...section.fields] } };
      case "relation":
        return {
          relation: {
            _0: relationSpecJSON({
              ...section,
              plan:
                section.plan ??
                (() => {
                  throw new Error(
                    `${entity}.${section.id} has no compiled relation plan`,
                  );
                })(),
            }),
          },
        };
      case "timeline":
        return {
          timeline: {
            mode: section.mode,
          },
        };
      case "slot":
        return { slot: {} };
    }
  };
  return {
    id: section.kind === "slot" ? `${entity}.${section.id}` : section.id,
    title: section.title ?? null,
    group: section.group,
    explanationField:
      section.kind === "slot" ? (section.explanationField ?? null) : null,
    leadsRunConsole: section.kind === "slot" && section.leadsRunConsole,
    kind: kind(),
  };
};

type EntityChecks = NonNullable<CompiledEntity["dataQuality"]>["checks"];

/** The field a quality check asks about, so its own row can say it is missing. */
const checkedField = (checks: EntityChecks, id: string) => {
  const placement = checks.find((check) => check.id === id)?.placement;
  return placement && "field" in placement ? placement.field : null;
};

const figureKind = (
  output: OutputKey,
): ManifestWire<"DetailSummarySlot.Kind"> => {
  const colon = output.indexOf(":");
  const kind = output.slice(0, colon);
  const key = output.slice(colon + 1);
  switch (kind) {
    case "field":
      return { fields: { fields: [key] } };
    case "relation":
      return { records: { viewKey: output } };
    case "records":
      return { records: { viewKey: key } };
    case "chart":
      return { chart: { viewKey: key } };
    case "report":
      return { report: { slot: key } };
    default:
      throw new Error(`A figure cannot show ${output}.`);
  }
};

/** The native projection of the resolved page: native sections, their remainder filled in. */
const recordPageJSON = (
  entity: string,
  page: ResolvedRecordPage,
  checks: EntityChecks,
): ManifestWire<"RecordPageSpec"> => {
  const bodyJSON = (
    section: ResolvedSection,
  ): ManifestWire<"RecordPageSection.Body"> => {
    const { body } = section;
    switch (body.kind) {
      case "figures":
        return {
          figures: {
            _0: body.figures.map((figure) => ({
              title: figure.title,
              qualifier: figure.qualifier,
              jump: figure.jump,
              kind: figureKind(figure.output),
            })),
          },
        };
      case "facts":
        return { facts: { fields: [...body.fields] } };
      case "relation":
        return { relation: { _0: relationSpecJSON(body) } };
      case "report":
        return { report: { slot: body.report, explains: body.explains } };
      case "chart":
        return { chart: { viewKey: body.view } };
      case "timeline":
        return { timeline: { mode: body.mode } };
      case "custom":
        return {
          custom: {
            id: `${entity}.${section.id}`,
            workflow: body.workflow,
            explains: body.explains,
          },
        };
      case "details":
        return { details: { fields: [...page.remainder.native.fields] } };
      case "connected":
        return {
          connected: { relations: [...page.remainder.native.relations] },
        };
      case "photos":
        return { photos: {} };
      case "documents":
        return { documents: {} };
      case "activity":
        return { activity: {} };
    }
  };
  return {
    headerDraws: [...page.header.draws],
    sections: sectionsOn(page, "native").map((section) => ({
      id: section.id,
      title: section.title,
      weight: section.weight,
      folded: section.folded,
      tab: section.tab,
      limit: section.limit,
      draws:
        section.body.kind === "connected"
          ? [...(page.remainder.native.indirect ?? section.draws)]
          : [...section.draws],
      reads: [...section.reads],
      emptyKeep: section.empty.keep,
      emptyOffer: [...section.empty.offer],
      body: bodyJSON(section),
    })),
    quality: Object.fromEntries(
      Object.entries(page.quality).flatMap(([check, place]) =>
        place.native === null
          ? []
          : [[check, { section: place.native, field: checkedField(checks, check) }]],
      ),
    ),
  };
};

type ListView = CompiledEntity["inspector"]["list"]["views"][number];

const isWebOnlyView = (view: Exclude<ListView, string>) =>
  view.kind === "board" && view.webOnly === true;

const listViewJSON = (
  entity: string,
  view: ListView,
): ManifestWire<"ListView"> => {
  if (typeof view === "object" && view.kind === "board") {
    const { kind: _, ...spec } = view;
    return {
      board: {
        _0: {
          ...spec,
          filters: z.record(z.string(), z.json()).parse(spec.filters),
        },
      },
    };
  }
  if (isSlotListView(view))
    return {
      slot: {
        id: `${entity}.${view.id}`,
        label: view.label,
        searchKeys: [...view.searchKeys],
      },
    };
  switch (view) {
    case "table":
      return { table: {} };
    case "shelf":
      return { shelf: {} };
    case "timeline":
      return { timeline: {} };
  }
};

/** Native saved views send the same wire patch as the browser, never column ids or sentinels. */
const savedViewFilters = (
  view: {
    id: string;
    filters: CompiledEntity["inspector"]["list"]["initialFilter"];
  },
  descriptors: CompiledEntity["filterDescriptors"],
) =>
  view.filters.flatMap((filter) => {
    const descriptor = descriptors.find(
      ({ columnId }) => columnId === filter.id,
    );
    if (!descriptor)
      throw new Error(`Saved view ${view.id} has no filter ${filter.id}.`);
    const values = Array.isArray(filter.value)
      ? [...filter.value]
      : [filter.value];
    const wireFilter = (id: string, values: string[]) => ({ id, values });
    if (descriptor.kind === "range") {
      const value = values[0];
      const expansion = descriptor.options?.find(
        (option) => option.value === value,
      )?.expand;
      if (expansion)
        return Object.entries(expansion).map(([id, value]) =>
          wireFilter(id, [String(value)]),
        );
      // `from..to` bounds set the range's own keys, tokens and all.
      const keys = dateRangeBounds(descriptor);
      const bounds = value === undefined ? undefined : parseRangeBounds(value);
      if (keys && bounds)
        return [
          ...(bounds.from ? [wireFilter(keys.from, [bounds.from])] : []),
          ...(bounds.to ? [wireFilter(keys.to, [bounds.to])] : []),
        ];
      const presence =
        descriptor.wire.kind === "range"
          ? descriptor.wire.presence
          : descriptor.wire.name;
      if (presence && (value === "has" || value === "none"))
        return [wireFilter(presence, [value])];
      throw new Error(
        `Native saved view ${view.id} needs a declarative expansion for ${filter.id}:${value}.`,
      );
    }
    if (descriptor.wire.kind !== "param")
      throw new Error(
        `Saved view ${view.id} has a non-parameter filter ${filter.id}.`,
      );
    const none = values.includes(FILTER_NONE);
    const any = values.includes(FILTER_ANY);
    const all = values.includes(FILTER_ALL);
    const excluded = values.flatMap((value) => {
      const item = excludedFilterValue(value);
      return item === undefined ? [] : [item];
    });
    const selected = values.filter(
      (value) =>
        value !== FILTER_NONE &&
        value !== FILTER_ANY &&
        value !== FILTER_ALL &&
        excludedFilterValue(value) === undefined,
    );
    if (excluded.length && descriptor.exclude === null)
      throw new Error(
        `Saved view ${view.id} excludes ${filter.id}, which cannot exclude.`,
      );
    // Any value already includes every picked value.
    if (none && any) return [];
    return [
      ...(selected.length && !any
        ? [wireFilter(descriptor.wire.name, selected)]
        : []),
      ...(descriptor.nullable && (none || any)
        ? [wireFilter(descriptor.nullable.field, [none ? "none" : "has"])]
        : []),
      ...(descriptor.match && all && selected.length
        ? [wireFilter(descriptor.match.field, ["all"])]
        : []),
      ...(descriptor.exclude && excluded.length
        ? [wireFilter(descriptor.exclude.field, excluded)]
        : []),
    ];
  });

const presentationJSON = (
  entity: string,
  presentation: CompiledEntity["inspector"],
  filterDescriptors: CompiledEntity["filterDescriptors"],
  connections: ConnectionCatalog,
  mergeFlow: CompiledEntity["mergeFlow"],
  checks: EntityChecks,
) => {
  const { detail, list, edit, page } = presentation;
  if (page === null) throw new Error(`${entity} has no resolved page.`);
  const entityConnectedViews = connections.views(entity);
  return {
    // SECTIONS-SHIM: `detailVariant`, `detailDefaultLens`, `detailSummaryLayout`,
    // `summarySlots`, `detailNeeds` and `detailSections` serve the old native page.
    detailVariant: detail.variant,
    detailDefaultLens: detail.defaultLens,
    detailSummaryLayout: detail.summaryLayout,
    heroChip: detail.hero.chip ?? null,
    // Web-only slots and sections never reach the native manifest.
    summarySlots: detail.summary.flatMap((slot) => {
      if (!onDetailSurface(slot, "native")) return [];
      switch (slot.kind) {
        case "fields":
          return {
            id: slot.id,
            title: slot.title,
            kind: { fields: { fields: [...slot.fields] } },
          };
        case "records":
          return {
            id: slot.id,
            title: slot.title,
            kind: { records: { viewKey: slot.viewKey } },
          };
        case "report":
          return {
            id: slot.id,
            title: slot.title,
            kind: { report: { slot: slot.slot } },
          };
        case "chart":
          return {
            id: slot.id,
            title: slot.title,
            kind: { chart: { viewKey: slot.viewKey } },
          };
        default:
          return [];
      }
    }),
    heroBreadcrumb: detail.hero.breadcrumb ?? null,
    heroWhen: detail.hero.when
      ? {
          field: detail.hero.when.field,
          label: detail.hero.when.label ?? null,
          futureLabel: detail.hero.when.futureLabel ?? null,
        }
      : null,
    heroImages: detail.hero.images,
    heroActions: [...detail.hero.actions],
    // Omitted when none are declared; CubbyKit reads an absent list as [].
    detailQuickActions: detail.quickActions.length
      ? [...detail.quickActions]
      : undefined,
    detailQuickFields: detail.quickFields,
    detailHeroMedia: detail.heroMedia,
    recordState: presentation.state && {
      field: presentation.state.field,
      reason: presentation.state.reason ?? null,
      wait: presentation.state.wait ?? null,
      stalled: presentation.state.stalled ?? null,
      recentDays: presentation.state.recentDays ?? null,
    },
    recordProgress: presentation.progress && {
      field: presentation.progress.field,
      note: presentation.progress.note ?? null,
    },
    recordKind: presentation.kind?.field ?? null,
    detailLines: detail.lines.map(({ label, field }) => ({ label, field })),
    detailAISummary: detail.aiSummary,
    detailNeeds: detail.side?.needs ?? null,
    activityRelations: detail.activityRelations.map((entry) => ({
      relation: entry.relation,
      dateField: entry.dateField,
    })),
    page: recordPageJSON(entity, page, checks),
    detailSections: detail.sections
      .filter((section) => onDetailSurface(section, "native"))
      .map((section) => detailSectionJSON(entity, section)),
    connectedViews: entityConnectedViews.map((view) => ({
      key: view.key,
      title: view.title,
      target: view.target,
      evidence: view.evidence ?? false,
    })),
    listViews: list.views
      .filter((view) => typeof view === "string" || !isWebOnlyView(view))
      .map((view) => listViewJSON(entity, view)),
    listTotals: list.totals.map((total) => ({
      id: total.id,
      label: total.label,
      keys: [...total.keys],
      format: total.format,
    })),
    shelfSubtitle: [...(list.shelf?.subtitle ?? [])],
    titleSubtitle: list.titleSubtitle,
    listLayoutRevision: list.layoutRevision ?? undefined,
    listTree: list.tree && {
      toggle: list.tree.toggle,
      defaultNested: list.tree.defaultNested,
      batchBy: list.tree.batch?.by ?? null,
    },
    listActions: [...list.actions],
    listQuickActions: list.quickActions.length
      ? [...list.quickActions]
      : undefined,
    listRail: list.rail,
    listRowCommand: list.rowCommand ?? undefined,
    listSwipe: list.swipe || undefined,
    listSwipeDisabled: list.swipe === false || undefined,
    // A specialized web merge flow: native selections hand the merge to web.
    listMergeOnWeb: mergeFlow === "specialized" || undefined,
    timelineFields: [...(list.timeline?.fields ?? [])],
    lifecycle:
      list.timeline?.lifecycle == null
        ? null
        : {
            start: [...list.timeline.lifecycle.start],
            milestones: [...list.timeline.lifecycle.milestones],
            end: list.timeline.lifecycle.end ?? null,
          },
    hiddenWhen: edit.hiddenWhen.map((rule) => ({
      ...rule,
      fields: [...rule.fields],
    })),
    editSections: edit.sections.map((section) => ({
      id: section.id,
      title: section.title,
      fields: [...section.fields],
    })),
    // The filter a fresh list opens with, as the same wire patch.
    initialFilters: savedViewFilters(
      { id: "initialFilter", filters: list.initialFilter },
      filterDescriptors,
    ),
    savedViews: list.savedViews.map((view) => ({
      id: view.id,
      label: view.label,
      description: view.description,
      filters: savedViewFilters(view, filterDescriptors),
      sort: (view.sort ?? []).map(({ id, desc }) => ({ id, desc })),
      flow:
        view.flow === null
          ? null
          : { kind: view.flow.kind, label: view.flow.label },
      columnVisibility: { ...view.layout?.columnVisibility },
      view: view.view,
      groupBy: view.groupBy,
      pin: view.pin === null ? null : { ...view.pin },
    })),
  };
};

const entityJSON = (
  entity: CompiledEntity,
  entityKey: EntityKeyLookup,
  entityForPrefix: EntityForPrefix,
  connections: ConnectionCatalog,
): ManifestWire<"EntityDescriptor"> => {
  if (entity.route === null) {
    throw new Error(
      `${entity.key} has no route; EntityCatalog needs a basePath.`,
    );
  }
  const context = entity.key;
  // `inspector.plural` is nullable in the TS model but every declared entity
  // sets one today; fall back to `singular` rather than widen the Swift
  // field to Optional for a case that has never occurred.
  const plural = entity.inspector.plural ?? entity.inspector.singular;
  const searchable = entity.descriptor.searchable === true;
  const declaredSearch = entity.inspector.list.primarySearch;
  const searchFilter =
    declaredSearch &&
    entity.filterDescriptors.find(
      (filter) => filter.columnId === declaredSearch.key,
    );
  if (searchFilter && searchFilter.wire.kind !== "param")
    throw new Error(
      `${context}: primary search must resolve to a scalar filter parameter`,
    );
  // Native sends wire parameters, while the browser binds filter column ids.
  const primarySearch = declaredSearch
    ? {
        key:
          searchFilter?.wire.kind === "param"
            ? searchFilter.wire.name
            : declaredSearch.key,
        placeholder: declaredSearch.placeholder,
      }
    : entity.contract !== null && searchable
      ? {
          key: "searchQuery",
          placeholder: `Search ${plural.toLowerCase()} or shortcode`,
        }
      : null;
  const presentation = entity.listFields.presentation;
  const fieldKeySet = new Set(entity.fieldModel.fields.map(({ key }) => key));
  const sortFields = [...(entity.fieldModel.sort?.fields ?? [])];
  const sortPresentation = Object.fromEntries(
    sortFields.flatMap((fieldKey) => {
      const entry = presentation[fieldKey];
      if (!entry) return [];
      // Emit for virtual sort keys lacking a FieldDescriptor, or when the
      // compiled sort label/icon differs from the stored field.
      const backing = fieldKeySet.has(fieldKey)
        ? entity.fieldModel.fields.find(({ key }) => key === fieldKey)
        : undefined;
      if (
        backing &&
        backing.label === entry.label &&
        entry.icon === (presentation[backing.key]?.icon ?? "text")
      )
        return [];
      return [
        [
          fieldKey,
          {
            label: entry.label,
            icon: assertCrossPlatformIcon(
              entry.icon,
              `${context}.sortPresentation.${fieldKey}.icon`,
            ),
          },
        ] as const,
      ];
    }),
  );
  return {
    key: entityKey(entity.key, context),
    singular: entity.inspector.singular,
    plural,
    basePath: entity.route.basePath,
    shortcodePrefix: entity.shortcode ?? null,
    titleField: entity.inspector.titleField,
    sortFields,
    sortPresentation,
    grouping: entity.listFields.grouping.map((choice) => {
      const entry = presentation[choice.key];
      const canonical =
        !choice.listed &&
        entry?.group.supported &&
        entry.group.key !== choice.key
          ? entry.group.key
          : undefined;
      return {
        id: choice.key,
        listed: choice.listed,
        ...(canonical ? { menuKey: canonical } : {}),
        label: choice.label,
        icon: assertCrossPlatformIcon(
          choice.icon,
          `${context}.grouping.${choice.key}.icon`,
        ),
        section: choice.section,
        noValueLabel: choice.noValueLabel,
        reason: choice.reason,
        filter: choice.filter === null ? null : { ...choice.filter },
        levels: choice.levels,
        levelReason: choice.levelReason,
        // A date choice's calendar buckets (day … year); empty otherwise.
        buckets: [...choice.buckets],
      };
    }),
    domain: entity.inspector.domain,
    icon: assertCrossPlatformIcon(
      entityIconName(entity.key),
      `entity ${entity.key}`,
    ),
    emoji: entity.inspector.icons.emoji,
    recordEmojiField: entity.inspector.recordEmojiField,
    recordIconEntityField: entity.inspector.recordIconEntityField,
    recordGlyph: entity.inspector.recordGlyph && {
      field: entity.inspector.recordGlyph.field,
      symbols: { ...entity.inspector.recordGlyph.glyphs },
    },
    recordQualifierField: entity.inspector.recordQualifierField,
    recordFact: recordFact(entity),
    searchable,
    nativeBrowse: entity.inspector.nativeBrowse,
    hasRelatedness:
      Array.isArray(entity.descriptor.relatednessSignals) &&
      entity.descriptor.relatednessSignals.length > 0,
    emptyState: {
      title: entity.inspector.emptyState.title,
      description: entity.inspector.emptyState.description,
      actionLabel: entity.inspector.emptyState.actionLabel,
    },
    primarySearch,
    timeline: entity.timeline,
    fields: entity.fieldModel.fields.map((field) =>
      fieldJSON(
        field,
        entity.fieldModel,
        presentation,
        entity.classificationPolicies,
        entityKey,
        entityForPrefix,
        context,
      ),
    ),
    filters: entity.filterDescriptors
      // Native's existing toggle assumes descendants by default. Keep exact
      // filters unchanged until its UI supports the explicit default fact.
      .filter(
        (filter) =>
          !entity.filterDescriptors.some(
            (owner) =>
              owner.subtreeDefault === false &&
              owner.subtree === filter.columnId,
          ) ||
          entity.filterDescriptors.some(
            (owner) =>
              owner.subtree === filter.columnId &&
              owner.subtreeDefault !== false,
          ),
      )
      .map((filter) => filterJSON(filter, presentation, entityKey, context)),
    relations: entity.relations.map((relation) => ({
      key: relation.key,
      label: relation.label,
      target: entityKey(
        relation.target,
        `${context}.relations.${relation.key}`,
      ),
      icon: assertCrossPlatformIcon(
        entityIconName(relation.target),
        `${context}.relations.${relation.key}.icon`,
      ),
      cardinality: relation.cardinality,
    })),
    presentation: presentationJSON(
      entityKey(entity.key, context),
      entity.inspector,
      entity.filterDescriptors,
      connections,
      entity.mergeFlow,
      entity.dataQuality?.checks ?? [],
    ),
  };
};

/** `EntityCatalog.descriptor(forShortcode:)` matches by prefix, so every
 * prefix must be distinct and end in its `-` separator; `basePath` keys the
 * native routes. */
const checkCatalogKeys = (entities: readonly CompiledEntity[]) => {
  const seen = new Map<string, string>();
  for (const entity of entities) {
    const claims = [
      `basePath ${entity.route?.basePath ?? ""}`,
      ...(entity.shortcode === null ? [] : [`shortcode ${entity.shortcode}`]),
    ];
    if (!entity.route?.basePath)
      throw new Error(`${entity.key} has an empty basePath.`);
    if (entity.shortcode !== null && !/^[A-Z]{2,5}-$/u.test(entity.shortcode))
      throw new Error(
        `${entity.key} shortcode prefix ${entity.shortcode} is not 2-5 capitals and a dash.`,
      );
    for (const claim of claims) {
      const owner = seen.get(claim);
      if (owner !== undefined)
        throw new Error(`${entity.key} and ${owner} share ${claim}.`);
      seen.set(claim, entity.key);
    }
  }
};

const descriptorsByRoster = new WeakMap<
  readonly CompiledEntity[],
  readonly ManifestWire<"EntityDescriptor">[]
>();

/**
 * One `EntityDescriptor` per declared entity, validated against the manifest
 * wire. Memoized per compiled roster: the catalog stage projects it, and the
 * native contract stage reuses that projection, because once that stage
 * registers schema names, structured value schemas render as `$ref`s.
 */
const manifestDescriptors = (
  entities: readonly CompiledEntity[],
): readonly ManifestWire<"EntityDescriptor">[] => {
  const cached = descriptorsByRoster.get(entities);
  if (cached !== undefined) return cached;
  // SAFETY: compilation validates entity keys, targets, provenance and sources
  // against the declaration bundle before this renderer runs. Keep this pure
  // projection independent of generated runtime schemas for clean bootstraps.
  const catalog = entities.map((entity) => ({
    key: entity.key,
    plural: entity.inspector.plural ?? entity.inspector.singular,
    relationships: entity.relations.map((relation) => ({
      ...relation,
      sources: relation.sources ?? [],
    })),
  })) as RelationshipCatalog;
  const connections = createConnectionCatalog(catalog);
  const declaredKeys = new Set(entities.map(({ key }) => key));
  const entityKey: EntityKeyLookup = (raw, context) => {
    if (!declaredKeys.has(raw))
      throw new Error(
        `${context} names ${raw}, which is not a declared entity key.`,
      );
    return raw;
  };
  const entityForPrefix = entityPrefixLookup(entities);
  const descriptors = entities.map((entity) =>
    entityJSON(entity, entityKey, entityForPrefix, connections),
  );
  for (const descriptor of descriptors)
    assertManifestWire("EntityDescriptor", descriptor);
  descriptorsByRoster.set(entities, descriptors);
  return descriptors;
};

/**
 * Optional members whose readers treat absence as this value, by
 * `Type.member`: `applicabilityRefusal` reads `applicability ?? []`, the
 * filter sheet `singleValue != true`.
 */
const ABSENT_MEANS: Readonly<Record<string, unknown>> = {
  "FieldDescriptor.applicability": [],
  "FilterDescriptor.singleValue": false,
};

const isOptionalWire = (type: string) =>
  type.endsWith("?") || type.endsWith("~");

/**
 * `value` as the generated Swift decoders read it back unchanged, walked along
 * its manifest-wire `type`: an optional member (`?` or `~`) that is null, or
 * holds its `ABSENT_MEANS` value, is left out, because Swift decodes an absent
 * optional as nil; so is a struct member at its `wireDefault`, which
 * `renderManifestWireDecoders` restores. Enum payloads keep synthesized
 * decoding, so their members stay. `Json` payloads keep their nulls, which are
 * data.
 */
const compactWire = (type: string, value: unknown): unknown => {
  if (value === null || typeof value !== "object") return value;
  if (isOptionalWire(type)) return compactWire(type.slice(0, -1), value);
  if (type.startsWith("[string:"))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        compactWire(type.slice(8, -1), item),
      ]),
    );
  if (type.startsWith("["))
    return Array.isArray(value)
      ? value.map((item) => compactWire(type.slice(1, -1), item))
      : value;
  if (!(type in manifestWire)) return value;
  // SAFETY: guarded by metadata dictionary membership, not a domain identifier.
  const definition = manifestWire[type as ManifestWireName];
  if (definition.kind === "raw") return value;
  if (definition.kind === "struct") {
    const members: Readonly<Record<string, string>> = {
      ...definition.fields,
      ...definition.wireOnly,
    };
    return compactMembers(type, members, value, true);
  }
  const cases: Readonly<Record<string, Readonly<Record<string, string>>>> =
    definition.cases;
  return Object.fromEntries(
    Object.entries(value).map(([tag, payload]) => [
      tag,
      compactMembers(`${type}.${tag}`, cases[tag] ?? {}, payload, false),
    ]),
  );
};

const compactMembers = (
  owner: string,
  members: Readonly<Record<string, string>>,
  value: unknown,
  struct: boolean,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(value ?? {}).flatMap(([key, member]) => {
      const type = members[key];
      if (type === undefined)
        throw new Error(`${owner}.${key} is not a manifest-wire member.`);
      const optional = isOptionalWire(type);
      const absent = optional
        ? ABSENT_MEANS[`${owner}.${key}`]
        : struct
          ? wireDefault(type)
          : undefined;
      const omit =
        (optional && (member === null || member === undefined)) ||
        (absent !== undefined && isDeepStrictEqual(member, absent));
      return omit ? [] : [[key, compactWire(type, member)]];
    }),
  );

/**
 * The Swift `init(from:)` for each manifest-wire struct with a member that
 * has a `wireDefault`: synthesized decoding, except that member may be absent.
 * Declared in extensions in the same file as the structs, so the memberwise
 * initializers and the synthesized `CodingKeys` and `encode(to:)` stay.
 */
const renderManifestWireDecoders = (): string => {
  const swiftLiteral = (value: unknown) =>
    value === false ? "false" : Array.isArray(value) ? "[]" : "[:]";
  const decoders = Object.entries(manifestWire).flatMap(
    ([name, definition]) => {
      if (definition.kind !== "struct") return [];
      const members: readonly (readonly [string, string])[] = Object.entries(
        definition.fields,
      );
      if (!members.some(([, type]) => wireDefault(type) !== undefined))
        return [];
      const reads = members.map(([key, type]) => {
        const fallback = wireDefault(type);
        const read =
          isOptionalWire(type) || fallback !== undefined
            ? "ifPresent"
            : "value";
        return `        self.${key} = try container.${read}(.${key})${fallback === undefined ? "" : ` ?? ${swiftLiteral(fallback)}`}`;
      });
      return [
        [
          `extension ${name} {`,
          "    public init(from decoder: any Decoder) throws {",
          "        let container = try decoder.container(keyedBy: CodingKeys.self)",
          ...reads,
          "    }",
          "}",
        ].join("\n"),
      ];
    },
  );
  return [
    "// The bundled JSON leaves out a struct member at its `wireDefault`",
    "// (packages/schemas/src/manifest-wire.ts); these decoders restore it.",
    "extension KeyedDecodingContainer {",
    "    fileprivate func value<T: Decodable>(_ key: Key) throws -> T { try decode(T.self, forKey: key) }",
    "    fileprivate func ifPresent<T: Decodable>(_ key: Key) throws -> T? { try decodeIfPresent(T.self, forKey: key) }",
    "}",
    ...decoders,
  ].join("\n\n");
};

/**
 * One entity's native kernel capabilities as `EntityKernel.swift` decodes
 * them; a member at its default (false, empty, a one-name `path`) is left out.
 */
export type EntityKernelWire = Readonly<{
  actions: readonly string[];
  nativeActions: readonly string[];
  read: "kernel" | "usdaFood" | "unavailable";
  imageAttach?: true;
  imageOrder?: true;
  bulkFields?: readonly string[];
  parameters?: Readonly<
    Record<
      string,
      Readonly<{
        path?: readonly [string, string];
        type: "string" | "number" | "integer" | "boolean" | "strings";
        values?: readonly string[];
      }>
    >
  >;
}>;

/**
 * `entity-manifest.json`, the bundled native catalog: one compact
 * `EntityDescriptor` per declared entity (`compactWire`), with that entity's
 * kernel capabilities under `kernel` when native can act on it.
 * `EntityCatalog` decodes both in one pass. The native contract stage renders
 * it, because the kernel table needs the generated bindings and operation ids.
 */
export const renderEntityManifest = (
  entities: readonly CompiledEntity[],
  kernel: Readonly<Record<string, EntityKernelWire>>,
): EntityArtifacts => {
  const descriptors = manifestDescriptors(entities);
  for (const key of Object.keys(kernel))
    if (!descriptors.some((descriptor) => descriptor.key === key))
      throw new Error(`Kernel capabilities name ${key}, which has no entity.`);
  const entries = descriptors.map((descriptor) => ({
    ...compactMembers(
      "EntityDescriptor",
      manifestWire.EntityDescriptor.fields,
      descriptor,
      true,
    ),
    ...(Object.hasOwn(kernel, descriptor.key)
      ? { kernel: kernel[descriptor.key] }
      : {}),
  }));
  return {
    relativePath:
      "apps/apple/CubbyKit/Sources/CubbyKit/Generated/entity-manifest.json",
    source: `${JSON.stringify(entries)}\n`,
  };
};

const renderRecordSectionKeys = (
  entities: readonly CompiledEntity[],
  anchors: ReadonlyMap<string, ReadonlySet<string>>,
): string => {
  const namespaces = entities.map((entity) => {
    const entityCase = swiftCaseName(entity.key);
    const typeName = capitalize(swiftIdentifier(entity.key));
    const seen = new Set<string>();
    const ids = sectionsOn(recordPageOf(entity), "page")
      .map(({ id }) => id)
      .filter((id) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    const members = ids.map(
      (id) =>
        `        public static let ${swiftCaseName(id)} = RecordSectionKey(.${entityCase.replaceAll("`", "")}, ${swiftString(id)})`,
    );
    return [`    public enum ${typeName} {`, ...members, "    }"].join("\n");
  });
  const validEntries = entities.map((entity) => {
    const entityCase = swiftCaseName(entity.key).replaceAll("`", "");
    const allowed = [...(anchors.get(entity.key) ?? [])].sort();
    return `        .${entityCase}: [${allowed.map(swiftString).join(", ")}],`;
  });
  return [
    "/// A section anchor on an entity's web record page, generated from the resolved pages.",
    "public struct RecordSectionKey: Hashable, Sendable {",
    "    public let entity: EntityKey",
    "    public let rawValue: String",
    "",
    "    fileprivate init(_ entity: EntityKey, _ rawValue: String) {",
    "        self.entity = entity",
    "        self.rawValue = rawValue",
    "    }",
    "",
    "    /// Validates a section anchor from generated metadata against the entity's web page.",
    "    public init?(entity: EntityKey, rawValue: String) {",
    "        guard Self.valid[entity]?.contains(rawValue) == true else { return nil }",
    "        self.entity = entity",
    "        self.rawValue = rawValue",
    "    }",
    "",
    "    private static let valid: [EntityKey: Set<String>] = [",
    ...validEntries,
    "    ]",
    "",
    ...namespaces,
    "}",
    "",
  ].join("\n");
};

/**
 * Renders the native entity catalog vocabulary: an enumerable `EntityKey`
 * (into the `CubbyAPISupport` target, where the generated client's `Entity`
 * schema is overridden to it so the wire enum and the catalog key are one
 * type), the descriptor types generated from
 * `packages/schemas/src/manifest-wire.ts` that decode `entity-manifest.json`
 * (`renderEntityManifest`), and `EntityVocabulary.swift`, the `String` enums
 * those descriptors decode, minted here from the TS vocabulary so the two
 * cannot drift.
 */
export const renderSwiftEntityCatalog = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const used = (values: readonly string[]) => [...new Set(values)].sort();
  const rendererIds = (surface: "control" | "list" | "detail") =>
    used(
      entities.flatMap((entity) =>
        entity.fieldModel.fields.flatMap((field) => {
          const renderer =
            surface === "control"
              ? field.control?.renderer
              : field.display.renderer?.[surface];
          return renderer === null || renderer === undefined ? [] : [renderer];
        }),
      ),
    );
  // Each Swift id enum lists the ids the declarations use, and the same ids must be
  // classified in `packages/schemas/src/native-coverage.ts` (the generated native-coverage.json).
  const coverageVocabulary = {
    control: rendererIds("control"),
    list: rendererIds("list"),
    detail: rendererIds("detail"),
    heroAction: used(
      entities.flatMap((entity) => entity.inspector.detail.hero.actions),
    ),
    listAction: used(
      entities.flatMap((entity) => entity.inspector.list.actions),
    ),
    detailSlot: used(
      entities.flatMap((entity) =>
        sectionsOn(recordPageOf(entity), "native").flatMap((section) =>
          section.body.kind === "custom" ? [`${entity.key}.${section.id}`] : [],
        ),
      ),
    ),
    listSlot: used(
      entities.flatMap((entity) =>
        entity.inspector.list.views.flatMap((view) =>
          isSlotListView(view) ? [`${entity.key}.${view.id}`] : [],
        ),
      ),
    ),
    structuredField: used(
      entities.flatMap((entity) =>
        entity.fieldModel.fields.flatMap((field) =>
          field.control?.renderer === "structured-field"
            ? [`${entity.key}.${field.key}`]
            : [],
        ),
      ),
    ),
    sectionAction: used(SECTION_ACTION_IDS),
  } as const;
  // A web handoff opens a record at a section of its resolved page.
  const anchors = new Map(
    entities.map((entity) => {
      return [
        entity.key,
        new Set([
          ...sectionsOn(recordPageOf(entity), "page").map(({ id }) => id),
          // SECTIONS-SHIM: the old page's bands and fact groups.
          ...DETAIL_BAND_ANCHORS,
          "contents",
          ...entity.inspector.detail.sections.map(({ id }) => id),
        ]),
      ];
    }),
  );
  const hasAnchor = (entity: string, anchor: string) =>
    anchors.get(entity)?.has(anchor) === true;
  const classified = (
    kind: keyof typeof nativeCoverage,
    ids: readonly string[],
  ) => {
    return Object.fromEntries(
      ids.map((id) => {
        const entry = requireNativeCoverage(kind, id);
        if (entry.status !== "handoff") return [id, { status: entry.status }];
        // A detail slot hands off to an anchor its own record draws (the web hash).
        const [owner = ""] = id.split(".");
        const section = entry.web.section;
        if (
          (kind === "detailSlot" || kind === "structuredField") &&
          section !== undefined &&
          !hasAnchor(owner, section)
        )
          throw new Error(
            `native-coverage.ts: ${kind} ${JSON.stringify(id)} hands off to ${JSON.stringify(section)}, which is not an anchor on the ${owner} record page`,
          );
        return [
          id,
          { status: entry.status, web: entry.web, reason: entry.reason },
        ];
      }),
    );
  };
  // An `implemented` hero verb runs through exactly one plan, and only on entities the plan
  // names; a plan for a verb that is not `implemented` would be dead configuration.
  const plans: Readonly<Record<string, NativeHeroActionPlan>> =
    nativeHeroActionPlans;
  for (const [verb, entry] of Object.entries(nativeCoverage.heroAction)) {
    if ((entry.status === "implemented") !== verb in plans)
      throw new Error(
        `native-coverage.ts: hero action ${JSON.stringify(verb)} must be implemented exactly when nativeHeroActionPlans has a plan for it`,
      );
  }
  for (const entity of entities) {
    for (const verb of entity.inspector.detail.hero.actions) {
      const plan = plans[verb];
      if (plan === undefined || plan.kind === "delete") continue;
      if (!plan.entities.some((allowed) => allowed === entity.key))
        throw new Error(
          `native-coverage.ts: hero action ${JSON.stringify(verb)} on ${entity.key} is not in its plan's entities`,
        );
    }
  }
  // A collection verb runs through exactly one plan, and only on entities the plan names.
  const collectionPlans: Readonly<Record<string, NativeHeroActionPlan>> =
    nativeCollectionActionPlans;
  for (const action of COLLECTION_ACTIONS)
    if (collectionPlans[action]?.kind !== "operation")
      throw new Error(
        `native-coverage.ts: collection action ${JSON.stringify(action)} needs an operation plan`,
      );
  // A record action places only on declared entities, and a handoff opens a section each declares.
  const recordPlans: Readonly<Record<string, NativeRecordActionPlan>> =
    nativeRecordActionPlans;
  for (const [id, plan] of Object.entries(recordPlans)) {
    for (const key of plan.entities) {
      const entity = entities.find((candidate) => candidate.key === key);
      if (entity === undefined)
        throw new Error(
          `native-coverage.ts: record action ${JSON.stringify(id)} names ${key}, which is not a declared entity`,
        );
      if (plan.kind === "handoff" && !hasAnchor(key, plan.web.section))
        throw new Error(
          `native-coverage.ts: record action ${JSON.stringify(id)} hands off to ${JSON.stringify(plan.web.section)}, which is not an anchor on the ${key} record page`,
        );
    }
  }
  // Every native action plan's menu icon must draw on Apple.
  for (const [group, groupPlans] of [
    ["hero", plans],
    ["collection", collectionPlans],
    ["record", recordPlans],
  ] as const)
    for (const [id, plan] of Object.entries(groupPlans))
      assertAppleIcon(
        plan.icon,
        `native-coverage.ts: ${group} action ${JSON.stringify(id)}`,
      );
  const nativeCoverageJSON = {
    control: classified("control", coverageVocabulary.control),
    list: classified("list", coverageVocabulary.list),
    detail: classified("detail", coverageVocabulary.detail),
    heroAction: classified("heroAction", coverageVocabulary.heroAction),
    detailSlot: classified("detailSlot", coverageVocabulary.detailSlot),
    listSlot: classified("listSlot", coverageVocabulary.listSlot),
    structuredField: classified(
      "structuredField",
      coverageVocabulary.structuredField,
    ),
    sectionAction: classified(
      "sectionAction",
      coverageVocabulary.sectionAction,
    ),
    heroActionPlan: nativeHeroActionPlans,
    collectionActionPlan: nativeCollectionActionPlans,
    collectionActionScope: COLLECTION_ACTION_SCOPES,
    recordActionPlan: nativeRecordActionPlans,
  };
  const idsWithStatus = (
    coverage: Readonly<Record<string, NativeCoverageEntry>>,
    status: NativeCoverageEntry["status"],
  ) =>
    Object.entries(coverage).flatMap(([id, entry]) =>
      entry.status === status ? [id] : [],
    );
  checkCatalogKeys(entities);
  manifestDescriptors(entities);

  const devicePlatforms = entities
    .find(({ key }) => key === "device")
    ?.fieldModel.fields.find(({ key }) => key === "platform")
    ?.control?.options?.map(({ value }) => value);
  if (devicePlatforms === undefined)
    throw new Error(
      "DevicePlatform needs the device entity's `platform` field options.",
    );
  const vocabularyEnums: readonly VocabularyEnum[] = [
    { name: "EntityAction", cases: vocabularyCases(ACTION_ORDER) },
    { name: "EntityFieldKind", cases: vocabularyCases(entityFieldKinds) },
    {
      name: "EntityControlKind",
      cases: vocabularyCases(entityFieldControlKinds),
    },
    { name: "EntityFilterKind", cases: vocabularyCases(FILTER_KINDS) },
    {
      name: "PresenceFilterValue",
      doc: "The values of a presence filter parameter (`presenceFilter` in `packages/schemas/src/pagination.ts`).",
      cases: vocabularyCases(presenceFilter.unwrap().options),
    },
    {
      name: "ControlRendererID",
      cases: vocabularyCases(coverageVocabulary.control),
    },
    {
      name: "ImplementedControlRendererID",
      doc: "The control renderers `native-coverage.ts` marks `implemented`; each draws a native control.",
      cases: vocabularyCases(
        idsWithStatus(nativeCoverageJSON.control, "implemented"),
      ),
    },
    {
      name: "GenericControlRendererID",
      doc: "The control renderers `native-coverage.ts` marks `generic`; each may draw a native control.",
      cases: vocabularyCases(
        idsWithStatus(nativeCoverageJSON.control, "generic"),
      ),
    },
    { name: "ListRendererID", cases: vocabularyCases(coverageVocabulary.list) },
    {
      name: "DetailRendererID",
      cases: vocabularyCases(coverageVocabulary.detail),
    },
    {
      name: "EntityHeroActionID",
      cases: vocabularyCases(coverageVocabulary.heroAction),
    },
    {
      name: "EntityListActionID",
      doc: "The verbs a list row or selection may offer: declared `list.extraActions` and the kernel ones.",
      cases: vocabularyCases(coverageVocabulary.listAction),
    },
    {
      name: "EntityDetailSlotID",
      cases: vocabularyCases(coverageVocabulary.detailSlot),
    },
    {
      name: "ImplementedDetailSlotID",
      doc: "The detail slots `native-coverage.ts` marks `implemented`. `DetailSlotRegistry` draws a custom\nview for some and the server-composed report (the `ReportSlot` of the same raw value) for the rest.",
      cases: vocabularyCases(
        idsWithStatus(nativeCoverageJSON.detailSlot, "implemented"),
      ),
    },
    {
      name: "CollectionActionID",
      doc: "The verbs a report `records` block offers; each has a plan in `native-coverage.json`'s\n`collectionActionPlan` that `HeroActionRunner` executes.",
      cases: vocabularyCases(COLLECTION_ACTIONS),
    },
    {
      name: "NativeFlowID",
      doc: "Native flows a plan presents (`NATIVE_FLOWS` in `native-coverage.ts`); the app switches over every case.",
      cases: vocabularyCases(NATIVE_FLOWS),
    },
    {
      name: "SectionActionID",
      doc: "Finance verbs a report's `records` block may offer; `packages/schemas/src/entity-section-actions.ts`.",
      cases: vocabularyCases(coverageVocabulary.sectionAction),
    },
    {
      name: "EntityListSlotID",
      cases: vocabularyCases(coverageVocabulary.listSlot),
    },
    {
      name: "ImplementedListSlotID",
      doc: "The list slots `native-coverage.ts` marks `implemented`. `ListSlotRegistry` switches over\nevery case, so the compiler holds the registry to the declarations.",
      cases: vocabularyCases(
        idsWithStatus(nativeCoverageJSON.listSlot, "implemented"),
      ),
    },
    {
      name: "WayfindingDomain",
      doc: "The wayfinding lines, from `WAYFINDING_DOMAINS` in the entity definitions.",
      cases: vocabularyCases(WAYFINDING_DOMAINS),
    },
    {
      name: "ListPresentationChoice",
      doc: "The shared List / Cards / Compact control. Compact keeps the Cards URL view.",
      cases: swiftPresentationChoices.map((choice) => ({
        name: swiftCaseName(choice.swiftCase),
        raw: choice.swiftCase,
        label: choice.label,
      })),
    },
    {
      name: "DevicePlatform",
      doc: "The `Device.platform` options a native install reports.",
      cases: vocabularyCases(devicePlatforms),
    },
  ];
  return [
    {
      relativePath:
        "apps/apple/CubbyKit/Sources/CubbyKit/Generated/EntityDescriptors.swift",
      source: `${renderManifestWire()}\n${renderManifestWireDecoders()}\n`,
    },
    {
      relativePath:
        "apps/apple/CubbyKit/Sources/CubbyAPISupport/Generated/EntityKey.swift",
      source:
        generatedHeader +
        "// swift-format-ignore-file\n\n" +
        renderVocabularyEnum({
          name: "EntityKey",
          doc: "Every declared entity, keyed as the manifest spells it. The generated client's\n`Entity` schema is this enum (the shared native codec mapping).",
          cases: vocabularyCases(entities.map(({ key }) => key)),
        }),
    },
    {
      relativePath:
        "apps/apple/CubbyKit/Sources/CubbyKit/Generated/EntityVocabulary.swift",
      source:
        generatedHeader +
        "// swift-format-ignore-file\n\n" +
        vocabularyEnums.map(renderVocabularyEnum).join("\n"),
    },
    {
      // Apart from the vocabulary, which targets without `EntityKey` compile.
      relativePath:
        "apps/apple/CubbyKit/Sources/CubbyKit/Generated/RecordSectionKey.swift",
      source:
        generatedHeader +
        "// swift-format-ignore-file\n\n" +
        renderRecordSectionKeys(entities, anchors),
    },
    {
      relativePath:
        "apps/apple/CubbyKit/Sources/CubbyKit/Generated/native-coverage.json",
      source: `${JSON.stringify(nativeCoverageJSON)}\n`,
    },
  ];
};
