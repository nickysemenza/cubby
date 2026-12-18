import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Generator, getConfig } from "@tanstack/router-generator";
import { parseSync } from "oxc-parser";
import { serverRouteRelativePath } from "../src/lib/http/route-handler.ts";
import { routeFileIgnorePattern } from "../tooling/web-paths.ts";

import { generatedHeader } from "./artifacts.ts";

type ServerRouteEntry = {
  readonly routeId: string;
  readonly stubImportPath: string;
};

// Keep the router's module augmentation independent of page implementations.
// Package imports still resolve to the original TSX at runtime. Only the leaf
// checks below import both types, so edits cannot flow back into the router.
function collectRoutePageImports(
  file: string,
  pages: Map<string, Set<string>>,
) {
  const prefix = "#web/route-page/";
  const source = readFileSync(file, "utf8");
  if (!source.includes(prefix)) return;
  for (const { moduleRequest, entries } of parseSync(file, source).module
    .staticImports) {
    if (!moduleRequest.value.startsWith(prefix)) continue;
    const target = moduleRequest.value.slice(prefix.length);
    if (!/^[\w-]+\/ui\/(?:[\w-]+\/)*[\w-]+$/u.test(target) || !entries.length)
      throw new Error(
        `Expected a named page import from a domain UI module in ${file}`,
      );
    const names = pages.get(target) ?? new Set<string>();
    for (const { importName, isType } of entries) {
      if (isType || !importName.name || !/^[A-Z]\w*$/u.test(importName.name))
        throw new Error(`Expected a named page component in ${file}`);
      names.add(importName.name);
    }
    pages.set(target, names);
  }
}

function routePageArtifacts(pages: Map<string, Set<string>>) {
  const targets = [...pages.keys()].sort();
  return [
    ...targets.map((target) => ({
      relativePath: `apps/web/src/lib/generated/route-pages/${target}.gen.ts`,
      source:
        generatedHeader +
        [...pages.get(target)!]
          .sort()
          .map(
            (name) =>
              `export declare const ${name}: () => import("react").ReactNode;\n`,
          )
          .join(""),
    })),
    {
      relativePath: "apps/web/src/lib/generated/route-page-checks.gen.ts",
      source:
        generatedHeader +
        [
          "type Check<Page, Implementation extends Page> = Implementation;",
          "export type VerifiedRoutePageModules = {",
          ...targets.flatMap((target) =>
            [...pages.get(target)!]
              .sort()
              .map(
                (name) =>
                  `  "${target}.${name}": Check<typeof import("#web/route-page/${target}").${name}, typeof import("~/domains/${target}.tsx").${name}>;`,
              ),
          ),
          "};",
          "",
        ].join("\n"),
    },
  ];
}

function renderServerRouteStubs(entries: readonly ServerRouteEntry[]): string {
  const tableEntries = entries.map(
    ({ routeId, stubImportPath }) =>
      `  ${JSON.stringify(routeId)}: import(${JSON.stringify(stubImportPath)}).ServerRoute;`,
  );
  return [
    generatedHeader.trimEnd(),
    'import type { LazyServerRouteId, LazyServerRouteStub } from "~/lib/http/server-route-loader";',
    "",
    "type RawServerRouteStubTable = {",
    ...tableEntries,
    "};",
    "",
    "type AssertExactStubIds<",
    "  Table extends {",
    "    [Id in keyof Table & string]: LazyServerRouteStub<Id>;",
    "  },",
    "  _NonNever extends {",
    "    [Id in keyof Table & string]: LazyServerRouteId<Table[Id]>;",
    "  },",
    "> = Table;",
    "",
    "export type ServerRouteStubTable = AssertExactStubIds<",
    "  RawServerRouteStubTable,",
    "  { [Id in keyof RawServerRouteStubTable]: Id }",
    ">;",
    "",
  ].join("\n");
}

function renderServerRouteChecks(entries: readonly ServerRouteEntry[]): string {
  const tableEntries = entries.map(
    ({ routeId }) =>
      `  ${JSON.stringify(routeId)}: typeof import(${JSON.stringify(`./${serverRouteRelativePath(routeId)}`)}).handlers;`,
  );
  return [
    generatedHeader.trimEnd(),
    'import type { ServerRouteStubTable } from "./route-stubs.gen";',
    'import type { ServerRouteHandlers } from "./route-types";',
    "",
    "type ServerRouteModules = {",
    ...tableEntries,
    "};",
    "",
    "type AssertServerRouteModules<",
    "  Modules extends {",
    "    [Id in keyof ServerRouteStubTable]: ServerRouteHandlers<Id> &",
    "      Record<Exclude<keyof Modules[Id], keyof ServerRouteHandlers<Id>>, never>;",
    "  } & Record<Exclude<keyof Modules, keyof ServerRouteStubTable>, never>,",
    "> = Modules;",
    "",
    "export type VerifiedServerRouteModules =",
    "  AssertServerRouteModules<ServerRouteModules>;",
    "",
  ].join("\n");
}

/**
 * `apps/web/src/routeTree.gen.ts`, written the way the TanStack Start Vite
 * plugin writes it, so typecheck and tests work before any Vite run. The
 * footer is Start's `Register` declaration (`buildRouteTreeFileFooter` in
 * `@tanstack/start-plugin-core`); the ignore pattern mirrors `vite.config.ts`.
 */
export const writeRouteTree = async (root: string) => {
  const webRoot = resolve(root, "apps/web");
  const config = getConfig(
    {
      target: "react",
      routesDirectory: "./src/routes",
      generatedRouteTree: "./src/routeTree.gen.ts",
      routeFileIgnorePattern,
      routeTreeFileFooter: [
        `import type { getRouter } from './router.tsx'
import type { startInstance } from './start.ts'
declare module '@tanstack/react-start' {
  interface Register {
    ssr: true
    router: Awaited<ReturnType<typeof getRouter>>
    config: Awaited<ReturnType<typeof startInstance.getOptions>>
  }
}`,
      ],
    },
    webRoot,
  );
  const generator = new Generator({ config, root: webRoot });
  await generator.run();
  // Derive the trace-route allowlist and server-route type checks from the exact tree we cache.
  const tree = readFileSync(resolve(webRoot, "src/routeTree.gen.ts"), "utf8");
  const paths = [
    ...new Set([...tree.matchAll(/fullPath: '([^']+)'/gu)].map((m) => m[1]!)),
  ].sort();
  const source = `// Generated from routeTree.gen.ts by generator/route-tree.ts.\nexport const ROUTER_PATHS = ${JSON.stringify(paths, null, 2)} as const;\n`;
  const crawling = await generator.getCrawlingResult();
  if (!crawling) throw new Error("Missing TanStack route discovery result");
  const serverRoutesById = new Map<string, ServerRouteEntry>();
  const routePageExportsByTarget = new Map<string, Set<string>>();
  for (const node of crawling.acc.routeNodes) {
    const normalizedFile = node.filePath.replace(/^\.?\//u, "");
    if (!normalizedFile.includes("(generated)/")) {
      const absoluteFile = resolve(webRoot, "src/routes", normalizedFile);
      collectRoutePageImports(absoluteFile, routePageExportsByTarget);
    }
    if (
      !node.createFileRouteProps?.has("server") ||
      typeof node.routePath !== "string"
    ) {
      continue;
    }
    const stubImportPath = `~/routes/${normalizedFile.replace(/\.tsx?$/u, "")}`;
    serverRoutesById.set(node.routePath, {
      routeId: node.routePath,
      stubImportPath,
    });
  }
  const serverRoutes = [...serverRoutesById.values()].sort((a, b) =>
    a.routeId.localeCompare(b.routeId),
  );
  return [
    { relativePath: "apps/web/src/routeTree.gen.ts", source: tree },
    { relativePath: "apps/web/src/lib/generated/router-paths.gen.ts", source },
    ...routePageArtifacts(routePageExportsByTarget),
    {
      relativePath: "apps/web/src/server/http/routes/route-stubs.gen.ts",
      source: renderServerRouteStubs(serverRoutes),
    },
    {
      relativePath: "apps/web/src/server/http/routes/route-checks.gen.ts",
      source: renderServerRouteChecks(serverRoutes),
    },
  ];
};
