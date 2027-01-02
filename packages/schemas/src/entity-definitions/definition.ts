import pluralize from "pluralize";
import { optionalFieldResolutionsSchema } from "../field-resolution";
import { storedProjectionVersionsSchema } from "../field-envelope";
import { displayImageQualityCheck } from "./data-quality-image";
import type {
  ShortcodeFor,
  ShortcodeType,
} from "@cubby/schemas/values/shortcode";
import { ENTITY_IDENTITIES } from "@cubby/schemas/values/entity-identities";
import { z } from "zod";
import { dataQuality } from "../data-quality-shape";
import { createRelationships, fieldNavigation } from "./relationships";
import { entitySchema } from "../entity-core";
import {
  edgeDefinitionSchema,
  fkEdge,
  resolveFkEdge,
  type DeferredFkEdge,
  type EdgeDefinition,
} from "./edges";
import { entityRelationMetadataSchema } from "./relationship-shape";
import { createSchemaPrimitives } from "./definition/primitives";
import { buildFieldModelSchemas } from "./definition/field-model-schema";
import { buildPresentationSchemas } from "./definition/presentation-schema";
import { buildCapabilitiesSchemas } from "./definition/capabilities-schema";
import { buildStorageFilterSchemas } from "./definition/storage-filter-schema";
import { buildAnalyticsSchemas } from "./definition/analytics-schema";

const IDENTITY_BY_KEY = new Map<string, (typeof ENTITY_IDENTITIES)[number]>(
  ENTITY_IDENTITIES.map((entry) => [entry.key, entry]),
);
const pascalCase = (key: string): string =>
  key
    .split("-")
    .map((segment) => segment[0]!.toUpperCase() + segment.slice(1))
    .join("");
const titleCaseWords = (key: string): string =>
  key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/-/gu, " ")
    .split(/\s+/u)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");
const resolveSingularName = (
  key: string,
  names?: string | { singular?: string; plural?: string | null },
): string =>
  typeof names === "string" ? names : (names?.singular ?? titleCaseWords(key));

const buildMetadataSchemas = () => {
  const p = createSchemaPrimitives();
  const { declaredZodSchema, nonEmptyString, bool, sourceRefMetadataSchema } =
    p;
  const {
    entityFilterDescriptorMetadataSchema,
    entityTableStorageMetadataSchema,
    entityExtensionsMetadataSchema,
  } = buildStorageFilterSchemas(p);
  type InlineFieldFilter = Omit<
    z.input<typeof entityFilterDescriptorMetadataSchema>,
    "columnId"
  >;
  const {
    entityFieldMetadataSchema,
    entityFieldDisplayMetadataSchema,
    entityFieldModelMetadataSchema,
    storageColumn,
    derivedInputSchema,
  } = buildFieldModelSchemas<InlineFieldFilter>(p);
  const {
    entityRouteMetadataSchema,
    entityIdentifiersMetadataSchema,
    entityPresentationMetadataSchema,
  } = buildPresentationSchemas(p);
  const { entityCapabilitiesMetadataSchema, entityContractMetadataSchema } =
    buildCapabilitiesSchemas(p, derivedInputSchema);
  const { entityAnalyticsMetadataSchema } = buildAnalyticsSchemas(p);

  const entityDeclarationMetadataSchema = z
    .strictObject({
      key: nonEmptyString(),
      names: z
        .union([
          nonEmptyString(),
          z.strictObject({
            singular: nonEmptyString().optional(),
            plural: nonEmptyString().nullable().optional(),
          }),
        ])
        .optional(),
      route: entityRouteMetadataSchema.nullable().optional(),
      table: nonEmptyString().nullable().optional(),
      identifiers: entityIdentifiersMetadataSchema.optional(),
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
      filters: z
        .strictObject({
          audit: bool().optional(),
          schema: sourceRefMetadataSchema.nullable().optional(),
          descriptors: z.array(entityFilterDescriptorMetadataSchema),
        })
        .optional()
        .default({ descriptors: [] }),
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
            /**
             * How grouped search places a hit. An `anchor` opens its Product's
             * group, an `activity` folds into it, and a `place` leads when the
             * query names it. Others stand alone.
             */
            resultRole: z.enum(["anchor", "activity", "place"]).optional(),
          }),
        ])
        .optional()
        .default(false)
        .transform((search) => {
          const mode = typeof search === "object" ? search.mode : search;
          return {
            enabled: mode !== false,
            embedding: mode === "semantic",
            inputs: typeof search === "object" ? search.inputs : [],
            resultRole:
              typeof search === "object" ? search.resultRole : undefined,
          };
        }),
      capabilities: entityCapabilitiesMetadataSchema,
      analytics: entityAnalyticsMetadataSchema
        .optional()
        .default({ measures: [] }),
      extensions: entityExtensionsMetadataSchema,
    })
    .transform(({ extensions, ...declaration }, ctx) => {
      const identity = IDENTITY_BY_KEY.get(declaration.key);
      const table =
        declaration.table !== undefined
          ? declaration.table
          : pascalCase(declaration.key);
      const singular = resolveSingularName(declaration.key, declaration.names);
      const plural =
        typeof declaration.names === "object" &&
        declaration.names !== null &&
        declaration.names.plural !== undefined
          ? declaration.names.plural
          : pluralize(singular);
      const names = { singular, plural };
      const rawIdentifiers = declaration.identifiers ?? {};
      const identifiers = {
        ...rawIdentifiers,
        brand:
          rawIdentifiers.brand !== undefined
            ? rawIdentifiers.brand
            : table === null
              ? null
              : `${pascalCase(declaration.key)}Id`,
        shortcode:
          rawIdentifiers.shortcode !== undefined
            ? rawIdentifiers.shortcode
            : (identity?.shortcode ?? null),
      };
      const resolvedCapabilities = resolveEntityCapabilities(
        declaration.capabilities,
        identity?.imageStorage,
        table,
      );
      const rawRoute =
        declaration.route === undefined
          ? entityRouteMetadataSchema.parse({})
          : declaration.route;
      const resolvedBasePath =
        rawRoute === null ? null : (rawRoute.basePath ?? identity?.basePath);
      if (rawRoute !== null && !resolvedBasePath) {
        ctx.addIssue({
          code: "custom",
          path: ["route", "basePath"],
          message: "is required",
        });
        return z.NEVER;
      }
      const { model } = declaration;
      if (model && table) {
        const brand = identifiers.storageBrandOverride ?? identifiers.brand;
        if (!brand) {
          ctx.addIssue({
            code: "custom",
            path: ["identifiers", "brand"],
            message: "is required for a table",
          });
          return z.NEVER;
        }
        model.storage = [
          storageColumn("id", { specialized: `primary-key:${brand}` }),
          storageColumn("shortcode", { specialized: "shortcode" }),
          ...model.storage,
          storageColumn("createdAt"),
          storageColumn("updatedAt", { specialized: "updated-at" }),
          storageColumn("deletedAt"),
        ];
      }
      const { repository, reports, ...ports } = extensions.ports;
      if (
        repository === "stored" &&
        (reports ||
          !table ||
          declaration.search.enabled ||
          resolvedCapabilities.merge)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["extensions", "ports", "repository"],
          message:
            "stored requires a table and no custom search, report or merge operation",
        });
      }
      const inlineFilterDescriptorSchema =
        entityFilterDescriptorMetadataSchema.omit({ columnId: true });
      const inlineDescriptors: z.output<
        typeof entityFilterDescriptorMetadataSchema
      >[] = [];
      const explicitColumnIds = new Set(
        declaration.filters.descriptors.map((desc) => desc.columnId),
      );
      const modelFields = declaration.model?.fields ?? [];
      for (let i = 0; i < modelFields.length; i++) {
        const field = modelFields[i]!;
        if (field.filter === undefined) continue;
        if (explicitColumnIds.has(field.key)) {
          ctx.addIssue({
            code: "custom",
            path: ["model", "fields", i, "filter"],
            message: `duplicates filters.descriptors entry for ${field.key}`,
          });
          return z.NEVER;
        }
        if (field.filter === true) {
          inlineDescriptors.push({ columnId: field.key });
        } else {
          const parsed = inlineFilterDescriptorSchema.safeParse(field.filter);
          if (!parsed.success) {
            for (const issue of parsed.error.issues) {
              ctx.addIssue({
                ...issue,
                path: ["model", "fields", i, "filter", ...issue.path],
              });
            }
            return z.NEVER;
          }
          inlineDescriptors.push({
            ...parsed.data,
            columnId: field.key,
          });
        }
        delete field.filter;
      }
      const descriptors = resolveFilterDescriptors(
        [...inlineDescriptors, ...declaration.filters.descriptors],
        modelFields,
        declaration.filters.schema == null,
      );
      return {
        ...declaration,
        names,
        table,
        identifiers,
        capabilities: resolvedCapabilities,
        filters: {
          ...declaration.filters,
          descriptors,
        },
        extensions: {
          ...extensions,
          ports: {
            ...ports,
            repository:
              repository === null
                ? null
                : {
                    module:
                      repository === "stored"
                        ? `~/server/generated/entity-repository.${declaration.key}.gen`
                        : repository,
                    export: `${declaration.key}Repository`,
                  },
            reports:
              reports && repository
                ? {
                    module: repository.replace(
                      /\/repo(?:\/[^/]+)?$/u,
                      "/repo/report-bindings",
                    ),
                    export: "reportBindings",
                  }
                : null,
          },
        },
        route:
          rawRoute === null
            ? null
            : {
                ...rawRoute,
                basePath: resolvedBasePath!,
                create:
                  rawRoute.create === undefined
                    ? declaration.fields?.create !== null &&
                      declaration.fields !== null &&
                      declaration.model?.intents?.create.includes("capture")
                      ? ("dialog" as const)
                      : undefined
                    : (rawRoute.create ?? undefined),
              },
      };
    });

  return {
    declaration: entityDeclarationMetadataSchema,
    field: entityFieldMetadataSchema,
    fieldDisplay: entityFieldDisplayMetadataSchema,
    fieldModel: entityFieldModelMetadataSchema,
    presentation: entityPresentationMetadataSchema,
  };
};

function resolveEntityCapabilities<
  T extends {
    readonly lifecycle: string;
    readonly images: { readonly storage?: unknown };
    readonly delete?: unknown;
    readonly operationOwners?: unknown;
    readonly merge?: unknown;
    readonly dataQuality?: { readonly displayImage?: boolean } | null;
  },
>(capabilities: T, identityImageStorage: unknown, table: string | null) {
  const resolvedImageStorage =
    capabilities.images.storage ?? identityImageStorage ?? false;
  const resolvedDelete =
    capabilities.delete !== undefined
      ? capabilities.delete
      : capabilities.lifecycle === "readOnly" || table === null
        ? null
        : ({ mode: "soft", bulk: true } as const);
  return {
    ...capabilities,
    images: {
      ...capabilities.images,
      storage: resolvedImageStorage,
    },
    delete: resolvedDelete,
    operationOwners: capabilities.operationOwners ?? {
      delete: resolvedDelete === null ? null : ("kernel" as const),
      merge: capabilities.merge ? ("kernel" as const) : null,
    },
    dataQuality: capabilities.dataQuality
      ? {
          ...capabilities.dataQuality,
          displayImage:
            capabilities.dataQuality.displayImage ??
            resolvedImageStorage !== false,
        }
      : null,
  };
}

function resolveFilterDescriptors<
  D extends {
    readonly columnId: string;
    readonly kind?: unknown;
    readonly brandRef?: unknown;
    readonly deriveSchema?: unknown;
  },
  F extends {
    readonly key: string;
    readonly kind?: string;
    readonly reference?: {
      readonly entity: string;
      readonly multiple?: boolean;
    } | null;
  },
>(
  descriptors: readonly D[],
  fields: readonly F[],
  deriveSchemaDefault: boolean,
) {
  const fieldsByKey = new Map(fields.map((f) => [f.key, f]));
  return descriptors.map((desc) => {
    const modelField = fieldsByKey.get(desc.columnId);
    const kind =
      desc.kind ??
      (modelField?.reference && !modelField.reference.multiple
        ? "idMulti"
        : modelField?.kind === "enum"
          ? "multiselect"
          : modelField?.kind === "boolean"
            ? "boolean"
            : modelField?.kind === "date" ||
                modelField?.kind === "timestamp" ||
                modelField?.kind === "number"
              ? "range"
              : undefined);
    const brandRef =
      desc.brandRef !== undefined
        ? desc.brandRef
        : kind === "idMulti" && modelField?.reference
          ? { entity: modelField.reference.entity }
          : undefined;
    const deriveSchema =
      desc.deriveSchema !== undefined
        ? desc.deriveSchema
        : deriveSchemaDefault
          ? true
          : undefined;
    return {
      ...desc,
      ...(kind !== undefined ? { kind } : {}),
      ...(brandRef !== undefined ? { brandRef } : {}),
      ...(deriveSchema !== undefined ? { deriveSchema } : {}),
    };
  });
}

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
type ReadSchemaFacts<D> = Readonly<{
  ownDataCheck: z.ZodEnum<{ [Id in OwnCheckId<D>]: Id }>;
}>;
type BaseReadFields<D> = {
  storedProjectionVersions: typeof storedProjectionVersionsSchema;
  fieldResolutions: typeof optionalFieldResolutionsSchema;
} & (D extends ReadableDeclaration
  ? ReadFieldSchemas<D>
  : Record<never, never>) &
  (D extends { capabilities: { dataQuality: object } }
    ? { dataQuality: typeof dataQuality }
    : Record<never, never>);
type BaseReadSchema<D> = z.ZodObject<BaseReadFields<D>>;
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
  const imageStorage =
    declaration.capabilities.images?.storage ??
    IDENTITY_BY_KEY.get(declaration.key)?.imageStorage ??
    false;
  const ids = quality
    ? [
        ...quality.checks.map((check) => check.id),
        ...((quality.displayImage ?? imageStorage !== false)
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

type EntityInput = Omit<EntityDeclaration, "relations" | "edges"> & {
  edges?: readonly (EdgeDefinition | DeferredFkEdge)[];
};
type RelationshipInput = EntityDeclaration["relations"];
type DefinedEntity<T> = Omit<T, "relations" | "edges"> & {
  edges: EdgeDefinition[];
  relations: EntityDeclaration["relations"];
};

/** Typed aspect helpers so large entity declarations can split cleanly into sibling modules. */
export const defineEntityPresentation = <
  const T extends EntityDeclaration["presentation"],
>(
  value: T,
): T => value;

export const defineEntityFilters = <
  const T extends EntityDeclaration["filters"],
>(
  value: T,
): T => value;

const GALLERY_ATTACHMENT_COLUMN = "EntityAttachment.entityId";
/** Marks the attachment edge a gallery declaration implies. */
const DERIVED_GALLERY_EDGE_NOTE = "Derived from capabilities.images.storage.";

/**
 * A gallery is a declaration: an entity that stores its own gallery images
 * and declares no attachment edge of its own gets the one every gallery
 * shares, so its edge override, delete policy, and image association follow
 * from `capabilities.images.storage` alone. An entity whose attachments need
 * different wording or a different disposition still declares the edge.
 */
const galleryAttachmentEdge = (
  declaration: EntityInput,
  edges: readonly EdgeDefinition[],
): EdgeDefinition[] => {
  const storage =
    declaration.capabilities?.images?.storage ??
    IDENTITY_BY_KEY.get(declaration.key)?.imageStorage ??
    false;
  if (storage !== "gallery") return [];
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
  const noun = resolveSingularName(
    declaration.key,
    declaration.names,
  ).toLowerCase();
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

/** Declares an entity, its relationships, and optional composed read schemas in one call. */
export function defineEntity<
  const T extends EntityInput,
  S extends RawReadSchemas,
>(
  declaration: T &
    (InvalidReferenceFields<NoInfer<T>> extends never
      ? unknown
      : { invalidReferenceField: InvalidReferenceFields<NoInfer<T>> }),
  relationships:
    | ((
        self: ReturnType<typeof createRelationships<NoInfer<T>>>,
      ) => RelationshipInput)
    | undefined,
  compose: (
    base: BaseReadSchema<NoInfer<T>>,
    facts: ReadSchemaFacts<NoInfer<T>>,
  ) => S &
    (InvalidComposedLabelPaths<NoInfer<T>, NoInfer<S>> extends never
      ? unknown
      : {
          invalidLabelPath: InvalidComposedLabelPaths<NoInfer<T>, NoInfer<S>>;
        }),
): DefinedEntity<T> & { readSchemas: S };
export function defineEntity<const T extends EntityInput>(
  declaration: ValidDeclaration<T>,
  relationships?: (
    self: ReturnType<typeof createRelationships<NoInfer<T>>>,
  ) => RelationshipInput,
): DefinedEntity<T> & { readSchemas: DefaultReadSchemas<T> };
export function defineEntity<const T extends EntityInput>(
  declaration: T,
  relationships: (
    self: ReturnType<typeof createRelationships<NoInfer<T>>>,
  ) => RelationshipInput = () => [],
  compose?: (
    base: BaseReadSchema<T>,
    facts: ReadSchemaFacts<T>,
  ) => RawReadSchemas,
) {
  const input = relationships(createRelationships(declaration));
  const resolvedEdges = (declaration.edges ?? []).map((edge) =>
    resolveFkEdge(edge, entitySchema.parse(declaration.key)),
  );
  const edges = [
    ...resolvedEdges,
    ...galleryAttachmentEdge(declaration, resolvedEdges),
  ];
  const baseSchemas = defaultReadSchemas(declaration);
  return {
    ...declaration,
    edges,
    relations: [...fieldNavigation(declaration, input), ...input],
    readSchemas: compose
      ? compose(baseSchemas.output, {
          ownDataCheck: ownDataCheckSchema(declaration),
        })
      : baseSchemas,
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
type LabelValuePaths<
  T,
  Depth extends readonly unknown[] = [],
> = Depth["length"] extends 4
  ? never
  : NonNullable<T> extends readonly (infer Item)[]
    ? NonNullable<Item> extends string
      ? "[]" | `[${number}]`
      : | `[].${LabelValuePaths<Item, [...Depth, unknown]>}`
        | `[${number}].${LabelValuePaths<Item, [...Depth, unknown]>}`
    : NonNullable<T> extends object
      ? {
          [K in keyof NonNullable<T> & string]: NonNullable<
            NonNullable<T>[K]
          > extends string
            ? K
            : NonNullable<NonNullable<T>[K]> extends readonly unknown[]
              ? `${K}${LabelValuePaths<NonNullable<T>[K], [...Depth, unknown]>}`
              : `${K}.${LabelValuePaths<NonNullable<T>[K], [...Depth, unknown]>}`;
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
type ComposedLabelPaths<D, S extends RawReadSchemas> =
  | DeclarationLabelPaths<D>
  | LabelValuePaths<z.output<S["output"]>>
  | LabelValuePaths<z.output<S["list"]>>
  | LabelValuePaths<z.output<S["detail"]>>;
type InvalidComposedFieldLabelPaths<
  F,
  D,
  S extends RawReadSchemas,
> = F extends { display: infer Display }
  ? {
      [K in "labelPath" | "detailLabelPath"]: K extends keyof Display
        ? Exclude<Display[K], ComposedLabelPaths<D, S> | null | undefined>
        : never;
    }["labelPath" | "detailLabelPath"]
  : never;
type InvalidComposedLabelPaths<
  D,
  S extends RawReadSchemas,
> = D extends ReadableDeclaration
  ? InvalidComposedFieldLabelPaths<D["model"]["fields"][number], D, S>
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
type FieldSchemas<D extends MutableDeclaration & ReadableDeclaration> = {
  create: ModeFieldSchemas<D, "create">;
  update: ModeFieldSchemas<D, "update">;
  read: ReadFieldSchemas<D> &
    (D extends { capabilities: { dataQuality: object } }
      ? { dataQuality: typeof dataQuality }
      : Record<never, never>);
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

type BuiltFieldEnvelopeFieldsFrom<
  Create extends Readonly<Record<string, z.ZodType>>,
  Update extends Readonly<Record<string, z.ZodType>>,
  Spec extends Readonly<Record<string, FieldEnvelopeFieldEntrySpec>>,
> = {
  readonly [ReadKey in keyof Spec]: Spec[ReadKey] extends Readonly<{
    mode: "create";
    key: infer Key extends string;
  }>
    ? Create[Key & keyof Create]
    : Spec[ReadKey] extends Readonly<{
          mode: "update";
          key: infer Key extends string;
        }>
      ? Update[Key & keyof Update]
      : null;
};

type StoredModeSchemas = Readonly<{
  create: Readonly<Record<string, z.ZodType>>;
  update: Readonly<Record<string, z.ZodType>>;
}>;

/** Build an entity's field-envelope schema map from already-compiled field schemas. */
export function buildFieldEnvelopeFieldsFromSchemas<
  const S extends StoredModeSchemas,
  const Spec extends Readonly<Record<string, FieldEnvelopeFieldEntrySpec>>,
>(
  stored: S,
  spec: Spec,
): BuiltFieldEnvelopeFieldsFrom<S["create"], S["update"], Spec> {
  const out: Record<string, z.ZodType | null> = {};
  for (const [readKey, entry] of Object.entries(spec)) {
    out[readKey] =
      entry === null ? null : (stored[entry.mode][entry.key] ?? null);
  }
  // SAFETY: every entry matches `BuiltFieldEnvelopeFieldsFrom<S["create"], S["update"], Spec>`.
  return out as BuiltFieldEnvelopeFieldsFrom<S["create"], S["update"], Spec>;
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
