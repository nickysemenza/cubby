/**
 * Reports the Worker bundle import closures and rejects concrete build leaks.
 * Byte counts are diagnostic, except on the paths in CLOSURE_BUDGETS: every
 * isolate compiles those before its first answer.
 *
 * "Entry" is the static import closure loaded for every Worker invocation.
 * "Browser dispatch" adds the browser API adapter's static imports, before
 * loading a particular operation handler.
 * "First request" is what the combined page path loads: the entry's static
 * imports, plus the server entry and router chunks it imports lazily, plus
 * everything those import statically. A route or helper that statically
 * imports a heavy module (an SDK, a generated document) lands it here even if
 * only one rarely used handler calls it — load those inside the handler.
 *
 * Must stay off the first-request path (each has landed here by accident):
 * - Sentry build-time instrumentation. `sentryTanstackStart` injects
 *   `require("@sentry/server-utils")` into pg, pg-pool and other dependencies;
 *   Rolldown then bundles the CommonJS builds of @sentry/core, server-utils and
 *   conventions (a 1.1 MB CommonJS chunk) beside the ESM copies the
 *   SDK already uses. vite.config.ts sets `buildTimeInstrumentation: false`;
 *   this check fails the build if it comes back.
 * - Generated tables and contract schemas (entity-field-model.gen, generated operation
 *   documents) needed by one route family: import them where used.
 */

import { getWorkerBundleDir } from "@cloudflare/build-output-utils";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MB = 1_000_000;
const STATIC_IMPORT =
  /(?:import|export)\s*(?:[\w*{}\s,$]*?from\s*)?["'`](\.{1,2}\/[^"'`]+\.js)["'`]/g;
const DYNAMIC_IMPORT = /import\(\s*["'`](\.{1,2}\/[^"'`]+\.js)["'`]\s*\)/g;
// Worker chunks are named after their source module (vite.config.ts
// `workerChunkFileName`).
const REQUEST_PATH_CHUNK =
  /(?:^|\/)assets\/(?:vendor\/@tanstack\/react-start\/dist\/default-entry\/esm\/server|router)\.js$/;
const BROWSER_DISPATCH_CHUNK =
  /(?:^|\/)assets\/server\/operation-runtime\/browser-operation-dispatch\.js$/;

type Closure = { files: string[]; bytes: number };

/**
 * Lazily loaded Worker paths measured from their own chunk (#5075): what one
 * invocation of each initializes before reaching a handler. A rename fails the
 * check instead of silently measuring nothing.
 */
const ROOTED_CLOSURES = {
  /** The import Run coordinator's services, loaded for every dispatch and turn. */
  coordinatorServices:
    "assets/domains/purchase-import/server/operations/agent-services.js",
  /** The queue consumer's job dispatcher, before it loads a job family. */
  backgroundDispatch: "assets/server/workflows/background-tasks/dispatch-v4.js",
  /** The MCP server, before any tool loads its binding. */
  mcpServer: "assets/server/mcp/server.js",
  /** What a typed search loads beyond browser dispatch: often a cold isolate's first request. */
  lexicalSearch:
    "assets/server/generic/search/operations/lexical-search.server.js",
  /**
   * What a list page loads beyond browser dispatch: the list runtime and every
   * entity reader declared as `ports.scaffold`.
   */
  listRead: [
    "assets/server/operation-runtime/entity-list-runtime.server.js",
    "assets/domains/product/server/repo/list-scaffold.js",
    "assets/domains/product-category/server/repo/list-scaffold.js",
    "assets/domains/ingredient/server/repo/search.js",
    "assets/domains/project/server/repo/lookup.js",
    "assets/domains/task/server/repo/lookup.js",
  ],
} as const;

type ClosureScope =
  | "entry"
  | "browserDispatch"
  | "firstRequest"
  | keyof typeof ROOTED_CLOSURES;

function listJs(root: string, directory = ""): string[] {
  return readdirSync(path.join(root, directory), {
    withFileTypes: true,
  }).flatMap((entry) => {
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) return listJs(root, relative);
    return entry.name.endsWith(".js") ? [relative] : [];
  });
}

async function readChunksAsync(root: string): Promise<Map<string, string>> {
  const files = listJs(root);
  const entries: [string, string][] = [];
  const batchSize = 64;
  for (let offset = 0; offset < files.length; offset += batchSize) {
    const batch = await Promise.all(
      files
        .slice(offset, offset + batchSize)
        .map(async (file): Promise<[string, string]> => [
          file,
          await readFile(path.join(root, file), "utf8"),
        ]),
    );
    entries.push(...batch);
  }
  return new Map(entries);
}

function measureServerClosure(sources: ReadonlyMap<string, string>) {
  // Several closures visit the same chunks. Scan each chunk at most once
  // for each edge kind, and skip dynamic scans for static-only paths.
  const importsOf = (pattern: RegExp) => {
    const cache = new Map<string, string[]>();
    return (file: string) => {
      const cached = cache.get(file);
      if (cached) return cached;
      const imports = [...(sources.get(file) ?? "").matchAll(pattern)].map(
        (match) =>
          path.posix.normalize(
            path.posix.join(path.posix.dirname(file), match[1]!),
          ),
      );
      cache.set(file, imports);
      return imports;
    };
  };
  const staticImports = importsOf(STATIC_IMPORT);
  const dynamicImports = importsOf(DYNAMIC_IMPORT);
  const includeDynamic = (pattern: RegExp) => (file: string) => [
    ...staticImports(file),
    ...dynamicImports(file).filter((target) => pattern.test(target)),
  ];

  // Breadth-first so each chunk keeps its shortest chain from the root.
  const traceImports = (
    importsFor: (file: string) => string[],
    root: string | readonly string[] = "index.js",
  ) => {
    const queue = [root].flat();
    for (const file of queue)
      if (!sources.has(file))
        throw new Error(
          `Worker chunk ${file} is missing; update ROOTED_CLOSURES in check-server-closure.ts.`,
        );
    const parent = new Map<string, string | null>(
      queue.map((file) => [file, null]),
    );
    for (const file of queue) {
      for (const target of importsFor(file)) {
        if (parent.has(target)) continue;
        if (!sources.has(target))
          throw new Error(
            `Worker chunk ${file} references missing local chunk ${target}`,
          );
        parent.set(target, file);
        queue.push(target);
      }
    }
    return parent;
  };
  const entry = traceImports(staticImports);
  const browserDispatch = traceImports(includeDynamic(BROWSER_DISPATCH_CHUNK));
  const parent = traceImports(includeDynamic(REQUEST_PATH_CHUNK));
  const rooted = {
    coordinatorServices: traceImports(
      staticImports,
      ROOTED_CLOSURES.coordinatorServices,
    ),
    backgroundDispatch: traceImports(
      staticImports,
      ROOTED_CLOSURES.backgroundDispatch,
    ),
    mcpServer: traceImports(staticImports, ROOTED_CLOSURES.mcpServer),
    lexicalSearch: traceImports(staticImports, ROOTED_CLOSURES.lexicalSearch),
    listRead: traceImports(staticImports, ROOTED_CLOSURES.listRead),
  };
  const graphs = { entry, browserDispatch, firstRequest: parent, ...rooted };

  const chunkBytes = (file: string) => Buffer.byteLength(sources.get(file)!);
  const closure = (files: Iterable<string>): Closure => {
    const list = [...files];
    return {
      files: list,
      bytes: list.reduce((sum, file) => sum + chunkBytes(file), 0),
    };
  };
  const beyondDispatch = (graph: ReadonlyMap<string, unknown>) =>
    closure([...graph.keys()].filter((file) => !browserDispatch.has(file)));
  return {
    entry: closure(entry.keys()),
    browserDispatch: closure(browserDispatch.keys()),
    firstRequest: closure(parent.keys()),
    coordinatorServices: closure(rooted.coordinatorServices.keys()),
    backgroundDispatch: closure(rooted.backgroundDispatch.keys()),
    mcpServer: closure(rooted.mcpServer.keys()),
    lexicalSearch: beyondDispatch(rooted.lexicalSearch),
    listRead: beyondDispatch(rooted.listRead),
    total: closure(sources.keys()),
    chainTo(file: string, scope: ClosureScope = "firstRequest"): string[] {
      const graph = graphs[scope];
      const chain: string[] = [];
      for (let at: string | null | undefined = file; at; at = graph.get(at))
        chain.unshift(at);
      return graph.has(file) ? chain : [];
    },
    largest(count: number, scope: ClosureScope = "firstRequest") {
      return [...graphs[scope].keys()]
        .map((file) => ({ file, bytes: chunkBytes(file) }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, count);
    },
  };
}

/**
 * Files carrying Faker's runtime. `@faker-js/faker` is a devDependency for test
 * and dev-seed data only (`tooling/factories`); its locale tables are
 * megabytes, so any Worker chunk containing it means a test seam leaked into
 * production code. The markers are method names Faker's `helpers` module
 * defines and minification preserves as property keys.
 */
function findBundledFaker(chunks: ReadonlyMap<string, string>): string[] {
  return [...chunks]
    .filter(
      ([, source]) =>
        source.includes("weightedArrayElement") &&
        source.includes("fromRegExp"),
    )
    .map(([file]) => file);
}

/**
 * Ceilings on what a cold isolate compiles, set a little above today's size.
 * `bench:cold` measures what a change costs; raise one only for
 * a module that path must run.
 */
const CLOSURE_BUDGETS: readonly { scope: ClosureScope; bytes: number }[] = [
  { scope: "entry", bytes: 1.2 * MB },
];

type ClosureBan = {
  scope: ClosureScope;
  label: string;
  test: RegExp;
};

const DRIZZLE_SCHEMA_BAN = {
  label: "Drizzle Postgres table or relational schema",
  test: /(?:^|\/)apps\/web\/src\/server\/db\/(?:schema|relational|retained-tables|generated\/entity-table-definitions\.gen)\.ts$/,
} as const;

const GENERATED_ENTITY_METADATA_BAN = {
  label: "generated entity metadata",
  test: /(?:^|\/)packages\/schemas\/src\/generated\/(?:entity-kernel-facts|entity-list-fields)\.gen\.ts$/,
} as const;

/**
 * Modules that must stay out of each Worker closure. Checked against chunk
 * source maps so Rolldown chunk renaming or merging cannot bypass a ban.
 */
const SERVER_CLOSURE_BANS: readonly ClosureBan[] = [
  { scope: "entry", ...DRIZZLE_SCHEMA_BAN },
  {
    scope: "entry",
    label: "better-auth or jose runtime",
    test: /(?:^|\/)node_modules\/(?:better-auth|@better-auth\/|jose\/)/,
  },
  {
    scope: "entry",
    label: "generated operation registry",
    test: /(?:^|\/)apps\/web\/src\/lib\/generated\/operation-registry\.gen\.ts$/,
  },
  {
    scope: "entry",
    label: "generated entity roster or metadata",
    test: /(?:^|\/)packages\/schemas\/src\/generated\/(?:entity-roster|entity-kernel-facts|entity-list-fields)\.gen\.ts$/,
  },
  { scope: "browserDispatch", ...DRIZZLE_SCHEMA_BAN },
  { scope: "browserDispatch", ...GENERATED_ENTITY_METADATA_BAN },
  { scope: "firstRequest", ...DRIZZLE_SCHEMA_BAN },
  { scope: "firstRequest", ...GENERATED_ENTITY_METADATA_BAN },
  // #5075: the coordinator lists tools from its catalog snapshot and loads the
  // MCP ingress on its first delegated call.
  {
    scope: "coordinatorServices",
    label: "MCP server, ingress or tool registry",
    test: /(?:^|\/)apps\/web\/src\/server\/mcp\/(?:server|http-handler|auth|tool-bindings|tool-binding|kernel-actions|tools\/tool-registration)\.ts$/,
  },
  {
    scope: "coordinatorServices",
    label: "operation contract barrel",
    test: /(?:^|\/)apps\/web\/src\/contracts\/index\.ts$/,
  },
  {
    scope: "coordinatorServices",
    label: "browser repair executor or entity kernel runtime",
    test: /(?:^|\/)apps\/web\/src\/(?:domains\/retailer-capture\/server\/operations\/browser-repair|server\/generated\/entity-kernel-runtime\.gen)\.ts$/,
  },
  {
    scope: "coordinatorServices",
    label: "HTTP authentication or request context",
    test: /(?:^|\/)apps\/web\/src\/server\/http\/(?:auth|authenticate|request-context)\.ts$/,
  },
  {
    scope: "coordinatorServices",
    label: "Work claim or Run review handler",
    test: /(?:^|\/)apps\/web\/src\/domains\/(?:purchase-import\/server\/operations\/(?:mail-import-claim|run-review)|photo-import\/server\/repo\/run\/photo-run)\.ts$/,
  },
  // Each job family loads with its message kind.
  {
    scope: "backgroundDispatch",
    label: "Run step executor or coordinator services",
    test: /(?:^|\/)apps\/web\/src\/(?:server\/workflows\/runs\/run-step-executor|domains\/purchase-import\/server\/operations\/agent-services)\.ts$/,
  },
  {
    scope: "backgroundDispatch",
    label: "MCP server or tool registry",
    test: /(?:^|\/)apps\/web\/src\/server\/mcp\/(?:server|tool-bindings|kernel-actions)\.ts$/,
  },
  // A tool's binding (its contracts, or the entity kernel) loads on its call.
  {
    scope: "mcpServer",
    label: "operation contract barrel or eager tool registry",
    test: /(?:^|\/)apps\/web\/src\/(?:contracts\/index|server\/mcp\/tool-bindings)\.ts$/,
  },
  {
    scope: "mcpServer",
    label: "entity kernel MCP actions",
    test: /(?:^|\/)apps\/web\/src\/server\/mcp\/kernel-actions\.ts$/,
  },
  { scope: "lexicalSearch", ...DRIZZLE_SCHEMA_BAN },
  { scope: "lexicalSearch", ...GENERATED_ENTITY_METADATA_BAN },
  // Reading stored search rows needs none of the code that writes them.
  {
    scope: "lexicalSearch",
    label: "domain repository, writer or reconciliation",
    test: /(?:^|\/)apps\/web\/src\/domains\/[^/]+\/server\//,
  },
  {
    scope: "lexicalSearch",
    label: "entity repository runtime, search writer, derived or semantic code",
    test: /(?:^|\/)apps\/web\/src\/server\/(?:entity-kernel\/(?:repo\/|scaffold)|generic\/(?!search\/)|generic\/search\/repo\/search-document\.ts$|ai\/)/,
  },
  // Every entity writer is built by one of these two modules, so a list page
  // that loads neither cannot load a writer.
  {
    scope: "listRead",
    label: "entity repository or mutation writer",
    test: /(?:^|\/)apps\/web\/src\/server\/entity-kernel\/repo\/(?:repository|mutation-writer)\.ts$/,
  },
  {
    scope: "listRead",
    label: "domain service, operation or workflow",
    test: /(?:^|\/)apps\/web\/src\/(?:domains\/[^/]+\/server\/(?:service|operations|workflows?)\/|server\/workflows\/)/,
  },
  {
    scope: "listRead",
    label: "search writer, AI feature or field decision",
    test: /(?:^|\/)apps\/web\/src\/server\/(?:generic\/search\/repo\/search-document|ai\/policy\/features|ai\/fields\/repo\/field-decisions)\.ts$/,
  },
];

/** Bundler-synthesized runtime helpers emitted without user source maps. */
const VIRTUAL_BUNDLER_HELPER =
  /^assets\/(?:rolldown-runtime|_rolldown_dynamic_import_helper|__23tanstack-start-server-fn-resolver|_tanstack-start-manifest_v)\.js$/;

function readMapSources(root: string, file: string): string[] {
  const mapPath = path.join(root, `${file}.map`);
  if (!existsSync(mapPath)) {
    if (VIRTUAL_BUNDLER_HELPER.test(file)) return [];
    throw new Error(
      `Missing source map for measured Worker chunk ${file} (${mapPath}); cannot verify closure bans.`,
    );
  }
  const parsed: unknown = JSON.parse(readFileSync(mapPath, "utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("sources" in parsed) ||
    !Array.isArray(parsed.sources) ||
    !parsed.sources.every(
      (source) => source === null || typeof source === "string",
    )
  )
    throw new Error(
      `Malformed source map for measured Worker chunk ${file} (${mapPath}); expected a sources array of paths or null entries.`,
    );
  return parsed.sources.flatMap((source) =>
    source === null ? [] : [source.replaceAll("\\", "/")],
  );
}

function findClosureViolations(
  root: string,
  report: ReturnType<typeof measureServerClosure>,
  preloadedMapSources?: ReadonlyMap<string, readonly string[]>,
): string[] {
  const sourcesByFile = new Map<string, readonly string[]>();
  const getSources = (file: string) => {
    let sources = sourcesByFile.get(file);
    if (!sources) {
      sources = preloadedMapSources?.get(file) ?? readMapSources(root, file);
      sourcesByFile.set(file, sources);
    }
    return sources;
  };
  const violations: string[] = [];
  for (const ban of SERVER_CLOSURE_BANS) {
    for (const file of report[ban.scope].files) {
      const hit = getSources(file).find((source) => ban.test.test(source));
      if (!hit) continue;
      const chain = report.chainTo(file, ban.scope).join(" -> ");
      violations.push(
        `[${ban.scope}] ${ban.label} reached ${file} (${hit}) via ${chain}`,
      );
      break;
    }
  }
  return violations;
}

function verifyServerChunks(
  chunks: ReadonlyMap<string, string>,
  previewBuild: boolean,
): ReturnType<typeof measureServerClosure> {
  // Local fixture routes belong to preview builds, whose provenance is separate.
  const faker = previewBuild ? [] : findBundledFaker(chunks);
  if (faker.length > 0)
    throw new Error(
      `@faker-js/faker reached the Worker bundle (${faker.join(", ")}). It is for tests and dev seeding only; keep tooling/factories and *.fixtures imports out of src/ production code.`,
    );
  // Sentry's build-time instrumentation can pull in a large CommonJS runtime.
  const orchestrion = [...chunks]
    .filter(([, source]) => source.includes("__SENTRY_ORCHESTRION_INJECT__"))
    .map(([file]) => file);
  if (orchestrion.length > 0)
    throw new Error(
      `Sentry build-time instrumentation reached the Worker bundle (${orchestrion.join(", ")}). Keep buildTimeInstrumentation: false in vite.config.ts; it adds ~1.1 MB of CommonJS Sentry code to the first request.`,
    );
  // build-cf.ts moves Sentry's per-module snippet into one lazy module.
  const snippet = [...chunks].find(([, source]) =>
    source.includes("_sentryDebugIds="),
  );
  if (snippet && !previewBuild)
    throw new Error(
      `Sentry's debug ID snippet is still in ${snippet[0]}. It captures a stack trace in every module a cold isolate loads.`,
    );
  const report = measureServerClosure(chunks);
  if (
    !report.browserDispatch.files.some((file) =>
      BROWSER_DISPATCH_CHUNK.test(file),
    )
  )
    throw new Error(
      "Browser dispatch chunk was not reached from the Worker entry. Update BROWSER_DISPATCH_CHUNK to match the emitted adapter before measuring its closure.",
    );
  return report;
}

function finalizeClosureReport(
  serverRoot: string,
  report: ReturnType<typeof measureServerClosure>,
  preloadedMapSources?: ReadonlyMap<string, readonly string[]>,
): void {
  const violations = findClosureViolations(
    serverRoot,
    report,
    preloadedMapSources,
  );
  if (violations.length > 0)
    throw new Error(
      `Banned modules reached Worker closures:\n  ${violations.join("\n  ")}`,
    );
  const mb = (bytes: number) => `${(bytes / MB).toFixed(2)} MB`;
  for (const { scope, bytes: budget } of CLOSURE_BUDGETS) {
    if (report[scope].bytes <= budget) continue;
    const largest = report
      .largest(8, scope)
      .map(
        ({ file, bytes }) =>
          `${mb(bytes)} ${report.chainTo(file, scope).join(" -> ")}`,
      );
    throw new Error(
      `The ${scope} closure is ${mb(report[scope].bytes)}, over its ${mb(budget)} budget. Largest modules:\n  ${largest.join("\n  ")}`,
    );
  }
  console.log(
    `[check-server-closure] entry ${mb(report.entry.bytes)} (${report.entry.files.length} files), browser dispatch ${mb(report.browserDispatch.bytes)} (${report.browserDispatch.files.length} files), first request ${mb(report.firstRequest.bytes)} (${report.firstRequest.files.length} files), total ${mb(report.total.bytes)}`,
  );
  console.log(
    `[check-server-closure] coordinator services ${mb(report.coordinatorServices.bytes)} (${report.coordinatorServices.files.length} files), background dispatch ${mb(report.backgroundDispatch.bytes)} (${report.backgroundDispatch.files.length} files), MCP server ${mb(report.mcpServer.bytes)} (${report.mcpServer.files.length} files), lexical search +${mb(report.lexicalSearch.bytes)} (${report.lexicalSearch.files.length} files), list page +${mb(report.listRead.bytes)} (${report.listRead.files.length} files)`,
  );
}

/**
 * Logs closure sizes; throws on leaked test code, unwanted instrumentation, or
 * banned modules. When `mapSourcesPromise` is provided (from `build-cf.ts`),
 * `.js` chunk reading and closure tracing overlap with `rewriteMapSources` and
 * closure bans reuse the in-memory rewritten sources without re-reading `.map`
 * files from disk.
 */
export async function checkServerClosure(
  cwd: string,
  previewBuild: boolean,
  options: {
    readonly mapSourcesPromise?: Promise<
      ReadonlyMap<string, readonly string[]>
    >;
  } = {},
): Promise<void> {
  // Attach a rejection handler up front so if `mapSourcesPromise` rejects
  // while `readChunksAsync` / `verifyServerChunks` is still running (or if
  // those throw before we `await` it), Node never emits `unhandledRejection`.
  options.mapSourcesPromise?.catch(() => {});
  const serverRoot = getWorkerBundleDir(cwd);
  const chunks = await readChunksAsync(serverRoot);
  const report = verifyServerChunks(chunks, previewBuild);
  const preloadedMapSources = options.mapSourcesPromise
    ? await options.mapSourcesPromise
    : undefined;
  finalizeClosureReport(serverRoot, report, preloadedMapSources);
}

const invokedPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : undefined;
if (invokedPath === import.meta.url)
  await checkServerClosure(
    process.cwd(),
    process.env.CUBBY_DEV_PREVIEW_BUILD === "true",
  );
