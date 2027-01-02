import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { wasmOutputs } from "../wasm.ts";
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
// What the Worker build reads under file tracking. Tailwind excludes tests and
// non-UI tooling (see apps/web/src/styles.css), and the bundle embeds
// docs/guide, skill references and WASM. Workflows, Chrome, Apple tooling and
// lint config stay out.
const webBase = [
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
const workerSource = [
  ...webBase,
  "!apps/web/tests/**",
  "!apps/web/tooling/{ai,e2e,factories,native,research,scenarios,test}/**",
  "!apps/web/src/**/*.{integration,live-eval,unit,workers}.test.{ts,tsx}",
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
// Keep oxfmt bounded to 2 threads so concurrent local worktrees and CI runners
// do not oversubscribe CPU cores.
const checkThreads = 2;
const checkCache = {
  input: [
    ...source,
    ".ignore",
    ".rgignore",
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
/** Local lint depends on what main holds, which no cache key here sees. */
const lintCache = <T>(cache: T) => (process.env.CI ? cache : false);

// Vite hashes the command as well as source inputs. Include the Git baseline
// in the command so two runs against different bases cannot share an answer.
const cloneBase = spawnSync("git", ["merge-base", "HEAD", "origin/main"], {
  cwd: resolve(import.meta.dirname, "../.."),
  encoding: "utf8",
}).stdout?.trim();
const hasCloneBase = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(cloneBase ?? "");
const missingCloneBase = process.env.CI
  ? 'echo "Missing merge base with origin/main for clone comparison" >&2 && exit 1'
  : 'echo "Skipping clone comparison: no merge base with origin/main"';
const checkWebClones = hasCloneBase
  ? `fallow --code-config allow audit --only-analyses duplication --no-css --changed-since ${cloneBase} --fail-on-findings --quiet`
  : missingCloneBase;
const checkWebHealth = hasCloneBase
  ? `fallow --code-config allow audit --only-analyses health --no-css --changed-since ${cloneBase} --worsened error --quiet`
  : missingCloneBase;
const checkNativeClones = hasCloneBase
  ? `jscpd --config .jscpd.json --baseline-from-ref ${cloneBase} --new-only --fail-on-new-clones`
  : missingCloneBase;
const checkNativeCache = {
  input: [
    "apps/apple/**",
    "crates/**",
    ".jscpd.json",
    ".gitignore",
    "package.json",
    "pnpm-lock.yaml",
    "tools/vite/tasks.ts",
    "!**/{DerivedData,build,target,.build}/**",
    ...noise,
  ],
  env: runtime,
  output: [],
};
const packageTypecheckCache = (inputs: string[]) => ({
  input: [
    ...inputs,
    "tools/tsconfig.package.json",
    "tools/{tsc,lib/machine-queue,lib/run}.ts",
    "{package,tsconfig}.json",
    "pnpm-{lock,workspace}.yaml",
    ".{gitignore,nvmrc}",
    ...noise,
  ],
  env: runtime,
  output: [],
});
const typecheckSchemasCache = packageTypecheckCache([
  "packages/schemas/**",
  "packages/design-tokens/**",
]);
const typecheckChromeCache = packageTypecheckCache([
  "apps/chrome/{src,scripts,tests}/**",
  "apps/chrome/*.{json,ts}",
  "packages/**",
]);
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
// Under file tracing, Postgres and Playwright shards read Worker sources,
// root configs (PostCSS probes the root), and their own test inputs. Workflows
// provision Node and Chromium, the lockfile pins Postgres, and crates build WASM.
const testSource = [
  "*.{ts,json,jsonc,yaml,toml}",
  ".github/**",
  "fixtures/demo-household/**",
  ...webBase,
];
const integrationSource = [
  ...testSource,
  "!apps/web/tests/e2e/**/*.spec.ts",
  "!apps/web/tests/e2e/support/**",
  "!apps/web/src/**/*.tsx",
  "!apps/web/src/domains/*/ui/**",
  "!apps/web/src/**/*.{live-eval,preview,unit,workers}.test.{ts,tsx}",
  "!apps/web/tooling/{ai,e2e,native,research,scenarios}/**",
];
const e2eSource = [
  ...testSource,
  "!apps/web/src/**/*.{integration,live-eval,preview,unit,workers}.test.{ts,tsx}",
  "!apps/web/tooling/{ai,native,research,scenarios}/**",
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
      "tools/lib/{machine-cache,tree-digest}.ts",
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
      command: "CUBBY_TASK=1 node tools/ensure.ts capture-web --build",
      dependsOn: ["wasm-keys"],
      cache: wasm("capture-web", wasmOutputs("capture-web")),
    },
    // The Chrome release ships this module, so check what the cache restored.
    "capture-web": {
      command: "node tools/ensure.ts capture-web --validate",
      dependsOn: ["capture-web-build"],
      cache: false,
    },
    "web-wasm": {
      command: "CUBBY_TASK=1 node tools/ensure.ts wasm --build",
      dependsOn: ["wasm-keys"],
      cache: wasm("wasm", wasmOutputs("wasm")),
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
    "typecheck-web-browser": {
      command:
        "CUBBY_TASK=1 node tools/tsc.ts --noEmit -p apps/web/tsconfig.browser.json",
      dependsOn: web,
      cache: checkCache,
    },
    "typecheck-web-server": {
      command:
        "CUBBY_TASK=1 node tools/tsc.ts --noEmit -p apps/web/tsconfig.server.json",
      dependsOn: web,
      cache: checkCache,
    },
    "typecheck-web-tooling": {
      command:
        "CUBBY_TASK=1 node tools/tsc.ts --noEmit -p apps/web/tsconfig.tooling.json",
      dependsOn: web,
      cache: checkCache,
    },
    "typecheck-web": {
      command: "true",
      dependsOn: [
        "typecheck-web-browser",
        "typecheck-web-server",
        "typecheck-web-tooling",
      ],
      cache: false,
    },
    "lint-web": {
      command: "CUBBY_TASK=1 node tools/lint.ts web",
      dependsOn: web,
      cache: lintCache({
        ...checkCache,
        untrackedEnv: ["RAYON_NUM_THREADS"],
      }),
    },
    "lint-other": {
      command: "CUBBY_TASK=1 node tools/lint.ts other",
      dependsOn: web,
      cache: lintCache({
        ...lintOtherCache,
        untrackedEnv: ["RAYON_NUM_THREADS"],
      }),
    },
    "fallow-web": {
      command: [
        "fallow --code-config allow dead-code",
        // Production discovers a different graph than the surrounding checks.
        "FALLOW_CACHE_DIR=.fallow/production fallow --code-config allow dead-code --production --only-rules unused-file,unused-dependency",
        "fallow --code-config allow architecture",
        "fallow --code-config allow health --complexity --only-rules high-cyclomatic-complexity,invalid-threshold-override",
        checkWebHealth,
        checkWebClones,
      ].join(" && "),
      dependsOn: web,
      cache: checkCache,
    },
    "jscpd-native": {
      command: checkNativeClones,
      cache: checkNativeCache,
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
        "fallow-web",
      ],
      cache: false,
    },
    "check-all": {
      command: "true",
      dependsOn: [
        "design-tokens-check",
        "check-web",
        "jscpd-native",
        "format-check",
      ],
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
    // Repository invariant tests in `scripts` can read any source, doc, or agent file.
    "vitest-node": test("test:node", undefined, false, [
      ...source,
      "Cargo.lock",
      "AGENTS.md",
      "apps/*/AGENTS.md",
      "docs/**",
      ".agents/**",
    ]),
    "vitest-ui": test("test:ui"),
    "vitest-browser": test("test:browser"),
    "vitest-integration": test(
      'test:postgres --shard="${CUBBY_VITEST_SHARD:-1/1}"',
      "CUBBY_VITEST_SHARD",
      false,
      integrationSource,
    ),
    e2e: test(
      'test:e2e:ci:desktop --workers=2 --shard="${CUBBY_E2E_SHARD:-1/1}"',
      "CUBBY_E2E_SHARD",
      true,
      e2eSource,
    ),
    "e2e-purchase-import": test(
      "test:e2e:ci:purchase-import",
      undefined,
      true,
      e2eSource,
    ),
  },
  cache: process.env.CUBBY_FRESH ? false : undefined,
};
