import { optionalFieldResolutionsSchema } from "../field-resolution";
import { storedProjectionVersionsSchema } from "../field-envelope";
import { displayImageQualityCheck } from "./data-quality-image";
import type {
  ShortcodeFor,
  ShortcodeType,
} from "@cubby/schemas/values/shortcode";
import { z } from "zod";
import { dataQuality } from "../data-quality-shape";
import { createRelationships, fieldNavigation } from "./relationships";
import { entitySchema } from "../entity-core";
import { edgeDefinitionSchema, fkEdge, type EdgeDefinition } from "./edges";
import { entityRelationMetadataSchema } from "./relationship-shape";
import { createSchemaPrimitives } from "./definition/primitives";
import { buildFieldModelSchemas } from "./definition/field-model-schema";
import { buildPresentationSchemas } from "./definition/presentation-schema";
import { buildCapabilitiesSchemas } from "./definition/capabilities-schema";
import { buildStorageFilterSchemas } from "./definition/storage-filter-schema";
import { buildAnalyticsSchemas } from "./definition/analytics-schema";

const buildMetadataSchemas = () => {
  const p = createSchemaPrimitives();
  const { declaredZodSchema, nonEmptyString, bool, sourceRefMetadataSchema } =
    p;
  const {
    entityFieldMetadataSchema,
    entityFieldDisplayMetadataSchema,
    entityFieldModelMetadataSchema,
    storageColumn,
    derivedInputSchema,
  } = buildFieldModelSchemas(p);
  const {
    entityRouteMetadataSchema,
    entityIdentifiersMetadataSchema,
    entityPresentationMetadataSchema,
  } = buildPresentationSchemas(p);
  const { entityCapabilitiesMetadataSchema, entityContractMetadataSchema } =
    buildCapabilitiesSchemas(p, derivedInputSchema);
  const {
    entityFilterDescriptorMetadataSchema,
    entityTableStorageMetadataSchema,
    entityExtensionsMetadataSchema,
  } = buildStorageFilterSchemas(p);
  const { entityAnalyticsMetadataSchema } = buildAnalyticsSchemas(p);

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
      analytics: entityAnalyticsMetadataSchema
        .optional()
        .default({ measures: [] }),
      extensions: entityExtensionsMetadataSchema,
    })
    .transform(({ extensions, ...declaration }, ctx) => {
      const { model, identifiers, table, presentation } = declaration;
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
      const { sections: page, detail } = presentation;
      const updatable = () =>
        model?.fields
          .filter(
            (field) =>
              field.column &&
              field.output &&
              field.validation.update !== null &&
              field.display.detail !== false,
          )
          .map((field) => field.key) ?? [];
      // SECTIONS-SHIM: `pageDeclared` guards the one-shape rule for old
      // declarations; afterwards `presentation.sections` is required.
      const pageDeclared = page !== undefined;
      if (pageDeclared === (detail.sections !== undefined)) {
        ctx.addIssue({
          code: "custom",
          path: ["presentation", "sections"],
          message: pageDeclared
            ? "replaces detail.sections; delete the old list"
            : "must declare the record page",
        });
      }
      const sections = (detail.sections ?? []).map((section, index) => {
        if (section.kind !== "fields") return section;
        const fields =
          section.fields === "stored-updates" ? updatable() : section.fields;
        if (!fields.length)
          ctx.addIssue({
            code: "custom",
            path: ["presentation", "detail", "sections", index, "fields"],
            message: "needs at least one stored update field visible in detail",
          });
        return { ...section, fields };
      });
      const { repository, reports, ...ports } = extensions.ports;
      if (
        repository === "stored" &&
        (reports ||
          !table ||
          declaration.search.enabled ||
          declaration.capabilities.merge)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["extensions", "ports", "repository"],
          message:
            "stored requires a table and no custom search, report or merge operation",
        });
      }
      return {
        ...declaration,
        presentation: {
          ...presentation,
          detail: { ...detail, sections },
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
} & (D extends ReadableDeclaration
  ? ReadFieldSchemas<D>
  : Record<never, never>) &
  (D extends { capabilities: { dataQuality: object } }
    ? { dataQuality: typeof dataQuality }
    : Record<never, never>);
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
  ];
  return {
    ...declaration,
    edges,
    relations: [...fieldNavigation(declaration, input), ...input],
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
