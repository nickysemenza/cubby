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
  readonly methods: readonly string[];
};

function extractLazyServerRouteMethods(
  file: string,
  expectedRouteId: string,
): readonly string[] {
  const source = readFileSync(file, "utf8");
  const ast = parseSync(file, source).program;
  for (const statement of ast.body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declaration of statement.declarations) {
      const init = declaration.init;
      if (
        init?.type !== "CallExpression" ||
        init.callee.type !== "Identifier" ||
        init.callee.name !== "lazyServerRoute"
      ) {
        continue;
      }
      const [idArg, methodsArg] = init.arguments;
      if (
        idArg?.type !== "Literal" ||
        idArg.value !== expectedRouteId ||
        methodsArg?.type !== "ArrayExpression"
      ) {
        throw new Error(
          `Expected lazyServerRoute(${JSON.stringify(expectedRouteId)}, [...methods]) in ${file}`,
        );
      }
      const methods: string[] = [];
      for (const element of methodsArg.elements) {
        if (element?.type !== "Literal" || typeof element.value !== "string") {
          throw new Error(
            `Expected literal HTTP method strings in lazyServerRoute() in ${file}`,
          );
        }
        methods.push(element.value);
      }
      if (methods.length === 0) {
        throw new Error(
          `Expected at least one HTTP method in lazyServerRoute() in ${file}`,
        );
      }
      return methods;
    }
  }
  throw new Error(
    `Missing lazyServerRoute(${JSON.stringify(expectedRouteId)}, [...]) call in ${file}`,
  );
}

// Keep the router's module augmentation independent of page implementations.
// Package imports still resolve to the original TSX at runtime. Only the leaf
// checks below import both types, so edits cannot flow back into the router.
function collectRoutePageImports(
  file: string,
  domainPages: Map<string, Set<string>>,
  generatedPages: Map<string, Set<string>>,
) {
  const domainPrefix = "#web/route-page/";
  const generatedPrefix = "#web/generated-route-page/";
  const source = readFileSync(file, "utf8");
  if (!source.includes(domainPrefix) && !source.includes(generatedPrefix))
    return;
  for (const { moduleRequest, entries } of parseSync(file, source).module
    .staticImports) {
    if (moduleRequest.value.startsWith(domainPrefix)) {
      const target = moduleRequest.value.slice(domainPrefix.length);
      if (!/^[\w-]+\/ui\/(?:[\w-]+\/)*[\w-]+$/u.test(target) || !entries.length)
        throw new Error(
          `Expected a named page import from a domain UI module in ${file}`,
        );
      const names = domainPages.get(target) ?? new Set<string>();
      for (const { importName, isType } of entries) {
        if (isType || !importName.name || !/^[A-Z]\w*$/u.test(importName.name))
          throw new Error(`Expected a named page component in ${file}`);
        names.add(importName.name);
      }
      domainPages.set(target, names);
    } else if (moduleRequest.value.startsWith(generatedPrefix)) {
      const target = moduleRequest.value.slice(generatedPrefix.length);
      if (!/^[\w.-]+$/u.test(target) || !entries.length)
        throw new Error(
          `Expected a named page import from a generated route page in ${file}`,
        );
      const names = generatedPages.get(target) ?? new Set<string>();
      for (const { importName, isType } of entries) {
        if (isType || !importName.name || !/^[A-Z]\w*$/u.test(importName.name))
          throw new Error(`Expected a named page component in ${file}`);
        names.add(importName.name);
      }
      generatedPages.set(target, names);
    }
  }
}

function routePageArtifacts(
  domainPages: Map<string, Set<string>>,
  generatedPages: Map<string, Set<string>>,
  serverRoutes: readonly ServerRouteEntry[],
) {
  const domainTargets = [...domainPages.keys()].sort();
  const generatedTargets = [...generatedPages.keys()].sort();
  const stubTableEntries = serverRoutes.map(
    ({ routeId, stubImportPath }) =>
      `  ${JSON.stringify(routeId)}: import(${JSON.stringify(stubImportPath)}).ServerRoute;`,
  );
  return [
    ...domainTargets.map((target) => ({
      relativePath: `apps/web/src/lib/generated/route-pages/${target}.gen.ts`,
      source:
        generatedHeader +
        [...domainPages.get(target)!]
          .sort()
          .map(
            (name) =>
              `export declare const ${name}: () => import("react").ReactNode;\n`,
          )
          .join(""),
    })),
    ...generatedTargets.map((target) => ({
      relativePath: `apps/web/src/lib/generated/route-pages/generated/${target}.gen.ts`,
      source:
        generatedHeader +
        [...generatedPages.get(target)!]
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
          'import type { ServerRouteParams } from "~/lib/http/route-handler";',
          'import type { LazyServerRouteId, LazyServerRouteMethods, LazyServerRouteStub } from "~/lib/http/server-route-loader";',
          'import type { FileRoutesById } from "~/routeTree.gen";',
          'import type { ServerRouteMethodTable } from "~/server/http/routes/route-stubs.gen";',
          "",
          "type Check<Page, Implementation extends Page> = Implementation;",
          "type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? ([keyof A] extends [keyof B] ? ([keyof B] extends [keyof A] ? A : never) : never) : never) : never;",
          "",
          "type RawServerRouteStubTable = {",
          ...stubTableEntries,
          "};",
          "",
          "type AssertServerRouteStubs<",
          "  Table extends {",
          "    [Id in keyof ServerRouteMethodTable]: LazyServerRouteStub<Id>;",
          "  } & Record<Exclude<keyof Table, keyof ServerRouteMethodTable>, never>,",
          "  _ExactIds extends {",
          "    [Id in keyof ServerRouteMethodTable]: Exact<LazyServerRouteId<Table[Id]>, Id>;",
          "  },",
          "  _ExactMethods extends {",
          "    [Id in keyof ServerRouteMethodTable]: Exact<",
          "      LazyServerRouteMethods<Table[Id]>,",
          "      ServerRouteMethodTable[Id]",
          "    >;",
          "  },",
          "  _ExactParams extends {",
          "    [Id in keyof ServerRouteMethodTable]: Exact<",
          "      ServerRouteParams<Id>,",
          '      FileRoutesById[Id]["types"]["allParams"]',
          "    >;",
          "  },",
          "> = Table;",
          "",
          "export type VerifiedServerRouteStubs = AssertServerRouteStubs<",
          "  RawServerRouteStubTable,",
          "  { [Id in keyof ServerRouteMethodTable]: Id },",
          "  { [Id in keyof ServerRouteMethodTable]: ServerRouteMethodTable[Id] },",
          "  { [Id in keyof ServerRouteMethodTable]: ServerRouteParams<Id> }",
          ">;",
          "",
          "export type VerifiedRoutePageModules = {",
          '  "#web/route-chrome": Check<typeof import("#web/route-chrome"), typeof import("~/entity/routing/route-chrome")>;',
          '  "#web/route-registry": Check<typeof import("#web/route-registry"), typeof import("~/domains/registry")>;',
          ...domainTargets.flatMap((target) =>
            [...domainPages.get(target)!]
              .sort()
              .map(
                (name) =>
                  `  "${target}.${name}": Check<typeof import("#web/route-page/${target}").${name}, typeof import("~/domains/${target}.tsx").${name}>;`,
              ),
          ),
          ...generatedTargets.flatMap((target) =>
            [...generatedPages.get(target)!]
              .sort()
              .map(
                (name) =>
                  `  "generated/${target}.${name}": Check<typeof import("#web/generated-route-page/${target}").${name}, typeof import("~/lib/generated/route-page-impls/${target}.gen.tsx").${name}>;`,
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
    ({ routeId, methods }) =>
      `  ${JSON.stringify(routeId)}: ${methods.map((method) => JSON.stringify(method)).join(" | ")};`,
  );
  return [
    generatedHeader.trimEnd(),
    "export type ServerRouteMethodTable = {",
    ...tableEntries,
    "};",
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
    'import type { ServerRouteMethodTable } from "./route-stubs.gen";',
    'import type { ServerRouteHandlers } from "./route-types";',
    "",
    "type ServerRouteModules = {",
    ...tableEntries,
    "};",
    "",
    "type AssertServerRouteModules<",
    "  Modules extends {",
    "    [Id in keyof ServerRouteMethodTable]: ServerRouteHandlers<Id> &",
    "      Record<Exclude<keyof Modules[Id], keyof ServerRouteHandlers<Id>>, never>;",
    "  } & Record<Exclude<keyof Modules, keyof ServerRouteMethodTable>, never>,",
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
  const generatedPageExportsByTarget = new Map<string, Set<string>>();
  // Also scan __root.tsx (TanStack's routeNodes excludes the root route).
  collectRoutePageImports(
    resolve(webRoot, "src/routes/__root.tsx"),
    routePageExportsByTarget,
    generatedPageExportsByTarget,
  );
  for (const node of crawling.acc.routeNodes) {
    const normalizedFile = node.filePath.replace(/^\.?\//u, "");
    const absoluteFile = resolve(webRoot, "src/routes", normalizedFile);
    collectRoutePageImports(
      absoluteFile,
      routePageExportsByTarget,
      generatedPageExportsByTarget,
    );
    if (
      !node.createFileRouteProps?.has("server") ||
      typeof node.routePath !== "string"
    ) {
      continue;
    }
    const stubImportPath = `~/routes/${normalizedFile.replace(/\.tsx?$/u, "")}`;
    const methods = extractLazyServerRouteMethods(absoluteFile, node.routePath);
    serverRoutesById.set(node.routePath, {
      routeId: node.routePath,
      stubImportPath,
      methods,
    });
  }
  const serverRoutes = [...serverRoutesById.values()].sort((a, b) =>
    a.routeId.localeCompare(b.routeId),
  );
  return [
    { relativePath: "apps/web/src/routeTree.gen.ts", source: tree },
    { relativePath: "apps/web/src/lib/generated/router-paths.gen.ts", source },
    ...routePageArtifacts(
      routePageExportsByTarget,
      generatedPageExportsByTarget,
      serverRoutes,
    ),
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
