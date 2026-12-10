import { capitalize } from "@cubby/shared/text-case";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseSync, type Expression, type ObjectExpression } from "oxc-parser";
import { format } from "oxfmt";
import { z } from "zod";
import { type EntityArtifacts, tsModule, tsReference } from "../artifacts.ts";
import { scanUsedGeneratedImports } from "../used-imports.ts";
import { EntityDeclarationError, SPEC_DIRECTORY } from "./source.ts";

const property = (object: ObjectExpression, name: string) =>
  object.properties.find(
    (candidate) =>
      candidate.type === "Property" &&
      candidate.key.type === "Identifier" &&
      candidate.key.name === name,
  );

const literal = (value: Expression | undefined, where: string) => {
  const parsed = z
    .string()
    .nullable()
    .safeParse(value?.type === "Literal" ? value.value : undefined);
  if (!parsed.success)
    throw new EntityDeclarationError(
      `${where} must be a string or null literal.`,
    );
  return parsed.data;
};

const valueOf = (object: ObjectExpression, name: string) => {
  const found = property(object, name);
  // SAFETY: an object literal's non-shorthand property value is an expression;
  // `literal` and the ObjectExpression checks below reject any other shape.
  return found?.type === "Property" ? (found.value as Expression) : undefined;
};

/**
 * `capabilities.images.storage` as written, for the image contracts declarations
 * import. An entity with no direct storage, or no capabilities block, reads null.
 */
const directImageStorage = (declaration: ObjectExpression, name: string) => {
  const capabilities = valueOf(declaration, "capabilities");
  const images =
    capabilities?.type === "ObjectExpression"
      ? valueOf(capabilities, "images")
      : undefined;
  if (images?.type !== "ObjectExpression") return null;
  const storage = valueOf(images, "storage");
  if (storage?.type === "Literal" && storage.value === false) return null;
  return literal(storage, `${name} capabilities.images.storage`);
};

/**
 * The shortcode registry is read from the declarations' source instead of
 * their evaluated modules: every declaration imports `@cubby/shared`, whose
 * shortcode schemas are built from this registry, so it must exist before the
 * first declaration can load (a fresh checkout has no generated files).
 */
export const renderShortcodeRegistryArtifacts = async (): Promise<
  readonly EntityArtifacts[]
> => {
  const files = (await readdir(SPEC_DIRECTORY))
    .filter((name) => name.endsWith(".entity.ts"))
    .sort((left, right) => left.localeCompare(right));
  const entityKeys: string[] = [];
  const prefixes: Record<string, string> = {};
  const imageStorage: Record<string, string> = {};
  for (const name of files) {
    const path = resolve(SPEC_DIRECTORY, name);
    const program = parseSync(path, await readFile(path, "utf8")).program;
    const exported = program.body.find(
      (statement) => statement.type === "ExportDefaultDeclaration",
    );
    const call =
      exported?.type === "ExportDefaultDeclaration"
        ? exported.declaration
        : undefined;
    const argument =
      call?.type === "CallExpression" ? call.arguments[0] : undefined;
    let declaration =
      argument?.type === "ObjectExpression" ? argument : undefined;
    if (argument?.type === "Identifier" && argument.name === "definition") {
      for (const statement of program.body) {
        const variableDeclaration =
          statement.type === "ExportNamedDeclaration"
            ? statement.declaration
            : statement;
        if (variableDeclaration?.type !== "VariableDeclaration") continue;
        for (const binding of variableDeclaration.declarations) {
          const pattern = binding.id;
          if (
            pattern.type !== "ObjectPattern" ||
            !["definition", "readSchemas"].every((name) =>
              pattern.properties.some(
                (property) =>
                  property.type === "Property" &&
                  property.value.type === "Identifier" &&
                  property.value.name === name,
              ),
            ) ||
            binding.init?.type !== "CallExpression" ||
            binding.init.callee.type !== "Identifier" ||
            binding.init.callee.name !== "defineEntityModel"
          )
            continue;
          const body = binding.init.arguments[0];
          if (body?.type === "ObjectExpression") declaration = body;
        }
      }
    }
    if (!declaration)
      throw new EntityDeclarationError(
        `${name} must export default defineEntity(definition, …) with an exported literal defineEntityModel body.`,
      );
    const key = literal(valueOf(declaration, "key"), `${name} key`);
    const identifiers = valueOf(declaration, "identifiers");
    if (identifiers?.type !== "ObjectExpression" || key === null)
      throw new EntityDeclarationError(
        `${name} must declare key and identifiers literally.`,
      );
    entityKeys.push(key);
    const shortcode = literal(
      valueOf(identifiers, "shortcode"),
      `${name} identifiers.shortcode`,
    );
    if (shortcode !== null) prefixes[key] = shortcode;
    const storage = directImageStorage(declaration, name);
    if (storage !== null) imageStorage[key] = storage;
  }
  const imageStorageOrder = ["gallery", "cover", "logo"];
  const attachable = Object.entries(imageStorage).sort(
    ([, left], [, right]) =>
      imageStorageOrder.indexOf(left) - imageStorageOrder.indexOf(right),
  );
  const prefixKeys = Object.keys(prefixes);
  const { shortcodes: usedShortcodes } = scanUsedGeneratedImports();
  const shortcodeConsts = prefixKeys
    .map((type) => ({
      name: `${type}Shortcode`,
      value: tsReference("SHORTCODE_SCHEMA", type),
    }))
    .filter(({ name }) => usedShortcodes === null || usedShortcodes.has(name));
  const shortcodeTypes = prefixKeys
    .map((type) => ({
      name: `${capitalize(type)}Shortcode`,
      target: `ShortcodeFor<${JSON.stringify(type)}>`,
    }))
    .filter(({ name }) => usedShortcodes === null || usedShortcodes.has(name));
  return [
    {
      relativePath:
        "packages/schemas/src/entity-definitions/definition-catalog.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "./catalog-helpers",
            typeOnly: true,
            names: ["UnionOf"],
          },
          ...files.map((file, index) => ({
            from: `./${file.slice(0, -3)}`,
            typeOnly: true,
            names: [`definition as Definition${index}`],
          })),
        ],
        types: [
          {
            name: "EntityDefinitions",
            target: `UnionOf<[${files.map((_, index) => `typeof Definition${index}`).join(", ")}]>`,
          },
        ],
      }),
    },
    {
      relativePath: "packages/shared/src/generated/shortcode-registry.gen.ts",
      source: (
        await format(
          "shortcode-registry.gen.ts",
          tsModule({
            imports: [
              { from: "../record", typeOnly: true, names: ["RecordKey"] },
            ],
            consts: [
              { name: "ENTITY_KEYS", value: entityKeys },
              { name: "SHORTCODE_PREFIX", value: prefixes },
            ],
            types: [
              {
                name: "ShortcodeType",
                target: "RecordKey<typeof SHORTCODE_PREFIX>",
              },
            ],
          }),
        )
      ).code,
    },
    {
      relativePath:
        "packages/schemas/src/entity-definitions/image-association-storage.gen.ts",
      source: tsModule({
        imports: [
          { from: "./catalog-helpers", names: ["literalObjectSchema"] },
        ],
        consts: [
          {
            name: "imageAssociationStorageSpec",
            exported: false,
            value: Object.fromEntries(attachable),
          },
        ],
        bindings: [
          {
            name: "imageAssociationStorage",
            factory: "literalObjectSchema",
            args: [tsReference("imageAssociationStorageSpec")],
          },
        ],
      }),
    },
    {
      relativePath: "packages/shared/src/generated/shortcode-named.gen.ts",
      source: tsModule({
        imports: [
          ...(shortcodeConsts.length > 0
            ? [{ from: "../shortcode-schema", names: ["SHORTCODE_SCHEMA"] }]
            : []),
          ...(shortcodeTypes.length > 0
            ? [
                {
                  from: "../shortcode-schema",
                  typeOnly: true,
                  names: ["ShortcodeFor"],
                },
              ]
            : []),
        ],
        consts: shortcodeConsts,
        types: shortcodeTypes,
      }),
    },
  ];
};
