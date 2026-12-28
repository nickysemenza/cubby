import { pascalCase } from "@cubby/schemas/values/text-case";
import { z } from "zod";
import {
  generatedHeader,
  rawSource,
  tsModule,
  tsReference,
} from "../../artifacts.ts";
import {
  declarationModules,
  EntityDeclarationError,
  type CompiledEntity,
  type EntityArtifacts,
} from "../declarations.ts";
import { entityContractName } from "../contracts.ts";

/** The declaration owns whether a field needs assignment or derivation facts. */
export const governedFields = (entity: CompiledEntity) =>
  entity.fieldModel.fields.filter(
    (field) =>
      field.resolution !== null ||
      field.storedKey !== null ||
      field.provenance?.kind === "derived" ||
      (field.control?.suggest !== null &&
        field.control?.suggest !== undefined) ||
      Object.hasOwn(entity.fieldModel.derived, field.key) ||
      Object.hasOwn(entity.fieldModel.stored, field.key),
  );

type FieldSpecEntry = { mode: "create" | "update"; key: string } | null;

type ProjectionName =
  | "output"
  | "list"
  | "detail"
  | "mcpOutput"
  | "mcpList"
  | "mcpDetail";

interface EntityEnvelopeMeta {
  readonly key: string;
  readonly camelName: string;
  readonly pascalName: string;
  readonly fieldSpecs: ReadonlyMap<string, FieldSpecEntry>;
  readonly publicReadSchemas: Readonly<Record<string, z.ZodType>>;
}

const toCamelName = (key: string) =>
  key.replaceAll(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase());

const propName = (key: string) =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? key : JSON.stringify(key);

const LIST_MEDIA_KEYS = new Set(["displayImages", "displayCover", "machinery"]);

const DETAIL_MEDIA_KEYS = new Set([
  "displayImages",
  "displayCover",
  "displayFallbacks",
  "attachments",
  "breadcrumb",
]);

const STRIPPED_ENVELOPE_KEYS = new Set([
  "fieldResolutions",
  "storedProjectionVersions",
  "derived",
  "fields",
]);

const mayBeNullish = (schema: z.core.$ZodType | undefined): boolean => {
  if (!schema) return true;
  if (
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNull ||
    schema instanceof z.ZodUndefined ||
    schema instanceof z.ZodAny ||
    schema instanceof z.ZodUnknown
  )
    return true;
  if (
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodLazy
  )
    return mayBeNullish(schema.unwrap());
  if (schema instanceof z.ZodUnion)
    return schema.options.some((opt) => mayBeNullish(opt));
  return false;
};

const isOptionalOutput = (schema: z.core.$ZodType): boolean => {
  if (
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodNonOptional
  )
    return false;
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodUndefined ||
    schema instanceof z.ZodAny ||
    schema instanceof z.ZodUnknown
  )
    return true;
  if (
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodLazy
  )
    return isOptionalOutput(schema.unwrap());
  if (schema instanceof z.ZodUnion)
    return schema.options.some((opt) => isOptionalOutput(opt));
  return false;
};

const wrapNonNullable = (
  typeExpr: string,
  schema: z.core.$ZodType | undefined,
) => (mayBeNullish(schema) ? `NonNullable<${typeExpr}>` : typeExpr);

const hasReadPath = (
  schema: z.core.$ZodType,
  path: readonly string[],
): boolean => {
  if (
    schema instanceof z.ZodLazy ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodOptional
  )
    return hasReadPath(schema.unwrap(), path);
  if (schema instanceof z.ZodArray) return hasReadPath(schema.element, path);
  if (schema instanceof z.ZodDiscriminatedUnion)
    return schema.options.some((option) => hasReadPath(option, path));
  const [key, ...remaining] = path;
  if (key === undefined) return schema instanceof z.ZodObject;
  if (!(schema instanceof z.ZodObject)) return false;
  const child = schema.shape[key];
  return child !== undefined && hasReadPath(child, remaining);
};

const literalUnionType = (schema: z.core.$ZodType): string => {
  if (schema instanceof z.ZodLiteral) {
    return [...schema.values].map((v) => JSON.stringify(v)).join(" | ");
  }
  if (schema instanceof z.ZodEnum) {
    return schema.options.map((v) => JSON.stringify(v)).join(" | ");
  }
  throw new EntityDeclarationError(
    "Discriminated union option discriminator must be a literal or enum schema.",
  );
};

const buildEnvelopeFieldsArtifact = (
  entity: CompiledEntity,
  name: string,
  declarationPath: string,
  hasPublicReads: boolean,
  fieldSpecEntries: readonly [string, FieldSpecEntry][],
): EntityArtifacts => {
  const hasStoredEnvelopeFields = fieldSpecEntries.some(
    ([, entry]) => entry !== null,
  );
  const fieldSchemasExportName = `generated${entity.inspector.singular.replaceAll(" ", "")}FieldSchemas`;
  const definitionNames = [
    ...(hasPublicReads ? ["publicReadFieldSchemas"] : []),
    ...(hasStoredEnvelopeFields ? ["buildFieldEnvelopeFieldsFromSchemas"] : []),
  ];
  return {
    relativePath: `packages/schemas/src/generated/entity-field-envelope-fields.${entity.key}.gen.ts`,
    source: tsModule({
      imports: [
        ...(hasPublicReads
          ? [{ from: declarationPath, default: "definition" }]
          : []),
        ...(definitionNames.length > 0
          ? [
              {
                from: "../entity-definitions/definition",
                names: definitionNames,
              },
            ]
          : []),
        ...(hasStoredEnvelopeFields
          ? [
              {
                from: `./entity-field-schemas.${entity.key}.gen`,
                names: [fieldSchemasExportName],
              },
            ]
          : []),
      ],
      consts: [
        hasStoredEnvelopeFields
          ? {
              name: "fieldSpec",
              exported: false,
              value: Object.fromEntries(fieldSpecEntries),
            }
          : {
              name: `${name}FieldEnvelopeFields`,
              value: Object.fromEntries(fieldSpecEntries),
            },
        ...(!hasPublicReads
          ? [
              {
                name: `${name}PublicReadFields`,
                type: "Record<never, never>",
                value: {},
              },
            ]
          : []),
      ],
      bindings: [
        ...(hasPublicReads
          ? [
              {
                name: `${name}PublicReadFields`,
                factory: "publicReadFieldSchemas",
                args: [tsReference("definition")],
              },
            ]
          : []),
        ...(hasStoredEnvelopeFields
          ? [
              {
                name: `${name}FieldEnvelopeFields`,
                factory: "buildFieldEnvelopeFieldsFromSchemas",
                args: [
                  tsReference(fieldSchemasExportName),
                  tsReference("fieldSpec"),
                ],
              },
            ]
          : []),
      ],
    }),
  };
};

/** Concrete value schemas are retained; the wire has no JSON-valued field map. */
export const renderFieldEnvelopeArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const envelopeImports: { from: string; names: string[] }[] = [];
  const envelopeBindings: [string, ReturnType<typeof tsReference>][] = [];
  const fieldBindings: [string, ReturnType<typeof tsReference>][] = [];
  const nestedBindings: [string, unknown][] = [];
  const assignmentBindings: [string, readonly string[]][] = [];
  const projectorImports: { from: string; names: string[] }[] = [];
  const projectorBindings: [string, ReturnType<typeof tsReference>][] = [];
  const dependencyBindings: [
    string,
    Readonly<Record<string, readonly string[]>>,
  ][] = [];
  const governedKeyBindings: [string, readonly string[]][] = [];

  // First pass: collect per-entity envelope metadata so embedded entities can
  // reference any target entity's governed field specs and publicRead keys.
  const entityMetas = new Map<string, EntityEnvelopeMeta>();
  const entityFieldSpecEntries = new Map<
    string,
    readonly [string, FieldSpecEntry][]
  >();

  for (const entity of entities) {
    if (entity.contract === null) continue;
    const declaration = declarationModules.get(entity.key);
    if (declaration === undefined)
      throw new EntityDeclarationError(
        `${entity.key} has no declaration module for field envelopes.`,
      );
    const fields = governedFields(entity);
    const entries: [string, FieldSpecEntry][] = fields.map((field) => {
      // Collection updates may contain patch operations; saved intent contains
      // the complete value, as does the existing structured editor's create schema.
      const mode =
        (field.collection || field.reference?.multiple === true) &&
        entity.fieldModel.create.includes(field.key)
          ? "create"
          : entity.fieldModel.update.includes(field.key)
            ? "update"
            : entity.fieldModel.create.includes(field.key)
              ? "create"
              : null;
      return [
        field.readKey ?? field.key,
        mode === null ? null : { mode, key: field.key },
      ];
    });
    // Quality and display images are synthesized by the existing read/media
    // decorators and do not need hand-written per-entity declarations.
    if (!fields.some((field) => (field.readKey ?? field.key) === "dataQuality"))
      entries.push(["dataQuality", null]);
    if (
      !fields.some((field) => (field.readKey ?? field.key) === "displayImages")
    )
      entries.push(["displayImages", null]);
    entityFieldSpecEntries.set(entity.key, entries);
    entityMetas.set(entity.key, {
      key: entity.key,
      camelName: toCamelName(entity.key),
      pascalName: pascalCase(entityContractName(entity.key)),
      fieldSpecs: new Map(entries),
      publicReadSchemas: declaration.publicReadSchemas,
    });
  }

  const artifacts = entities.flatMap((entity) => {
    if (entity.contract === null) return [];
    const contract = entity.contract;
    const declaration = declarationModules.get(entity.key);
    const meta = entityMetas.get(entity.key);
    const fieldSpecEntries = entityFieldSpecEntries.get(entity.key);
    if (
      declaration === undefined ||
      meta === undefined ||
      fieldSpecEntries === undefined
    )
      throw new EntityDeclarationError(
        `${entity.key} has no declaration module for field envelopes.`,
      );
    const fields = governedFields(entity);
    governedKeyBindings.push([entity.key, fields.map((field) => field.key)]);
    const projector = entity.ports.fieldEnvelope;
    const dependencies = projector?.dependencies ?? {};
    const governedKeys = new Set(fields.map((field) => field.key));
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const validateDependency = (key: string): void => {
      if (!governedKeys.has(key))
        throw new EntityDeclarationError(
          `${entity.key} field envelope dependency ${key} is not a governed field.`,
        );
      if (visiting.has(key))
        throw new EntityDeclarationError(
          `${entity.key} field envelope dependencies contain a cycle at ${key}.`,
        );
      if (visited.has(key)) return;
      visiting.add(key);
      for (const dependency of dependencies[key] ?? [])
        validateDependency(dependency);
      visiting.delete(key);
      visited.add(key);
    };
    for (const key of Object.keys(dependencies)) validateDependency(key);
    dependencyBindings.push([entity.key, dependencies]);
    if (projector) {
      const local = `${entity.key}FieldEnvelopeProjector`;
      projectorImports.push({
        from: projector.module,
        names: [`${projector.export} as ${local}`],
      });
      projectorBindings.push([entity.key, tsReference(local)]);
    }
    const assignmentKeys: string[] = [];
    for (const [, spec] of fieldSpecEntries) {
      if (spec !== null) assignmentKeys.push(spec.key);
    }
    assignmentBindings.push([entity.key, assignmentKeys]);
    const name = meta.camelName;
    const pascal = meta.pascalName;
    envelopeImports.push({
      from: `./entity-field-envelopes.${entity.key}.gen`,
      names: [`${name}FieldEnvelopeSchemas`, `${name}FieldEnvelopeFields`],
    });
    envelopeBindings.push([
      entity.key,
      tsReference(`${name}FieldEnvelopeSchemas`),
    ]);
    fieldBindings.push([entity.key, tsReference(`${name}FieldEnvelopeFields`)]);

    const readImports = [
      ["output", contract.output],
      ["list", contract.list],
      ["detail", contract.detail],
      ["mcpOutput", contract.mcpOutput],
      ["mcpList", contract.mcpList],
      ["mcpDetail", contract.mcpDetail],
    ] as const;

    const readSchemaFor = (projection: ProjectionName): z.ZodObject => {
      const exact = declaration.contractReadSchemas?.[projection];
      if (exact) return exact;
      return projection.endsWith("List") || projection === "list"
        ? declaration.readSchemas.list
        : projection.endsWith("Detail") || projection === "detail"
          ? declaration.readSchemas.detail
          : declaration.readSchemas.output;
    };

    const imagePaths = contract.embedded
      .filter((binding) => !binding.recursive && binding.entity !== "image")
      .flatMap((binding) =>
        (
          entities.find((target) => target.key === binding.entity)?.contract
            ?.embedded ?? []
        )
          .filter((child) => !child.recursive && child.entity === "image")
          .map((child) => [...binding.path, ...child.path]),
      );
    const imageBindings = [
      ...new Map(imagePaths.map((path) => [path.join("."), path])).values(),
    ]
      .map((path) => ({
        path,
        entity: "image",
        recursive: false,
        projections: readImports.flatMap(([projection]) => {
          const owners = contract.embedded.filter(
            (binding) =>
              !binding.recursive &&
              binding.path.length < path.length &&
              binding.path.every((part, index) => part === path[index]),
          );
          if (
            path.length > 1 &&
            !owners.some((binding) => binding.projections.includes(projection))
          )
            return [];
          return hasReadPath(readSchemaFor(projection), path)
            ? [projection]
            : [];
        }),
      }))
      .filter((binding) => binding.projections.length > 0);
    // Transform descendants first while their declared raw keys remain reachable.
    const nested = [...contract.embedded, ...imageBindings].sort(
      (left, right) => right.path.length - left.path.length,
    );
    const assertDeclaredImages = (
      schema: z.core.$ZodType,
      path: readonly string[],
      projection: ProjectionName,
      active: ReadonlySet<z.core.$ZodType>,
    ): void => {
      if (
        active.has(schema) ||
        contract.embedded.some(
          (binding) =>
            binding.recursive &&
            binding.projections.includes(projection) &&
            binding.path.every((key, index) => key === path[index]),
        )
      )
        return;
      const seen = new Set(active).add(schema);
      if (
        schema instanceof z.ZodType &&
        schema.meta()?.["x-cubby-live-entity"] === "image"
      ) {
        if (
          !nested.some(
            (binding) =>
              binding.entity === "image" &&
              binding.projections.includes(projection) &&
              binding.path.length === path.length &&
              binding.path.every((key, index) => key === path[index]),
          )
        )
          throw new EntityDeclarationError(
            `${entity.key}.${path.join(".")} requires a declared image embedding for ${projection}`,
          );
        return;
      }
      if (
        schema instanceof z.ZodLazy ||
        schema instanceof z.ZodNullable ||
        schema instanceof z.ZodOptional ||
        schema instanceof z.ZodDefault
      ) {
        assertDeclaredImages(schema.unwrap(), path, projection, seen);
      } else if (schema instanceof z.ZodArray) {
        assertDeclaredImages(schema.element, path, projection, seen);
      } else if (
        schema instanceof z.ZodDiscriminatedUnion ||
        schema instanceof z.ZodUnion
      ) {
        for (const option of schema.options)
          assertDeclaredImages(option, path, projection, seen);
      } else if (schema instanceof z.ZodObject) {
        for (const [key, child] of Object.entries(schema.shape))
          assertDeclaredImages(child, [...path, key], projection, seen);
      }
    };
    for (const [projection] of readImports) {
      assertDeclaredImages(
        readSchemaFor(projection),
        [],
        projection,
        new Set(),
      );
    }
    const nestedTargets = [...new Set(nested.map((binding) => binding.entity))];
    const nestedKeys = new Set<string>();
    for (const binding of nested) {
      if (
        binding.recursive &&
        (binding.entity !== entity.key || binding.path.length !== 1)
      )
        throw new EntityDeclarationError(
          `${entity.key} recursive embeddings require a direct self edge`,
        );
      for (const projection of binding.projections) {
        const key = `${projection}:${binding.path.join(".")}`;
        if (nestedKeys.has(key))
          throw new EntityDeclarationError(
            `${entity.key}.fields.embedded repeats ${key}`,
          );
        nestedKeys.add(key);
      }
      if (
        !entities.some(
          (target) => target.key === binding.entity && target.contract,
        )
      )
        throw new EntityDeclarationError(
          `${entity.key}.${binding.path.join(".")} embeds unknown entity ${binding.entity}`,
        );
    }
    nestedBindings.push([
      entity.key,
      [
        ...new Map(
          [
            ...nested.map(({ path, entity }) => ({ path, entity })),
            { path: ["attachments"], entity: "image" },
          ].map((binding) => [
            `${binding.entity}:${binding.path.join(".")}`,
            binding,
          ]),
        ).values(),
      ],
    ]);

    const envelopeFieldsArtifact = buildEnvelopeFieldsArtifact(
      entity,
      name,
      declaration.path,
      Object.keys(declaration.publicReadSchemas).length > 0,
      fieldSpecEntries,
    );

    // Validate and collect per-projection embedded & recursive specs.
    const embeddedSpecByProjection: Partial<
      Record<
        ProjectionName,
        readonly { readonly path: readonly string[]; readonly entity: string }[]
      >
    > = {};
    const recursiveEdgesByProjection: Partial<
      Record<
        "detail" | "mcpDetail",
        readonly {
          readonly key: string;
          readonly array: boolean;
          readonly optional: boolean;
        }[]
      >
    > = {};

    for (const [projection] of readImports) {
      const bindings = nested.filter((binding) =>
        binding.projections.includes(projection),
      );
      const nonRecursive = bindings.filter((binding) => !binding.recursive);
      const rawProjection = readSchemaFor(projection);
      for (const binding of nonRecursive) {
        if (!hasReadPath(rawProjection, binding.path)) {
          throw new EntityDeclarationError(
            `Embedded field path ${binding.path.join(".")} has no object projection in ${projection}Read.`,
          );
        }
      }
      if (nonRecursive.length > 0) {
        embeddedSpecByProjection[projection] = nonRecursive.map((b) => ({
          path: b.path,
          entity: b.entity,
        }));
      }
      const recursive = bindings.filter((binding) => binding.recursive);
      if (recursive.length > 0) {
        if (projection !== "detail" && projection !== "mcpDetail")
          throw new EntityDeclarationError(
            `${entity.key} recursive embeddings require a detail projection`,
          );
        recursiveEdgesByProjection[projection] = recursive.map((binding) => {
          const key = binding.path[0];
          if (key === undefined)
            throw new EntityDeclarationError("A recursive edge requires a key");
          let child = rawProjection.shape[key];
          const optional = child instanceof z.ZodOptional;
          if (optional) child = child.unwrap();
          if (!(child instanceof z.ZodLazy))
            throw new EntityDeclarationError(
              `${entity.key}.${key} must be a lazy recursive edge`,
            );
          child = child.unwrap();
          const array = child instanceof z.ZodArray;
          if (array) child = child.element;
          if (child !== rawProjection)
            throw new EntityDeclarationError(
              `${entity.key}.${key} must refer to its own detail schema`,
            );
          return { key, array, optional };
        });
      }
    }

    // Emit explicit flat named TypeScript output types derived from cached raw
    // contract types (zero chained `.extend()` or `Omit<...>` intersections).
    const typeDecls: string[] = [];
    let usesFieldEnvelopeValue = false;
    let usesComputedFieldEnvelopeValue = false;
    let usesEntityDisplayImagesOut = false;
    let usesEntityListMediaFields = false;
    let usesEntityDetailMediaFields = false;
    const usedTargetFieldTypes = new Set<string>();
    const usedTargetPublicTypes = new Set<string>();
    const reusedTargetEnvelopeImports = new Map<string, Set<string>>();
    const embeddedObjectCache = new Map<z.ZodObject, Map<string, string>>();

    const renderEmbeddedPropType = (
      current: z.core.$ZodType,
      typeExpr: string,
      prefix: string,
      relBindings: readonly {
        readonly path: readonly string[];
        readonly entity: string;
      }[],
    ): { type: string; optional: boolean } => {
      if (current instanceof z.ZodLazy) {
        return renderEmbeddedPropType(
          current.unwrap(),
          typeExpr,
          prefix,
          relBindings,
        );
      }
      if (current instanceof z.ZodOptional) {
        const inner = renderEmbeddedPropType(
          current.unwrap(),
          `Exclude<${typeExpr}, undefined>`,
          prefix,
          relBindings,
        );
        return { type: inner.type, optional: true };
      }
      if (current instanceof z.ZodNullable) {
        const inner = renderEmbeddedPropType(
          current.unwrap(),
          `NonNullable<${typeExpr}>`,
          prefix,
          relBindings,
        );
        return {
          type: `${inner.type} | null`,
          optional: inner.optional,
        };
      }
      if (current instanceof z.ZodArray) {
        const inner = renderEmbeddedPropType(
          current.element,
          `(${typeExpr})[number]`,
          `${prefix}Item`,
          relBindings,
        );
        const elemType = inner.optional
          ? `(${inner.type} | undefined)`
          : inner.type.includes(" | ")
            ? `(${inner.type})`
            : inner.type;
        return { type: `${elemType}[]`, optional: false };
      }
      if (current instanceof z.ZodDiscriminatedUnion) {
        const disc = current.def.discriminator;
        const unionAlias = `${prefix}Raw`;
        typeDecls.push(`type ${unionAlias} = ${typeExpr};`);
        const branches = current.options.map((option, index) => {
          if (!(option instanceof z.ZodObject)) {
            throw new EntityDeclarationError(
              `Discriminated union option ${index} must be a ZodObject.`,
            );
          }
          const discSchema = option.shape[disc];
          if (!discSchema) {
            throw new EntityDeclarationError(
              `Discriminated union option ${index} missing discriminator ${disc}.`,
            );
          }
          const discLit = literalUnionType(discSchema);
          const optExtract = `Extract<${unionAlias}, { ${propName(disc)}: ${discLit} }>`;
          const matching = relBindings.filter((b) =>
            hasReadPath(option, b.path),
          );
          if (matching.length === 0) return optExtract;
          const res = renderEmbeddedPropType(
            option,
            optExtract,
            `${prefix}Option${index}`,
            matching,
          );
          return res.type;
        });
        return { type: branches.join(" | "), optional: false };
      }
      if (!(current instanceof z.ZodObject)) {
        throw new EntityDeclarationError(
          `Expected ZodObject for embedded type ${prefix}.`,
        );
      }
      const selfBinding = relBindings.find((b) => b.path.length === 0);
      const deeper = relBindings.filter((b) => b.path.length > 0);
      if (selfBinding) {
        const targetMeta = entityMetas.get(selfBinding.entity);
        if (!targetMeta) {
          throw new EntityDeclarationError(
            `Unknown embedded target entity ${selfBinding.entity}.`,
          );
        }
        const targetDecl = declarationModules.get(selfBinding.entity);
        // Reuse the target entity's canonical OutputEnvelope directly when the
        // embedded object is literally its output schema (e.g. embedded Images).
        if (
          deeper.length === 0 &&
          targetMeta.key === "image" &&
          targetMeta.key !== entity.key &&
          targetDecl &&
          current === targetDecl.readSchemas.output
        ) {
          const typeName = `${targetMeta.pascalName}OutputEnvelope`;
          const set =
            reusedTargetEnvelopeImports.get(targetMeta.key) ?? new Set();
          set.add(typeName);
          reusedTargetEnvelopeImports.set(targetMeta.key, set);
          return { type: typeName, optional: false };
        }
        const cacheKey = `${targetMeta.key}|${JSON.stringify(deeper)}`;
        const byKey = embeddedObjectCache.get(current);
        const cachedName = byKey?.get(cacheKey);
        if (cachedName !== undefined) {
          return { type: cachedName, optional: false };
        }
        const rawAlias = `${prefix}Raw`;
        typeDecls.push(`type ${rawAlias} = ${typeExpr};`);
        renderEnvelopedInterface(current, rawAlias, prefix, targetMeta, {
          interfaceName: prefix,
          embeddedBindings: deeper,
          exportInterface: false,
        });
        const map = byKey ?? new Map<string, string>();
        map.set(cacheKey, prefix);
        embeddedObjectCache.set(current, map);
        return { type: prefix, optional: false };
      }
      // Intermediate non-enveloped wrapper object whose child property(ies) have embeddings.
      const rawAlias = `${prefix}Raw`;
      typeDecls.push(`type ${rawAlias} = ${typeExpr};`);
      const byRoot = new Map<
        string,
        { readonly path: readonly string[]; readonly entity: string }[]
      >();
      for (const b of deeper) {
        const [root, ...rest] = b.path;
        if (root === undefined) continue;
        const list = byRoot.get(root) ?? [];
        list.push({ path: rest, entity: b.entity });
        byRoot.set(root, list);
      }
      const modifiedRoots = new Set<string>();
      const propLines: string[] = [];
      for (const [root, childBindings] of byRoot) {
        const childSchema = current.shape[root];
        if (!childSchema) continue;
        modifiedRoots.add(root);
        const childRes = renderEmbeddedPropType(
          childSchema,
          `${rawAlias}[${JSON.stringify(root)}]`,
          `${prefix}${pascalCase(root)}`,
          childBindings,
        );
        propLines.push(
          `  ${propName(root)}${childRes.optional ? "?" : ""}: ${childRes.type};`,
        );
      }
      const passthroughLines: string[] = [];
      for (const [key, fieldSchema] of Object.entries(current.shape)) {
        if (modifiedRoots.has(key)) continue;
        const opt = isOptionalOutput(fieldSchema) ? "?" : "";
        passthroughLines.push(
          `  ${propName(key)}${opt}: ${rawAlias}[${JSON.stringify(key)}];`,
        );
      }
      typeDecls.push(
        `type ${prefix} = {\n${[...passthroughLines, ...propLines].join("\n")}\n};`,
      );
      return { type: prefix, optional: false };
    };

    const renderGovernedFieldsBlock = (
      schema: z.ZodObject,
      rawTypeExpr: string,
      typePrefix: string,
      targetMeta: EntityEnvelopeMeta,
      effectiveKeys: ReadonlySet<string>,
      embeddedOverrides: ReadonlyMap<
        string,
        { type: string; optional: boolean }
      >,
      media: "list" | "detail" | null | undefined,
      exportInterface: boolean,
    ): { fieldsInterfaceName: string; presentFieldKeys: Set<string> } => {
      const fieldLines: string[] = [];
      const presentFieldKeys = new Set<string>();
      for (const [fieldKey, spec] of targetMeta.fieldSpecs) {
        if (!effectiveKeys.has(fieldKey)) continue;
        presentFieldKeys.add(fieldKey);
        const isMediaDisplayImages =
          fieldKey === "displayImages" &&
          (media === "list" || media === "detail");
        let nonNullEffective: string;
        if (Object.hasOwn(targetMeta.publicReadSchemas, fieldKey)) {
          usedTargetPublicTypes.add(targetMeta.key);
          nonNullEffective = wrapNonNullable(
            `z.output<(typeof ${targetMeta.camelName}PublicReadFields)[${JSON.stringify(fieldKey)}]>`,
            targetMeta.publicReadSchemas[fieldKey],
          );
        } else if (embeddedOverrides.has(fieldKey)) {
          nonNullEffective = wrapNonNullable(
            embeddedOverrides.get(fieldKey)!.type,
            schema.shape[fieldKey],
          );
        } else if (isMediaDisplayImages) {
          usesEntityDisplayImagesOut = true;
          nonNullEffective = "EntityDisplayImagesOut";
        } else {
          nonNullEffective = wrapNonNullable(
            `${rawTypeExpr}[${JSON.stringify(fieldKey)}]`,
            schema.shape[fieldKey],
          );
        }
        if (spec !== null) {
          usesFieldEnvelopeValue = true;
          usedTargetFieldTypes.add(targetMeta.key);
          fieldLines.push(
            `  ${propName(fieldKey)}: FieldEnvelopeValue<NonNullable<z.output<(typeof ${targetMeta.camelName}FieldEnvelopeFields)[${JSON.stringify(fieldKey)}]>>, ${nonNullEffective}>;`,
          );
        } else {
          usesComputedFieldEnvelopeValue = true;
          fieldLines.push(
            `  ${propName(fieldKey)}: ComputedFieldEnvelopeValue<${nonNullEffective}>;`,
          );
        }
      }
      const fieldsInterfaceName = `${typePrefix}Fields`;
      typeDecls.push(
        `${exportInterface ? "export " : ""}type ${fieldsInterfaceName} = {\n${fieldLines.join("\n")}\n};`,
      );
      return { fieldsInterfaceName, presentFieldKeys };
    };

    const renderEnvelopedInterface = (
      schema: z.ZodObject,
      rawTypeExpr: string,
      typePrefix: string,
      targetMeta: EntityEnvelopeMeta,
      options: {
        readonly interfaceName: string;
        readonly media?: "list" | "detail" | null;
        readonly embeddedBindings?: readonly {
          readonly path: readonly string[];
          readonly entity: string;
        }[];
        readonly recursiveEdges?: readonly {
          readonly key: string;
          readonly array: boolean;
          readonly optional: boolean;
        }[];
        readonly exportInterface: boolean;
      },
    ): string[] => {
      const recursiveEdgeKeys = new Set(
        (options.recursiveEdges ?? []).map((e) => e.key),
      );
      const rawKeys = new Set(
        Object.keys(schema.shape).filter((k) => !recursiveEdgeKeys.has(k)),
      );
      const effectiveKeys = new Set(rawKeys);
      const mediaKeys =
        options.media === "list"
          ? LIST_MEDIA_KEYS
          : options.media === "detail"
            ? DETAIL_MEDIA_KEYS
            : null;
      if (mediaKeys) {
        for (const key of mediaKeys) effectiveKeys.add(key);
      }

      // Compute embedded overrides grouped by top-level property on this object.
      const embeddedOverrides = new Map<
        string,
        { type: string; optional: boolean }
      >();
      if (options.embeddedBindings && options.embeddedBindings.length > 0) {
        const byRoot = new Map<
          string,
          { readonly path: readonly string[]; readonly entity: string }[]
        >();
        for (const b of options.embeddedBindings) {
          const [root, ...rest] = b.path;
          if (
            root === undefined ||
            Object.hasOwn(targetMeta.publicReadSchemas, root)
          )
            continue;
          const list = byRoot.get(root) ?? [];
          list.push({ path: rest, entity: b.entity });
          byRoot.set(root, list);
        }
        for (const [root, childBindings] of byRoot) {
          const childSchema = schema.shape[root];
          if (!childSchema) continue;
          embeddedOverrides.set(
            root,
            renderEmbeddedPropType(
              childSchema,
              `${rawTypeExpr}[${JSON.stringify(root)}]`,
              `${typePrefix}${pascalCase(root)}`,
              childBindings,
            ),
          );
        }
      }

      const { fieldsInterfaceName, presentFieldKeys } =
        renderGovernedFieldsBlock(
          schema,
          rawTypeExpr,
          typePrefix,
          targetMeta,
          effectiveKeys,
          embeddedOverrides,
          options.media,
          options.exportInterface,
        );

      const isOmittedOrdinary = (key: string) =>
        presentFieldKeys.has(key) ||
        STRIPPED_ENVELOPE_KEYS.has(key) ||
        Object.hasOwn(targetMeta.publicReadSchemas, key) ||
        embeddedOverrides.has(key) ||
        recursiveEdgeKeys.has(key) ||
        (mediaKeys?.has(key) ?? false);

      const bodyLines: string[] = [];
      const arrayKeys: string[] = [];
      for (const [key, fieldSchema] of Object.entries(schema.shape)) {
        if (isOmittedOrdinary(key)) continue;
        if (fieldSchema instanceof z.ZodArray) arrayKeys.push(key);
        const opt = isOptionalOutput(fieldSchema) ? "?" : "";
        bodyLines.push(
          `  ${propName(key)}${opt}: ${rawTypeExpr}[${JSON.stringify(key)}];`,
        );
      }
      for (const [key, pubSchema] of Object.entries(
        targetMeta.publicReadSchemas,
      )) {
        if (!rawKeys.has(key) || presentFieldKeys.has(key)) continue;
        if (pubSchema instanceof z.ZodArray) arrayKeys.push(key);
        usedTargetPublicTypes.add(targetMeta.key);
        const opt = isOptionalOutput(pubSchema) ? "?" : "";
        bodyLines.push(
          `  ${propName(key)}${opt}: z.output<(typeof ${targetMeta.camelName}PublicReadFields)[${JSON.stringify(key)}]>;`,
        );
      }
      for (const [key, override] of embeddedOverrides) {
        if (presentFieldKeys.has(key)) continue;
        if (schema.shape[key] instanceof z.ZodArray) arrayKeys.push(key);
        bodyLines.push(
          `  ${propName(key)}${override.optional ? "?" : ""}: ${override.type};`,
        );
      }
      for (const edge of options.recursiveEdges ?? []) {
        bodyLines.push(
          `  ${propName(edge.key)}${edge.optional ? "?" : ""}: ${options.interfaceName}${edge.array ? "[]" : ""};`,
        );
      }
      if (options.media === "list") {
        usesEntityListMediaFields = true;
        bodyLines.push(
          '  displayCover?: EntityListMediaFields["displayCover"];',
          '  machinery?: EntityListMediaFields["machinery"];',
        );
      } else if (options.media === "detail") {
        usesEntityDetailMediaFields = true;
        arrayKeys.push("attachments");
        bodyLines.push(
          '  displayCover?: EntityDetailMediaFields["displayCover"];',
          '  displayFallbacks?: EntityDetailMediaFields["displayFallbacks"];',
          '  attachments: EntityDetailMediaFields["attachments"];',
          '  breadcrumb?: EntityDetailMediaFields["breadcrumb"];',
        );
      }
      bodyLines.push(`  fields: ${fieldsInterfaceName};`);

      typeDecls.push(
        `${options.exportInterface ? "export " : ""}type ${options.interfaceName} = {\n${bodyLines.join("\n")}\n};`,
      );
      return arrayKeys;
    };

    // Deduplicate raw read imports (many projections share the same raw schema export).
    const readImportByKey = new Map<string, string>();
    const readImportLines: string[] = [];
    const readVarByProjection = {} as Record<ProjectionName, string>;
    for (const [projection, ref] of readImports) {
      const importKey = `${ref.module}\0${ref.export}`;
      let localVar = readImportByKey.get(importKey);
      if (localVar === undefined) {
        localVar = `${projection}Read`;
        readImportByKey.set(importKey, localVar);
        readImportLines.push(
          `import { ${ref.export} as ${localVar} } from ${JSON.stringify(ref.module)};`,
        );
      }
      readVarByProjection[projection] = localVar;
    }

    // Deduplicate raw type aliases when projections point to the same runtime schema instance.
    // Reuse already-exported `*RawOut` / `*RawListItemOut` / `*RawDetailOut` types from
    // `entity-contracts/<entity>` instead of re-evaluating `z.output<typeof ...Read>`.
    const rawTypeBySchema = new Map<z.ZodObject, string>();
    const rawTypeImportLines: string[] = [];
    let usesZodType = false;
    const rawTypeNameFor = (projection: ProjectionName, label: string) => {
      const schema = readSchemaFor(projection);
      const existing = rawTypeBySchema.get(schema);
      if (existing !== undefined) return existing;
      const alias = `${pascal}${label}Raw`;
      rawTypeBySchema.set(schema, alias);
      const ref = contract[projection];
      if (
        ref.module === `@cubby/schemas/entity-contracts/${entity.key}` &&
        (ref.export.endsWith("RawOut") ||
          ref.export.endsWith("RawListItemOut") ||
          ref.export.endsWith("RawDetailOut"))
      ) {
        const exportedTypeName = `${ref.export[0]?.toUpperCase()}${ref.export.slice(1)}`;
        rawTypeImportLines.push(
          `import type { ${exportedTypeName} as ${alias} } from ${JSON.stringify(ref.module)};`,
        );
      } else {
        usesZodType = true;
        typeDecls.push(
          `type ${alias} = z.output<typeof ${readVarByProjection[projection]}>;`,
        );
      }
      return alias;
    };

    const projectionSpecKey = (projection: ProjectionName): string => {
      const ref = contract[projection];
      const emb = embeddedSpecByProjection[projection] ?? [];
      const rec =
        projection === "detail" || projection === "mcpDetail"
          ? (recursiveEdgesByProjection[projection] ?? [])
          : [];
      return JSON.stringify({
        ref,
        emb,
        rec,
      });
    };

    const envelopeSchemaType = (
      typeName: string,
      arrayKeys: readonly string[],
    ): string =>
      arrayKeys.length > 0
        ? `EnvelopeObjectSchema<${typeName}, ${arrayKeys.map((k) => JSON.stringify(k)).join(" | ")}>`
        : `EnvelopeObjectSchema<${typeName}>`;

    // Render output, list, detail first.
    const outputRaw = rawTypeNameFor("output", "Output");
    const outputArrayKeys = renderEnvelopedInterface(
      readSchemaFor("output"),
      outputRaw,
      `${pascal}Output`,
      meta,
      {
        interfaceName: `${pascal}OutputEnvelope`,
        media: null,
        embeddedBindings: embeddedSpecByProjection.output,
        exportInterface: true,
      },
    );

    const listRaw = rawTypeNameFor("list", "List");
    const listArrayKeys = renderEnvelopedInterface(
      readSchemaFor("list"),
      listRaw,
      `${pascal}List`,
      meta,
      {
        interfaceName: `${pascal}ListEnvelope`,
        media: "list",
        embeddedBindings: embeddedSpecByProjection.list,
        exportInterface: true,
      },
    );

    const detailRaw = rawTypeNameFor("detail", "Detail");
    const detailRecursive = recursiveEdgesByProjection.detail;
    let detailNodeArrayKeys: string[] = [];
    let detailArrayKeys: string[];
    if (detailRecursive) {
      detailNodeArrayKeys = renderEnvelopedInterface(
        readSchemaFor("detail"),
        detailRaw,
        `${pascal}Detail`,
        meta,
        {
          interfaceName: `${pascal}DetailNode`,
          media: null,
          embeddedBindings: embeddedSpecByProjection.detail,
          recursiveEdges: detailRecursive,
          exportInterface: true,
        },
      );
      detailArrayKeys = [...detailNodeArrayKeys, "attachments"];
      usesEntityDetailMediaFields = true;
      typeDecls.push(
        `export type ${pascal}DetailEnvelope = ${pascal}DetailNode & EntityDetailMediaFields;`,
      );
    } else {
      detailArrayKeys = renderEnvelopedInterface(
        readSchemaFor("detail"),
        detailRaw,
        `${pascal}Detail`,
        meta,
        {
          interfaceName: `${pascal}DetailEnvelope`,
          media: "detail",
          embeddedBindings: embeddedSpecByProjection.detail,
          exportInterface: true,
        },
      );
    }

    // Reuse base interfaces for MCP projections whenever their raw schema & embeddings match.
    let mcpOutputType = `${pascal}OutputEnvelope`;
    let mcpOutputArrayKeys = outputArrayKeys;
    if (projectionSpecKey("mcpOutput") !== projectionSpecKey("output")) {
      const mcpOutputRaw = rawTypeNameFor("mcpOutput", "McpOutput");
      mcpOutputType = `${pascal}McpOutputEnvelope`;
      mcpOutputArrayKeys = renderEnvelopedInterface(
        readSchemaFor("mcpOutput"),
        mcpOutputRaw,
        `${pascal}McpOutput`,
        meta,
        {
          interfaceName: mcpOutputType,
          media: null,
          embeddedBindings: embeddedSpecByProjection.mcpOutput,
          exportInterface: true,
        },
      );
    }

    let mcpListType = `${pascal}ListEnvelope`;
    let mcpListArrayKeys = listArrayKeys;
    if (projectionSpecKey("mcpList") !== projectionSpecKey("list")) {
      const mcpListRaw = rawTypeNameFor("mcpList", "McpList");
      mcpListType = `${pascal}McpListEnvelope`;
      mcpListArrayKeys = renderEnvelopedInterface(
        readSchemaFor("mcpList"),
        mcpListRaw,
        `${pascal}McpList`,
        meta,
        {
          interfaceName: mcpListType,
          media: "list",
          embeddedBindings: embeddedSpecByProjection.mcpList,
          exportInterface: true,
        },
      );
    }

    let mcpDetailType = `${pascal}DetailEnvelope`;
    let mcpDetailArrayKeys = detailArrayKeys;
    if (projectionSpecKey("mcpDetail") !== projectionSpecKey("detail")) {
      const mcpDetailRaw = rawTypeNameFor("mcpDetail", "McpDetail");
      mcpDetailType = `${pascal}McpDetailEnvelope`;
      const mcpDetailRecursive = recursiveEdgesByProjection.mcpDetail;
      if (mcpDetailRecursive) {
        mcpDetailArrayKeys = [
          ...renderEnvelopedInterface(
            readSchemaFor("mcpDetail"),
            mcpDetailRaw,
            `${pascal}McpDetail`,
            meta,
            {
              interfaceName: `${pascal}McpDetailNode`,
              media: null,
              embeddedBindings: embeddedSpecByProjection.mcpDetail,
              recursiveEdges: mcpDetailRecursive,
              exportInterface: false,
            },
          ),
          "attachments",
        ];
        usesEntityDetailMediaFields = true;
        typeDecls.push(
          `export type ${mcpDetailType} = ${pascal}McpDetailNode & EntityDetailMediaFields;`,
        );
      } else {
        mcpDetailArrayKeys = renderEnvelopedInterface(
          readSchemaFor("mcpDetail"),
          mcpDetailRaw,
          `${pascal}McpDetail`,
          meta,
          {
            interfaceName: mcpDetailType,
            media: "detail",
            embeddedBindings: embeddedSpecByProjection.mcpDetail,
            exportInterface: true,
          },
        );
      }
    }

    // Build runtime compileFieldEnvelopeSchemas spec.
    const embeddedEntries = Object.entries(embeddedSpecByProjection)
      .filter(([, list]) => list && list.length > 0)
      .map(([proj, list]) => {
        const items = (list ?? []).map((b) => {
          const targetName = toCamelName(b.entity);
          return `{ path: ${JSON.stringify(b.path)}, fields: ${targetName}FieldEnvelopeFields, publicReads: ${targetName}PublicReadFields }`;
        });
        return `    ${proj}: [${items.join(", ")}],`;
      });

    const recursiveEntries = Object.entries(recursiveEdgesByProjection)
      .filter(([, list]) => list && list.length > 0)
      .map(([proj, list]) => `    ${proj}: ${JSON.stringify(list)},`);

    const fieldEnvelopeTypeImports = [
      ...(usesComputedFieldEnvelopeValue ? ["ComputedFieldEnvelopeValue"] : []),
      "EnvelopeObjectSchema",
      ...(usesFieldEnvelopeValue ? ["FieldEnvelopeValue"] : []),
    ];
    const targetImportLines = nestedTargets
      .filter((target) => target !== entity.key)
      .map((target) => {
        const targetName = toCamelName(target);
        return `import { ${targetName}FieldEnvelopeFields, ${targetName}PublicReadFields } from "./entity-field-envelope-fields.${target}.gen";`;
      });

    // Ensure any extra target type imports (if somehow not in nestedTargets) are covered.
    for (const target of [...usedTargetFieldTypes, ...usedTargetPublicTypes]) {
      if (target !== entity.key && !nestedTargets.includes(target)) {
        const targetName = toCamelName(target);
        targetImportLines.push(
          `import type { ${targetName}FieldEnvelopeFields, ${targetName}PublicReadFields } from "./entity-field-envelope-fields.${target}.gen";`,
        );
      }
    }
    for (const [target, names] of reusedTargetEnvelopeImports) {
      targetImportLines.push(
        `import type { ${[...names].sort().join(", ")} } from "./entity-field-envelopes.${target}.gen";`,
      );
    }

    const detailNodeExport = detailRecursive
      ? `\nconst { detailNode: compiledDetailNode, ...compiledProjections } = compiled;\nexport const ${name}DetailNode: ${envelopeSchemaType(`${pascal}DetailNode`, detailNodeArrayKeys)} =\n  // SAFETY: compileFieldEnvelopeSchemas builds the recursive ZodObject matching ${pascal}DetailNode.\n  compiledDetailNode as unknown as ${envelopeSchemaType(`${pascal}DetailNode`, detailNodeArrayKeys)};\n`
      : "";

    const mediaTypeImports = [
      ...(usesEntityDetailMediaFields ? ["EntityDetailMediaFields"] : []),
      ...(usesEntityDisplayImagesOut ? ["EntityDisplayImagesOut"] : []),
      ...(usesEntityListMediaFields ? ["EntityListMediaFields"] : []),
    ];

    const needsZodImport =
      usesZodType ||
      usedTargetFieldTypes.size > 0 ||
      usedTargetPublicTypes.size > 0;

    const source = [
      generatedHeader.trimEnd(),
      ...(needsZodImport ? ['import type { z } from "zod";'] : []),
      `import type { ${fieldEnvelopeTypeImports.join(", ")} } from "../field-envelope";`,
      'import { compileFieldEnvelopeSchemas } from "../entity-read-media";',
      ...(mediaTypeImports.length > 0
        ? [
            `import type { ${mediaTypeImports.join(", ")} } from "../entity-read-media";`,
          ]
        : []),
      `import { ${name}FieldEnvelopeFields, ${name}PublicReadFields } from "./entity-field-envelope-fields.${entity.key}.gen";`,
      `export { ${name}FieldEnvelopeFields } from "./entity-field-envelope-fields.${entity.key}.gen";`,
      ...readImportLines,
      ...rawTypeImportLines,
      ...targetImportLines,
      "",
      ...typeDecls,
      "",
      `export interface ${pascal}FieldEnvelopeSchemas {`,
      `  readonly output: ${envelopeSchemaType(`${pascal}OutputEnvelope`, outputArrayKeys)};`,
      `  readonly list: ${envelopeSchemaType(`${pascal}ListEnvelope`, listArrayKeys)};`,
      `  readonly detail: ${envelopeSchemaType(`${pascal}DetailEnvelope`, detailArrayKeys)};`,
      `  readonly mcpOutput: ${envelopeSchemaType(mcpOutputType, mcpOutputArrayKeys)};`,
      `  readonly mcpList: ${envelopeSchemaType(mcpListType, mcpListArrayKeys)};`,
      `  readonly mcpDetail: ${envelopeSchemaType(mcpDetailType, mcpDetailArrayKeys)};`,
      "}",
      "",
      "const compiled = /* @__PURE__ */ compileFieldEnvelopeSchemas({",
      `  name: ${JSON.stringify(pascal)},`,
      `  output: ${readVarByProjection.output},`,
      `  list: ${readVarByProjection.list},`,
      `  detail: ${readVarByProjection.detail},`,
      `  mcpOutput: ${readVarByProjection.mcpOutput},`,
      `  mcpList: ${readVarByProjection.mcpList},`,
      `  mcpDetail: ${readVarByProjection.mcpDetail},`,
      `  fields: ${name}FieldEnvelopeFields,`,
      `  publicReads: ${name}PublicReadFields,`,
      ...(embeddedEntries.length > 0
        ? ["  embedded: {", ...embeddedEntries, "  },"]
        : []),
      ...(recursiveEntries.length > 0
        ? ["  recursive: {", ...recursiveEntries, "  },"]
        : []),
      "});",
      detailNodeExport.trimEnd(),
      `export const ${name}FieldEnvelopeSchemas: ${pascal}FieldEnvelopeSchemas =`,
      `  // SAFETY: compileFieldEnvelopeSchemas constructs the runtime ZodObjects matching ${pascal}FieldEnvelopeSchemas.`,
      `  ${detailRecursive ? "compiledProjections" : "compiled"} as unknown as ${pascal}FieldEnvelopeSchemas;`,
      "",
    ]
      .filter((line, index, arr) => !(line === "" && arr[index - 1] === ""))
      .join("\n");

    return [
      envelopeFieldsArtifact,
      {
        relativePath: `packages/schemas/src/generated/entity-field-envelopes.${entity.key}.gen.ts`,
        source: rawSource(source),
      },
    ];
  });

  return [
    ...artifacts,
    {
      relativePath:
        "apps/web/src/server/generated/entity-field-envelope-projectors.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "@cubby/schemas/entity",
            typeOnly: true,
            names: ["Entity"],
          },
          {
            from: "~/server/generic/derived/repo/envelope",
            typeOnly: true,
            names: ["FieldEnvelopeProjector"],
          },
          ...projectorImports,
        ],
        consts: [
          {
            name: "entityFieldEnvelopeProjectors",
            type: "Readonly<Partial<Record<Entity, FieldEnvelopeProjector>>>",
            value: Object.fromEntries(projectorBindings),
          },
        ],
      }),
    },
    {
      relativePath:
        "packages/schemas/src/generated/entity-field-envelopes.gen.ts",
      source: tsModule({
        imports: envelopeImports,
        consts: [
          {
            name: "entityFieldEnvelopeSchemas",
            value: Object.fromEntries(envelopeBindings),
          },
          {
            name: "entityFieldEnvelopeFields",
            value: Object.fromEntries(fieldBindings),
          },
        ],
      }),
    },
    {
      relativePath:
        "packages/schemas/src/generated/entity-field-envelope-nested.gen.ts",
      source: tsModule({
        consts: [
          {
            name: "entityFieldEnvelopeNested",
            value: Object.fromEntries(nestedBindings),
          },
        ],
      }),
    },
    {
      relativePath:
        "packages/schemas/src/generated/entity-field-envelope-assignments.gen.ts",
      source: tsModule({
        consts: [
          {
            name: "entityFieldAssignmentKeys",
            value: Object.fromEntries(assignmentBindings),
          },
          {
            name: "entityFieldEnvelopeKeys",
            value: Object.fromEntries(governedKeyBindings),
          },
          {
            name: "entityFieldEnvelopeDependencies",
            value: Object.fromEntries(dependencyBindings),
          },
        ],
      }),
    },
  ];
};
