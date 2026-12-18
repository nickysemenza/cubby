import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vite-plus/test";

import { LabelsPage as LabelsPageViaSeam } from "#web/route-page/labels/ui/pages/labels-page";
import {
  RecipeDetailPage as RecipeDetailPageViaSeam,
  RecipeNotFoundPage as RecipeNotFoundPageViaSeam,
} from "#web/route-page/recipe/ui/pages/recipe-detail-page";
import { LabelsPage as LabelsPageDirect } from "~/domains/labels/ui/pages/labels-page";
import {
  RecipeDetailPage as RecipeDetailPageDirect,
  RecipeNotFoundPage as RecipeNotFoundPageDirect,
} from "~/domains/recipe/ui/pages/recipe-detail-page";

const ROUTE_PAGE_PREFIX = "#web/route-page/";
const webSrc = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("route page type-only seams", () => {
  it("resolves #web/route-page/* imports to the real page modules at runtime", () => {
    expect(LabelsPageViaSeam).toBe(LabelsPageDirect);
    expect(RecipeDetailPageViaSeam).toBe(RecipeDetailPageDirect);
    expect(RecipeNotFoundPageViaSeam).toBe(RecipeNotFoundPageDirect);
  });

  it("restricts #web/route-page/* imports to handwritten route modules and matches real targets and stubs", () => {
    const sourceFiles = globSync("**/*.{ts,tsx}", { cwd: webSrc })
      .filter(
        (file) =>
          !/\.(?:test|spec|fixtures|live-eval)\.tsx?$/u.test(file) &&
          !file.endsWith(".d.ts"),
      )
      .sort();

    const routePageTargets = new Set<string>();
    const violations: string[] = [];

    for (const rel of sourceFiles) {
      const fullPath = join(webSrc, rel);
      const source = readFileSync(fullPath, "utf8");
      if (!source.includes(ROUTE_PAGE_PREFIX)) continue;

      const isHandwrittenRoute =
        rel.startsWith("routes/") && !rel.includes("(generated)/");
      const parsed = parseSync(fullPath, source);
      for (const imp of parsed.module.staticImports) {
        const spec = imp.moduleRequest.value;
        if (!spec.startsWith(ROUTE_PAGE_PREFIX)) continue;
        const target = spec.slice(ROUTE_PAGE_PREFIX.length);
        if (!isHandwrittenRoute) {
          violations.push(`${rel} imports ${spec} outside src/routes/`);
          continue;
        }
        routePageTargets.add(target);
        const implPath = join(webSrc, "domains", `${target}.tsx`);
        if (!existsSync(implPath)) {
          violations.push(
            `${rel} references missing implementation ${implPath}`,
          );
        }
        const stubPath = join(
          webSrc,
          "lib/generated/route-pages",
          `${target}.gen.ts`,
        );
        if (!existsSync(stubPath)) {
          violations.push(`${rel} is missing generated type stub ${stubPath}`);
        }
      }
    }

    expect(violations).toEqual([]);
    expect(routePageTargets.size).toBeGreaterThanOrEqual(25);
  });
});
