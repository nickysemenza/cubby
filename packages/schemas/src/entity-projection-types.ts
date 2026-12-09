import type { compileEnumOptions } from "@cubby/shared/enum-palette";
import type { Entity } from "./entity-core";
import type { RelationshipPathStep } from "./entity-integrity";
import type {
  EntityDeclarationMetadata,
  CompiledEntityPresentation,
  EntityFieldControlKind,
  EntityFieldKind,
  EntityFieldModelMetadata,
} from "./entity-definitions/definition";

/** Declaration shapes remain schema-derived; only compiled presentation is projected below. */
type ReadonlyMetadata<T> = { readonly [K in keyof T]: ReadonlyMetadata<T[K]> };
type DeclaredField = ReadonlyMetadata<
  EntityFieldModelMetadata["fields"][number]
>;
type DeclaredControl = NonNullable<DeclaredField["control"]>;
type DeclaredOption = NonNullable<DeclaredControl["options"]>[number];
type CompiledFieldOption = ReturnType<
  typeof compileEnumOptions<DeclaredOption>
>[number];
// Built-in display projections may provide labels and color without a control glyph.
type DisplayFieldOption = Omit<DeclaredOption, "color"> & { color?: string };
type CompiledControl = Omit<DeclaredControl, "options"> & {
  options: readonly CompiledFieldOption[] | null;
};

type DeclaredDisplay = DeclaredField["display"];
/**
 * Every declared display fact passes through, so a new key needs no edit here.
 * Only what the compiler resolves or omits when unset is restated.
 */
type CompiledFieldDisplay = Omit<
  DeclaredDisplay,
  | "list"
  | "detail"
  | "valueOptions"
  | "optionRole"
  | "optionColor"
  | "optionGlyph"
  | "columnGroup"
  | "columnBar"
  | "detailLabelPath"
  | "itemsPath"
> & {
  list: boolean;
  detail: boolean;
  detailOrder: number | null;
  valueOptions: readonly DisplayFieldOption[] | null;
  columnGroup?: string;
  columnBar?: boolean;
  detailLabelPath?: string;
  itemsPath?: string;
};

/** @public Re-exported by generated modules. */
export type GeneratedEntityFieldKind = EntityFieldKind;

type GeneratedEntityFieldResolutionValue =
  | string
  | number
  | boolean
  | null
  | readonly GeneratedEntityFieldResolutionValue[]
  | GeneratedEntityFieldResolutionObject;
interface GeneratedEntityFieldResolutionObject {
  readonly [key: string]: GeneratedEntityFieldResolutionValue;
}

export type GeneratedEntityFieldProvenance<E extends string = Entity> = {
  kind: "reference" | "relation" | "derived";
  sources: readonly {
    entity: E | null;
    label: string | null;
    relation: string | null;
  }[];
};

export type GeneratedEntityFieldModel<E extends string = Entity> = {
  fields: readonly {
    key: DeclaredField["key"];
    kind: DeclaredField["kind"];
    dateRange: DeclaredField["dateRange"];
    nullable: DeclaredField["nullable"];
    requiredOnCreate: boolean;
    label: string;
    description: DeclaredField["description"];
    readKey: string | null;
    storedKey: NonNullable<DeclaredField["storedKey"]> | null;
    /** Path inside the stored result; absent for a whole-value snapshot. */
    storedPath: readonly string[] | null;
    storedProjection?: true;
    reference: DeclaredField["reference"];
    explanation: DeclaredField["explanation"];
    resolution: {
      reset: Readonly<Record<string, GeneratedEntityFieldResolutionValue>>;
      resetSource?: NonNullable<DeclaredField["resolution"]>["resetSource"];
      inheritMode?: NonNullable<
        NonNullable<DeclaredField["resolution"]>["inherit"]
      >["mode"];
      none: Readonly<
        Record<string, GeneratedEntityFieldResolutionValue>
      > | null;
      redundancy: "eligible" | "intentional";
      confirm: Readonly<
        Record<string, GeneratedEntityFieldResolutionValue>
      > | null;
      labels: { none?: string; unresolved?: string } | null;
    } | null;
    provenance: GeneratedEntityFieldProvenance<E> | null;
    collection?: DeclaredField["collection"];
    control: CompiledControl | null;
    display: CompiledFieldDisplay;
  }[];

  storage: readonly {
    key: string;
    column: string;
    kind: GeneratedEntityFieldKind;
    nullable: boolean;
    default: "none" | "generated" | "now" | "literal";
    defaultValue: unknown;
    reference: string | null;
    specialized: string | null;
  }[];

  create: readonly string[];

  update: readonly string[];

  bulk: readonly string[];

  audit: readonly string[];

  output: readonly string[];

  research?: { readonly fillFields: readonly string[] };
};

/**
 * A declared correlated aggregate over a relation path. `column` is the
 * terminal stored column a `sum`/`min`/`max` reads (null for `count`);
 * `absent` lists terminal columns that must be NULL.
 */
type GeneratedRollup<E extends string = Entity> = {
  readonly aggregate: "count" | "sum" | "min" | "max";
  readonly path: string;
  readonly steps: readonly RelationshipPathStep[];
  readonly target: E;
  readonly column: string | null;
  readonly absent: readonly string[];
};

/**
 * The `PHASE_GROUPING_KEY` value `presentation.state` compiles: the state
 * field's option values per declared phase, and the keys the needs and
 * finished-window tests read. Values outside `needs` and `active` are
 * finished, `older` once `recentBy` is more than `recentDays` days ago.
 */
export type GeneratedPhase = {
  readonly state: string;
  readonly needs: readonly string[];
  readonly active: readonly string[];
  readonly stalled: string | null;
  readonly recentBy: string | null;
  readonly recentDays: number | null;
};

export type GeneratedListField<E extends string = Entity> =
  | {
      readonly shape: "via";
      readonly requiresResult?: string;
      readonly path: string;
      readonly steps: readonly RelationshipPathStep[];
      readonly target: E;
      readonly terminal:
        | { readonly kind: "record"; readonly titleColumn: string | null }
        | {
            readonly kind: "field";
            readonly column: string;
            readonly fieldKind: string;
          };
      readonly many: boolean;
      readonly sort: string | null;
      readonly group: string | null;
    }
  | {
      readonly shape: "rows";
      readonly requiresResult?: string;
      readonly path: string;
      readonly rows: string;
      readonly terminal:
        | {
            readonly kind: "column";
            readonly column: string;
            readonly fieldKind: string | null;
            readonly options: GroupOptions;
          }
        | {
            readonly kind: "record";
            readonly target: E;
            readonly titleColumn: string | null;
            readonly column: string | null;
          };
      readonly sort: string;
      readonly group: string | null;
    }
  | {
      readonly shape: "value";
      readonly type:
        | "text"
        | "number"
        | "date"
        | "dateInterval"
        | "boolean"
        | "enum";
      readonly options: readonly string[] | null;
      readonly sort: null;
      readonly group: string | null;
      /** Compiled from a `rollup` declaration; the repository passes no SQL. */
      readonly rollup?: GeneratedRollup<E>;
      /** Compiled from `presentation.state`; the repository passes no SQL. */
      readonly phase?: GeneratedPhase;
      /** Compiled from a field's `resolution.inherit`: whether the row's own
       * value decides it. The repository passes no SQL. */
      readonly inheritance?: { readonly field: string };
      readonly fromResult?: {
        readonly key: string;
        readonly path: readonly string[];
      };
      readonly requiresResult?: string;
    }
  | {
      readonly shape: "predicate";
      readonly predicate:
        | "text"
        | "multiselect"
        | "idMulti"
        | "boolean"
        | "presence"
        | "range";
      readonly options: readonly string[] | null;
      readonly reason: string;
      readonly requiresResult?: string;
      readonly sort: string;
      readonly group: string;
    };

export type GeneratedRowSet<E extends string = Entity> = {
  readonly label: string;
  readonly storage:
    | {
        readonly kind: "path";
        readonly steps: readonly RelationshipPathStep[];
        readonly where: Readonly<Record<string, string>>;
      }
    | {
        readonly kind: "json";
        readonly column: string;
        readonly keys: readonly string[];
      }
    | {
        readonly kind: "relation";
        readonly steps: readonly RelationshipPathStep[];
        readonly target: E;
      }
    | {
        readonly kind: "repository";
        readonly columns: Readonly<Record<string, E | null>>;
        readonly connections: readonly string[];
        readonly types: Readonly<Record<string, string>>;
      };
};

type InheritHop<E extends string = Entity> = {
  readonly field: string;
  readonly column: string;
  readonly target: E;
};

export type GeneratedInherit<E extends string = Entity> = {
  readonly column: string;
  readonly reference: E | null;
  readonly empty: "array" | null;
  readonly mode: {
    readonly column: string;
    readonly inherit: string;
    readonly none: readonly string[];
    readonly explicitIfSet: boolean;
  } | null;
  readonly from: readonly (
    | {
        readonly kind: "hierarchy";
        readonly parentColumn: string;
        readonly maxDepth: number;
        readonly whileSame: {
          readonly field: string;
          readonly column: string;
        } | null;
      }
    | {
        readonly kind: "effective";
        readonly when?: {
          readonly column: string;
          readonly value: string;
        } | null;
        readonly hops: readonly InheritHop<E>[];
        readonly field: string;
        readonly column: string;
      }
  )[];
};

/** One compiled rung of a field's `resolution.chain`: the record it reads
 * (reached through `hops` from the row, walking `hierarchy` when set), the
 * stored column read there, and what an explanation shows when it decides. */
export type GeneratedChainRung<E extends string = Entity> = {
  readonly key: string;
  readonly hops: readonly InheritHop<E>[];
  readonly entity: E;
  readonly hierarchy: {
    readonly parentColumn: string;
    readonly maxDepth: number;
  } | null;
  readonly field: string;
  readonly column: string;
  readonly reference: E | null;
  readonly label: string;
  readonly labelWhen: {
    readonly column: string;
    readonly value: string;
    readonly label: string;
  } | null;
  readonly blocks: boolean;
  readonly explains: E;
};

export type GeneratedChain<E extends string = Entity> = {
  readonly rungs: readonly GeneratedChainRung<E>[];
};

type GroupOptions =
  | readonly { readonly value: string; readonly label: string }[]
  | null;

/** Compiled operation admission; renderers never infer eligibility from a label. */
export type GeneratedListOperation =
  | {
      readonly supported: true;
      readonly key: string;
      readonly description: string | null;
    }
  | { readonly supported: false; readonly reason: string };

export type GeneratedListFieldPresentation<E extends string = Entity> = {
  readonly label: string;
  readonly description: string | null;
  readonly target: E | null;
  readonly valueType: NonNullable<DeclaredDisplay["value"]>["kind"];
  readonly cardinality: "one" | "many";
  readonly sort: GeneratedListOperation;
  readonly group: GeneratedListOperation & {
    readonly valueType: NonNullable<DeclaredDisplay["value"]>["kind"];
    readonly target: E | null;
  };
  readonly filter: GeneratedListOperation & { readonly label: string };
};

export type GeneratedGroupChoice<E extends string = Entity> = {
  readonly key: string;
  /** Menu eligibility is separate from accepting a stable saved-view key. */
  readonly listed: boolean;
  readonly label: string;
  readonly noValueLabel: string;
  readonly reason: string | null;
  readonly value:
    | {
        readonly kind: "column";
        readonly column: string;
        readonly options: GroupOptions;
      }
    | {
        readonly kind: "relatedRecord";
        readonly relationKey: string;
        readonly target: E;
        readonly titleColumn: string | null;
      }
    | {
        readonly kind: "rowRecord";
        readonly rows: string;
        readonly path: string;
        readonly column: string | null;
        readonly target: E;
        readonly titleColumn: string | null;
      }
    | {
        /** A repository scalar supplies the canonical target UUID. */
        readonly kind: "projectedRecord";
        readonly field: string;
        readonly target: E;
        readonly titleColumn: string | null;
      }
    | {
        readonly kind: "record";
        readonly steps: readonly RelationshipPathStep[];
        readonly target: E;
        /**
         * Null reads the canonical repository title instead of a physical column.
         * @public Re-exported by generated modules.
         */
        readonly titleColumn: string | null;
      }
    | {
        readonly kind: "field";
        readonly steps: readonly RelationshipPathStep[];
        readonly target: E;
        readonly column: string;
        readonly options: GroupOptions;
      }
    | { readonly kind: "derived"; readonly options: GroupOptions }
    | null;
  readonly filter: {
    readonly columnId: string;
    readonly noValue: boolean;
    readonly subtree: string | null;
  } | null;
  readonly levels: number;
  readonly levelReason: string | null;
  readonly multiple: boolean;
  readonly dateKind: "date" | "timestamp" | null;
  readonly buckets: readonly ("day" | "week" | "month" | "quarter" | "year")[];
};

export type GeneratedListScope<E extends string = Entity> = {
  readonly filters: E;
  readonly via: Extract<GeneratedListField<E>, { shape: "via" | "rows" }>;
};

export type EntityInspectorMetadata = CompiledEntityPresentation & {
  singular: string;

  plural: string | null;

  shortcodePrefix: string | null;

  searchable: boolean;

  primarySearch: { key: string; placeholder: string } | null;

  browserRouted: boolean;

  auditable: boolean;
  backgroundResultAlert?: {
    amountField?: string;
    group?: { entity: string; field: string };
  } | null;

  hasImages: boolean;

  imageStorage: false | "gallery" | "cover" | "logo";

  displayImages: boolean;

  countable: boolean;

  kernelActions: readonly (
    | "get"
    | "list"
    | "search"
    | "create"
    | "update"
    | "bulkUpdate"
    | "delete"
    | "merge"
    | "resolve"
  )[];

  filterUrlKeys: readonly string[];

  filterDescriptors: readonly EntityFilterDescriptorMetadata[];

  mcpOperations: readonly (
    | "get"
    | "list"
    | "search"
    | "create"
    | "update"
    | "delete"
    | "bulkUpdate"
    | "merge"
  )[];

  mcpOwner: "kernel" | "workflow" | null;

  lifecycle: {
    softDelete: boolean;
    delete: { mode: "soft" | "hard"; bulk: boolean } | null;
    merge: boolean;
    bulkUpdate: { fields: readonly string[] } | null;
  };

  operationOwners: {
    delete: "kernel" | "workflow" | null;
    merge: "kernel" | "workflow" | null;
  };

  sourceRefs: {
    create?: string;
    update?: string;
    output: string;
    list: string;
    detail: string;
    mcpOutput: string;
    mcpList: string;
    mcpDetail: string;
  } | null;

  ports: EntityPortSourceRoster;

  references: readonly Entity[];
};

type EntityPortSourceRef = { module: string; export: string };

type EntityInspectorOptionValue =
  | string
  | number
  | boolean
  | null
  | Readonly<{ phosphor: string; sfSymbol: string }>
  | Readonly<{
      targets: string;
      exclusions: string;
      effects: string;
      dependencies: string;
      cost: string;
      recovery: string;
    }>;

/** A filter option, with the patch its preset value expands to. */
type EntityFilterOptionMetadata = Readonly<
  Record<
    string,
    | EntityInspectorOptionValue
    | Readonly<
        Record<string, string | number | boolean | readonly string[] | null>
      >
  >
>;

type EntityFilterDescriptorMetadata = {
  columnId: string;
  field: string | null;
  urlKey: string;
  kind: string;
  placeholder: string;

  options: readonly EntityFilterOptionMetadata[] | null;
  optionsRef: EntityPortSourceRef | null;
  optionsKey: string | null;
  optionSource?: NonNullable<
    EntityDeclarationMetadata["filters"]
  >["descriptors"][number]["optionSource"];

  label: string | null;
  schemaDescription: string | null;
  deriveSchema: boolean;
  schemaFromRead: boolean;
  brandRef: {
    entity: string;
    optionsKind?:
      | "locationWithInventory"
      | "ingredientWithProduct"
      | "locationIdentityProduct";
  } | null;
  expandRef: EntityPortSourceRef | null;
  schemaRef: EntityPortSourceRef | null;
  stored: { columns: readonly string[]; array: boolean } | null;
  anyOf: readonly { key: string; source: "field" | "derived" }[] | null;
  derived: string | null;
  range: {
    kind: "number" | "date";
    int: boolean;
    nonnegative: boolean;
    describe: { lower: string; upper: string } | null;
  } | null;

  nullable: { field: string; label: string } | null;
  match: { field: string } | null;
  exclude: { field: string } | null;
  subtree: string | null;
  subtreeDefault?: boolean;
  currentMember: boolean;
  singleValue: string | null;
  exclusiveGroup: string | null;
  aliasOf: string | null;
  sentinels: readonly { value: string; label: string }[] | null;

  wire:
    | { kind: "param"; name: string }
    | { kind: "range"; from: string; to: string; presence?: string };
};

type EntityPortSourceRoster = ReadonlyMetadata<
  EntityDeclarationMetadata["extensions"]["ports"]
>;

/** @public Re-exported by generated modules. */
export type GeneratedEntityFieldControlKind = EntityFieldControlKind;
