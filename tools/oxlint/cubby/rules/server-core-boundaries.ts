import { readFileSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRule, type ESTree } from "vite-plus/lint/plugins";
import { targetPath } from "./domain-layers.ts";

const ruleDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(ruleDir, "../../../..");

const SERVER_CORE_PATH =
  /^apps\/web\/src\/server\/(?:entity-kernel|generic|mcp)\//u;
const DOMAIN_PATH = /^apps\/web\/src\/server\/domains\//u;
const EXEMPT = /\.(?:test|spec)\.tsx?$|\.fixtures\.tsx?$|\.live-eval\.ts$/u;

// Explicitly sanctioned plugin-registry composition points that dispatch lazily
// into domain plugin modules.
const SANCTIONED_CORE_REGISTRIES = new Set<string>([
  "apps/web/src/server/entity-kernel/plugins.ts",
  "apps/web/src/server/entity-kernel/scaffolds.ts",
  "apps/web/src/server/entity-kernel/read-loaders.ts",
]);

const baseline: ReadonlySet<string> = new Set<string>(
  JSON.parse(
    readFileSync(
      resolve(ruleDir, "../server-core-domain-import-baseline.json"),
      "utf8",
    ),
  ),
);

function repoRelative(filename: string): string {
  return posix.normalize(relative(repoRoot, filename).replaceAll("\\", "/"));
}

/**
 * Prevents server core (`entity-kernel/`, `generic/`, `mcp/`) from introducing
 * new dependencies on `domains/*`. Existing leaks are tracked in a shrink-only
 * baseline (`tools/oxlint/cubby/server-core-domain-import-baseline.json`).
 */
export const noServerCoreDomainImportRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep server core (`entity-kernel/`, `generic/`, `mcp/`) independent of `domains/*`; invert domain hooks through typed entity plugins.",
    },
    messages: {
      domainImport:
        "Server core (`{{file}}`) must not import domain module `{{target}}`. Invert this dependency through an entity plugin or domain adapter.",
    },
  },
  create(context) {
    const file = repoRelative(context.filename);
    if (
      !SERVER_CORE_PATH.test(file) ||
      EXEMPT.test(file) ||
      SANCTIONED_CORE_REGISTRIES.has(file) ||
      baseline.has(file)
    ) {
      return {};
    }

    const check = (node: ESTree.Node, source: string | undefined) => {
      if (!source) return;
      const target = targetPath(context.filename, source);
      if (!target || !DOMAIN_PATH.test(target)) return;
      context.report({
        node,
        messageId: "domainImport",
        data: { file, target },
      });
    };

    return {
      ImportDeclaration(node: ESTree.ImportDeclaration) {
        if (typeof node.source.value === "string")
          check(node, node.source.value);
      },
      ExportNamedDeclaration(node: ESTree.ExportNamedDeclaration) {
        if (node.source && typeof node.source.value === "string")
          check(node, node.source.value);
      },
      ExportAllDeclaration(node: ESTree.ExportAllDeclaration) {
        if (typeof node.source.value === "string")
          check(node, node.source.value);
      },
      ImportExpression(node: ESTree.ImportExpression) {
        if (
          node.source.type === "Literal" &&
          typeof node.source.value === "string"
        ) {
          check(node, node.source.value);
        }
      },
    };
  },
});
