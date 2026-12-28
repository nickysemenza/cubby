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
import { DERIVED_GALLERY_EDGE_NOTE } from "@cubby/schemas/entity-definitions/definition";
import {
  declarationModules,
  declaredGalleryEntities,
  objectValue,
  type CompiledEntity,
  type DeclarationObject,
} from "./declaration-types.ts";
export * from "./declaration-types.ts";

export const compileLoadedEntityDeclarations = (
  loaded: readonly DeclarationObject[],
): CompiledEntity[] => {
  return compileEntityDeclarations(loaded);
};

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
      const publicReadSchemas: Record<string, z.ZodType> = {};
      if (
        typeof raw.model === "object" &&
        raw.model !== null &&
        "fields" in raw.model &&
        Array.isArray(raw.model.fields)
      ) {
        for (const field of raw.model.fields) {
          if (
            typeof field === "object" &&
            field !== null &&
            "key" in field &&
            typeof field.key === "string" &&
            "validation" in field &&
            typeof field.validation === "object" &&
            field.validation !== null &&
            "publicRead" in field.validation &&
            field.validation.publicRead instanceof z.ZodType
          ) {
            const readKey =
              "readKey" in field && typeof field.readKey === "string"
                ? field.readKey
                : field.key;
            publicReadSchemas[readKey] = field.validation.publicRead;
          }
        }
      }
      declarationModules.set(String(raw.key), {
        path: `../entity-definitions/${entry.name.replace(/\.ts$/, "")}`,
        readSchemas: z
          .object({
            output: z.instanceof(z.ZodObject),
            list: z.instanceof(z.ZodObject),
            detail: z.instanceof(z.ZodObject),
          })
          .parse(raw.readSchemas),
        publicReadSchemas,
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
            "note" in edge &&
            edge.note === DERIVED_GALLERY_EDGE_NOTE,
        )
      )
        declaredGalleryEntities.add(String(raw.key));
      return raw;
    }),
  );
  const entities = compileLoadedEntityDeclarations(loaded);
  const customReadModuleCache = new Map<string, Record<string, unknown>>();
  const loadContractReadSchema = async (
    entityKey: string,
    ref: { readonly module: string; readonly export: string },
    fallback: z.ZodObject,
  ): Promise<z.ZodObject> => {
    if (ref.module === `@cubby/schemas/entity-contracts/${entityKey}`) {
      const mod = declarationModules.get(entityKey);
      if (mod) {
        if (ref.export.endsWith("RawListItemOut")) return mod.readSchemas.list;
        if (ref.export.endsWith("RawDetailOut")) return mod.readSchemas.detail;
        return mod.readSchemas.output;
      }
      return fallback;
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
          loadContractReadSchema(entity.key, c.output, mod.readSchemas.output),
          loadContractReadSchema(entity.key, c.list, mod.readSchemas.list),
          loadContractReadSchema(entity.key, c.detail, mod.readSchemas.detail),
          loadContractReadSchema(
            entity.key,
            c.mcpOutput,
            mod.readSchemas.output,
          ),
          loadContractReadSchema(entity.key, c.mcpList, mod.readSchemas.list),
          loadContractReadSchema(
            entity.key,
            c.mcpDetail,
            mod.readSchemas.detail,
          ),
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
  return {
    entities,
    declarations: loaded,
    edges: loaded.flatMap((raw, index) => parsedEntity(raw, index).edges),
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
  const byKey = new Map<string, (typeof ENTITY_IDENTITIES)[number]>(
    ENTITY_IDENTITIES.map((entry) => [entry.key, entry]),
  );
  for (const entity of entities) {
    const identity = byKey.get(entity.key);
    if (!identity) {
      throw new EntityDeclarationError(
        `Missing ${entity.key} in packages/schemas/src/values/entity-identities.ts`,
      );
    }
    const actualShortcode = entity.shortcode ?? null;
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
