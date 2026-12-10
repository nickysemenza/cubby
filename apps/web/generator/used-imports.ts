import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";

import { walkFiles } from "cubby/tooling/tree-digest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const SCAN_ROOTS: readonly { dir: string; tsx: boolean }[] = [
  { dir: "apps/web/src", tsx: true },
  { dir: "apps/web/tests", tsx: true },
  { dir: "apps/web/tooling", tsx: true },
  { dir: "apps/web/generator", tsx: false },
  { dir: "packages/schemas/src", tsx: false },
  { dir: "packages/shared/src", tsx: false },
  { dir: "packages/usda/src", tsx: false },
];

const isTargetGeneratedFile = (relPath: string): boolean =>
  relPath === "packages/shared/src/generated/shortcode-named.gen.ts" ||
  /^packages\/schemas\/src\/generated\/entities\/[^/]+\.gen\.ts$/u.test(
    relPath,
  ) ||
  /^packages\/schemas\/src\/generated\/entity-contracts\.[^/]+\.gen\.ts$/u.test(
    relPath,
  );

const ENTITY_WRAPPER_SPECIFIER =
  /^(?:@cubby\/schemas\/entities\/|(?:\.\.?\/)+(?:generated\/)?entities\/)([^/.]+)(?:\.gen)?(?:\.ts|\.js)?$/u;

const ENTITY_CONTRACT_SPECIFIER =
  /^(?:@cubby\/schemas\/entity-contracts\/|(?:\.\.?\/)+(?:generated\/)?entity-contracts\.)([^/.]+)(?:\.gen)?(?:\.ts|\.js)?$/u;

const isShortcodeSpecifier = (specifier: string): boolean =>
  specifier === "@cubby/shared" ||
  specifier === "@cubby/shared/shortcode" ||
  specifier === "./shortcode" ||
  specifier === "../shortcode" ||
  specifier.endsWith("/shortcode") ||
  specifier.endsWith("/shortcode.js") ||
  specifier.endsWith("/shortcode.ts") ||
  specifier.endsWith("/shortcode-named.gen") ||
  specifier.endsWith("/shortcode-named.gen.js") ||
  specifier.endsWith("/shortcode-named.gen.ts");

export interface UsedGeneratedImports {
  /** `null` means a namespace import was seen; emit every shortcode export. */
  readonly shortcodes: ReadonlySet<string> | null;
  /** Entity key -> imported names (`null` means emit all). */
  readonly entityWrappers: ReadonlyMap<string, ReadonlySet<string> | null>;
  /** Entity key -> imported names (`null` means emit all). */
  readonly entityContracts: ReadonlyMap<string, ReadonlySet<string> | null>;
}

const addNames = (
  map: Map<string, Set<string> | null>,
  key: string,
  names: readonly string[] | "all",
) => {
  if (names === "all") {
    map.set(key, null);
    return;
  }
  const existing = map.get(key);
  if (existing === null) return;
  const set = existing ?? new Set<string>();
  for (const name of names) set.add(name);
  map.set(key, set);
};

/**
 * Scan workspace source files for static imports of generated shortcode,
 * entity-wrapper, and entity-contract modules so emitters only publish
 * declarations with real consumers.
 */
export function scanUsedGeneratedImports(
  root: string = ROOT,
): UsedGeneratedImports {
  let shortcodes: Set<string> | null = new Set<string>();
  const entityWrappers = new Map<string, Set<string> | null>();
  const entityContracts = new Map<string, Set<string> | null>();

  const files = new Set<string>();
  for (const { dir, tsx } of SCAN_ROOTS) {
    for (const abs of walkFiles(resolve(root, dir), {
      skip: (name) => name === "node_modules" || name === ".git",
    })) {
      if (!(abs.endsWith(".ts") || (tsx && abs.endsWith(".tsx")))) continue;
      const rel = relative(root, abs).replaceAll("\\", "/");
      if (!isTargetGeneratedFile(rel)) files.add(rel);
    }
  }

  for (const rel of files) {
    const abs = resolve(root, rel);
    const content = readFileSync(abs, "utf8");
    if (
      !content.includes("@cubby/shared") &&
      !content.includes("shortcode") &&
      !content.includes("entities/") &&
      !content.includes("entity-contracts")
    ) {
      continue;
    }

    const { program } = parseSync(abs, content);
    for (const stmt of program.body) {
      let specifier: string | null = null;
      let importedNames: string[] | "all" | null = null;

      if (stmt.type === "ImportDeclaration") {
        specifier = stmt.source.value;
        if (
          stmt.specifiers.some((s) => s.type === "ImportNamespaceSpecifier")
        ) {
          importedNames = "all";
        } else {
          importedNames = stmt.specifiers
            .filter((s) => s.type === "ImportSpecifier")
            .map((s) =>
              s.imported.type === "Identifier"
                ? s.imported.name
                : s.imported.value,
            );
        }
      } else if (stmt.type === "ExportNamedDeclaration" && stmt.source) {
        specifier = stmt.source.value;
        importedNames = stmt.specifiers.map((s) =>
          s.local.type === "Identifier" ? s.local.name : s.local.value,
        );
      }

      if (specifier === null || importedNames === null) continue;

      if (isShortcodeSpecifier(specifier)) {
        if (importedNames === "all") {
          shortcodes = null;
        } else if (shortcodes !== null) {
          for (const name of importedNames) shortcodes.add(name);
        }
        continue;
      }

      const wrapperMatch = ENTITY_WRAPPER_SPECIFIER.exec(specifier);
      if (wrapperMatch?.[1]) {
        addNames(entityWrappers, wrapperMatch[1], importedNames);
        continue;
      }

      const contractMatch = ENTITY_CONTRACT_SPECIFIER.exec(specifier);
      if (contractMatch?.[1]) {
        addNames(entityContracts, contractMatch[1], importedNames);
      }
    }
  }

  return { shortcodes, entityWrappers, entityContracts };
}
