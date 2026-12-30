// Generator-time guard for the transitive import boundary entity declarations
// must respect (see README.md#working-on-it). A declaration file
// (`packages/schemas/src/entity-definitions/*.entity.ts`) and every helper
// module it transitively imports are the generator's INPUT: they must never
// reach generated artifacts (`packages/schemas/src/generated/**`), canonical
// entity schema modules (which import from `generated/`), app code, the WASM
// boundary, or test-only modules.
//
// Walking the real transitive import graph with `oxc-parser` checks every hop
// directly without requiring a hand-maintained allowlist in `tools/vite/lint.ts`.
// Checking specifiers before resolving files on disk guarantees the guard still
// catches `generated/` imports on a clean checkout before codegen runs.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
import { EntityDeclarationError } from "./declaration-types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../..");
const SCHEMAS_ROOT = resolve(REPO_ROOT, "packages/schemas");
const SRC_ROOT = resolve(SCHEMAS_ROOT, "src");
const GENERATED_ROOT = resolve(SRC_ROOT, "generated");
const APPS_ROOT = resolve(REPO_ROOT, "apps");
const WASM_ROOT = resolve(REPO_ROOT, "packages/wasm");
const ENTITY_DEFINITIONS_DIR = join(SRC_ROOT, "entity-definitions");
const SELF_PACKAGE_NAME = "@cubby/schemas";

const FORBIDDEN_SPECIFIERS: readonly { reason: string; pattern: RegExp }[] = [
  {
    reason: "generated artifact",
    pattern: /(^|\/)generated(\/|$)/,
  },
  {
    reason: "app code or WASM boundary",
    pattern: /^(~\/|@cubby\/recipebridge(\/|$))|(^|\/)apps\//,
  },
  {
    reason: "test-only module",
    pattern:
      /^(?:vite-plus\/test(\/|$)|vitest(\/|$)|@cubby\/schemas\/testing(\/|$))/,
  },
];

function extractSpecifiers(file: string): string[] {
  const source = readFileSync(file, "utf8");
  const { module, errors } = parseSync(file, source);
  if (errors.length > 0)
    throw new EntityDeclarationError(
      `${relative(REPO_ROOT, file)}: ${errors.map(({ message }) => message).join("\n")}`,
    );
  const specifiers = new Set<string>();

  for (const imp of module.staticImports) {
    specifiers.add(imp.moduleRequest.value);
  }
  for (const exp of module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.moduleRequest) specifiers.add(entry.moduleRequest.value);
    }
  }
  for (const dyn of module.dynamicImports) {
    const raw = source
      .slice(dyn.moduleRequest.start, dyn.moduleRequest.end)
      .trim();
    if (
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'"))
    ) {
      specifiers.add(raw.slice(1, -1));
    }
  }

  return [...specifiers];
}

function firstExisting(candidates: readonly string[]): string | undefined {
  return candidates.find((candidate) => existsSync(candidate));
}

function resolveRelativeSpecifier(
  fromFile: string,
  spec: string,
): string | undefined {
  const withoutExtension = spec.replace(/\.(js|ts|tsx)$/, "");
  const joined = resolve(dirname(fromFile), withoutExtension);
  return firstExisting([
    `${joined}.ts`,
    `${joined}.tsx`,
    join(joined, "index.ts"),
  ]);
}

function loadSchemasExportsMap(schemasRoot: string): Record<string, string> {
  const raw: unknown = JSON.parse(
    readFileSync(join(schemasRoot, "package.json"), "utf8"),
  );
  if (!raw || typeof raw !== "object" || !("exports" in raw)) return {};
  const exportsField = raw.exports;
  if (!exportsField || typeof exportsField !== "object") return {};
  const map: Record<string, string> = {};
  for (const [key, value] of Object.entries(exportsField)) {
    if (typeof value === "string") map[key] = value;
  }
  return map;
}

function resolveSelfPackageSpecifier(
  spec: string,
  schemasRoot: string,
  exportsMap: Record<string, string>,
): string | undefined {
  const key =
    spec === SELF_PACKAGE_NAME
      ? "."
      : `.${spec.slice(SELF_PACKAGE_NAME.length)}`;
  const target = exportsMap[key];
  return target ? resolve(schemasRoot, target) : undefined;
}

function resolveSpecifier(
  fromFile: string,
  spec: string,
  schemasRoot: string,
  exportsMap: Record<string, string>,
): string | undefined {
  if (spec.startsWith(".")) return resolveRelativeSpecifier(fromFile, spec);
  if (spec === SELF_PACKAGE_NAME || spec.startsWith(`${SELF_PACKAGE_NAME}/`)) {
    return resolveSelfPackageSpecifier(spec, schemasRoot, exportsMap);
  }
  return undefined;
}

function isWithin(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}/`);
}

interface BoundaryViolation {
  target: string;
  reason: string;
  chain: string[];
}

function findBoundaryViolations(
  declarationFile: string,
  exportsMap: Record<string, string>,
): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];
  const visited = new Set<string>([declarationFile]);
  const queue: { file: string; chain: string[] }[] = [
    { file: declarationFile, chain: [declarationFile] },
  ];

  while (queue.length > 0) {
    const { file, chain } = queue.shift()!;
    for (const spec of extractSpecifiers(file)) {
      const forbiddenSpec = FORBIDDEN_SPECIFIERS.find(({ pattern }) =>
        pattern.test(spec),
      );
      if (forbiddenSpec) {
        violations.push({
          target: spec,
          reason: forbiddenSpec.reason,
          chain: [...chain, spec],
        });
        continue;
      }

      const resolved = resolveSpecifier(file, spec, SCHEMAS_ROOT, exportsMap);
      if (!resolved) continue;

      if (isWithin(resolved, GENERATED_ROOT)) {
        violations.push({
          target: relative(REPO_ROOT, resolved),
          reason: "generated artifact",
          chain: [...chain, resolved],
        });
        continue;
      }
      if (isWithin(resolved, APPS_ROOT) || isWithin(resolved, WASM_ROOT)) {
        violations.push({
          target: relative(REPO_ROOT, resolved),
          reason: "app code or WASM boundary",
          chain: [...chain, resolved],
        });
        continue;
      }

      if (!isWithin(resolved, SRC_ROOT)) continue;
      if (visited.has(resolved)) continue;
      visited.add(resolved);
      queue.push({ file: resolved, chain: [...chain, resolved] });
    }
  }

  return violations;
}

const formatChainStep = (step: string): string =>
  step.startsWith(REPO_ROOT) ? relative(REPO_ROOT, step) : step;

/**
 * Fails `pnpm generate` when an entity declaration transitively imports a
 * generated artifact, canonical entity schema module, app code, WASM module,
 * or test-only module.
 */
export function validateEntityDeclarationImportBoundary(): void {
  const exportsMap = loadSchemasExportsMap(SCHEMAS_ROOT);
  const declarationFiles = readdirSync(ENTITY_DEFINITIONS_DIR)
    .filter((name) => name.endsWith(".entity.ts"))
    .map((name) => join(ENTITY_DEFINITIONS_DIR, name))
    .sort();

  if (declarationFiles.length === 0) {
    throw new EntityDeclarationError(
      `Found no *.entity.ts files under ${relative(REPO_ROOT, ENTITY_DEFINITIONS_DIR)} — ` +
        `the entity-declaration import-boundary check would pass vacuously.`,
    );
  }

  const seen = new Set<string>();
  const violations = declarationFiles
    .flatMap((declarationFile) =>
      findBoundaryViolations(declarationFile, exportsMap),
    )
    .filter((violation) => {
      const key = `${violation.reason}:${violation.target}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  if (violations.length > 0) {
    throw new EntityDeclarationError(
      `Entity declarations transitively cross the generator import boundary:\n` +
        violations
          .map(
            (violation) =>
              `- ${violation.target} (${violation.reason}) via ${violation.chain.map(formatChainStep).join(" -> ")}`,
          )
          .join("\n"),
    );
  }
}
