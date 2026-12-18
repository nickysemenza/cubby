import path from "node:path";
import { fileURLToPath } from "node:url";
import { sentryTanstackStart } from "@sentry/tanstackstart-react/vite";
import tailwindcss from "@tailwindcss/vite";
import { devtools } from "@tanstack/devtools-vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import {
  defineConfig,
  type Plugin,
  type UserConfig,
  lazyPlugins,
} from "vite-plus";
import wasm from "vite-plugin-wasm";
import { prepareWebArtifacts } from "../../tools/ensure.ts";
import { routeFileIgnorePattern } from "./tooling/web-paths.ts";
import { resolveDevProfile } from "./tooling/dev-services/dev-profile.ts";
import { devLifecycle } from "./tooling/dev/lifecycle.ts";
import {
  clientCodeSplittingGroups,
  entryPreloadDependencies,
  workerChunkFileName,
} from "./tooling/vite/chunks.ts";
import { entryClosureGuard } from "./tooling/vite/entry-closure.ts";
import {
  cfWorkerStubs,
  failOnUndefinedImport,
  phosphorWeights,
} from "./tooling/vite/stubs.ts";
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
  const { cloudflare } = await import("@cloudflare/vite-plugin");
  const deployPlugin = cloudflare({
    viteEnvironment: { name: "ssr" },
    types: { generate: false },
    ...(profile && {
      persistState: { path: path.join(profile.stateDir, "cloudflare") },
      inspectorPort: profile.inspectorPort,
      remoteBindings: profile.profile === "integrations",
    }),
  });

  const serverPort = Number(process.env.PORT) || 3000;
  // Local `pnpm dev preview` builds are never uploaded to Cloudflare or Sentry;
  // skip production-only sourcemaps, SSR minification, and Sentry tree-shaking.
  const previewBuild =
    command === "build" && process.env.CUBBY_DEV_PREVIEW_BUILD === "true";

  return {
    envDir: local ? (false as const) : ".",
    ...(profile && { cacheDir: path.join(profile.stateDir, "vite") }),
    // Resolve tsconfig `paths` (~/*, tooling/*) natively — Vite 8 replaces the
    // vite-tsconfig-paths plugin with this built-in option.
    resolve: { tsconfigPaths: true },
    // Coalesce selected shared packages in the client build.
    environments: {
      client: {
        build: {
          // Sentry consumes these maps; build-cf moves them out of public assets.
          sourcemap: previewBuild ? false : "hidden",
          rolldownOptions: {
            output: {
              // The SSR manifest repeats each shared client URL across routes.
              // Keep content hashes and Sentry maps without retaining the same
              // descriptive filenames in every Worker isolate.
              chunkFileNames: "assets/[hash:12].js",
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
          sourcemap: !previewBuild,
          // Vite leaves server output unminified by default; minified, the
          // Worker upload drops from ~30 MB to ~16 MB. Names are kept so error
          // names and stack frames stay readable.
          minify: !previewBuild,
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
              ...(previewBuild
                ? {}
                : {
                    minify: {
                      compress: true,
                      mangle: true,
                      codegen: { asciiOnly: true },
                    },
                  }),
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
          // The dev supervisor sets the marker after preparing the inputs.
          prepareWebArtifacts("CUBBY_VITE_ENSURED");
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
      deployPlugin,
      cfWorkerStubs(),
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
          routeFileIgnorePattern,
        },
      }),
      viteReact(),
      // Sentry bundle-size tree-shaking only. Debug ID injection, source-path
      // rewriting, client map archiving, and post-deploy uploads run in
      // tooling/workerd/build-cf.ts and tooling/workerd/upload-sentry-sourcemaps.ts so PR CI's
      // Nx-cached build output deploys directly without rebuilding on main.
      ...(command === "build" && !previewBuild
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
