import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sentryTanstackStart } from "@sentry/tanstackstart-react/vite";
import tailwindcss from "@tailwindcss/vite";
import { devtools } from "@tanstack/devtools-vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import {
  defineConfig,
  type BuildEnvironmentOptions,
  type Plugin,
  type PluginOption,
  type UserConfig,
  lazyPlugins,
} from "vite-plus";
import wasm from "vite-plugin-wasm";
import { resolveDevProfile } from "./tooling/dev-services/dev-profile.ts";
import { devLifecycle } from "./tooling/dev/lifecycle.ts";
import { precomputeMcpCatalogs } from "./tooling/workerd/mcp-catalogs.ts";
import { readR2PublicUrl } from "./tooling/workerd/cloudflare-public-config.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const productionR2PublicUrl = readR2PublicUrl();
/**
 * The client's transform gate must name the host the SERVER stamps on image
 * URLs, or `transformedImageUrl` passes every URL through untouched. Builds
 * take cloudflare.config.ts; local development takes the supervisor's local origin
 * so image transformations and storage URLs agree with the Worker.
 */
const resolveR2PublicUrl = (localOrigin: string | undefined) =>
  localOrigin ?? productionR2PublicUrl;

const clientCodeSplittingGroups = [
  // Keep each dependency layer separate. Splitting a mixed group can
  // create circular imports and leave Product actions with undefined icons.
  ...[
    {
      name: "phosphor-icons",
      test: /[\\/]src[\\/]ui[\\/]icons[\\/][^\\/]+\.gen\.ts$/,
    },
    {
      name: "phosphor-components",
      test: /[\\/]@phosphor-icons[\\/]react[\\/]dist[\\/]csr[\\/]/,
    },
    {
      name: "phosphor-definitions",
      test: /[\\/]@phosphor-icons[\\/]react[\\/]dist[\\/]defs[\\/]/,
    },
  ].map((layer) => ({
    ...layer,
    entriesAware: true,
    entriesAwareMergeThreshold: 16384,
    maxSize: 131072,
    minShareCount: 2,
    includeDependenciesRecursively: false,
  })),
  {
    name: "es-toolkit",
    test: /[\\/]es-toolkit[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
  {
    name: "date-fns",
    test: /[\\/]date-fns[\\/]|[\\/]@date-fns[\\/]tz[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
  {
    name: "tanstack-router",
    test: /[\\/]@tanstack[\\/]react-router[\\/]|[\\/]@tanstack[\\/]router-core[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
    // React initialization must stay outside entry-specific router chunks.
    includeDependenciesRecursively: false,
  },
  {
    name: "tanstack-query",
    test: /[\\/]@tanstack[\\/]react-query[\\/]|[\\/]@tanstack[\\/]query-core[\\/]/,
    // One chunk: an entry-aware split put InfiniteQueryObserver and the
    // QueryObserver it extends in mutually importing chunks, so the subclass
    // evaluated first and every authenticated route failed to hydrate.
  },
  {
    name: "floating-ui",
    test: /[\\/]@floating-ui[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
  {
    name: "react-hook-form",
    test: /[\\/]react-hook-form[\\/]|[\\/]@hookform[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
  {
    name: "radix-ui",
    test: /[\\/]@radix-ui[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
  {
    name: "small-runtime-utils",
    test: /[\\/]clsx[\\/]|[\\/]goober[\\/]|[\\/]pluralize[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
];

/**
 * Stub pg-native for CF Workers. Vite emits a bare `throw` for unresolvable
 * optional peer deps, which CF's deploy validator rejects. This resolves
 * pg-native to an empty module so pg falls through to its JS implementation.
 */
function cfPgNativeStub(): Plugin {
  return {
    name: "cf-pg-native-stub",
    enforce: "pre",
    applyToEnvironment(env) {
      return env.name === "ssr";
    },
    resolveId(id) {
      if (id === "pg-native") return "\0pg-native-stub";
    },
    load(id) {
      if (id === "\0pg-native-stub") return "export default null;";
    },
  };
}

/**
 * A shimmed or stubbed module missing a named export (e.g. a `Sentry.*` call
 * absent from sentry-cf-shim.ts) is `undefined` at runtime and only throws on
 * the error path. Fail the SSR build instead. Vite's own handler only logs an
 * "error"-level log, so this has to throw.
 */
const failOnUndefinedImport: NonNullable<
  BuildEnvironmentOptions["rolldownOptions"]
>["onLog"] = (level, log, handler) => {
  if (log.code === "IMPORT_IS_UNDEFINED") throw new Error(log.message);
  handler(level, log);
};

/**
 * Name Worker chunks after the module they wrap (`assets/server/domains/x/y.js`,
 * `assets/vendor/drizzle-orm/...`) instead of `[name]-[hash]`. A Worker version
 * deploys atomically, so it needs no cache-busting hashes, and stable names keep
 * Workers Issues fingerprints (and stack frames) the same across deploys.
 */
const workerChunkFileName = ({
  name,
  facadeModuleId,
  moduleIds,
}: {
  name: string;
  facadeModuleId: string | null;
  moduleIds: string[];
}) => {
  // A shared chunk has no facade; it takes its name from one of its modules
  // (an `index` module lends its directory's name), and a module lives in
  // exactly one chunk, so that module's path is unique.
  const id = (
    facadeModuleId ??
    moduleIds.find((moduleId) => path.parse(moduleId).name === name) ??
    moduleIds.find(
      (moduleId) =>
        path.parse(moduleId).name === "index" &&
        path.basename(path.dirname(moduleId)) === name,
    )
  )?.split("?")[0];
  if (!id || !path.isAbsolute(id)) return "assets/[name].js";
  const vendor = id.lastIndexOf("/node_modules/");
  const stem =
    vendor === -1
      ? path.relative(repoRoot, id).replace(/^apps\/web\/src\//, "")
      : `vendor/${id.slice(vendor + "/node_modules/".length)}`;
  if (stem.startsWith("..")) return "assets/[name].js";
  return `assets/${stem.replace(/\.[cm]?[jt]sx?$/, "")}.js`;
};

/**
 * zod's namespace re-exports every locale, and better-auth reads that
 * namespace by computed key, so all ~50 locales (~270 KB) stayed in the Worker.
 * The app only uses zod's default English messages.
 */
function cfZodLocalesStub(): Plugin {
  return {
    name: "cf-zod-locales-stub",
    enforce: "pre",
    applyToEnvironment(env) {
      return env.name === "ssr";
    },
    resolveId(source, importer) {
      if (
        source === "../locales/index.js" &&
        importer &&
        /\/zod\/v4\/(classic|core|mini)\//.test(importer.replaceAll("\\", "/"))
      )
        return `${path.join(path.dirname(importer), "../locales/en.js")}?en-only`;
    },
    load(id) {
      if (id.endsWith("?en-only"))
        return `export { default as en } from ${JSON.stringify(id.slice(0, -"?en-only".length))};`;
    },
  };
}

/**
 * Library paths the Worker never executes but that pull large dependencies:
 * agents' `replyToEmail` imports mimetext (with mime-db and core-js), and
 * better-auth's init imports its Kysely migration and direct-database adapter
 * paths (Kysely plus every dialect introspector). Cubby sends no agent email,
 * passes better-auth a Drizzle adapter function, and migrates with Drizzle.
 * A stub throws if one of these paths is ever reached.
 */
const UNUSED_DEPENDENCY_STUBS = [
  {
    importer: /\/agents\/dist\//,
    source: "mimetext",
    code: `export function createMimeMessage() { throw new Error("agents email replies are not bundled in the Worker"); }`,
  },
  {
    importer: /\/better-auth\/dist\/context\/init\.mjs$/,
    source: "../db/get-migration.mjs",
    code: `export async function getMigrations() { throw new Error("better-auth migrations are not bundled; Cubby migrates with Drizzle"); }`,
  },
  {
    importer: /\/better-auth\/dist\/context\/init\.mjs$/,
    source: "@better-auth/kysely-adapter",
    // Only consulted for a direct database instance, never for an adapter function.
    code: `export const getKyselyDatabaseType = () => null;`,
  },
  {
    importer: /\/better-auth\/dist\/db\/adapter-kysely\.mjs$/,
    source: "../adapters/kysely-adapter/index.mjs",
    code: `const unavailable = () => { throw new Error("better-auth's Kysely adapter is not bundled; Cubby passes a Drizzle adapter"); };
export { unavailable as createKyselyAdapter, unavailable as kyselyAdapter };`,
  },
] as const;

function cfUnusedDependencyStubs(): Plugin {
  const prefix = "\0cf-unused-dependency-stub:";
  return {
    name: "cf-unused-dependency-stubs",
    enforce: "pre",
    applyToEnvironment(env) {
      return env.name === "ssr";
    },
    resolveId(source, importer) {
      if (!importer) return;
      const normalized = importer.replaceAll("\\", "/");
      const index = UNUSED_DEPENDENCY_STUBS.findIndex(
        (stub) => stub.source === source && stub.importer.test(normalized),
      );
      if (index >= 0) return `${prefix}${index}`;
    },
    load(id) {
      if (id.startsWith(prefix))
        return UNUSED_DEPENDENCY_STUBS[Number(id.slice(prefix.length))]?.code;
    },
  };
}

/**
 * Each Phosphor icon module defines all six weights, but the app renders only
 * these. Dropping the rest removes ~half of every icon's paths from both
 * bundles. Using another weight renders an empty icon — add it here first.
 */
const PHOSPHOR_WEIGHTS = new Set(["regular", "bold", "fill"]);

function phosphorWeights(): Plugin {
  const iconDefinition = /@phosphor-icons\/react\/dist\/defs\/[^/]+\.es\.js$/;
  // Entries are `[ "weight", element ]` pairs at two-space indent in the
  // package's unminified ESM output; element bodies are indented deeper.
  const entry = /\n {2}\[\n {4}"([a-z]+)",[\s\S]*?\n {2}\],?/g;
  return {
    name: "phosphor-weights",
    transform(code, id) {
      if (!iconDefinition.test(id.replaceAll("\\", "/"))) return null;
      // Blank dropped entries but keep their newlines: every surviving line
      // stays on its original line, so the identity map (`map: null`) is
      // exact. Deleting lines breaks the Sentry maps and warns per icon.
      return {
        code: code.replace(entry, (whole, weight: string) =>
          PHOSPHOR_WEIGHTS.has(weight) ? whole : whole.replace(/[^\n]/g, ""),
        ),
        map: null,
      };
    },
  };
}

/**
 * Redirect @sentry/tanstackstart-react to a @sentry/cloudflare-backed shim in
 * the SSR environment. Its server half re-exports @sentry/node, which pulls
 * @sentry/node-core, @sentry/opentelemetry, seven @opentelemetry/* packages and
 * require/import-in-the-middle into the worker — ~600 KiB of Node-only code
 * that cannot run on workerd, welded into the eager root chunk because
 * router.tsx and ui/feedback/route-error.tsx are isomorphic.
 *
 * SSR-only: the client build keeps the real package (browser tracing needs it).
 * See src/lib/sentry-cf-shim.ts for the exports it has to cover.
 */
function cfSentryShim(): Plugin {
  const shim = path.resolve(__dirname, "src/lib/sentry-cf-shim.ts");
  return {
    name: "cf-sentry-shim",
    enforce: "pre",
    applyToEnvironment(env) {
      return env.name === "ssr";
    },
    resolveId(source) {
      if (source === "@sentry/tanstackstart-react") return shim;
    },
  };
}

/**
 * Modules that must never ride the app entry's static closure. The route
 * tree evaluates every route's `validateSearch`/`beforeLoad` eagerly, so one
 * stray import there ships to every page: the WASM runtime, the full
 * generated list-field metadata (~190 KB) and route page components
 * (the router splits these out with `?tsr-split=`) all belong behind lazy
 * boundaries.
 */
const ENTRY_CLOSURE_BANS = [
  { label: "WASM runtime (~/lib/wasm*)", test: /[\\/]src[\\/]lib[\\/]wasm/ },
  {
    label: "generated entity list-field metadata",
    test: /[\\/]generated[\\/]entity-list-fields\.gen\.ts$/,
  },
  {
    label: "generated entity kernel facts",
    test: /[\\/]generated[\\/]entity-kernel-facts\.gen\.ts$/,
  },
  {
    label: "generated entity field-envelope schemas",
    test: /[\\/]generated[\\/]entity-field-envelope-fields\.[^\\/]+\.gen\.ts$/,
  },
  {
    label: "entity presentation registry (~/entity/entities)",
    test: /[\\/]src[\\/]entity[\\/]entities\.tsx$/,
  },
  {
    label: "entity feature plugin",
    test: /[\\/]src[\\/](?:features[\\/][^\\/]+|domains[\\/][^\\/]+[\\/]ui)[\\/]plugin\.tsx?$/,
  },
  {
    label: "entity cover component (~/entity/components/entity-cover)",
    test: /[\\/]src[\\/]entity[\\/]components[\\/]entity-cover\.tsx$/,
  },
  {
    label: "entity ref-link (~/entity/components/entity-ref-link)",
    test: /[\\/]src[\\/]entity[\\/]components[\\/]entity-ref-link\.tsx$/,
  },
  {
    label: "entity picker / filter manifest",
    test: /[\\/]src[\\/](?:entity[\\/](?:filter-manifest|picker)|ui[\\/]combobox[\\/]picker)/,
  },
  {
    label: "docs markdown glob registry",
    test: /[\\/]src[\\/]features[\\/]docs[\\/]docs-registry\.tsx$/,
  },
  {
    label: "split route component",
    test: /[?&]tsr-split=[^&]*component/,
  },
] as const;

type ClosureChunk =
  | Readonly<{
      type: "chunk";
      fileName: string;
      isEntry: boolean;
      imports: readonly string[];
      moduleIds: readonly string[];
    }>
  | Readonly<{ type: "asset" }>;

function entryClosureViolations(
  bundle: Readonly<Record<string, ClosureChunk>>,
): string[] {
  const violations: string[] = [];
  const parent = new Map<string, string | null>();
  const queue: string[] = [];
  for (const chunk of Object.values(bundle)) {
    if (chunk.type === "chunk" && chunk.isEntry) {
      parent.set(chunk.fileName, null);
      queue.push(chunk.fileName);
    }
  }
  const chainTo = (file: string): string => {
    const chain: string[] = [];
    for (let at: string | null | undefined = file; at; at = parent.get(at))
      chain.unshift(at);
    return chain.join(" -> ");
  };
  for (let file = queue.shift(); file; file = queue.shift()) {
    const chunk = bundle[file];
    if (chunk?.type !== "chunk") continue;
    for (const id of chunk.moduleIds) {
      const ban = ENTRY_CLOSURE_BANS.find(({ test }) => test.test(id));
      if (ban)
        violations.push(`${file}: ${ban.label} (${id}) via ${chainTo(file)}`);
    }
    for (const next of chunk.imports) {
      if (parent.has(next)) continue;
      parent.set(next, file);
      queue.push(next);
    }
  }
  return violations;
}

function entryClosureGuard(): Plugin {
  return {
    name: "entry-closure-guard",
    apply: "build",
    applyToEnvironment: (environment) => environment.name === "client",
    generateBundle(_options, bundle) {
      const violations = entryClosureViolations(bundle);
      if (violations.length > 0)
        this.error(
          `Lazy-only modules reached the app entry's static closure:\n  ${violations.join("\n  ")}\n` +
            "Move the import behind a route component/loader or a dynamic import().",
        );
    },
  };
}

function entryPreloadDependencies(): Plugin {
  return {
    name: "entry-preload-dependencies",
    apply: "build",
    // The preload lists are edited after hashing; policy changes need new URLs.
    augmentChunkHash: () => entryPreloadDependencies.toString(),
    applyToEnvironment: (environment) => environment.name === "client",
    generateBundle: {
      order: "pre",
      handler(_options, bundle) {
        const entries = Object.values(bundle).filter(
          (chunk) => chunk.type === "chunk" && chunk.isEntry,
        );
        const closures = entries.map((entry) => {
          const imports = new Set<string>();
          const visit = (file: string) => {
            if (imports.has(file)) return;
            const chunk = bundle[file];
            if (chunk?.type !== "chunk") return;
            imports.add(file);
            chunk.imports.forEach(visit);
          };
          visit(entry.fileName);
          return imports;
        });
        // Every entry loads these modules before its dynamic imports run.
        // Keep HTML preloads and CSS; neither is guaranteed by JS evaluation.
        const entryImports = new Set<string>();
        for (const file of closures[0] ?? []) {
          if (closures.every((closure) => closure.has(file)))
            entryImports.add(file);
        }
        // Vite reads this callback in its following generateBundle hook.
        const preload = this.environment.config.build.modulePreload;
        if (preload) {
          preload.resolveDependencies = (_url, dependencies, { hostType }) =>
            hostType === "js"
              ? dependencies.filter(
                  (dependency) => !entryImports.has(dependency),
                )
              : dependencies;
        }
      },
    },
  };
}

export default defineConfig(async ({ command }): Promise<UserConfig> => {
  const local =
    command === "serve" || process.env.CUBBY_DEV_PREVIEW_BUILD === "true";
  const profile = local ? resolveDevProfile(repoRoot) : undefined;
  if (command === "serve" && !process.env.CUBBY_DEV_ID)
    throw new Error(
      "Start local development with pnpm dev (the supervisor prepares the database and local resources)",
    );
  const r2PublicUrl = resolveR2PublicUrl(profile?.origin);
  // Development and production share the Cloudflare Vite Environment runtime.
  const deployPlugin: PluginOption[] = [];
  const { cloudflare } = await import("@cloudflare/vite-plugin");
  if (profile) {
    deployPlugin.push(
      cloudflare({
        viteEnvironment: { name: "ssr" },
        persistState: { path: path.join(profile.stateDir, "cloudflare") },
        types: { generate: false },
        inspectorPort: profile.inspectorPort,
        remoteBindings: profile.profile === "integrations",
      }),
    );
  } else
    deployPlugin.push(
      cloudflare({
        viteEnvironment: { name: "ssr" },
        types: { generate: false },
      }),
    );

  const serverPort = Number(process.env.PORT) || 3000;

  return {
    envDir: local ? (false as const) : ".",
    ...(profile && { cacheDir: path.join(profile.stateDir, "vite") }),
    // Resolve tsconfig `paths` (~/*, tooling/*) natively — Vite 8 replaces the
    // vite-tsconfig-paths plugin with this built-in option.
    resolve: { tsconfigPaths: true },
    // Consolidate the CLIENT build's request fan-out. Default Rolldown splitting
    // gives each route its own chunk (correct, keep) but also hoists every shared
    // leaf module into its own chunk. Shared Phosphor modules use entry-aware
    // groups with a 16KiB merge threshold and 128KiB source-size budget. Excluding
    // recursive dependencies keeps React and app modules out of the icon group;
    // minShareCount leaves route-only icons on their existing lazy boundaries.
    // Grouping the whole icon library instead made a 612KB shared chunk.
    // `experimentalMinChunkSize` does NOT fix this (it won't merge a chunk
    // shared across async boundaries), so we coalesce selected packages with
    // Rolldown's native code-splitting groups instead.
    //
    // Only these bounded groups are consolidated, and deliberately:
    //   - es-toolkit, date-fns, TanStack Router/Query, Floating UI, hook-form,
    //     Radix UI, and small runtime utilities are bounded shared
    //     families; entry-aware groups keep route-specific subsets local.
    // Application-owned server-function wrappers stay on Rolldown's default
    // graph: grouping the image operation wrappers created a cross-chunk initialization
    // cycle once authenticated routes shared entity-schema dependencies.
    // React stays on the default graph too: its entry-aware group merged a
    // Base UI timeout singleton into a cyclic chunk, crashing hydration.
    // Grouping UI primitives alongside icons with strictExecutionOrder also
    // stalled /products hydration (no uncaught exception); discard that combination.
    // Bounded entry-aware packages/schemas grouping also read an undefined
    // schema.shape during Product startup. Keep its default initialization graph.
    //   - @base-ui was tried and reverted: its grouped chunk is 243KB (80KB gzip)
    //     but the landing page only uses ~7KB of it, so grouping would drag
    //     lazy-route dialog/sheet code into first paint. Lazy-only deps (@nivo,
    //     markdown, cmdk) remain split for the same reason.
    // Scoped to `client` so it never reshapes the CF Worker SSR bundle (single entry).
    environments: {
      client: {
        build: {
          // Sentry consumes these maps; build-cf moves them out of public assets.
          sourcemap: "hidden",
          rolldownOptions: {
            output: {
              codeSplitting: { groups: clientCodeSplittingGroups },
            },
          },
        },
      },
      ssr: {
        optimizeDeps: {
          // Lazy route imports escape the entry scan. Discover their dependencies
          // together instead of repeatedly rebuilding and reloading workerd.
          entries: ["src/routes/**/*.tsx", "!src/**/*.test.*"],
        },
        build: {
          // Sentry consumes these maps; build-cf excludes them from cf upload.
          sourcemap: true,
          // Vite leaves server output unminified by default; minified, the
          // Worker upload drops from ~30 MB to ~16 MB. Names are kept so error
          // names and stack frames stay readable.
          minify: true,
          rolldownOptions: {
            onLog: failOnUndefinedImport,
            // Worker chunk splitting must initialize Drizzle's Column before
            // PgColumn, even when schema and pool imports form a chunk cycle.
            output: {
              // `build.minify: true`, plus ASCII-only codegen: V8 keeps a
              // module source with any code point above U+00FF as a two-byte
              // string for the isolate's lifetime, and every Worker isolate
              // holds its modules' source. Escaping (\uXXXX in strings,
              // regexes and identifiers; tagged template raw text is left
              // alone) keeps them one byte per character (#5075). Rolldown
              // escapes while printing, so source maps and Sentry debug IDs
              // describe the shipped text.
              minify: {
                compress: true,
                mangle: true,
                codegen: { asciiOnly: true },
              },
              keepNames: true,
              strictExecutionOrder: true,
              // Workers Issues fingerprints errors by their top stack frame's
              // file. Hashed chunk names opened a new issue on every deploy.
              chunkFileNames: workerChunkFileName,
            },
          },
        },
      },
    },
    // Compression reports are opt-in (CUBBY_BUNDLE_REPORT=1).
    build: { reportCompressedSize: process.env.CUBBY_BUNDLE_REPORT === "1" },
    // Browser Dedicated Workers (cookbook.worker.ts, bundle.worker.ts) run as
    // `{ type: "module" }` and import WASM via `vite-plugin-wasm` (top-level await).
    worker: {
      format: "es" as const,
      plugins: () => [wasm()],
    },
    // CF Workers build-time flag for dead code elimination in db.ts
    define: {
      "import.meta.env.CUBBY_LOCAL_RUNTIME": JSON.stringify(local),
      "import.meta.env.CUBBY_LOCAL_TELEMETRY": JSON.stringify(
        process.env.CUBBY_DEV_TELEMETRY === "true",
      ),
      __R2_PUBLIC_URL__: JSON.stringify(r2PublicUrl),
      __CF_WORKERS__: "true",
    },
    server: {
      host: local ? "localhost" : "0.0.0.0",
      // The supervisor already selected and advertised this origin.
      port: serverPort,
      strictPort: true,
      allowedHosts: profile?.vars.CUBBY_DEV_PREVIEW_ORIGIN
        ? [new URL(profile.vars.CUBBY_DEV_PREVIEW_ORIGIN).hostname]
        : [],
    },
    plugins: lazyPlugins(() => [
      {
        name: "cubby:ensure-generated",
        // Task discovery skips lazy plugins. Dev and build need the generated
        // routes before TanStack scans them in configResolved.
        config() {
          if (
            process.env.CUBBY_VITE_ENSURED === undefined &&
            process.env.NX_TASK_TARGET_PROJECT === undefined
          ) {
            execFileSync(
              process.execPath,
              ["../../scripts/ensure.ts", "generate"],
              {
                cwd: import.meta.dirname,
                stdio: "inherit",
              },
            );
            // The dev supervisor also sets this after preparing the inputs.
            // cf build can resolve the Vite config more than once.
            process.env.CUBBY_VITE_ENSURED = "1";
          }
        },
      } satisfies Plugin,
      precomputeMcpCatalogs(),
      entryClosureGuard(),
      entryPreloadDependencies(),
      // Permit the JS Self-Profiling API in dev (`window.__jsProfile`, see
      // lib/perf/js-self-profile.ts). The header must be on the SSR document, and
      // `server.headers` doesn't reach TanStack Start's response — set it via
      // middleware. `configureServer` only runs under `vite dev`, so prod never
      // gets it.
      {
        name: "js-self-profiling-header",
        configureServer(server) {
          server.middlewares.use((_req, res, next) => {
            res.setHeader("Document-Policy", "js-profiling");
            next();
          });
        },
      } satisfies Plugin,
      devLifecycle(),
      // Deploy plugin must come first (Cloudflare plugin needs early hook)
      ...deployPlugin,
      cfPgNativeStub(),
      cfSentryShim(),
      cfZodLocalesStub(),
      cfUnusedDependencyStubs(),
      phosphorWeights(),
      wasm(),
      devtools({
        // Keep the runtime devtools available to the production lazy chunk;
        // visibility is controlled by the persisted developer flag.
        removeDevtoolsOnBuild: false,
        injectSource: { enabled: false },
        // Disable the devtools server→browser console pipe (re-logs server output
        // in the browser console tagged [Server]). Vite 8's forwardConsole already
        // does browser→terminal (auto-on for coding agents), and the two opposite
        // pipes form an infinite server→browser→terminal→server loop seeded by any
        // server console.error (e.g. pg's "SSL modes" warning). We keep
        // forwardConsole — agents need client-side errors in the CLI — and drop
        // this leg; server logs are already visible directly in the terminal.
        consolePiping: { enabled: false },
      }),
      tailwindcss(),
      // tanstackStart must come BEFORE viteReact per TanStack Router plugin
      tanstackStart({
        router: {
          codeSplittingOptions: {
            // Split each route's loader, component and recovery UI out of the
            // app entry as ONE chunk: an eager loader pulled its whole
            // data-layer graph (filter bindings, entity schemas) into the entry
            // for all ~130 routes. Separate loader and component groups gave
            // every route two ~0.4 KB re-export chunks fetched back to back;
            // navigation needs both, so they share one request. SSR preloads
            // the matched route's chunk, and intent preloading covers client
            // navigation. The entry-closure guard above keeps them lazy.
            defaultBehavior: [
              ["loader", "component", "errorComponent", "notFoundComponent"],
            ],
          },
          // Colocated unit tests (e.g. projects.index.unit.test.ts, which imports
          // the route's search schema) are not routes. Without this the generator
          // warns "does not export a Route" on every build/HMR pass. Matched
          // against the file's basename.
          routeFileIgnorePattern: "\\.(test|spec)\\.[jt]sx?$",
        },
      }),
      viteReact(),
      // Sentry bundle-size tree-shaking only. Debug ID injection, source-path
      // rewriting, client map archiving, and post-deploy uploads run in
      // tooling/workerd/build-cf.ts and tooling/workerd/upload-sentry-sourcemaps.ts so PR CI's
      // Nx-cached build output deploys directly without rebuilding on main.
      ...(command === "build"
        ? [
            sentryTanstackStart({
              telemetry: false,
              autoInstrumentMiddleware: false,
              buildTimeInstrumentation: false,
              bundleSizeOptimizations: {
                excludeTracing: true,
                excludeDebugStatements: true,
              },
              release: {
                create: false,
                inject: false,
              },
              sourcemaps: {
                disable: true,
              },
            }),
          ]
        : []),
    ]),
  };
});
