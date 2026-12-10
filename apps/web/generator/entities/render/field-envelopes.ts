import { pascalCase } from "@cubby/shared/text-case";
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
import { renderEmbeddedField } from "./embedded-field.ts";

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

  const artifacts = entities.flatMap((entity) => {
    if (entity.contract === null) return [];
    const contract = entity.contract;
    const declaration = declarationModules.get(entity.key);
    if (declaration === undefined)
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
    const fieldSpecEntries: [
      string,
      { mode: "create" | "update"; key: string } | null,
    ][] = fields.map((field) => {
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
      if (mode !== null) assignmentKeys.push(field.key);
      return [
        field.readKey ?? field.key,
        mode === null ? null : { mode, key: field.key },
      ];
    });
    assignmentBindings.push([entity.key, assignmentKeys]);
    // Quality and display images are synthesized by the existing read/media
    // decorators and do not need hand-written per-entity declarations.
    if (!fields.some((field) => (field.readKey ?? field.key) === "dataQuality"))
      fieldSpecEntries.push(["dataQuality", null]);
    if (
      !fields.some((field) => (field.readKey ?? field.key) === "displayImages")
    )
      fieldSpecEntries.push(["displayImages", null]);
    const name = entity.key.replaceAll(/-([a-z])/gu, (_, letter: string) =>
      letter.toUpperCase(),
    );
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
      if (schema instanceof z.ZodArray)
        return hasReadPath(schema.element, path);
      if (schema instanceof z.ZodDiscriminatedUnion)
        return schema.options.some((option) => hasReadPath(option, path));
      const [key, ...remaining] = path;
      if (key === undefined) return schema instanceof z.ZodObject;
      if (!(schema instanceof z.ZodObject)) return false;
      const child = schema.shape[key];
      return child !== undefined && hasReadPath(child, remaining);
    };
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
          const schema =
            projection.endsWith("List") || projection === "list"
              ? declaration.readSchemas.list
              : projection.endsWith("Detail") || projection === "detail"
                ? declaration.readSchemas.detail
                : declaration.readSchemas.output;
          return hasReadPath(schema, path) ? [projection] : [];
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
      projection: (typeof readImports)[number][0],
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
      const schema = projection.toLowerCase().endsWith("list")
        ? declaration.readSchemas.list
        : projection.toLowerCase().endsWith("detail")
          ? declaration.readSchemas.detail
          : declaration.readSchemas.output;
      assertDeclaredImages(schema, [], projection, new Set());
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

    const envelopeFieldsArtifact: EntityArtifacts = {
      relativePath: `packages/schemas/src/generated/entity-field-envelope-fields.${entity.key}.gen.ts`,
      source: tsModule({
        imports: [
          { from: declaration.path, default: "definition" },
          {
            from: "../entity-definitions/definition",
            names: ["buildFieldEnvelopeFields", "publicReadFieldSchemas"],
          },
        ],
        consts: [
          {
            name: "fieldSpec",
            exported: false,
            value: Object.fromEntries(fieldSpecEntries),
          },
        ],
        bindings: [
          {
            name: `${name}PublicReadFields`,
            factory: "publicReadFieldSchemas",
            args: [tsReference("definition")],
          },
          {
            name: `${name}FieldEnvelopeFields`,
            factory: "buildFieldEnvelopeFields",
            args: [tsReference("definition"), tsReference("fieldSpec")],
          },
        ],
      }),
    };

    if (nested.length === 0) {
      return [
        envelopeFieldsArtifact,
        {
          relativePath: `packages/schemas/src/generated/entity-field-envelopes.${entity.key}.gen.ts`,
          source: tsModule({
            imports: [
              {
                from: `./entity-field-envelope-fields.${entity.key}.gen`,
                names: [
                  `${name}FieldEnvelopeFields`,
                  `${name}PublicReadFields`,
                ],
              },
              {
                from: "../entity-read-media",
                names: ["compileFieldEnvelopeSchemas"],
              },
              ...readImports.map(([projection, ref]) => ({
                from: ref.module,
                names: [`${ref.export} as ${projection}Read`],
              })),
            ],
            consts: [
              {
                name: "envelopeSpec",
                exported: false,
                value: {
                  name: pascalCase(entityContractName(entity.key)),
                  output: tsReference("outputRead"),
                  list: tsReference("listRead"),
                  detail: tsReference("detailRead"),
                  mcpOutput: tsReference("mcpOutputRead"),
                  mcpList: tsReference("mcpListRead"),
                  mcpDetail: tsReference("mcpDetailRead"),
                  fields: tsReference(`${name}FieldEnvelopeFields`),
                  publicReads: tsReference(`${name}PublicReadFields`),
                },
              },
            ],
            bindings: [
              {
                name: `${name}FieldEnvelopeSchemas`,
                factory: "compileFieldEnvelopeSchemas",
                args: [tsReference("envelopeSpec")],
              },
            ],
            exports: [
              {
                from: `./entity-field-envelope-fields.${entity.key}.gen`,
                names: [`${name}FieldEnvelopeFields`],
              },
            ],
          }),
        },
      ];
    }

    const embedded = (projection: string) =>
      nested.some((binding) =>
        binding.projections.some((value) => value === projection),
      )
        ? `${projection}EmbeddedRead`
        : `${projection}Read`;
    let usesZod = false;
    const recursiveProjections = new Set<string>();
    const nestedSource = readImports
      .map(([projection]) => {
        const bindings = nested.filter((binding) =>
          binding.projections.includes(projection),
        );
        if (!bindings.length) return "";
        const rawProjection =
          projection.endsWith("List") || projection === "list"
            ? declaration.readSchemas.list
            : projection.endsWith("Detail") || projection === "detail"
              ? declaration.readSchemas.detail
              : declaration.readSchemas.output;
        const lines: string[] = [];
        let source = `${projection}Read`;
        for (const [index, binding] of bindings
          .filter((binding) => !binding.recursive)
          .entries()) {
          const next = `${projection}Embedded${index}Read`;
          const rendered = renderEmbeddedField(
            rawProjection,
            source,
            binding.path,
            binding.entity,
          );
          usesZod ||= rendered.usesZod;
          lines.push(`const ${next} = ${rendered.code};`);
          source = next;
        }
        const recursive = bindings.filter((binding) => binding.recursive);
        if (!recursive.length)
          lines.push(`const ${projection}EmbeddedRead = ${source};`);
        if (recursive.length) {
          if (projection !== "detail" && projection !== "mcpDetail")
            throw new EntityDeclarationError(
              `${entity.key} recursive embeddings require a detail projection`,
            );
          usesZod = true;
          recursiveProjections.add(projection);
          const node = `${name}${projection}Node`;
          const edges = recursive.map((binding) => {
            const key = binding.path[0];
            if (key === undefined)
              throw new EntityDeclarationError(
                "A recursive edge requires a key",
              );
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
            const value = `${node}${array ? "[]" : ""}`;
            const lazy = `z.ZodLazy<z.ZodType<${value}>>`;
            return {
              key: JSON.stringify(key),
              type: `${JSON.stringify(key)}${optional ? "?" : ""}: ${value}`,
              shape: `${JSON.stringify(key)}: ${optional ? `z.ZodOptional<${lazy}>` : lazy}`,
              schema: `${JSON.stringify(key)}: z.lazy((): z.ZodType<${value}> => ${projection}EnvelopeRead${array ? ".array()" : ""})${optional ? ".optional()" : ""}`,
            };
          });
          const omitted = edges.map((edge) => `${edge.key}: true`).join(",");
          lines.push(
            `const ${projection}EnvelopeBase = withFieldEnvelopes(${source}.omit({${omitted}}), ${name}FieldEnvelopeFields, ${name}PublicReadFields);`,
          );
          lines.push(
            `type ${node} = z.output<typeof ${projection}EnvelopeBase> & {${edges.map((edge) => edge.type).join(";")}};`,
          );
          lines.push(
            `const ${projection}EnvelopeRead: z.ZodObject<typeof ${projection}EnvelopeBase.shape & {${edges.map((edge) => edge.shape).join(";")}}> = ${projection}EnvelopeBase.extend({${edges.map((edge) => edge.schema).join(",")}});`,
          );
          if (projection === "detail")
            lines.push(
              `export const ${name}DetailNode = ${projection}EnvelopeRead;`,
            );
        }
        return lines.join("\n") + "\n";
      })
      .join("");

    return [
      envelopeFieldsArtifact,
      {
        relativePath: `packages/schemas/src/generated/entity-field-envelopes.${entity.key}.gen.ts`,
        source: rawSource(
          generatedHeader +
            `import { ${name}FieldEnvelopeFields, ${name}PublicReadFields } from "./entity-field-envelope-fields.${entity.key}.gen";\n` +
            `export { ${name}FieldEnvelopeFields } from "./entity-field-envelope-fields.${entity.key}.gen";\n` +
            readImports
              .map(
                ([projection, ref]) =>
                  `import { ${ref.export} as ${projection}Read } from ${JSON.stringify(ref.module)};`,
              )
              .join("\n") +
            "\n" +
            'import { withFieldEnvelopes } from "../field-envelope";\n' +
            'import { withEntityListMedia, withEntityDetailMedia, nameFieldEnvelopeSchemas } from "../entity-read-media";\n' +
            (usesZod ? 'import { z } from "zod";\n' : "") +
            nestedTargets
              .filter((target) => target !== entity.key)
              .map(
                (target) =>
                  `import { ${target}FieldEnvelopeFields, ${target}PublicReadFields } from "./entity-field-envelope-fields.${target}.gen";\n`,
              )
              .join("") +
            nestedSource +
            `const fields = ${name}FieldEnvelopeFields;\n\n` +
            `export const ${name}FieldEnvelopeSchemas = nameFieldEnvelopeSchemas(${JSON.stringify(pascalCase(entityContractName(entity.key)))}, {\n` +
            `  output: withFieldEnvelopes(${embedded("output")}, fields, ${name}PublicReadFields),\n` +
            `  list: withFieldEnvelopes(withEntityListMedia(${embedded("list")}), fields, ${name}PublicReadFields),\n` +
            `  detail: ${recursiveProjections.has("detail") ? "withEntityDetailMedia(detailEnvelopeRead).omit({displayImages:true})" : `withFieldEnvelopes(withEntityDetailMedia(${embedded("detail")}), fields, ${name}PublicReadFields)`},\n` +
            `  mcpOutput: withFieldEnvelopes(${embedded("mcpOutput")}, fields, ${name}PublicReadFields),\n` +
            `  mcpList: withFieldEnvelopes(withEntityListMedia(${embedded("mcpList")}), fields, ${name}PublicReadFields),\n` +
            `  mcpDetail: ${recursiveProjections.has("mcpDetail") ? "withEntityDetailMedia(mcpDetailEnvelopeRead).omit({displayImages:true})" : `withFieldEnvelopes(withEntityDetailMedia(${embedded("mcpDetail")}), fields, ${name}PublicReadFields)`},\n` +
            "});\n",
        ),
      },
    ];
  });

  return [
    ...artifacts,
    {
      relativePath:
        "packages/schemas/src/generated/entity-image-attachment.gen.ts",
      source: tsModule({
        imports: [
          { from: "../image-raw-read", names: ["rawImageOutput"] },
          {
            from: "./entity-field-envelope-fields.image.gen",
            names: ["imageFieldEnvelopeFields", "imagePublicReadFields"],
          },
          { from: "../field-envelope", names: ["withFieldEnvelopes"] },
        ],
        bindings: [
          {
            name: "imageAttachmentReadSchema",
            factory: "withFieldEnvelopes",
            args: [
              tsReference("rawImageOutput"),
              tsReference("imageFieldEnvelopeFields"),
              tsReference("imagePublicReadFields"),
            ],
          },
        ],
      }),
    },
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
