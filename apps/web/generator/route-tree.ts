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

type RoutePageEntry = {
  readonly target: string;
  readonly exportNames: readonly string[];
};

const ROUTE_PAGE_PREFIX = "#web/route-page/";

function collectRoutePageImports(
  routeFilePath: string,
  routeSource: string,
  exportsByTarget: Map<string, Set<string>>,
): void {
  if (!routeSource.includes(ROUTE_PAGE_PREFIX)) return;
  const parsed = parseSync(routeFilePath, routeSource);
  for (const imp of parsed.module.staticImports) {
    const spec = imp.moduleRequest.value;
    if (!spec.startsWith(ROUTE_PAGE_PREFIX)) continue;
    const target = spec.slice(ROUTE_PAGE_PREFIX.length);
    if (
      !target ||
      target.startsWith("/") ||
      target.includes("..") ||
      target.includes("\\") ||
      /\.[cm]?[jt]sx?$/u.test(target)
    ) {
      throw new Error(
        `Invalid route-page import ${JSON.stringify(spec)} in ${routeFilePath}`,
      );
    }
    if (imp.entries.length === 0) {
      throw new Error(
        `Side-effect route-page import ${JSON.stringify(spec)} is not allowed in ${routeFilePath}`,
      );
    }
    const names = exportsByTarget.get(target) ?? new Set<string>();
    for (const entry of imp.entries) {
      if (entry.isType) {
        throw new Error(
          `Type-only route-page import ${JSON.stringify(spec)} is not allowed in ${routeFilePath}`,
        );
      }
      if (
        String(entry.importName.kind) !== "Name" ||
        !entry.importName.name ||
        !/^[A-Za-z_$][\w$]*$/u.test(entry.importName.name)
      ) {
        throw new Error(
          `Route-page import ${JSON.stringify(spec)} in ${routeFilePath} must use named component exports`,
        );
      }
      names.add(entry.importName.name);
    }
    exportsByTarget.set(target, names);
  }
  for (const exp of parsed.module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.moduleRequest?.value.startsWith(ROUTE_PAGE_PREFIX)) {
        throw new Error(
          `Re-exporting ${JSON.stringify(entry.moduleRequest.value)} is not allowed in ${routeFilePath}`,
        );
      }
    }
  }
  for (const dyn of parsed.module.dynamicImports) {
    const raw = routeSource.slice(
      dyn.moduleRequest.start,
      dyn.moduleRequest.end,
    );
    if (raw.includes(ROUTE_PAGE_PREFIX)) {
      throw new Error(
        `Dynamic route-page import ${raw} is not allowed in ${routeFilePath}`,
      );
    }
  }
}

function renderRoutePageTypeStub(entry: RoutePageEntry): string {
  const declarations = entry.exportNames.map(
    (name) => `export declare const ${name}: () => ReactNode;`,
  );
  return [
    generatedHeader.trimEnd(),
    'import type { ReactNode } from "react";',
    "",
    ...declarations,
    "",
  ].join("\n");
}

function renderRoutePageChecks(entries: readonly RoutePageEntry[]): string {
  const assertions = entries.flatMap(({ target, exportNames }) =>
    exportNames.map(
      (name) =>
        `  ${JSON.stringify(`${target}#${name}`)}: AssertRoutePageComponent<\n` +
        `    typeof import(${JSON.stringify(`./route-pages/${target}.gen`)}).${name},\n` +
        `    typeof import(${JSON.stringify(`~/domains/${target}`)}).${name}\n` +
        "  >;",
    ),
  );
  return [
    generatedHeader.trimEnd(),
    'import type { ReactNode } from "react";',
    "",
    "type RoutePageComponent = () => ReactNode;",
    "",
    "type AssertRoutePageComponent<",
    "  Stub extends RoutePageComponent,",
    "  Impl extends Stub,",
    "> = Impl;",
    "",
    "type RoutePageAssertions = {",
    ...assertions,
    "};",
    "",
    "export type VerifiedRoutePageModules =",
    "  RoutePageAssertions extends Record<string, unknown> ? true : never;",
    "",
  ].join("\n");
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
    'export type { VerifiedRoutePageModules } from "~/lib/generated/route-page-checks.gen";',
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
      collectRoutePageImports(
        absoluteFile,
        readFileSync(absoluteFile, "utf8"),
        routePageExportsByTarget,
      );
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
  const routePages: RoutePageEntry[] = [...routePageExportsByTarget.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([target, exportNames]) => ({
      target,
      exportNames: [...exportNames].sort(),
    }));
  return [
    { relativePath: "apps/web/src/routeTree.gen.ts", source: tree },
    { relativePath: "apps/web/src/lib/generated/router-paths.gen.ts", source },
    ...routePages.map((entry) => ({
      relativePath: `apps/web/src/lib/generated/route-pages/${entry.target}.gen.ts`,
      source: renderRoutePageTypeStub(entry),
    })),
    {
      relativePath: "apps/web/src/lib/generated/route-page-checks.gen.ts",
      source: renderRoutePageChecks(routePages),
    },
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
