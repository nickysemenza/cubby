// Only cache products shared across jobs and expensive web checks.
// Vite hashes ignored files too, including generated modules and WASM.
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
  ".npmrc",
  ".github/**",
  "**/.env*",
  "!**/{node_modules,.cloudflare,.wrangler,.tanstack,.vinxi,dist,dist-ssr,coverage,test-results,playwright-report,blob-report,.e2e,.bundle-cache,.vitest}/**",
  "!**/playwright/{.auth,.cache}/**",
  "!**/*.{log,tsbuildinfo}",
  "!**/{tsconfig.vitest-temp.json,.vitest-results.json}",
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

function test(command: string, shard?: string, browser = false) {
  return {
    command: "CUBBY_TASK=1 pnpm run " + command,
    cwd: "apps/web",
    dependsOn: browser ? ["build-cf"] : web,
    cache: {
      input: [
        ...source,
        "crates/**",
        "!crates/**/target/**",
        "docs/**",
        ".agents/**",
      ],
      env: [
        ...runtime,
        "CUBBY_TEST_SHUFFLE_SEED",
        "CUBBY_TEST_INTEGRATION",
        "CUBBY_E2E_VIDEO",
        "E2E_TEST_USER_EMAIL",
        "E2E_TEST_USER_PASSWORD",
        ...(shard ? [shard] : []),
      ],
      output: [],
      untrackedEnv: [
        "CUBBY_TEST_DATABASE_URL",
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

export const tasks = {
  snapshot: {
    command:
      "CUBBY_TASK=1 vpx --tsconfig apps/web/tsconfig.json apps/web/generator/main.ts",
    cache: {
      input: [
        "apps/web/{generator,src,tooling}/**",
        "apps/web/*.{ts,json}",
        "packages/schemas/**",
        "packages/design-tokens/tokens.json",
        "package.json",
        "pnpm-lock.yaml",
        "!**/node_modules/**",
        "!**/*.gen.{ts,json}",
        "!apps/web/src/routes/_authenticated/*generated*/**",
        "!**/*.test.{ts,tsx}",
      ],
      env: runtime,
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
  "wasm-keys": { command: "node tools/ensure.ts wasm --keys", cache: false },
  "capture-web": {
    command: "node tools/ensure.ts capture-web --build",
    dependsOn: ["wasm-keys"],
    cache: wasm("capture-web", ["capture-web"]),
  },
  "web-wasm": {
    command: "node tools/ensure.ts wasm --build",
    dependsOn: ["capture-web"],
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
    dependsOn: ["web-wasm"],
    cache: false,
  },
  "prepare-web": { command: "node -e 0", dependsOn: web, cache: false },
  "check-web": {
    command: [
      "CUBBY_TASK=1 pnpm typecheck:all",
      "CUBBY_TASK=1 pnpm lint:all",
      "CUBBY_TASK=1 pnpm knip:all",
    ],
    dependsOn: web,
    cache: { input: source, env: runtime, output: [] },
  },
  // Vite restores archived files but leaves obsolete chunks in place.
  "clean-worker": { command: "rm -rf " + worker.join(" "), cache: false },
  "build-cf": {
    command: "CUBBY_TASK=1 pnpm run build:cf",
    cwd: "apps/web",
    dependsOn: [...web, "clean-worker"],
    cache: {
      input: source,
      env: runtime,
      output: worker.map((path) => path + "/**"),
    },
  },
  "vitest-browser": test("test --project workers --project capability"),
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
};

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
