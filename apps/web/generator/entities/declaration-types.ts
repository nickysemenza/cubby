import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import type { GeneratedEntityFieldModel } from "@cubby/schemas/entity-projection-types";
import type { CompiledEntityListFields } from "./list-field-types.ts";

import type {
  EntityFieldKind,
  EntityStorageDefaultKind,
} from "@cubby/schemas/entity-definitions/definition-constants";
import type {
  CompiledEntityPresentation,
  CompiledSection,
} from "@cubby/schemas/entity-definitions/presentation-types";
import type { ResolvedRecordPage } from "@cubby/schemas/record-page";
import type { RecordPageFacts } from "./record-page.ts";
import type {
  EntityDeclarationMetadata,
  EntityFieldModelMetadata,
} from "@cubby/schemas/entity-definitions/definition";
import { z } from "zod";

import { EntityDeclarationError } from "./source.ts";
export { EntityDeclarationError } from "./source.ts";

export type DeclarationValue =
  | string
  | number
  | boolean
  | null
  | DeclarationObject
  | z.ZodType
  | DeclarationValue[];
export interface DeclarationObject {
  [key: string]: DeclarationValue;
}

export type SourceRef = Readonly<{ module: string; export: string }>;
type ParsedEntityRoute = {
  basePath: string;
  detailParam?: string;
  nativeRead?: "usdaFood";
  create?: "dialog" | "page";
  list: true | null;
  listColumns?: SourceRef;
  listReadProjection?: SourceRef;
  detail: true | null;
};
/** The list-route query parameter(s) a filter descriptor binds to. */
type FilterWire =
  | Readonly<{ kind: "param"; name: string }>
  | Readonly<{ kind: "range"; from: string; to: string; presence?: string }>;
/** Public entity filter values are always shortcodes. */
type IdentifierRef = Readonly<{
  entity: string;
  optionsKind?:
    | "locationWithInventory"
    | "ingredientWithProduct"
    | "locationIdentityProduct";
}>;
export type FilterDescriptor = Readonly<{
  columnId: string;
  field: string | null;
  urlKey: string;
  kind: "text" | "multiselect" | "presence" | "boolean" | "idMulti" | "range";
  placeholder: string;
  options:
    | readonly Readonly<{
        value: string;
        label: string;
        meta?: boolean;
        color?: string;
        role?: "status" | "category";
        glyph?: CrossPlatformIconName;
        expand?: Readonly<Record<string, string | number | boolean>>;
      }>[]
    | null;
  optionsRef: SourceRef | null;
  optionsKey: string | null;
  optionSource?: Readonly<{ kind: "relation"; relationKey: string }>;
  label: string | null;
  icon?: CrossPlatformIconName;
  schemaDescription: string | null;
  deriveSchema: boolean;
  schemaFromRead: boolean;
  brandRef: IdentifierRef | null;
  expandRef: SourceRef | null;
  schemaRef: SourceRef | null;
  stored: Readonly<{ columns: readonly string[]; array: boolean }> | null;
  /**
   * The list fields a text filter matches any of: a stored model field or a
   * `model.derived` key (`via` or a text value).
   */
  anyOf:
    | readonly Readonly<{ key: string; source: "field" | "derived" }>[]
    | null;
  /**
   * The `model.derived` key the filter compiles through (`columnId` unless
   * the declaration names another), or null for a stored/hand-written filter.
   */
  derived: string | null;
  range: Readonly<{
    kind: "number" | "date";
    int: boolean;
    nonnegative: boolean;
    describe: Readonly<{ lower: string; upper: string }> | null;
  }> | null;
  /** The Any value / No value request key (`presenceFilter`). */
  nullable: Readonly<{ field: string; label: string }> | null;
  /** The Match all request key of a multi-valued compiled filter. */
  match: Readonly<{ field: string }> | null;
  /** The Exclude request key of a value filter ("is not"). */
  exclude: Readonly<{ field: string }> | null;
  /** The generated "Include sub-…" toggle's request key. */
  subtree: string | null;
  subtreeDefault?: boolean;
  /** Accepts `@me` (ADR 0018). */
  currentMember: boolean;
  /** The declared reason this filter accepts one value, not an any-of. */
  singleValue: string | null;
  /** Single-value scopes that share one value between them. */
  exclusiveGroup: string | null;
  /**
   * The list-column filter this one duplicates (the same request field
   * under an older deep-link key); the URL codec reads it into that state.
   */
  aliasOf: string | null;
  sentinels: readonly Readonly<{ value: string; label: string }>[] | null;
  wire: FilterWire;
  /**
   * The declared `listTermExpanders` key of a text filter; server-only, so
   * `compileListFields` moves it into `listFields.terms`.
   */
  terms?: string;
}>;
/**
 * A date range filter's bound keys, which accept relative date tokens and
 * the `from..to` bounds value: a range declared `date`, or the From/To wire
 * names `filterWire` gives dates (numbers bind Min/Max). Null for any other
 * filter.
 */
export const dateRangeBounds = (
  descriptor: FilterDescriptor,
): Readonly<{ from: string; to: string; presence?: string }> | null => {
  if (descriptor.kind !== "range" || descriptor.wire.kind !== "range")
    return null;
  const { from, to } = descriptor.wire;
  const dates =
    descriptor.range === null
      ? from.endsWith("From") && to.endsWith("To")
      : descriptor.range.kind === "date";
  return dates
    ? {
        from,
        to,
        ...(descriptor.wire.presence
          ? { presence: descriptor.wire.presence }
          : {}),
      }
    : null;
};

export type EntityPorts = Readonly<
  EntityDeclarationMetadata["extensions"]["ports"]
>;
type RelationList = Pick<
  RelationMutation,
  "entity" | "relation" | "rowSchema" | "adapter"
>;
export type RelationMutation = Readonly<{
  entity: string;
  relation: string;
  target: string;
  source: string;
  itemSchema: SourceRef;
  rowSchema: SourceRef;
  adapter: SourceRef;
  audiences: readonly ("browser" | "mcp")[];
}>;
type OperationOwner = "kernel" | "workflow" | null;
type EntityFieldResolutionValue =
  | string
  | number
  | boolean
  | null
  | readonly EntityFieldResolutionValue[]
  | EntityFieldResolutionObject;
interface EntityFieldResolutionObject {
  readonly [key: string]: EntityFieldResolutionValue;
}
type ProjectedEntityField = GeneratedEntityFieldModel<string>["fields"][number];
export type EntityField = Readonly<
  Omit<ProjectedEntityField, "requiredOnCreate" | "resolution" | "icon"> & {
    resolution: Readonly<{
      reset?: Readonly<Record<string, EntityFieldResolutionValue>>;
      resetSource?: NonNullable<
        ProjectedEntityField["resolution"]
      >["resetSource"];
      none: Readonly<Record<string, EntityFieldResolutionValue>> | null;
      redundancy: "eligible" | "intentional";
      confirm: Readonly<Record<string, EntityFieldResolutionValue>> | null;
      labels: Readonly<{
        none?: string;
        unresolved?: string;
        default?: string;
      }> | null;
      inherit?: EntityFieldInherit;
      chain?: EntityFieldChain;
    }> | null;
    validation: Readonly<{
      read: z.ZodType | null;
      create: z.ZodType | null;
      update: z.ZodType | null;
    }>;
  }
>;

type EntityFieldInherit = Readonly<{
  mode?: Readonly<{
    field: string;
    inherit: string;
    none?: readonly string[];
    explicitIfSet?: true;
  }>;
  from: readonly (
    | "hierarchy"
    | Readonly<{ hierarchy: Readonly<{ whileSame: string }> }>
    | Readonly<{
        path: string;
        when?: Readonly<{ field: string; value: string }>;
      }>
  )[];
}>;

type EntityFieldChain = Readonly<{
  rungs: readonly Readonly<{
    key: string;
    reads: string;
    hierarchy?: true;
    field: string;
    label: string;
    labelWhen?: Readonly<{
      field: string;
      value: string;
      label: string;
    }>;
    blocks?: true;
    explain?: "record" | "reference";
  }>[];
}>;

export type EntityStorageField = Readonly<{
  key: string;
  column: string;
  kind: EntityFieldKind;
  nullable: boolean;
  default: EntityStorageDefaultKind;
  defaultValue: DeclarationValue;
  reference: string | null;
  referenceOptions?: Readonly<{
    onDelete?:
      | "cascade"
      | "restrict"
      | "no action"
      | "set null"
      | "set default";
    column: string;
    onUpdate?:
      | "cascade"
      | "restrict"
      | "no action"
      | "set null"
      | "set default";
  }>;
  defaultSql?: string;
  type?: SourceRef & Readonly<{ array?: true }>;
  enumValues?: readonly string[];
  specialized: string | null;
}>;
type EntityFieldModelSort = Readonly<{
  fields: readonly [string, ...string[]];
  default: string;
  direction: "asc" | "desc";
}>;
type EntityEditIntents = Readonly<{
  fields: Readonly<Record<string, readonly string[]>>;
  create: readonly string[];
  update: readonly string[];
  editorFields: readonly string[];
  required: Readonly<Record<string, readonly string[]>>;
}>;
export type EntityFieldModel = Readonly<{
  research?: EntityFieldModelMetadata["research"];
  fields: readonly EntityField[];
  storage: readonly EntityStorageField[];
  create: readonly string[];
  update: readonly string[];
  bulk: readonly string[];
  audit: readonly string[];
  output: readonly string[];
  sort: EntityFieldModelSort | null;
  /** `model.derived`: list fields that are not table columns. */
  derived: Readonly<
    Record<string, EntityFieldModelMetadata["derived"][string]>
  >;
  /** `model.stored`: stored derived values that are not list fields (ADR 0021). */
  stored: Readonly<Record<string, EntityFieldModelMetadata["stored"][string]>>;
  /** `model.rows`: to-many row sets a `via` may start at. */
  rows: Readonly<Record<string, EntityFieldModelMetadata["rows"][string]>>;
  hierarchy: Readonly<{ parentField: string; maxDepth: number }> | null;
  /** `model.grouping`: the Group by choices, compiled in `list-fields.ts`. */
  grouping: readonly string[];
  intents: EntityEditIntents | null;
}>;
/** An operational column the table stores with no model field. */
export type EntityTableColumn = Readonly<{
  key: string;
  kind:
    | "text"
    | "text-array"
    | "boolean"
    | "identifier"
    | "integer"
    | "timestamp"
    | "timestamptz"
    | "json";
  notNull: boolean;
  defaultValue: string | boolean | null;
  /** An entity key, or `user`. */
  reference: string | null;
  type: SourceRef | null;
}>;
/** SQL with `{columnKey}` placeholders the renderer binds to table columns. */
type EntityTableSql = string;
export type EntityTableIndex = Readonly<{
  name: string;
  unique: boolean;
  using: "btree" | "gin";
  on: readonly Readonly<
    { column: string; desc: boolean } | { sql: EntityTableSql }
  >[];
  where: EntityTableSql | null;
  /**
   * A trigram index keeps no pending list: with one, every search scans the
   * unsorted pending pages and the planner falls back to a sequential scan.
   */
  fastupdate?: false;
}>;
export type EntityTableCheck = Readonly<{
  name: string;
  sql: EntityTableSql;
  /** Verbatim SQL with bare `"column"` identifiers (`sql.raw`), no placeholders. */
  bare: boolean;
}>;
export type EntityTableRelation = Readonly<
  | {
      kind: "one";
      name: string;
      /** A Drizzle table export, or the entity a reference column names. */
      target: Readonly<{ table: string } | { entity: string }>;
      fields: readonly string[];
      references: readonly string[];
      relationName: string | null;
    }
  | {
      kind: "many";
      name: string;
      target: Readonly<{ table: string }>;
      relationName: string | null;
    }
>;
export type CompiledEntityTable = Readonly<{
  /** The SQL table name. */
  name: string;
  /** The Drizzle export (`lowerFirst(name)`): `inventoryEntry`, `product`. */
  exportName: string;
  columns: readonly EntityTableColumn[];
  indexes: readonly EntityTableIndex[];
  checks: readonly EntityTableCheck[];
  foreignKeys: NonNullable<EntityDeclarationMetadata["storage"]>["foreignKeys"];
  uniqueKeys: readonly { name: string; columns: readonly string[] }[];
  relations: readonly EntityTableRelation[];
}>;
export type CompiledPresentation = Omit<CompiledEntityPresentation, "page"> & {
  /** Null until `compileEntityDeclarations` has the whole relation graph. */
  page: ResolvedRecordPage | null;
  /** Declared sections, then derived relation tables. Generator only. */
  pageSections: readonly CompiledSection[];
  /** What this entity alone knows about its page. Generator only. */
  pageFacts: Pick<
    RecordPageFacts,
    | "sameOutput"
    | "leftOut"
    | "headerDraws"
    | "detailFields"
    | "readableFields"
    | "storedUpdates"
  >;
};
/** The resolved page; only a lone `compileEntity` has none. */
export const recordPageOf = (entity: CompiledEntity): ResolvedRecordPage => {
  const { page } = entity.inspector;
  if (page === null)
    throw new EntityDeclarationError(`${entity.key} has no resolved page.`);
  return page;
};
/** The record graph holds an entity with a table and shortcodes. */
export const inEntityGraph = ({
  descriptor,
}: Pick<CompiledEntity, "descriptor">): boolean =>
  descriptor.dbTable !== null && "shortcodePrefix" in descriptor;
export type CompiledEntity = Readonly<{
  key: string;
  overrides: readonly Readonly<{ path: string; value: string }>[];
  shortcode: string | null;
  /** The identifier policy allows a requesting-member filter sentinel. */
  currentMember: boolean;
  /** Names plus the declaration's `presentation` block, passed through as one unit. */
  inspector: Readonly<
    { singular: string; plural: string | null } & CompiledPresentation
  >;
  /** `capabilities.timeline`: how `resources.<entity>.timeline` is served. */
  timeline: "default" | "custom" | null;
  suggestionFamilies: readonly string[];
  /** `capabilities.mergeFlow`: whether web merges through the generic kernel dialog. */
  mergeFlow: "generic" | "specialized";
  /** `capabilities.mergeUndo`: whether merges emit a write receipt and support generic undo. */
  mergeUndo: boolean;
  descriptor: DeclarationObject;
  contract: Readonly<{
    create: SourceRef | null;
    update: SourceRef | null;
    output: SourceRef;
    list: SourceRef;
    detail: SourceRef;
    mcpOutput: SourceRef;
    mcpList: SourceRef;
    mcpDetail: SourceRef;
    embedded: NonNullable<
      NonNullable<EntityDeclarationMetadata["fields"]>["embedded"]
    >;
  }> | null;
  route: Readonly<ParsedEntityRoute> | null;
  filterAudit: boolean;
  filterUrlKeys: readonly string[];
  filterSchema: SourceRef | null;
  filterDescriptors: readonly FilterDescriptor[];
  /** Fields derived from ordinary updates and identity semantics; null without eligible updates. */
  bulkUpdateFields: readonly string[] | null;
  ports: EntityPorts;
  /** The manifest-owned image storage, display, ingress and routing policy. */
  imagePolicy: EntityDeclarationMetadata["capabilities"]["images"];
  relations: EntityDeclarationMetadata["relations"];
  relationMutations: readonly RelationMutation[];
  relationLists: readonly RelationList[];
  lifecycle: Readonly<{
    softDelete: boolean;
    delete: DeclarationValue | null;
    merge: boolean;
    /** `capabilities.lifecycle: "readOnly"` — the kernel serves reads only. */
    readOnly: boolean;
  }>;
  /** `capabilities.resolve`, or null when the entity has no resolve action. */
  resolve: EntityDeclarationMetadata["capabilities"]["resolve"];
  mcpActions: readonly string[];
  operationOwners: Readonly<{
    delete: OperationOwner;
    merge: OperationOwner;
  }>;
  fieldModel: EntityFieldModel;
  /** Raw schema keys the default repository must be able to project. */
  readFields: readonly string[];
  /** `presentation.list.scope`/`scopes` as declared; server-only. */
  listScopes: Readonly<{
    scope: readonly string[];
    scopes: Readonly<
      Record<string, Readonly<{ via: string; filters: string }>>
    >;
  }>;
  /** Compiled `model.derived`, hierarchy, and generated subtree toggles. */
  listFields: CompiledEntityListFields;
  /** The entity's own table, or null for a table-less entity (usda-food). */
  table: CompiledEntityTable | null;
  /** `capabilities.dataQuality`, or null for an unscored entity. */
  dataQuality: EntityDeclarationMetadata["capabilities"]["dataQuality"];
  /** `search.inputs`: related rows a search document reads (ADR 0021). */
  searchKeywords: readonly string[];
  searchInputs: EntityDeclarationMetadata["search"]["inputs"];
  searchResultRole: EntityDeclarationMetadata["search"]["resultRole"];
  /** `capabilities.classificationPolicies`; validated cross-entity. */
  classificationPolicies: EntityDeclarationMetadata["capabilities"]["classificationPolicies"];
  /** `analytics.measures`: entity-declared time-series measures compiled via `readGroupedQuery`. */
  analytics: EntityDeclarationMetadata["analytics"];
}>;

export type { EntityArtifacts } from "../artifacts.ts";

export const isDeclarationObject = (
  value: unknown,
): value is DeclarationObject =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof z.ZodType);

const isNonEmptyString = (value: DeclarationValue): value is string =>
  typeof value === "string" && value.length > 0;

const isBoolean = (value: DeclarationValue): value is boolean =>
  typeof value === "boolean";

export const objectValue = (
  value: unknown,
  context: string,
): DeclarationObject => {
  if (!isDeclarationObject(value)) {
    throw new EntityDeclarationError(`${context} must be an object.`);
  }
  return value;
};

export const required = (
  object: DeclarationObject,
  key: string,
  context: string,
) => {
  if (!(key in object)) {
    throw new EntityDeclarationError(`${context}.${key} is required.`);
  }
  const value = object[key];
  if (value === undefined) {
    throw new EntityDeclarationError(
      `${context}.${key} must not be undefined.`,
    );
  }
  return value;
};

export const stringValue = (
  value: DeclarationValue,
  context: string,
): string => {
  if (!isNonEmptyString(value)) {
    throw new EntityDeclarationError(`${context} must be a non-empty string.`);
  }
  return value;
};

export const booleanValue = (
  value: DeclarationValue,
  context: string,
): boolean => {
  if (!isBoolean(value)) {
    throw new EntityDeclarationError(`${context} must be a boolean.`);
  }
  return value;
};

/**
 * Entities whose gallery comes from `capabilities.images.storage` alone (the
 * attachment edge is derived, not declared): their ordinary writers sync the
 * gallery. An entity that declares its own attachment edge keeps a domain
 * gallery writer.
 */
export const declaredGalleryEntities = new Set<string>();

export const declarationModules = new Map<
  string,
  {
    path: string;
    enumExports: string[];
    readSchemas: {
      output: z.ZodObject;
      list: z.ZodObject;
      detail: z.ZodObject;
    };
    publicReadSchemas: Record<string, z.ZodType>;
    contractReadSchemas?: {
      output: z.ZodObject;
      list: z.ZodObject;
      detail: z.ZodObject;
      mcpOutput: z.ZodObject;
      mcpList: z.ZodObject;
      mcpDetail: z.ZodObject;
    };
  }
>();
