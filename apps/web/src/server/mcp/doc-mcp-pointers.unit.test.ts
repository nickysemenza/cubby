import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { listMcpToolCatalog } from "./server";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);

function extractActionNames(schema: unknown): Set<string> {
  const actions = new Set<string>();
  if (!schema || typeof schema !== "object") return actions;
  const obj = schema as Record<string, unknown>;
  const props = obj.properties as Record<string, unknown> | undefined;
  const actionProp = props?.action as Record<string, unknown> | undefined;
  if (Array.isArray(actionProp?.enum)) {
    for (const value of actionProp.enum) {
      if (typeof value === "string") actions.add(value);
    }
  }
  if (typeof actionProp?.const === "string") {
    actions.add(actionProp.const);
  }
  for (const branchKey of ["oneOf", "anyOf"] as const) {
    const branches = obj[branchKey];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        for (const name of extractActionNames(branch)) actions.add(name);
      }
    }
  }
  return actions;
}

/**
 * Verify that every `tool.action` pointer written in `.agents/skills/**` and
 * `docs/guide/**` still exists in the live Cubby MCP tool catalog, catching
 * drifted skill/guide instructions (such as retired actions after an ADR).
 */
describe("MCP tool.action pointers in skills and guides", () => {
  it("only references live MCP actions", async () => {
    const { tools } = await listMcpToolCatalog();
    const actionsByTool = new Map<string, Set<string>>();
    for (const tool of tools) {
      const actions = extractActionNames(tool.inputSchema);
      if (actions.size > 0) actionsByTool.set(tool.name, actions);
    }
    expect(actionsByTool.size).toBeGreaterThan(0);

    const pattern = /`(cubby_)?([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)`/gu;

    // Guides that discuss entity field slots (`image.url`, `run.progress`) or
    // internal oRPC paths (`search.similar`) rather than MCP tool.action names.
    const NON_MCP_GUIDES = new Set([
      "docs/guide/how-values-are-determined.md",
      "docs/guide/cloudflare-platform.md",
    ]);

    const files = globSync(["{.agents/skills,docs/guide}/**/*.md"], {
      cwd: REPO_ROOT,
    })
      .filter((rel) => !NON_MCP_GUIDES.has(rel))
      .sort();
    expect(files.length).toBeGreaterThan(0);

    const invalid: string[] = [];
    let checked = 0;
    for (const rel of files) {
      const content = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        for (const match of lines[i]!.matchAll(pattern)) {
          const [, namespace, tool, action] = match;
          if (!tool || !action) continue;
          const allowed = actionsByTool.get(tool);
          const toolSuffix = tool.endsWith("_read") || tool.endsWith("_write");
          if (!namespace && !toolSuffix && !allowed) continue;
          checked++;
          if (!allowed || !allowed.has(action)) {
            invalid.push(`${rel}:${i + 1}: ${tool}.${action}`);
          }
        }
      }
    }

    expect(checked).toBeGreaterThan(0);
    expect(invalid).toEqual([]);
  });
});
