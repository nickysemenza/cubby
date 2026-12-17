import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import type { ShortcodeType } from "@cubby/schemas/values/shortcode";
import type { z } from "zod";
import type { ConnectedView } from "./connected-view-definitions";
import type { Entity } from "./entity-core";
import type { FilterKind } from "./entity-definitions/definition/primitives";
import type { EntityDescriptor } from "./entity-manifest";
import type {
  EntityFilterDescriptorMetadata,
  GeneratedChain,
  GeneratedEntityFieldModel,
  GeneratedGroupChoice,
  GeneratedInherit,
  GeneratedListField,
  GeneratedListFieldPresentation,
  GeneratedListScope,
  GeneratedRowSet,
} from "./entity-projection-types";
import type { EntitySummary } from "./entity-summary-types";
import type {
  GeneratedAuditFieldMap,
  GeneratedEditableEntity,
  GeneratedListTermKey,
  GeneratedPluralEntity,
  GeneratedSortableEntity,
} from "./generated/entity-literal-types.gen";
import type { RelatedViewDefinition, RelatedViewKey } from "./related-view";
import type { StructuredValueSchema } from "./structured-value-schema";

export type StoredResultSchemas = Readonly<Record<string, z.ZodType>>;
export type TypeMap<T> = T;

type BrowserFilterExpandRule =
  | "dateRange"
  | "expenseCount"
  | "vendorPurchases"
  | "latestPurchaseDate"
  | "verifiedDate"
  | "productPurchaseDate"
  | "productTask"
  | "taskDue"
  | "postedDate"
  | "createdDate"
  | "updatedDate";

type BrowserFilterOption = {
  readonly value: string;
  readonly label: string;
  readonly meta?: boolean;
  readonly role?: string;
  readonly color?: string;
  readonly glyph?: CrossPlatformIconName;
  readonly patch?: Readonly<
    Record<string, string | number | boolean | readonly string[] | null>
  >;
  readonly [key: string]: unknown;
};

export type BrowserFilterDescriptor = Omit<
  EntityFilterDescriptorMetadata,
  | "kind"
  | "options"
  | "optionsRef"
  | "expandRef"
  | "brandRef"
  | "optionSource"
  | "icon"
> & {
  readonly kind: FilterKind;
  readonly icon: CrossPlatformIconName;
  readonly options: readonly BrowserFilterOption[] | null;
  readonly expandRule: BrowserFilterExpandRule | null;
  readonly brand: {
    readonly entity: ShortcodeType;
    readonly optionsKind?:
      | "locationWithInventory"
      | "ingredientWithProduct"
      | "locationIdentityProduct";
  } | null;
  readonly optionSource:
    | {
        readonly kind: "entity";
        readonly entity: Entity;
        readonly optionsKind?:
          | "locationWithInventory"
          | "ingredientWithProduct"
          | "locationIdentityProduct";
      }
    | {
        readonly kind: "relation";
        readonly relationKey: string;
        readonly entity: Entity;
      }
    | { readonly kind: "fixed" }
    | null;
};

type GeneratedListSubtreeEntry = {
  readonly key: string;
  readonly default: boolean;
};

type GeneratedListMetricEntry = {
  readonly key: string;
  readonly label: string;
  readonly format: "currency" | "signedCurrency" | "count" | "number";
};

type GeneratedListEvidenceMetricEntry = {
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly format: "currency" | "integer";
  readonly unit: string;
  readonly summary: boolean;
  readonly rows: string;
  readonly identity: string;
  readonly value: string;
  readonly where?: string;
  readonly bindings: Readonly<Record<string, string>>;
};

type GeneratedListHierarchy = {
  readonly parentField: string;
  readonly maxDepth: number;
  readonly column: string;
};

type EntityMetadataListFields = {
  readonly presentation: Readonly<
    Record<string, GeneratedListFieldPresentation>
  >;
  readonly grouping: readonly GeneratedGroupChoice[];
  readonly hierarchy: GeneratedListHierarchy | null;
  readonly subtree: Readonly<Record<string, GeneratedListSubtreeEntry>>;
  readonly metrics: readonly GeneratedListMetricEntry[];
};

type EntitySortMetadata = {
  readonly fields: readonly string[];
  readonly default: string;
  readonly direction: "asc" | "desc";
};

type EntityEditIntentsMetadata = {
  readonly fields: Readonly<Record<string, readonly string[]>>;
  readonly create: readonly string[];
  readonly update: readonly string[];
  readonly required: Readonly<Record<string, readonly string[]>>;
};

export type EntityMetadataSlice<E extends Entity = Entity> = {
  readonly entity: E;
  readonly dependencies: readonly Entity[];
  readonly descriptor: EntityDescriptor;
  readonly summary: Omit<EntitySummary, "plural"> & {
    readonly plural: E extends GeneratedPluralEntity ? string : string | null;
  };
  readonly fields: GeneratedEntityFieldModel<Entity, GeneratedAuditFieldMap[E]>;
  readonly envelopeFields: readonly string[];
  readonly relatedViews: readonly (RelatedViewDefinition & {
    readonly key: RelatedViewKey;
  })[];
  readonly connections: {
    readonly views: readonly ConnectedView[];
    readonly context: readonly ConnectedView[];
  };
  readonly filterDescriptors: readonly BrowserFilterDescriptor[];
  readonly createDefaults: Readonly<Record<string, unknown>>;
  readonly structuredSchemas: Readonly<Record<string, StructuredValueSchema>>;
  readonly listFields: EntityMetadataListFields;
  readonly sort: E extends GeneratedSortableEntity
    ? EntitySortMetadata
    : EntitySortMetadata | null;
  readonly editIntents: E extends GeneratedEditableEntity
    ? EntityEditIntentsMetadata
    : EntityEditIntentsMetadata | null;
};

export type GeneratedEntityFieldModelMap = {
  readonly [E in Entity]: GeneratedEntityFieldModel<
    Entity,
    GeneratedAuditFieldMap[E]
  >;
};

type GeneratedEntityListFieldsEntry = {
  readonly evidenceMetrics: readonly GeneratedListEvidenceMetricEntry[];
  readonly derived: Readonly<Record<string, GeneratedListField>>;
  readonly rows: Readonly<Record<string, GeneratedRowSet>>;
  readonly terms: Readonly<Record<string, GeneratedListTermKey>>;
  readonly inherit: Readonly<Record<string, GeneratedInherit>>;
  readonly chains: Readonly<Record<string, GeneratedChain>>;
  readonly hierarchy: GeneratedListHierarchy | null;
  readonly subtree: Readonly<Record<string, GeneratedListSubtreeEntry>>;
  readonly grouping: readonly GeneratedGroupChoice[];
  readonly metrics: readonly GeneratedListMetricEntry[];
  readonly scope: readonly string[];
  readonly scopes: Readonly<Record<string, GeneratedListScope>>;
  readonly filterUrlKeys: readonly string[];
};

export type GeneratedEntityListFields = Readonly<
  Record<Entity, GeneratedEntityListFieldsEntry>
>;

export type GeneratedStoredDerivedEntry = {
  readonly entity: Entity;
  readonly key: string;
  readonly table: string | null;
  readonly type: string;
  readonly publishes: "derivedValue" | "ownTable";
  readonly stored: Readonly<Record<string, unknown>>;
};

export type EntityRosterData = Record<
  Entity,
  {
    singular: string;
    plural: string | null;
    /** The registry icon named by the entity key (`packages/schemas/src/values/icons.ts`). */
    icon: CrossPlatformIconName;
    icons: { emoji: string };
    domain: string | null;
    titleField: string;
    recordIconEntityField: string | null;
    recordEmojiField: string | null;
    recordQualifierField: string | null;
    /**
     * The one fact a record pill may carry: the first `list.rail` field when
     * its value explains itself without a column header (money, a date).
     */
    recordFact: {
      field: string;
      format: "currency" | "date" | "timestamp";
    } | null;
    recordGlyph: {
      field: string;
      glyphs: Readonly<Record<string, CrossPlatformIconName>>;
    } | null;
    merge: boolean;
    /** `specialized`: web merges through its own flow, not the generic kernel dialog. */
    mergeFlow: "generic" | "specialized";
    graph: boolean;
    shortcodePrefix: string | null;
    browserRoutes: boolean;
    hasImages: boolean;
    imageStorage: false | "gallery" | "cover" | "logo";
    /** Review families this entity declares. */
    suggestionFamilies: readonly string[];
    searchable: boolean;
    embeddable: boolean;
    auditable: boolean;
    countable: boolean;
    displayImages: boolean;
  }
>;
