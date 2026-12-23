import { availableParallelism, totalmem } from "node:os";
import type { UserConfig } from "vite-plus";

// Vite hashes ignored files too, including generated modules and WASM, so
// exclude what builds, tests and local tools write next to sources.
const noise = [
  "!**/{node_modules,.cloudflare,.wrangler,.tanstack,.vinxi,dist,dist-ssr,coverage,test-results,playwright-report,blob-report,.e2e,.bundle-cache,.vitest,artifacts,.impeccable,.lint-fixture-*}/**",
  "!**/playwright/{.auth,.cache}/**",
  "!**/*.{log,tsbuildinfo}",
  "!**/{tsconfig.vitest-temp.json,.vitest-results.json,.DS_Store}",
];
// Only cache products shared across jobs and expensive web checks. Tests and
// checks read everything the Worker build reads.
const source = [
  "apps/web/**",
  "packages/**",
  "tools/**",
  "apps/chrome/{src,scripts}/**",
  "apps/chrome/*.json",
  "apps/apple/tooling/**",
  "docs/guide/**",
  ".agents/skills/**",
  "*.{ts,json,jsonc,yaml,toml}",
  ".{gitignore,nvmrc}",
  ".github/**",
  "**/.env*",
  ...noise,
];
// What the Worker build reads under file tracking. Tailwind scans all of
// apps/web, tests included, and the bundle embeds docs/guide, skill references
// and WASM. Workflows, Chrome, Apple tooling and lint config stay out.
const workerSource = [
  "apps/web/**",
  "packages/**",
  "tools/**",
  "!tools/oxlint/**",
  "apps/*/package.json",
  "docs/guide/**",
  ".agents/skills/**",
  "{package,tsconfig}.json",
  "pnpm-{lock,workspace}.yaml",
  ".{gitignore,nvmrc}",
  "**/.env*",
  ...noise,
];
const runtime = [
  "CI",
  "ImageVersion",
  "TZ",
  "LANG",
  "LC_ALL",
  "NODE_ENV",
  "NODE_OPTIONS",
  "CUBBY_DEV_PREVIEW_BUILD",
  "CUBBY_DEV_TELEMETRY",
  "CUBBY_BUNDLE_REPORT",
  "CUBBY_DEV_ID",
  "R2_PUBLIC_URL",
  "R2_BUCKET_NAME",
];
const worker = [
  "apps/web/.cloudflare/output",
  "apps/web/.cloudflare/sourcemaps",
];
const web = ["contracts", "modules"];
// Keep CI and smaller hosts bounded to 2 threads while letting 16+ GiB local
// workstations use up to 4 threads for oxfmt without memory pressure.
const checkThreads =
  process.env.CI || totalmem() / 1024 ** 3 < 16
    ? 2
    : Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)));
// Oxlint pairs its native/tsgolint thread pool with a single-threaded Node
// JS-plugin runner. Leaving one performance core free for the JS runner avoids
// preemption on 8-core local workstations; keep CI bounded to 2 threads.
const lintThreads =
  process.env.CI || totalmem() / 1024 ** 3 < 16
    ? 2
    : Math.min(3, Math.max(2, Math.floor(availableParallelism() / 2)));
const checkCache = {
  input: [
    ...source,
    "apps/chrome/{native-host,tests}/**",
    "apps/chrome/playwright.config.ts",
  ],
  env: runtime,
  output: [],
};
const lintOtherCache = {
  input: [...checkCache.input, "!apps/web/**"],
  env: runtime,
  output: [],
};
const typecheckSchemasCache = {
  input: [
    "packages/schemas/**",
    "packages/design-tokens/**",
    "tools/tsconfig.package.json",
    "tools/tsc.ts",
    "{package,tsconfig}.json",
    "pnpm-{lock,workspace}.yaml",
    ".{gitignore,nvmrc}",
    ...noise,
  ],
  env: runtime,
  output: [],
};
const typecheckChromeCache = {
  input: [
    "apps/chrome/{src,scripts,tests}/**",
    "apps/chrome/*.{json,ts}",
    "packages/**",
    "tools/tsconfig.package.json",
    "tools/tsc.ts",
    "{package,tsconfig}.json",
    "pnpm-{lock,workspace}.yaml",
    ".{gitignore,nvmrc}",
    ...noise,
  ],
  env: runtime,
  output: [],
};
const typecheckRootCache = {
  input: [
    "tools/**",
    "apps/apple/tooling/**",
    "apps/web/generator/**",
    "apps/web/tooling/**",
    "apps/web/package.json",
    "packages/**",
    "*.{ts,json,jsonc,yaml,toml}",
    ".{gitignore,nvmrc}",
    ...noise,
  ],
  env: runtime,
  output: [],
};
// Under file tracing, Postgres and Playwright shards read only Worker sources
// and root configs (PostCSS probes the root). Workflows provision Node and
// Chromium, the lockfile pins Postgres, and crates build their WASM.
const testSource = [
  "*.{ts,json,jsonc,yaml,toml}",
  ".github/**",
  ...workerSource,
];

function test(
  command: string,
  shard?: string,
  browser = false,
  files = testSource,
) {
  return {
    command: "CUBBY_TASK=1 pnpm run " + command,
    cwd: "apps/web",
    dependsOn: browser ? ["build-cf"] : web,
    cache: {
      input: [...files, "crates/**", "!crates/**/target/**"],
      env: [
        ...runtime,
        "CUBBY_TEST_INTEGRATION",
        "CUBBY_E2E_VIDEO",
        "E2E_TEST_USER_EMAIL",
        "E2E_TEST_USER_PASSWORD",
        ...(shard ? [shard] : []),
      ],
      output: [],
      untrackedEnv: [
        "DATABASE_URL",
        "E2E_DATABASE_URL",
        "DB_CHECK_ADMIN_URL",
        "BETTER_AUTH_SECRET",
        "GITHUB_ACTIONS",
        "VITEST_MAX_WORKERS",
      ],
    },
  };
}

function wasm(key: string, outputs: string[]) {
  return {
    input: [
      `.cubby-tasks/${key}.key`,
      "tools/{ensure,wasm,rust-fingerprint}.ts",
      "tools/lib/tree-digest.ts",
      "packages/wasm/*.{js,json}",
    ],
    output: outputs.map((name) => `packages/wasm/${name}/**`),
    untrackedEnv: ["CARGO_*", "RUST*", "WASM_*", "CC", "CFLAGS", "AR", "XDG_*"],
  };
}

export const run: NonNullable<UserConfig["run"]> = {
  // Workflows set VP_REMOTE_CACHE_URL and VP_REMOTE_CACHE; local runs stay
  // offline.
  tasks: {
    snapshot: {
      command:
        "CUBBY_TASK=1 vpx --tsconfig apps/web/tsconfig.json apps/web/generator/main.ts",
      // Key on what the generator reads: modules it imports, declaration
      // and route files, and the directories it lists, so new or deleted
      // files there miss. Dependencies come from the lockfile. Generated
      // files it reads are ones it writes itself; publication repairs them.
      // It reads no Cubby runtime env, so preview and shell runs share hits.
      cache: {
        input: [
          { auto: true },
          "package.json",
          "pnpm-lock.yaml",
          ".nvmrc",
          ...noise,
          "!**/*.gen.{ts,tsx,json}",
          "!apps/web/src/routes/_authenticated/*generated*/**",
          "!.cubby-tasks/contracts.json",
        ],
        env: ["CI", "ImageVersion", "TZ", "LANG", "LC_ALL", "NODE_OPTIONS"],
        output: [".cubby-tasks/contracts.json"],
      },
    },
    // Never restore over live files. Publication repairs missing or edited files.
    contracts: {
      command: "node apps/web/generator/publish.ts",
      dependsOn: ["snapshot"],
      cache: false,
    },
    // Cargo can resolve dependencies outside this checkout. Compute the key
    // before lookup, including local patches and compiler settings.
    "wasm-keys": {
      command: "node tools/ensure.ts wasm --keys",
      cache: false,
    },
    "capture-web-build": {
      command: "node tools/ensure.ts capture-web --build",
      dependsOn: ["wasm-keys"],
      cache: wasm("capture-web", ["capture-web"]),
    },
    // The Chrome release ships this module, so check what the cache restored.
    "capture-web": {
      command: "node tools/ensure.ts capture-web --validate",
      dependsOn: ["capture-web-build"],
      cache: false,
    },
    "web-wasm": {
      command: "node tools/ensure.ts wasm --build",
      dependsOn: ["wasm-keys"],
      cache: wasm("wasm", [
        "capture",
        "recipebridge",
        "media",
        "html",
        "cookbook",
      ]),
    },
    modules: {
      command: "node tools/ensure.ts wasm --validate",
      dependsOn: ["capture-web", "web-wasm"],
      cache: false,
    },
    "prepare-web": { command: "true", dependsOn: web, cache: false },
    "typecheck-schemas": {
      command:
        "CUBBY_TASK=1 node tools/tsc.ts --noEmit -p packages/schemas/tsconfig.json",
      dependsOn: ["contracts"],
      cache: typecheckSchemasCache,
    },
    "typecheck-chrome": {
      command:
        "CUBBY_TASK=1 node tools/tsc.ts --noEmit -p apps/chrome/tsconfig.json",
      dependsOn: ["contracts", "capture-web"],
      cache: typecheckChromeCache,
    },
    "typecheck-root": {
      command: "CUBBY_TASK=1 node tools/tsc.ts --noEmit -p tsconfig.json",
      dependsOn: web,
      cache: typecheckRootCache,
    },
    "typecheck-web": {
      command:
        "CUBBY_TASK=1 node tools/tsc.ts --noEmit -p apps/web/tsconfig.json",
      dependsOn: web,
      cache: checkCache,
    },
    "lint-web": {
      command: `CUBBY_TASK=1 ./node_modules/.bin/vp lint --threads=${lintThreads} apps/web`,
      dependsOn: web,
      cache: checkCache,
    },
    "lint-other": {
      command: `CUBBY_TASK=1 ./node_modules/.bin/vp lint --threads=${lintThreads} --ignore-pattern="apps/web/**" .`,
      dependsOn: web,
      cache: lintOtherCache,
    },
    "knip-web": {
      command:
        "CUBBY_TASK=1 ./node_modules/.bin/knip --no-gitignore --treat-config-hints-as-errors --cache --cache-location node_modules/.cache/knip/default && CUBBY_TASK=1 ./node_modules/.bin/knip --production --no-gitignore --include files,dependencies --treat-config-hints-as-errors --cache --cache-location node_modules/.cache/knip/production",
      dependsOn: web,
      cache: checkCache,
    },
    "format-check": {
      command: `./node_modules/.bin/vp fmt --check --threads=${checkThreads} .`,
      dependsOn: web,
      cache: false,
    },
    "design-tokens-check": {
      command: "node tools/design-tokens.ts --check",
      cache: {
        input: [
          "tools/design-tokens.ts",
          "packages/design-tokens/**",
          "apps/apple/CubbyFeatures/Sources/CubbyDesignSystem/Tokens/CubbyMetrics.swift",
          "apps/apple/App/Assets.xcassets/**/*.colorset/Contents.json",
        ],
        env: runtime,
        output: [],
      },
    },
    "check-web": {
      command: "true",
      dependsOn: [
        "typecheck-web",
        "typecheck-schemas",
        "typecheck-chrome",
        "typecheck-root",
        "lint-web",
        "lint-other",
        "knip-web",
      ],
      cache: false,
    },
    "check-all": {
      command: "true",
      dependsOn: ["design-tokens-check", "check-web", "format-check"],
      cache: false,
    },
    // Vite restores archived files but leaves obsolete chunks in place.
    "clean-worker": { command: "rm -rf " + worker.join(" "), cache: false },
    "build-cf": {
      command: "CUBBY_TASK=1 node tooling/workerd/build-cf.ts",
      cwd: "apps/web",
      dependsOn: [...web, "clean-worker"],
      cache: {
        input: workerSource,
        // A preview build re-derives its checkout identity and embeds its
        // database URL. CI sets neither.
        env: [...runtime, "CUBBY_DEV_INSTANCE", "CUBBY_DEV_DB_NAME"],
        output: worker.map((path) => path + "/**"),
      },
    },
    // Repository invariant tests can read any source or doc.
    "vitest-browser": test(
      "test --project workers --project capability",
      undefined,
      false,
      [...source, "docs/**", ".agents/**"],
    ),
    "vitest-integration": test(
      'test:postgres --shard="${CUBBY_VITEST_SHARD:-1/1}"',
      "CUBBY_VITEST_SHARD",
    ),
    e2e: test(
      'test:e2e:ci:desktop --workers=2 --shard="${CUBBY_E2E_SHARD:-1/1}"',
      "CUBBY_E2E_SHARD",
      true,
    ),
    "e2e-purchase-import": test("test:e2e:ci:purchase-import", undefined, true),
  },
  cache: process.env.CUBBY_FRESH ? false : undefined,
};
