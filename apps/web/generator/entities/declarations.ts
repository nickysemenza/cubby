import {
  ENTITY_IDENTITIES,
  ENTITY_KEYS,
  IMAGE_ASSOCIATION_STORAGE,
  SHORTCODE_PREFIX,
} from "@cubby/schemas/values/entity-identities";
import { compileEntityDeclarations } from "./compile.ts";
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
  validateEntityIdentitiesParity(entities);
  validatePredicateBaseline(entities);
  return { entities, declarations: loaded };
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
  const shortcodeByKey = new Map<string, string>(
    Object.entries(SHORTCODE_PREFIX),
  );
  const imageStorageByKey = new Map<string, string>(
    Object.entries(IMAGE_ASSOCIATION_STORAGE),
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
    const prefixValue = shortcodeByKey.get(entity.key) ?? null;
    if (prefixValue !== actualShortcode) {
      throw new EntityDeclarationError(
        `${entity.key} SHORTCODE_PREFIX mismatch: ${String(prefixValue)} vs ${String(actualShortcode)}`,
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
    const storageEntry = imageStorageByKey.get(entity.key) ?? null;
    if (storageEntry !== actualImageStorage) {
      throw new EntityDeclarationError(
        `${entity.key} IMAGE_ASSOCIATION_STORAGE mismatch: ${String(storageEntry)} vs ${String(actualImageStorage)}`,
      );
    }
  }
};

export const loadEntityDeclarations = async (): Promise<CompiledEntity[]> =>
  (await loadEntityDeclarationBundle()).entities;
