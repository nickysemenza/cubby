import { prepareWebArtifacts } from "../../tools/ensure.ts";
import { join } from "node:path";
import { defineConfig, type TestProjectConfiguration } from "vite-plus";
import { configDefaults } from "vite-plus/test/config";
import { parseCLI } from "vite-plus/test/node";
import { readR2PublicUrl } from "./tooling/workerd/cloudflare-public-config.ts";
import { browserPlugins } from "./tooling/test/vitest-browser-plugins.ts";
import { hangReporter } from "./tooling/test/hang-reporter.ts";
import { workersPlugin } from "./tooling/test/vitest-workers-plugin.ts";
import { WeightedShardSequencer } from "./tooling/test/weighted-shard-sequencer.ts";

/**
 * Exact `--project`/`-p` names of a direct Vitest CLI run. Vitest builds every
 * defined project's plugins before it applies `--project`, so a run that names
 * its projects defines only those. Editors, wildcards and negations get
 * the default set and leave the match to Vitest.
 */
const cliProjects = ((): ReadonlySet<string> | undefined => {
  if (!process.argv[1]?.endsWith("vitest.mjs")) return undefined;
  try {
    const { project = [] } = parseCLI([
      "vitest",
      ...process.argv.slice(2),
    ]).options;
    const names = [project].flat();
    return names.length > 0 && names.every((name) => /^[\w-]+$/.test(name))
      ? new Set(names)
      : undefined;
  } catch {
    return undefined;
  }
})();

// `packages` and `scripts` read generated contracts (schemas and table
// definitions) but never load `@cubby/recipebridge` WASM modules.
const contractsOnlyProjects = new Set(["packages", "scripts"]);
const webTarget =
  cliProjects !== undefined &&
  [...cliProjects].every((name) => contractsOnlyProjects.has(name))
    ? "contracts"
    : "prepare-web";

// Direct Vitest runs (including editor tests) load this config
// independently. Prepare generated files and (for web projects) the
// `@cubby/recipebridge` WASM before any test imports. Tasks (root
// vite.config.ts) declare these inputs as prerequisites. Vitest can evaluate
// this file more than once per run.
try {
  await prepareWebArtifacts("CUBBY_VITEST_ENSURED", webTarget);
} catch (error) {
  console.error(error);
  // Exit immediately rather than letting Vitest continue with missing generated output.
  process.exit(1);
}

/** Whether this run defines a project; `byDefault` covers runs without exact names. */
function definesProject(name: string, byDefault = true): boolean {
  return cliProjects ? cliProjects.has(name) : byDefault;
}

/**
 * The browser-mode `preview` project launches a real (Playwright) Chromium
 * instance, which is slower to start than the jsdom `ui` project and would
 * slow the fast tier noticeably if it ran by default. Keep it opt-in the same
 * way `integration` is — but ALSO opt in for a direct `.preview.test.tsx`
 * file argument (`pnpm --dir apps/web exec vp test run src/....preview.test.tsx`), matching the
 * other projects' `include` globs, which vitest still resolves by path even
 * when this project is otherwise filtered out.
 */
const definesPreview = definesProject(
  "preview",
  process.argv.some((arg) => arg.includes(".preview.test.tsx")),
);
const browser =
  definesPreview || definesProject("capability")
    ? await browserPlugins()
    : undefined;

// One required owner per migrated capability; other previews remain opt-in.
const requiredCapabilityTests = [
  "src/lib/test/browser-harness.preview.test.tsx",
  "src/entity/entity-list/list-capabilities.preview.test.tsx",
  "src/ui/data-ink/period-chart.preview.test.tsx",
  "src/entity/fields/field-explanation.preview.test.tsx",
  "src/entity/table/date-range.preview.test.tsx",
  "src/domains/run/ui/photo-run-detail.preview.test.tsx",
  "src/domains/finance/ui/financial-booking-review.preview.test.tsx",
  "src/ui/data-ink/table/table-density.preview.test.tsx",
  "src/ui/data-ink/table/rendered-column-fit.preview.test.tsx",
  "src/domains/system/ui/ui-catalog/ui-catalog.preview.test.tsx",
];

// Keep the MCP suite together so each new server test reuses the catalog.
const mcpContractTests = [
  "src/server/mcp/**/*.unit.test.ts",
  "src/domains/purchase-agent/server/service/cubby-mcp.unit.test.ts",
  "src/domains/purchase-import/server/operations/agent-services.unit.test.ts",
];
const integrationTests = [
  "src/**/*.integration.test.ts",
  "tooling/**/*.integration.test.ts",
];
// Same flake policy as Playwright for suites that own databases, browsers or
// workerd: one CI retry, reported as flaky, fixed or deleted on repeat. Node unit,
// tooling and package suites never retry, so their flakes fail.
const serviceRetry = process.env.CI ? 1 : 0;
const nodeMaxWorkers = Number.parseInt(
  process.env.VITEST_MAX_WORKERS ?? "4",
  10,
);
const webSrcDir = join(import.meta.dirname, "src");
if (!Number.isSafeInteger(nodeMaxWorkers) || nodeMaxWorkers < 1) {
  throw new Error("VITEST_MAX_WORKERS must be a positive integer");
}
const integrationProject = {
  retry: serviceRetry,
  globalSetup: ["./tooling/test/integration-global-setup.ts"],
  // File-scoped `afterAll` that drops this file's database.
  // Must be a setupFile, not something `withTestDb()`
  // registers — see `closeTestDb` in tooling/test/test-setup.ts.
  setupFiles: ["./tooling/test/integration-teardown.ts"],
  pool: "forks" as const,
  maxWorkers: nodeMaxWorkers,
  // The former per-file family resolver made 8 lumpy import-index
  // files carry 76 real contract files with an isolated fork each.
  // `isolate: false` shares one fork's module graph across a whole
  // worker's share of those 76 files instead: `db.ts`'s
  // `moduleRuntime` pool, `cf-env.ts`, `clients/ai.ts`,
  // `ai/models.ts`, and `semantic/embeddings.ts` are the per-worker module
  // singletons this exposes — none bind to a per-file database, so a
  // test asserting a cold cache/pool would be the first casualty.
  // `withTestDb()`/`resetTestDb()` still gives every TEST a pristine
  // database; this only changes whether the JS module registry is
  // fresh per file (it no longer is, per worker).
  isolate: false,
  // Shared CI runners regularly push unrelated service-backed cases past 10 s.
  testTimeout: 30000,
  // First-test database provisioning is the long tail; resets use the
  // full-table reset documented in tooling/test/test-setup.ts.
  hookTimeout: 30000,
};
// Web projects only: repository tooling tests assert that dev commands refuse
// inherited database overrides, so the scripts project must not see these.
const webTestEnv = {
  NODE_ENV: "test",
  SKIP_ENV_VALIDATION: "1",
  DATABASE_URL: "postgresql://postgres:password@localhost:5432/test",
  R2_BUCKET_NAME: "test",
  R2_PUBLIC_URL: "http://localhost:9000",
  BETTER_AUTH_SECRET: "synthetic-test-signing-secret",
};
export default defineConfig({
  define: {
    __R2_PUBLIC_URL__: JSON.stringify(readR2PublicUrl()),
  },
  resolve: { tsconfigPaths: true },
  test: {
    // Reuse source/config-keyed transforms across projects and focused runs; assertions still execute.
    fsModuleCache: true,
    // Dependency prebundling regresses this import-heavy graph; remeasure before
    // enabling it. WASM initialization is not the material cost.

    // Extend default triggers with non-imported runtime inputs (golden vectors,
    // design tokens, built WASM, guides, skills, and Tailwind CSS) so
    // `--changed` and `--since-last-run` fall back to the full suite when they change.
    forceRerunTriggers: [
      ...configDefaults.forceRerunTriggers,
      "**/packages/schemas/golden-vectors/**",
      "**/packages/design-tokens/**",
      "**/packages/wasm/**",
      "**/docs/guide/**",
      "**/.agents/skills/**",
      "**/apps/web/tests/e2e/fixtures/**",
      "**/apps/web/src/**/fixtures/**",
      "**/apps/web/src/**/__fixtures__/**",
      "**/apps/web/src/**/*.sql",
      "**/apps/web/src/styles.css",
    ],
    // Leave local reporters unset so Vitest uses its compact agent reporter
    // under coding agents and `default` in interactive terminals. CI also emits
    // GitHub annotations without job summaries; a failed shard uploads
    // screenshots and attachments.
    ...(process.env.GITHUB_ACTIONS === "true"
      ? {
          reporters: [
            "default",
            ["github-actions", { jobSummary: { enabled: false } }],
            // Well past a normal run of each CI job. Live evals can run for
            // hours, so they get no limit.
            ...(definesProject("integration", false) ? [hangReporter(12)] : []),
            ...(definesProject("capability", false) ? [hangReporter(7)] : []),
          ],
        }
      : {}),
    // Passing fixtures intentionally exercise error logging and transport
    // tracing. Printing those expected messages dominates terminal I/O in the
    // shared-graph suite; failed tests still retain their console output.
    silent: "passed-only",
    // Vitest reads the sequencer only from this root config, never a project's.
    sequence: { sequencer: WeightedShardSequencer },
    // CI runners are slower than local dev machines but should still fail
    // fast on a genuinely hung test; local runs keep Vitest's own default.
    testTimeout: process.env.CI ? 10_000 : 5000,
    projects: (
      [
        {
          test: {
            name: "unit",
            env: webTestEnv,
            // Folds the former `unit-pure` project's 2 catalog/schema files
            // in: they have no mocks, databases, env mutation, or global
            // singleton state, so sharing this project's module graph is
            // exactly as safe as their old dedicated one, without a second
            // isolation startup tax.
            include: ["**/*.unit.test.ts"],
            exclude: ["**/node_modules/**", ...mcpContractTests],
            // Unit files are order-independent and clean up their mutable state.
            // Sharing the module graph removes the dominant per-file startup cost.
            pool: "threads",
            isolate: false,
            // Keep unit files together: non-isolated
            // workers only reuse their module graph within the same project.
            // Interleaving projects recycles workers and repeats web imports.
            // The override supports uncached tuning measurements.
            maxWorkers: nodeMaxWorkers,
            sequence: { groupOrder: 1 },
          },
        },
        {
          test: {
            name: "mcp-contract",
            dir: webSrcDir,
            env: webTestEnv,
            include: mcpContractTests.map((pattern) =>
              pattern.replace(/^src\//, ""),
            ),
            pool: "threads",
            // Start the single catalog worker first. Starting it while the
            // larger unit pool is still shutting down raises peak memory.
            isolate: false,
            // The first test or hook in a worker pays the complete server
            // import and catalog build, which outlast the fast tiers' budget on
            // a loaded host.
            testTimeout: 30_000,
            hookTimeout: 30_000,
            maxWorkers: 1,
            sequence: { groupOrder: 0 },
          },
        },
        {
          oxc: { jsx: { runtime: "automatic" } },
          test: {
            name: "ui",
            env: webTestEnv,
            environment: "jsdom",
            // Let Node load wasm-bindgen modules directly. jsdom cannot fetch Vite's /@fs URLs.
            server: { deps: { external: [/\/packages\/wasm\//] } },
            include: ["**/*.unit.test.tsx"],
            setupFiles: ["./tooling/test/ui-test-setup.ts"],
            // Global teardown restores DOM, storage, timers, mocks, globals,
            // and env between tests, so workers can share one jsdom graph.
            pool: "threads",
            isolate: false,
            maxWorkers: nodeMaxWorkers,
            unstubGlobals: true,
            unstubEnvs: true,
            // Run UI after Node projects so each phase can reuse its own
            // warmed module graph instead of mixing worker environments.
            sequence: { groupOrder: 3 },
          },
        },
        ...(browser
          ? ["preview", "capability"].map(
              (name) =>
                ({
                  // Real Chromium via the Playwright provider — not jsdom. Renders
                  // components at real device widths and reads real layout (bounding
                  // boxes, `getComputedStyle`, whether a rerender changed an
                  // element's height) that jsdom cannot: jsdom has no layout engine,
                  // so every box is 0x0 and CSS media queries never match a width.
                  // Tailwind (unlike `unit`/`ui`, which never render real layout)
                  // has to actually generate the utility classes the components use
                  // — a real browser's layout engine reads them for real, so a
                  // width invariant is only meaningful if `min-h-11`, `md:min-w-0`,
                  // etc. actually apply. `preview-test-setup.ts` imports the app's
                  // real `styles.css` entry point to feed it.
                  plugins: browser.plugins(),
                  resolve: {
                    alias: {
                      "@tanstack/start-storage-context": join(
                        import.meta.dirname,
                        "tooling/test/preview-start-storage.fixtures.ts",
                      ),
                    },
                  },
                  // Vite's default dependency scanner (no `index.html` here) falls
                  // back to crawling the whole `src` tree for an entry, which reaches
                  // `#tanstack-start-entry`/`#tanstack-router-entry` — virtual
                  // specifiers only `@tanstack/react-start`'s own Vite plugin
                  // resolves (that plugin isn't loaded here; the real app's
                  // `vite.config.ts` is a separate config this one never imports).
                  // Unlike the `ui`/`unit` projects, browser mode can't fall back to
                  // skipping a failed scan (it needs a real prebundle to serve to
                  // the browser), so a scan failure is fatal here. Pointing the
                  // scanner's entries at only the preview test files keeps the crawl
                  // out of server-only modules it was never going to test, while
                  // still discovering (and properly CJS-interop-converting) every
                  // dependency those files actually reach.
                  optimizeDeps: {
                    // Lazy feature imports must be prebundled before a test starts;
                    // discovering them mid-test reloads the tab and loses assertions.
                    include: [
                      "@hookform/resolvers/zod",
                      "@tanstack/react-virtual",
                      "echarts/charts",
                      "echarts/components",
                      "echarts/core",
                      "echarts/features",
                      "echarts/renderers",
                      "liveline",
                      "react-activity-calendar",
                    ],
                    entries: [
                      join(import.meta.dirname, "src/**/*.preview.test.tsx"),
                    ],
                    exclude: [
                      // Member Pi loads this runtime builtin only in workerd.
                      "cloudflare:workers",
                      "@tanstack/react-start",
                      "@tanstack/react-start-server",
                      "@tanstack/start-server-core",
                    ],
                  },
                  test: {
                    name,
                    dir: webSrcDir,
                    env: webTestEnv,
                    include:
                      name === "capability"
                        ? requiredCapabilityTests.map((file) =>
                            file.replace(/^src\//, ""),
                          )
                        : ["**/*.preview.test.tsx"],
                    // A direct file argument enables preview implicitly. Required
                    // files already run in capability; explicit preview still runs all.
                    exclude:
                      name === "preview" && !cliProjects?.has("preview")
                        ? requiredCapabilityTests.map((file) =>
                            file.replace(/^src\//, ""),
                          )
                        : [],
                    setupFiles: ["./tooling/test/preview-test-setup.ts"],
                    browser: {
                      enabled: true,
                      headless: true,
                      provider: browser.provider(),
                      instances: [{ browser: "chromium" }],
                      // Beside the attachments a failed CI shard uploads.
                      screenshotDirectory: ".vitest/screenshots",
                    },
                    // Chromium launch + page navigation per file is slower than a
                    // shared jsdom graph; give it real room instead of flaking on
                    // the fast tiers' 5s/10s budget.
                    testTimeout: 20_000,
                    retry: serviceRetry,
                    isolate: false,
                    // Cap both Chromium browser projects to one worker so preview
                    // runs do not launch `availableParallelism() - 1` headless
                    // browsers at once or oversubscribe 4-vCPU CI alongside workers.
                    maxWorkers: 1,
                    sequence: { groupOrder: name === "capability" ? 4 : 6 },
                  },
                }) satisfies TestProjectConfiguration,
            )
          : []),
        {
          test: {
            ...integrationProject,
            name: "integration",
            env: webTestEnv,
            include: integrationTests,
            // Sequencing
            // stays a distinct serial group so its shared-worker singletons
            // above never interleave with the unit/UI/mcp-contract group.
            sequence: { groupOrder: 5 },
          },
        },
        {
          // Repository tooling tests (scripts, lint rules, generators, dev
          // services, Apple host tooling). They import plain Node modules
          // without aliases or WASM, so they do not extend the web config.
          // Many spawn processes or change directories: keep forks isolated.
          extends: false,
          test: {
            name: "scripts",
            root: join(import.meta.dirname, "../.."),
            include: [
              "tools/**/*.test.ts",
              "apps/web/generator/**/*.test.ts",
              "apps/web/tooling/**/*.test.ts",
              "apps/apple/tooling/**/*.test.ts",
            ],
            exclude: [
              "**/node_modules/**",
              "**/*.unit.test.ts",
              "**/*.integration.test.ts",
              "**/*.live-eval.test.ts",
            ],
            pool: "forks",
            isolate: false,
            unstubEnvs: true,
            testTimeout: 30_000,
            // Projects in a shared sequence group use the same worker cap.
            maxWorkers: nodeMaxWorkers,
            sequence: { groupOrder: 2 },
          },
        },
        {
          // Workspace package suites; they need no web aliases or plugins.
          extends: false,
          test: {
            name: "packages",
            root: join(import.meta.dirname, "../.."),
            dir: join(import.meta.dirname, "../../packages"),
            include: ["*/src/**/*.test.ts"],
            pool: "threads",
            isolate: false,
            maxWorkers: nodeMaxWorkers,
            sequence: { groupOrder: 2 },
          },
        },
        {
          // workerd has its own module runner and bindings. Skip the web test environment.
          extends: false,
          plugins: [definesProject("workers") && workersPlugin()],
          resolve: { tsconfigPaths: true },
          test: {
            name: "workers",
            dir: webSrcDir,
            // The Cloudflare pool inlines cached modules before sending them to workerd.
            fsModuleCache: true,
            include: [
              "server/**/*.workers.test.ts",
              "domains/*/server/**/*.workers.test.ts",
            ],
            testTimeout: 30_000,
            hookTimeout: 30_000,
            fileParallelism: false,
            // One reused workerd runner measured 9s against 21s with a fresh
            // runner per file and avoids oversubscribing 4-vCPU CI alongside capability.
            isolate: false,
            retry: serviceRetry,
            sequence: { groupOrder: 4 },
          },
        },
        {
          // This subscription suite runs Pi against in-memory tools and pages.
          test: {
            name: "browser-replay",
            env: webTestEnv,
            include: ["tooling/ai/browser-investigation.live-eval.test.ts"],
            pool: "forks",
          },
        },
        {
          // Opt-in, billed model evals (`*.live-eval.test.ts`) on the integration
          // database harness. Never part of test:postgres; select explicitly.
          test: {
            globalSetup: ["./tooling/test/integration-global-setup.ts"],
            setupFiles: ["./tooling/test/integration-teardown.ts"],
            name: "live-eval",
            env: webTestEnv,
            include: [
              "src/**/*.live-eval.test.ts",
              "tooling/**/*.live-eval.test.ts",
            ],
            pool: "forks",
            testTimeout: 24 * 60 * 60_000,
            hookTimeout: 30000,
          },
        },
      ] satisfies TestProjectConfiguration[]
    ).filter(({ test: { name } }) => {
      if (name === "integration")
        return definesProject(name, process.env.CUBBY_TEST_INTEGRATION === "1");
      if (name === "preview") return definesPreview;
      // Model calls require an explicit project selection.
      if (name === "live-eval" || name === "browser-replay")
        return definesProject(name, false);
      return definesProject(name);
    }),
  },
});
