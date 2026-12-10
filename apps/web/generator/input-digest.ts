import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { digestFiles, walkFiles } from "cubby/tooling/tree-digest";
import { ARTIFACT_MANIFEST } from "./artifacts.ts";
import { scanUsedGeneratedImports } from "./used-imports.ts";

export const GENERATOR_INPUT_DIGEST_PATH =
  "apps/web/src/lib/generated/input-digest.gen.json";

const ALWAYS_REQUIRED_OUTPUTS = [
  "apps/web/src/routeTree.gen.ts",
  "apps/web/src/lib/generated/router-paths.gen.ts",
] as const;

const DIRECT_INPUT_FILES = [
  "scripts/lib/tree-digest.ts",
  "apps/web/src/server/entity-kernel/contracts.ts",
  "apps/web/src/lib/operation-wire.ts",
  "apps/web/src/lib/text-whitespace.ts",
  "apps/web/cloudflare.config.ts",
  "apps/web/tooling/workerd/cloudflare-public-config.ts",
  "apps/web/tooling/dev/config.ts",
  "apps/web/tooling/dev-services/dev-profile.ts",
  "apps/web/tooling/workerd/source-identity.ts",
  "apps/web/tsconfig.json",
  ".oxlintrc.json",
  "package.json",
  "pnpm-lock.yaml",
  "README.md",
] as const;

const isTestFile = (rel: string): boolean =>
  /\.(?:test|spec|fixtures|live-eval)\.[cm]?[jt]sx?$/u.test(rel);

const isGeneratedPath = (rel: string): boolean =>
  rel.includes("/generated/") ||
  rel.includes("/Generated/") ||
  /\.gen\.[a-z]+$/u.test(rel) ||
  rel === "docs/guide/how-values-are-determined.md";

const skipStandardDir = (name: string): boolean =>
  name === "node_modules" ||
  name === ".git" ||
  name === "dist" ||
  name === "generated" ||
  name === "Generated" ||
  name === ".DS_Store";

function readManifestSet(root: string): ReadonlySet<string> | null {
  const manifestPath = resolve(root, ARTIFACT_MANIFEST);
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!Array.isArray(parsed)) return null;
    return new Set(
      parsed.filter((item): item is string => typeof item === "string"),
    );
  } catch {
    return null;
  }
}

function serializeUsedImports(
  used: ReturnType<typeof scanUsedGeneratedImports>,
): string {
  const serializeMap = (map: ReadonlyMap<string, ReadonlySet<string> | null>) =>
    [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, set]) => [key, set === null ? null : [...set].sort()]);
  return JSON.stringify({
    shortcodes: used.shortcodes === null ? null : [...used.shortcodes].sort(),
    entityWrappers: serializeMap(used.entityWrappers),
    entityContracts: serializeMap(used.entityContracts),
  });
}

function collectFilteredWebSrcInputs(root: string): string[] {
  const matched: string[] = [];
  const serverPrefix = "apps/web/src/server/";
  for (const abs of walkFiles(join(root, "apps/web/src"), {
    skip: skipStandardDir,
  })) {
    if (!abs.endsWith(".ts") && !abs.endsWith(".tsx")) continue;
    const rel = relative(root, abs).replaceAll("\\", "/");
    if (isTestFile(rel) || isGeneratedPath(rel)) continue;
    if (rel.startsWith("apps/web/src/.lint-fixture-")) continue;
    const content = readFileSync(abs, "utf8");
    const isServerHandler =
      rel.startsWith(serverPrefix) &&
      (content.includes("implementOperationDomain") ||
        content.includes("implementSubscriptionDomain"));
    const isClientDomain = content.includes("defineOperationDomain");
    if (isServerHandler || isClientDomain) matched.push(abs);
  }
  return matched;
}

/**
 * Compute a deterministic SHA-256 digest of every input `apps/web/generator/main.ts`
 * actually reads, excluding generated outputs and unrelated UI/server files.
 */
export function computeGeneratorInputDigest(root: string): string {
  const manifestOutputs = readManifestSet(root);
  const files = new Set<string>();

  const addTree = (
    relDir: string,
    extraFilter?: (relPath: string) => boolean,
  ) => {
    for (const abs of walkFiles(join(root, relDir), {
      skip: skipStandardDir,
    })) {
      const rel = relative(root, abs).replaceAll("\\", "/");
      if (isTestFile(rel) || isGeneratedPath(rel)) continue;
      if (manifestOutputs?.has(rel)) continue;
      if (extraFilter && !extraFilter(rel)) continue;
      files.add(abs);
    }
  };

  addTree("apps/web/generator");
  addTree("packages/schemas");
  addTree("packages/shared");
  addTree("apps/web/src/contracts");
  addTree("apps/web/src/entity/model");
  addTree("apps/web/src/lib/operation-overrides");
  addTree("apps/web/src/server/db");
  addTree("apps/web/src/routes");
  addTree(
    "apps/apple",
    (rel) =>
      rel.endsWith(".swift") &&
      !rel.startsWith("apps/apple/CubbyKit/Sources/CubbyAPI/Models/"),
  );
  addTree(".agents/skills", (rel) => rel.endsWith(".md"));
  addTree("docs", (rel) => rel.endsWith(".md"));

  for (const rel of DIRECT_INPUT_FILES) {
    const abs = resolve(root, rel);
    if (existsSync(abs)) files.add(abs);
  }

  for (const abs of collectFilteredWebSrcInputs(root)) {
    files.add(abs);
  }

  const sortedFiles = [...files].sort((a, b) => a.localeCompare(b));
  const usedImportsSeed = serializeUsedImports(scanUsedGeneratedImports(root));
  return digestFiles(root, sortedFiles, {
    seed: `${process.version}\0${usedImportsSeed}`,
  });
}

export function canSkipGeneration(root: string, digest: string): boolean {
  const digestPath = resolve(root, GENERATOR_INPUT_DIGEST_PATH);
  if (!existsSync(digestPath)) return false;
  try {
    const stored: unknown = JSON.parse(readFileSync(digestPath, "utf8"));
    if (
      typeof stored !== "object" ||
      stored === null ||
      !("digest" in stored) ||
      stored.digest !== digest
    ) {
      return false;
    }
  } catch {
    return false;
  }

  const manifestOutputs = readManifestSet(root);
  if (!manifestOutputs || manifestOutputs.size === 0) return false;
  for (const rel of manifestOutputs) {
    if (!existsSync(resolve(root, rel))) return false;
  }
  for (const rel of ALWAYS_REQUIRED_OUTPUTS) {
    if (!existsSync(resolve(root, rel))) return false;
  }
  return true;
}
