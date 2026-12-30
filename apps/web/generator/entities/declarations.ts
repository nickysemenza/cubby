import {
  ENTITY_IDENTITIES,
  ENTITY_KEYS,
} from "@cubby/schemas/values/entity-identities";
import type { EdgeDefinition } from "@cubby/schemas/entity-definitions/edges";
import { compileEntityDeclarations, parsedEntity } from "./compile.ts";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { validatePredicateBaseline } from "./predicate-baseline.ts";
import { EntityDeclarationError, SPEC_DIRECTORY } from "./source.ts";
import { publicReadFieldSchemas } from "@cubby/schemas/entity-definitions/definition";
import {
  declarationModules,
  declaredGalleryEntities,
  isDeclarationObject,
  objectValue,
  type CompiledEntity,
  type DeclarationObject,
} from "./declaration-types.ts";
export * from "./declaration-types.ts";

export const loadEntityDeclarationBundle = async (): Promise<{
  entities: CompiledEntity[];
  declarations: DeclarationObject[];
  edges: EdgeDefinition[];
}> => {
  const entries = (await readdir(SPEC_DIRECTORY, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".entity.ts"))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (entries.length === 0)
    throw new EntityDeclarationError(
      `${SPEC_DIRECTORY} has no entity declarations.`,
    );
  const loaded = await Promise.all(
    entries.map(async (entry) => {
      const module = await import(
        pathToFileURL(resolve(SPEC_DIRECTORY, entry.name)).href
      );
      const raw = objectValue(module.default, entry.name);
      // Filter schemas are generated from descriptors (`deriveSchema`); a
      // hand-written map would silently shadow them.
      if (module.filterSchemas !== undefined || "filterSchemas" in raw)
        throw new EntityDeclarationError(
          `${entry.name} exports filterSchemas; declare filters as descriptors with deriveSchema instead.`,
        );
      declarationModules.set(String(raw.key), {
        path: `../entity-definitions/${entry.name.replace(/\.ts$/, "")}`,
        readSchemas: z
          .object({
            output: z.instanceof(z.ZodObject),
            list: z.instanceof(z.ZodObject),
            detail: z.instanceof(z.ZodObject),
          })
          .parse(raw.readSchemas),
        publicReadSchemas: {},
        enumExports: Object.keys(module).filter((key) =>
          key.startsWith("generated"),
        ),
      });
      if (
        Array.isArray(raw.edges) &&
        raw.edges.some(
          (edge: unknown) =>
            typeof edge === "object" &&
            edge !== null &&
            "storage" in edge &&
            isDeclarationObject(edge.storage) &&
            edge.storage.column === "EntityAttachment.entityId",
        )
      )
        declaredGalleryEntities.add(String(raw.key));
      return raw;
    }),
  );
  const entities = compileEntityDeclarations(loaded);
  const customReadModuleCache = new Map<string, Record<string, unknown>>();
  const loadContractReadSchema = async (
    entityKey: string,
    ref: { readonly module: string; readonly export: string },
    readSchemas: NonNullable<
      ReturnType<typeof declarationModules.get>
    >["readSchemas"],
  ): Promise<z.ZodObject> => {
    if (ref.module === `@cubby/schemas/entity-contracts/${entityKey}`) {
      if (ref.export.endsWith("RawListItemOut")) return readSchemas.list;
      if (ref.export.endsWith("RawDetailOut")) return readSchemas.detail;
      return readSchemas.output;
    }
    let loadedMod = customReadModuleCache.get(ref.module);
    if (!loadedMod) {
      loadedMod = (await import(ref.module)) as Record<string, unknown>;
      customReadModuleCache.set(ref.module, loadedMod);
    }
    const schema = loadedMod[ref.export];
    if (!(schema instanceof z.ZodObject)) {
      throw new EntityDeclarationError(
        `${entityKey} contract read ${ref.module}#${ref.export} is not a ZodObject.`,
      );
    }
    return schema;
  };
  await Promise.all(
    entities.map(async (entity) => {
      if (entity.contract === null) return;
      const mod = declarationModules.get(entity.key);
      if (!mod) return;
      const c = entity.contract;
      const [output, list, detail, mcpOutput, mcpList, mcpDetail] =
        await Promise.all([
          loadContractReadSchema(entity.key, c.output, mod.readSchemas),
          loadContractReadSchema(entity.key, c.list, mod.readSchemas),
          loadContractReadSchema(entity.key, c.detail, mod.readSchemas),
          loadContractReadSchema(entity.key, c.mcpOutput, mod.readSchemas),
          loadContractReadSchema(entity.key, c.mcpList, mod.readSchemas),
          loadContractReadSchema(entity.key, c.mcpDetail, mod.readSchemas),
        ]);
      mod.contractReadSchemas = {
        output,
        list,
        detail,
        mcpOutput,
        mcpList,
        mcpDetail,
      };
    }),
  );
  validateEntityIdentitiesParity(entities);
  validatePredicateBaseline(entities);
  const edges = loaded.flatMap((raw, index) => {
    const parsed = parsedEntity(raw, index);
    const mod = declarationModules.get(parsed.key);
    if (mod && parsed.model) {
      mod.publicReadSchemas = publicReadFieldSchemas({
        model: parsed.model,
      }) as Record<string, z.ZodType>;
    }
    return parsed.edges;
  });
  return {
    entities,
    declarations: loaded,
    edges,
  };
};

const validateEntityIdentitiesParity = (
  entities: readonly CompiledEntity[],
) => {
  const expectedKeys = [...ENTITY_KEYS];
  const actualKeys = entities.map((entity) => entity.key);
  if (
    expectedKeys.length !== actualKeys.length ||
    expectedKeys.some((key, index) => actualKeys[index] !== key)
  ) {
    throw new EntityDeclarationError(
      `ENTITY_IDENTITIES/ENTITY_KEYS in packages/schemas/src/values/entity-identities.ts drifted from *.entity.ts declarations.\nExpected: ${expectedKeys.join(", ")}\nActual:   ${actualKeys.join(", ")}`,
    );
  }
  for (const [index, entity] of entities.entries()) {
    const identity = ENTITY_IDENTITIES[index]!;
    const actualShortcode = entity.shortcode;
    if (identity.shortcode !== actualShortcode) {
      throw new EntityDeclarationError(
        `${entity.key} shortcode mismatch: entity-identities.ts has ${String(identity.shortcode)}, declaration has ${String(actualShortcode)}`,
      );
    }
    const actualBasePath = entity.route?.basePath ?? null;
    if (actualBasePath !== null && identity.basePath !== actualBasePath) {
      throw new EntityDeclarationError(
        `${entity.key} basePath mismatch: entity-identities.ts has ${identity.basePath}, declaration has ${actualBasePath}`,
      );
    }
    const actualImageStorage =
      typeof entity.imagePolicy?.storage === "string"
        ? entity.imagePolicy.storage
        : null;
    if (identity.imageStorage !== actualImageStorage) {
      throw new EntityDeclarationError(
        `${entity.key} imageStorage mismatch: entity-identities.ts has ${String(identity.imageStorage)}, declaration has ${String(actualImageStorage)}`,
      );
    }
  }
};

export const loadEntityDeclarations = async (): Promise<CompiledEntity[]> =>
  (await loadEntityDeclarationBundle()).entities;
