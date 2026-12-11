import { ENTITY_KEYS } from "@cubby/shared/entity-keys";
import { pascalCase } from "@cubby/shared/text-case";
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { childSchemas, discriminatorOf } from "../../src/lib/operation-wire.ts";

/**
 * Native models are named after the Zod schemas the packages export:
 * `productTopLevelOut` becomes `ProductTopLevelOut`. Every exported schema
 * of these modules is registered in `z.globalRegistry` under that name
 * BEFORE operation contracts are imported, so the wire projections built from
 * them carry the names into the document.
 *
 * Precedence: an explicit `.meta({ id })` wins; the first export of an
 * instance wins over a re-export; a second, different instance claiming a
 * taken bare name is qualified with its module name; a collision on the
 * qualified name is an error naming both sources.
 */

/**
 * Package export subpaths that hold test helpers or transport contracts, not
 * schemas (`@cubby/usda/contract` is a generated operation contract).
 */
const EXCLUDED_SUBPATHS = new Set(["./testing", "./contract"]);

/** Web-side schema modules the HTTP contract reaches, relative to src. */
const WEB_SCHEMA_MODULES = [
  "contracts/entity-kernel-wire.ts",
  "server/entity-kernel/contracts.ts",
  "server/generated/entity-bindings.gen.ts",
  "server/entity-reads/list-contracts.ts",
  "server/entity-reads/detail-contracts.ts",
] as const;

const packageExports = z.object({
  exports: z.record(z.string(), z.unknown()),
});

/** `ledger-party` -> `LedgerParty`, `productTopLevelOut` -> `ProductTopLevelOut`. */
const pascal = (name: string): string =>
  pascalCase(name.replace(/Schema$/u, ""));

interface SchemaModule {
  specifier: string;
  /** The module's own name for qualifying a colliding component name. */
  qualifier: string;
}

/**
 * A workspace package's export subpaths, resolved to file URLs through its
 * own `exports` map. The generator lives outside `apps/web`, so it cannot
 * resolve `@cubby/schemas/<subpath>` as a bare specifier; the file URL of the
 * real path names the same module instance the contract imports, because
 * Node keys ESM modules by their symlink-resolved path.
 */
const packageModules = (
  name: string,
  packageJsonUrl: URL,
  rootQualifier = name.split("/").at(-1)!,
): SchemaModule[] => {
  const { exports } = packageExports.parse(
    JSON.parse(readFileSync(packageJsonUrl, "utf8")),
  );
  return (
    Object.entries(exports)
      // Compiler inputs are authoring metadata, not HTTP schema-name owners.
      .filter(
        ([subpath]) =>
          !subpath.startsWith("./compiler/") &&
          !subpath.startsWith("./entity-contracts/") &&
          !EXCLUDED_SUBPATHS.has(subpath),
      )
      .flatMap(([subpath, target]): [string, string][] => {
        const path = z.string().parse(target);
        if (!subpath.includes("*")) return [[subpath, path]];
        const [prefix, suffix] = path.replace(/^\.\//, "").split("*");
        if (prefix === undefined || suffix === undefined)
          throw new Error(
            `Pattern export ${name}/${subpath} requires a pattern target.`,
          );
        return (
          globSync(path, {
            cwd: fileURLToPath(new URL(".", packageJsonUrl)),
          })
            // Retired wrapper files survive until the final prune. They must not
            // become schema owners while generating from a smaller source catalog.
            .filter(
              (file) =>
                subpath !== "./entities/*" ||
                ENTITY_KEYS.some(
                  (key) =>
                    key ===
                    file.slice(
                      prefix.length,
                      suffix.length ? -suffix.length : undefined,
                    ),
                ),
            )
            .map((file) => [
              subpath.replace(
                "*",
                file.slice(
                  prefix.length,
                  suffix.length ? -suffix.length : undefined,
                ),
              ),
              file,
            ])
        );
      })
      // Code-unit order, as `Object.keys(...).sort()` gave before the URLs
      // replaced bare specifiers: first-export-wins naming depends on it.
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([subpath, target]) => ({
        specifier: new URL(z.string().parse(target), packageJsonUrl).href,
        qualifier: pascal(subpath === "." ? rootQualifier : subpath.slice(2)),
      }))
  );
};

const schemaModules = (srcUrl: URL): SchemaModule[] => [
  ...packageModules(
    "@cubby/schemas",
    new URL("../../../packages/schemas/package.json", srcUrl),
  ),
  ...packageModules(
    "@cubby/usda",
    new URL("../../../packages/usda/package.json", srcUrl),
    // Pinned: renaming it would requalify colliding Native model names.
    "usda-schemas",
  ),
  ...WEB_SCHEMA_MODULES.map((path) => ({
    specifier: new URL(path, srcUrl).href,
    qualifier: pascal(path.replace(/\.gen\.ts$|\.ts$/u, "")),
  })),
];

/**
 * Register every exported schema under its component name and return the
 * name -> schema map. `srcUrl` is the `apps/web/src/` directory.
 */
export async function registerSchemaNames(
  srcUrl: URL,
): Promise<Map<string, z.ZodType>> {
  const named = new Map<string, z.ZodType>();
  const owners = new Map<z.ZodType, string>();
  const claim = (id: string, schema: z.ZodType, source: string) => {
    const clash = named.get(id);
    if (clash !== undefined && clash !== schema)
      throw new Error(
        `Native model name collision on ${id}: ${source} and ${owners.get(clash) ?? "an explicit .meta({ id })"} name different schemas. Give one of them an explicit .meta({ id }).`,
      );
    named.set(id, schema);
    owners.set(schema, source);
  };
  const claimRegistryIds = () => {
    for (const [id, schema] of z.globalRegistry._idmap) {
      if (schema instanceof z.ZodType && !owners.has(schema)) {
        claim(id, schema, "explicit .meta({ id })");
      }
    }
  };
  let claimedPackageIds = false;
  const webPrefix = new URL(".", srcUrl).href;
  for (const { specifier, qualifier } of schemaModules(srcUrl)) {
    if (!claimedPackageIds && specifier.startsWith(webPrefix)) {
      claimRegistryIds();
      claimedPackageIds = true;
    }
    const entityMatch =
      /\/packages\/schemas\/src\/generated\/entities\/([^/]+)\.gen\.ts$/u.exec(
        specifier,
      );
    if (entityMatch?.[1]) {
      const entityKey = entityMatch[1];
      const envUrl = new URL(
        `../../../packages/schemas/src/generated/entity-field-envelopes.${entityKey}.gen.ts`,
        srcUrl,
      ).href;
      const envMod: Record<string, unknown> = await import(envUrl);
      const schemas = envMod[`${entityKey}FieldEnvelopeSchemas`];
      if (schemas && typeof schemas === "object") {
        const entries = Object.values(schemas)
          .filter(
            (value): value is z.ZodType =>
              value instanceof z.ZodType && !owners.has(value),
          )
          .map((value) => ({
            value,
            explicit: z.globalRegistry.get(value)?.id,
          }))
          .filter(
            (entry): entry is { value: z.ZodType; explicit: string } =>
              entry.explicit !== undefined,
          )
          .sort((a, b) =>
            a.explicit < b.explicit ? -1 : a.explicit > b.explicit ? 1 : 0,
          );
        for (const { value, explicit } of entries) {
          claim(explicit, value, `${envUrl}#${explicit}`);
        }
      }
    }
    const module: object = await import(specifier);
    // ESM namespaces list their exports in sorted order, so first-wins is
    // deterministic across runs.
    for (const [exportName, value] of Object.entries(module)) {
      if (!(value instanceof z.ZodType) || owners.has(value)) continue;
      const source = `${specifier}#${exportName}`;
      const explicit = z.globalRegistry.get(value)?.id;
      if (explicit !== undefined) {
        claim(explicit, value, source);
        continue;
      }
      const bare = pascal(exportName);
      const id =
        named.has(bare) || z.globalRegistry._idmap.has(bare)
          ? `${qualifier}${bare}`
          : bare;
      claim(id, value, source);
      z.globalRegistry.add(value, { ...z.globalRegistry.get(value), id });
    }
  }
  claimRegistryIds();
  const { listEntities } = await import(
    new URL("entity/generated/entity-read-keys.gen.ts", srcUrl).href
  );
  const { getEntityListItemSchema } = await import(
    new URL("server/entity-reads/list-contracts.ts", srcUrl).href
  );
  for (const entity of listEntities) {
    const schema = getEntityListItemSchema(entity);
    if (owners.has(schema)) continue;
    const id = z.globalRegistry.get(schema)?.id ?? pascal(`${entity}ListItem`);
    claim(id, schema, `entity list item ${entity}`);
    z.globalRegistry.add(schema, { ...z.globalRegistry.get(schema), id });
  }
  registerDiscriminatedMembers(named, claim);
  return named;
}

/** Name anonymous union members using their full path from a named schema. */
export function registerDiscriminatedMembers(
  named: Map<string, z.ZodType>,
  claim: (id: string, schema: z.ZodType, source: string) => void = (
    id,
    schema,
    source,
  ) => {
    const existing = named.get(id);
    if (existing && existing !== schema)
      throw new Error(`Native union model name collision on ${id}: ${source}`);
    named.set(id, schema);
  },
): void {
  const seen = new Set<z.ZodType>();
  for (const [id, schema] of named)
    nameUnionMembers(schema, id, [], seen, claim);
}

/** The constant a member's tag property carries, read off its JSON Schema. */
const literalTag = (option: z.ZodType, key: string): string | undefined => {
  const tag = childSchemas(option).find(([segment]) => segment === key)?.[1];
  if (tag === undefined) return undefined;
  const json = z.toJSONSchema(tag, { unrepresentable: "any" });
  const value = z
    .union([z.string(), z.number(), z.boolean()])
    .safeParse(json.const ?? json.enum?.[0]).data;
  return value === undefined ? undefined : String(value);
};

const structuralSegment = /^(?:innerType|\[|\||&|in$|out$|\(\))/u;

/**
 * A discriminated union's members must be components for the document's
 * `discriminator.mapping` to reference them, so an unnamed member is named
 * after the nearest named ancestor and its tag: `Source` + `url` gives
 * `SourceUrl`. When two unnamed unions share that ancestor, the property
 * path from it (`trail`) tells them apart. Walks every named export once.
 */
function nameUnionMembers(
  schema: z.ZodType,
  parent: string,
  trail: readonly string[],
  seen: Set<z.ZodType>,
  claim: (id: string, schema: z.ZodType, source: string) => void,
): void {
  if (seen.has(schema)) return;
  seen.add(schema);
  const key = discriminatorOf(schema);
  for (const [segment, child] of childSchemas(schema)) {
    if (key !== undefined && z.globalRegistry.get(child)?.id === undefined) {
      const tag = literalTag(child, key);
      if (tag !== undefined) {
        // Anonymous objects are named later by emitters, so absence from the named map
        // cannot prove that a shorter name is free. Keep the whole structural path.
        const id = `${parent}${trail.map(pascal).join("")}${pascal(tag)}`;
        claim(id, child, `${parent}${trail.join(".")}${segment}`);
        z.globalRegistry.add(child, { ...z.globalRegistry.get(child), id });
      }
    }
    const childId = z.globalRegistry.get(child)?.id;
    nameUnionMembers(
      child,
      childId ?? parent,
      childId !== undefined
        ? []
        : structuralSegment.test(segment)
          ? trail
          : [...trail, segment],
      seen,
      claim,
    );
  }
}
