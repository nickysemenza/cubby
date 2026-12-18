import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Generator, getConfig } from "@tanstack/router-generator";
import { serverRouteRelativePath } from "../src/lib/http/route-handler.ts";
import { routeFileIgnorePattern } from "../tooling/web-paths.ts";

type ServerRouteEntry = {
  readonly routeId: string;
  readonly stubImportPath: string;
};

function renderServerRouteStubs(entries: readonly ServerRouteEntry[]): string {
  const tableEntries = entries.map(
    ({ routeId, stubImportPath }) =>
      `  ${JSON.stringify(routeId)}: import(${JSON.stringify(stubImportPath)}).ServerRoute;`,
  );
  return [
    "// Generated from routeTree.gen.ts by generator/route-tree.ts.",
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
    "// Generated from routeTree.gen.ts by generator/route-tree.ts.",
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
  const serverRoutesById = new Map<string, ServerRouteEntry>();
  for (const node of crawling?.acc.routeNodes ?? []) {
    if (
      !node.createFileRouteProps?.has("server") ||
      node.createFileRouteProps.size !== 1 ||
      typeof node.routePath !== "string"
    ) {
      continue;
    }
    const stubImportPath = `~/routes/${node.filePath
      .replace(/^\.?\//u, "")
      .replace(/\.tsx?$/u, "")}`;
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
