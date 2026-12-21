import { availableParallelism, totalmem } from "node:os";
import { defineConfig } from "vite-plus";
import type { DummyRuleMap } from "vite-plus/lint";

const WEB_SERVER_TS = [
  "apps/web/src/server/**/*.ts",
  "apps/web/src/domains/*/server/**/*.ts",
];
const WEB_SOURCE = ["apps/web/src/**/*.ts", "apps/web/src/**/*.tsx"];
const SERVER_AND_PACKAGE_TS = [...WEB_SERVER_TS, "packages/*/src/**/*.ts"];
const TEST_FILES = [
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/*.spec.ts",
  "**/*.spec.tsx",
];

type ImportOptions = Extract<
  Extract<DummyRuleMap["no-restricted-imports"], unknown[]>[1],
  { patterns?: unknown }
>;
type ImportBans = Pick<ImportOptions, "paths" | "patterns">;
type PropertyBan = Extract<
  DummyRuleMap["no-restricted-properties"],
  unknown[]
>[1];

const ICON_IMPORTS: ImportBans = {
  patterns: [
    {
      regex: "^@(?:phosphor-icons|iconify(?:-json)?)/",
      message:
        "Import `~/ui/icons/<name>.gen` (add the name to packages/schemas/src/values/icons.ts and run `pnpm generate`), or the `Icon` types from `~/ui/icon`.",
    },
  ],
};
const OVERLAY_MESSAGE =
  "Use Overlay for ordinary dialogs/panels. DialogTrigger remains available. Specialized low-level surfaces require an exact-path exception in vite.config.ts.";
const DIALOG_IMPORTS: ImportBans = {
  paths: [
    {
      name: "@base-ui/react",
      importNames: ["Dialog"],
      message: OVERLAY_MESSAGE,
    },
  ],
  patterns: [
    {
      regex: "(?:^|/)(?:ui/)?primitives/(?:dialog|sheet)(?:\\.[cm]?[jt]sx?)?$",
      allowImportNames: ["DialogTrigger"],
      message: OVERLAY_MESSAGE,
    },
    { regex: "^@base-ui/react/dialog(?:/.*)?$", message: OVERLAY_MESSAGE },
  ],
};
const TEST_ONLY_IMPORTS: ImportBans = {
  patterns: [
    {
      regex: "^(?:vite-plus/test(?:/|$)|vitest(?:/|$))",
      message:
        "Import vite-plus/test only from test files (*.test.*, *.spec.*) or test helpers.",
    },
    {
      regex: "^@cubby/schemas/testing(?:/|$)",
      message:
        "Import @cubby/schemas/testing only from test files, fixtures, or tooling.",
    },
  ],
};
const PG_POOL_MESSAGE =
  "Use the shared PostgreSQL pool/lease helpers (`tooling/db/postgres-pool.ts`, `tooling/test/test-database-lease.ts`, or `server/db.ts`) instead of a raw pg Pool.";
const PG_POOL_IMPORTS: ImportBans = {
  paths: [
    {
      name: "pg",
      importNames: ["Pool"],
      allowTypeImports: true,
      message: PG_POOL_MESSAGE,
    },
  ],
};
const SEED_MESSAGE =
  "Use buildEntity / createEntity and Faker from apps/web/tooling/factories instead of drizzle-seed.";
const SEED_IMPORTS: ImportBans = {
  paths: [{ name: "drizzle-seed", message: SEED_MESSAGE }],
};
const WEB_IMPORTS: ImportBans = {
  patterns: [
    {
      regex: "^d3(?:/|-|$)",
      message:
        "Use Nivo charts or shared UI visualizations instead of importing d3 directly.",
    },
    { regex: "^drizzle-seed$", message: SEED_MESSAGE },
  ],
};
const PICKER_MESSAGE =
  'Use Picker (mode "search", "choose", or "segmented"; `multiple` for several) instead of Base UI value controls; it owns rows, pictures, and keyboard behavior.';
const PICKER_IMPORTS: ImportBans = {
  paths: [
    {
      name: "@base-ui/react",
      importNames: ["Combobox", "Select", "Autocomplete", "ToggleGroup"],
      message: PICKER_MESSAGE,
    },
    { name: "~/ui/primitives/toggle-group", message: PICKER_MESSAGE },
  ],
  patterns: [
    {
      regex: "^@base-ui/react/(?:combobox|select|autocomplete|toggle-group)$",
      message: PICKER_MESSAGE,
    },
  ],
};
const SOURCE_IMPORTS = [TEST_ONLY_IMPORTS, PG_POOL_IMPORTS];
const WEB_SOURCE_IMPORTS = [...SOURCE_IMPORTS, WEB_IMPORTS, PICKER_IMPORTS];
const SERVER_IMPORTS = [
  ...WEB_SOURCE_IMPORTS,
  {
    patterns: [
      {
        regex: "(^|/)db/helpers/query(\\.ts)?$",
        importNames: [
          "executeListQueryWithCount",
          "executeListQueryWithoutCount",
        ],
        message:
          "Use listScaffold instead of executeListQueryWithCount / executeListQueryWithoutCount.",
      },
    ],
  },
];

/**
 * Oxlint replaces, never merges, a rule's options across overrides, so every
 * `no-restricted-imports` entry is built here: the icon and dialog bans always
 * apply, and each scope lists the shared groups it keeps. `exempt` drops one
 * group for its owning modules. Group-negation patterns end the pattern scan,
 * so allowlists go last.
 */
function restrictImports(
  groups: ImportBans[],
  exempt?: ImportBans,
): ["error", ImportOptions] {
  const all = [ICON_IMPORTS, DIALOG_IMPORTS, ...groups].filter(
    (group) => group !== exempt,
  );
  return [
    "error",
    {
      paths: all.flatMap((group) => group.paths ?? []),
      patterns: all.flatMap((group) => group.patterns ?? []),
    },
  ];
}

const QUERY_INVALIDATION: PropertyBan = {
  property: "invalidateQueries",
  message:
    "Call `invalidateOperationTags` instead; direct `invalidateQueries` calls bypass operation-descriptor cache tags.",
};
const PG_POOL_PROPERTIES: PropertyBan[] = [
  { object: "pg", property: "Pool", message: PG_POOL_MESSAGE },
];
const COLUMN_LAYOUT_MESSAGE =
  "Use `moveColumn` or `applyColumnLayout` from `~/ui/data-ink/table/column-layout` so column groups and locked end columns stay intact.";
const WEB_UI_PROPERTIES: PropertyBan[] = [
  { property: "setColumnOrder", message: COLUMN_LAYOUT_MESSAGE },
  { property: "setColumnPinning", message: COLUMN_LAYOUT_MESSAGE },
  { object: "column", property: "pin", message: COLUMN_LAYOUT_MESSAGE },
  { object: "col", property: "pin", message: COLUMN_LAYOUT_MESSAGE },
  {
    object: "navigator",
    property: "clipboard",
    message:
      "Use `copyText`, `copyTextWithToast`, or `copyShortcodes` from `~/lib/clipboard` instead of `navigator.clipboard`.",
  },
];
const SERVER_INTERVAL_MESSAGE =
  "Use `leased` from `~/server/lib/effect-runtime` instead of `setInterval` in server code.";
const SERVER_PROPERTIES: PropertyBan[] = [
  {
    object: "globalThis",
    property: "setInterval",
    message: SERVER_INTERVAL_MESSAGE,
  },
];
const SERVER_GLOBALS = [
  { name: "setInterval", message: SERVER_INTERVAL_MESSAGE },
];

/** `no-restricted-properties` counterpart of `restrictImports`. */
function restrictProperties(
  ...groups: PropertyBan[][]
): ["error", ...PropertyBan[]] {
  return ["error", QUERY_INVALIDATION, ...groups.flat()];
}

const PURCHASE_AGENT_AMBIENT =
  "The purchase agent may not reach Worker environments, loopback bindings, or ambient globals: they are outside its narrowed environment (environment.ts).";
const PURCHASE_AGENT_IMPORTS: ImportBans = {
  patterns: [
    {
      regex: "(?:^|/)\\.\\.(?:/|$)",
      message:
        "The purchase agent may not import through `..`: it reaches Cubby only through its narrowed environment (environment.ts).",
    },
    {
      group: [
        "*",
        "!./**",
        "!cubby/agent-skills/**/*.md?raw",
        "!~/lib/evidence-text",
        "!~/lib/parse-json-as",
        "!~/lib/retry",
        "!~/server/ai/funding-refusal",
        "!~/server/ai/gateway-metadata",
        "!~/server/ai/gateway-request",
        "!~/server/ai/pi-providers",
        "!~/server/observability/log",
        "!~/server/observability/pi",
        "!@cubby/schemas",
        "!@cubby/schemas/**",
        "!@earendil-works/**",
        "!agents",
        "!agents/**",
        "!@modelcontextprotocol/client",
        "!@sentry/cloudflare",
        "!@cloudflare/workers-types",
        "!zod",
      ],
      message:
        "The purchase agent reaches Cubby only through its narrowed environment (environment.ts), whose Run services the host implements. Add the capability as a run-scoped service instead.",
    },
  ],
};

const ENTITY_DECLARATION_BOUNDARY_MESSAGE =
  "Entity declarations, and the helper modules they import, are the generator's input: they must not import generated artifacts, a canonical entity schema module (one built from generated field schemas), app code, or the WASM boundary. See docs/entities.md.";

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
  ".{gitignore,nvmrc,npmrc}",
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
  ".{gitignore,nvmrc,npmrc}",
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
    "packages/tsconfig.package.json",
    "tools/tsc.ts",
    "{package,tsconfig}.json",
    "pnpm-{lock,workspace}.yaml",
    ".{gitignore,nvmrc,npmrc}",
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
    "tools/tsc.ts",
    "{package,tsconfig}.json",
    "pnpm-{lock,workspace}.yaml",
    ".{gitignore,nvmrc,npmrc}",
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
    ".{gitignore,nvmrc,npmrc}",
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
        "CUBBY_TEST_SHUFFLE_SEED",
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
      "tools/lib/{tree-digest,artifact-stamp}.ts",
      "packages/wasm/*.{js,json}",
    ],
    output: outputs.map((name) => `packages/wasm/${name}/**`),
    untrackedEnv: ["CARGO_*", "RUST*", "WASM_*", "CC", "CFLAGS", "AR", "XDG_*"],
  };
}

export default defineConfig({
  // Workflows set VP_REMOTE_CACHE_URL and VP_REMOTE_CACHE; local runs stay
  // offline.
  run: {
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
      "capture-web": {
        command: "node tools/ensure.ts capture-web --build",
        dependsOn: ["wasm-keys"],
        cache: wasm("capture-web", ["capture-web"]),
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
          "CUBBY_TASK=1 ./node_modules/.bin/knip --no-gitignore --treat-config-hints-as-errors --cache --cache-location node_modules/.cache/knip/default && ./node_modules/.bin/knip --production --no-gitignore --include files,dependencies --treat-config-hints-as-errors --cache --cache-location node_modules/.cache/knip/production",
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
          // A preview build re-derives its checkout identity from the instance.
          env: [...runtime, "CUBBY_DEV_INSTANCE"],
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
      "e2e-purchase-import": test(
        "test:e2e:ci:purchase-import",
        undefined,
        true,
      ),
    },
    cache: process.env.CUBBY_FRESH ? false : undefined,
  },
  staged: {
    "*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}":
      "vp lint --fix --threads=2 --no-error-on-unmatched-pattern",
    "*": "vp fmt --threads=2 --no-error-on-unmatched-pattern",
    // Any package.json (basename match) or the workspace file.
    "{package.json,pnpm-workspace.yaml}": () =>
      "pnpm install --lockfile-only --frozen-lockfile --ignore-scripts",
  },
  fmt: {
    printWidth: 80,
    sortPackageJson: {
      sortScripts: false,
    },
    overrides: [
      {
        files: ["apps/web/src/**/*.{js,jsx,ts,tsx}"],
        excludeFiles: ["apps/web/src/**/*.gen.{js,jsx,ts,tsx}"],
        options: {
          sortImports: true,
          sortTailwindcss: {
            functions: ["cn", "clsx", "cva"],
            stylesheet: "apps/web/src/styles.css",
          },
        },
      },
    ],
    ignorePatterns: [
      "**/build/**",
      "**/coverage/**",
      "**/dist/**",
      "**/drizzle/**",
      "pnpm-lock.yaml",
      "**/node_modules/**",
      "apps/web/src/ui/primitives/**",
      "apps/web/wasm/**",
      "**/.cloudflare/**",
      "apps/apple/**/*.json",
      "apps/apple/**/*.ts",
      "apps/apple/**/*.tsx",
      "apps/apple/**/*.js",
      "apps/apple/**/*.jsx",
      "!apps/apple/tooling/**",
    ],
  },
  lint: {
    plugins: [
      "eslint",
      "typescript",
      "react",
      "jsx-a11y",
      "vitest",
      "unicorn",
      "oxc",
      "import",
      "promise",
    ],
    jsPlugins: [
      { name: "cubby", specifier: "./tools/oxlint/cubby/index.ts" },
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
    ],
    categories: {
      correctness: "error",
      suspicious: "error",
    },
    options: {
      denyWarnings: true,
      reportUnusedDisableDirectives: "error",
      typeAware: true,
    },
    ignorePatterns: [
      "**/build/**",
      "**/coverage/**",
      "**/dist/**",
      "**/drizzle/**",
      "**/node_modules/**",
      "apps/web/src/routeTree.gen.ts",
      "apps/web/wasm/**",
      "**/.cloudflare/**",
      "apps/apple/**",
      "!apps/apple/tooling/",
      "!apps/apple/tooling/**",
      "crates/cubby-ffi/**",
    ],
    rules: {
      complexity: ["error", { max: 50 }],
      "eslint/no-restricted-properties": restrictProperties(),
      "cubby/no-raw-enum-literal-in-sql": "error",
      "cubby/sql-parameter-shape": "error",
      "cubby/domain-layers": "error",
      "eslint/no-shadow": "off",
      "eslint/no-underscore-dangle": "off",
      "typescript/no-explicit-any": "error",
      "typescript/no-misused-promises": [
        "error",
        { checksVoidReturn: { attributes: false } },
      ],
      "typescript/consistent-return": "off",
      "typescript/no-base-to-string": "off",
      "typescript/no-generated-empty-object-type": "off",
      "typescript/no-unnecessary-type-arguments": "off",
      "typescript/no-unnecessary-type-conversion": "off",
      "typescript/no-unnecessary-type-parameters": "off",
      "typescript/no-unsafe-class-instance-assignment": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "typescript/unbound-method": "off",
      "react/no-array-index-key": "error",
      "react/rules-of-hooks": "error",
      "react/no-unstable-nested-components": ["error", { allowAsProps: true }],
      "react/react-in-jsx-scope": "off",
      "react/capitalized-calls": "off",
      "react/exhaustive-effect-dependencies": "off",
      "react/hooks": "off",
      "react/memo-dependencies": "off",
      "react/refs": "off",
      "react/set-state-in-effect": "off",
      "unicorn/consistent-function-scoping": "off",
      "unicorn/no-array-reverse": "off",
      "unicorn/no-array-sort": "off",
      "vitest/require-mock-type-parameters": "off",
      "promise/always-return": "off",
      // Best-practice rules cherry-picked from @cloudflare/oxlint-config and @nkzw/oxlint-config.
      "eslint/array-callback-return": "error",
      "eslint/eqeqeq": ["error", "always", { null: "ignore" }],
      "eslint/no-array-constructor": "error",
      "eslint/no-case-declarations": "error",
      "eslint/no-empty": "error",
      "eslint/no-fallthrough": "error",
      "eslint/no-new-wrappers": "error",
      "eslint/no-prototype-builtins": "error",
      "eslint/no-regex-spaces": "error",
      "eslint/no-self-compare": "error",
      "eslint/no-useless-assignment": "error",
      "eslint/no-useless-call": "error",
      "eslint/no-var": "error",
      "eslint/prefer-arrow-callback": ["error", { allowNamedFunctions: true }],
      "eslint/prefer-const": "error",
      "eslint/prefer-object-has-own": "error",
      "oxc/bad-bitwise-operator": "error",
      "oxc/no-accumulating-spread": "error",
      "typescript/ban-ts-comment": "error",
      "typescript/no-empty-object-type": [
        "error",
        { allowInterfaces: "with-single-extends" },
      ],
      "typescript/no-require-imports": "error",
      "typescript/no-unsafe-function-type": "error",
      "typescript/only-throw-error": "error",
      "typescript/prefer-promise-reject-errors": "error",
      "typescript/return-await": ["error", "error-handling-correctness-only"],
      "typescript/switch-exhaustiveness-check": [
        "error",
        {
          considerDefaultExhaustiveForUnions: true,
          allowDefaultCaseForExhaustiveSwitch: true,
          requireDefaultForNonUnion: false,
        },
      ],
      "react/button-has-type": "error",
      "react/checked-requires-onchange-or-readonly": "error",
      "react/display-name": "error",
      "react/jsx-no-constructed-context-values": "error",
      "react/jsx-no-target-blank": "error",
      "react/no-deriving-state-in-effects": "error",
      "react/no-unknown-property": "error",
      "react/require-render-return": "error",
      "unicorn/consistent-empty-array-spread": "error",
      "unicorn/no-abusive-eslint-disable": "error",
      "unicorn/no-hex-escape": "error",
      "unicorn/no-magic-array-flat-depth": "error",
      "unicorn/no-typeof-undefined": "error",
      "unicorn/no-unnecessary-slice-end": "error",
      "unicorn/no-useless-promise-resolve-reject": "error",
      "unicorn/prefer-array-flat-map": "error",
      "unicorn/prefer-array-index-of": "error",
      "unicorn/prefer-array-some": "error",
      "unicorn/prefer-dom-node-append": "error",
      "unicorn/prefer-native-coercion-functions": "error",
      "unicorn/prefer-node-protocol": "error",
      "unicorn/prefer-optional-catch-binding": "error",
      "unicorn/prefer-single-call": "error",
      "unicorn/prefer-string-slice": "error",
      "unicorn/prefer-structured-clone": "error",
      "unicorn/text-encoding-identifier-case": "error",
      "import/export": "error",
      "import/no-cycle": "error",
      "import/no-self-import": "error",
      "import/no-unassigned-import": [
        "error",
        {
          allow: [
            "**/*.css",
            "@testing-library/jest-dom",
            "@testing-library/jest-dom/vitest",
          ],
        },
      ],
      "promise/catch-or-return": "error",
      "promise/no-multiple-resolved": "error",
      "promise/no-nesting": "error",
      "promise/no-return-in-finally": "error",
      "promise/param-names": "error",
      "vitest/no-restricted-vi-methods": [
        "error",
        {
          mock: "Replace module mocking with dependency injection through a real interface, service layer, or faithful test implementation.",
          doMock:
            "Replace module mocking with dependency injection through a real interface, service layer, or faithful test implementation.",
        },
      ],
      "vite-plus/prefer-vite-plus-imports": "error",
      "no-restricted-imports": restrictImports(SOURCE_IMPORTS),
    },
    overrides: [
      {
        files: [
          ...WEB_SERVER_TS,
          "apps/web/src/server/**/*.tsx",
          "apps/web/src/domains/*/server/**/*.tsx",
        ],
        excludeFiles: [
          ...TEST_FILES,
          "**/*.fixtures.ts",
          "**/*.fixtures.tsx",
          "apps/web/src/server/**/generated/**",
          "apps/web/src/server/**/*.gen.ts",
          // Worker entries, Durable Object shells, HTTP routes, composition
          // dispatch, optional tracing, and per-entity or per-job loaders.
          "apps/web/src/server/http/routes/**",
          "apps/web/src/server/worker/{http,queue,scheduled}.ts",
          "apps/web/src/domains/calendar/server/operations/durable-object.ts",
          "apps/web/src/domains/purchase-import/server/operations/agent-host.ts",
          "apps/web/src/domains/shop/server/operations/account-actor.ts",
          "apps/web/src/server/workflows/runs/run-purposes.ts",
          "apps/web/src/server/observability/tracing.ts",
          "apps/web/src/server/entity-kernel/plugins.ts",
          "apps/web/src/server/entity-kernel/metadata/canonical-edit-validator.server.ts",
          "apps/web/src/server/workflows/background-tasks/dispatch-v4.ts",
        ],
        rules: {
          "cubby/no-arbitrary-dynamic-import": "error",
        },
      },
      {
        files: SERVER_AND_PACKAGE_TS,
        excludeFiles: TEST_FILES,
        rules: {
          "cubby/require-soft-delete-filter": "error",
          "cubby/no-raw-deleted-at-predicate": "error",
          "cubby/no-unparenthesized-sql-or-in-and": "error",
          "eslint/no-console": "error",
        },
      },
      {
        files: WEB_SOURCE,
        excludeFiles: [
          ...TEST_FILES,
          "**/*.fixtures.ts",
          "**/*.fixtures.tsx",
          "**/tests/**",
          "**/test/**",
          "**/__fixtures__/**",
          "**/test-support/**",
          "**/tooling/**",
        ],
        rules: {
          "cubby/no-swallowed-catch": "error",
        },
      },
      {
        // Transitive helper imports from entity declarations are checked at
        // generate time by apps/web/generator/entities/import-boundary.ts; this
        // override keeps instant lint feedback on declaration files themselves.
        files: ["packages/schemas/src/entity-definitions/**/*.ts"],
        excludeFiles: ["**/*.test.ts"],
        rules: {
          "no-restricted-imports": restrictImports([
            ...SOURCE_IMPORTS,
            {
              patterns: [
                {
                  regex: "(^|/)generated(/|$)",
                  message: ENTITY_DECLARATION_BOUNDARY_MESSAGE,
                },
                {
                  regex:
                    "^(\\.{1,2}/|@cubby/schemas/)(device|run|financial-account|financial-transaction|garden-entry|image-sighting|image|ingredient|inventory|ledger-party|ledger-transfer|location|meal-nutrition|meal|plant|planting|product-category|product|project|purchase|recipe|usda|vendor-account|vendor|wish)(\\.[jt]s)?$",
                  message: ENTITY_DECLARATION_BOUNDARY_MESSAGE,
                },
                {
                  regex: "^(~/|@cubby/recipebridge(/|$))|(^|/)apps/",
                  message: ENTITY_DECLARATION_BOUNDARY_MESSAGE,
                },
              ],
            },
          ]),
        },
      },
      {
        files: ["apps/web/src/**/*.{js,jsx,ts,tsx}"],
        excludeFiles: [
          ...TEST_FILES,
          "apps/web/src/lib/**",
          "apps/web/src/**/*.gen.*",
          "apps/web/src/**/*.stories.*",
        ],
        rules: {
          "cubby/no-inline-display-format": "error",
        },
      },
      {
        files: ["apps/web/src/**/*.{js,jsx,ts,tsx}"],
        excludeFiles: [
          ...TEST_FILES,
          "apps/web/src/lib/number-format.ts",
          "apps/web/src/**/*.gen.*",
          "apps/web/src/**/*.stories.*",
        ],
        rules: {
          "cubby/no-raw-to-fixed": "error",
        },
      },
      {
        files: ["apps/web/src/**/*.{js,jsx,ts,tsx}"],
        excludeFiles: [
          ...TEST_FILES,
          "apps/web/src/**/*.gen.*",
          "apps/web/src/**/*.stories.*",
        ],
        rules: {
          "cubby/no-dual-y-axis": "error",
          "cubby/no-pie-chart": "error",
          "cubby/no-repeated-matrix-currency": "error",
        },
      },
      {
        files: ["apps/web/src/domains/**/*.{ts,tsx}"],
        excludeFiles: [
          ...TEST_FILES,
          "apps/web/src/**/*.gen.*",
          "apps/web/src/**/*.stories.*",
          "apps/web/src/domains/system/ui/ui-catalog/**",
          "**/kitchen-sink.tsx",
        ],
        rules: {
          "cubby/no-raw-table-primitive": "error",
          "cubby/no-raw-svg-chart": "error",
          "cubby/require-chart-card": "error",
        },
      },
      {
        files: ["apps/web/src/**/*.tsx"],
        excludeFiles: [...TEST_FILES, "apps/web/src/ui/primitives/**"],
        rules: {
          "cubby/no-native-number-date-input": "error",
          "cubby/no-placeholder-entity-ref-name": "error",
          "cubby/no-raw-entity-shortcode": "error",
        },
      },
      {
        files: ["apps/web/src/ui/primitives/**"],
        rules: {
          "jsx-a11y/click-events-have-key-events": "off",
          "jsx-a11y/label-has-associated-control": "off",
          "jsx-a11y/no-noninteractive-element-interactions": "off",
          "jsx-a11y/prefer-tag-over-role": "off",
          "react/no-array-index-key": "off",
        },
      },
      {
        files: [...WEB_SOURCE, "packages/*/src/**/*.ts"],
        excludeFiles: TEST_FILES,
        rules: {
          "cubby/no-hardcoded-sentry-dsn": "error",
          "cubby/no-direct-ai-provider-url": "error",
        },
      },
      {
        files: ["apps/web/**/*.{ts,tsx}", "packages/**/*.ts"],
        excludeFiles: TEST_FILES,
        rules: {
          "eslint/no-restricted-properties":
            restrictProperties(PG_POOL_PROPERTIES),
        },
      },
      {
        files: WEB_SOURCE,
        excludeFiles: TEST_FILES,
        rules: {
          "cubby/no-dark-variant": "error",
          "cubby/no-flex-wrap-zero-basis": "error",
          "cubby/prefer-size-utility": "error",
          "cubby/no-inline-rgba-shadow": "error",
          "cubby/no-hardcoded-color-class": "error",
          "cubby/no-sub-floor-text-size": "error",
          "cubby/no-undefined-money-class": "error",
          "react/forbid-elements": [
            "error",
            {
              forbid: [
                {
                  element: "table",
                  message:
                    "Use RTable or the generic relation table instead of a raw <table>; raw tables are for matrices, cross-tabs, and debug views.",
                },
                {
                  element: "select",
                  message:
                    'Use Picker (mode="choose" for a short fixed list) or PickerField instead of a native <select>; it shows option icons and record pictures.',
                },
                {
                  element: "details",
                  message:
                    "Use Disclosure (ui/surfaces/disclosure) instead of a raw <details>; it owns the chevron, focus ring and lazy body.",
                },
                {
                  element: "kbd",
                  message:
                    "Use `Kbd` from `~/ui/primitives/kbd` instead of a raw `<kbd>` element.",
                },
              ],
            },
          ],
          "no-restricted-imports": restrictImports(WEB_SOURCE_IMPORTS),
          "eslint/no-restricted-properties": restrictProperties(
            PG_POOL_PROPERTIES,
            WEB_UI_PROPERTIES,
          ),
        },
      },
      {
        files: ["apps/web/src/ui/**/*.{ts,tsx}"],
        excludeFiles: [...TEST_FILES, "**/ui-catalog/**"],
        rules: { "cubby/no-viewport-grid-in-ui": "error" },
      },
      {
        // Primitives and Picker own the Base UI value controls.
        files: [
          "apps/web/src/ui/primitives/**",
          "apps/web/src/ui/forms/picker.tsx",
        ],
        rules: {
          "no-restricted-imports": restrictImports([
            ...SOURCE_IMPORTS,
            WEB_IMPORTS,
          ]),
        },
      },
      {
        // Low-level surfaces that compose the dialog and sheet primitives.
        files: [
          "apps/web/src/ui/surfaces/overlay.tsx",
          "apps/web/src/ui/surfaces/floating-inspector.tsx",
          "apps/web/src/entity/entity-media/photo-viewer.tsx",
          "apps/web/src/entity/relationships/graph-explorer.tsx",
          "apps/web/src/entity/hooks/use-entity-preview.tsx",
        ],
        rules: {
          "no-restricted-imports": restrictImports(
            WEB_SOURCE_IMPORTS,
            DIALOG_IMPORTS,
          ),
        },
      },
      {
        // Dialog/sheet primitive wrappers own both Base UI dialog and value controls.
        files: [
          "apps/web/src/ui/primitives/dialog.tsx",
          "apps/web/src/ui/primitives/sheet.tsx",
          "apps/web/src/ui/primitives/command.tsx",
        ],
        rules: {
          "no-restricted-imports": restrictImports(
            [...SOURCE_IMPORTS, WEB_IMPORTS],
            DIALOG_IMPORTS,
          ),
        },
      },
      {
        // Only the icon generator reads Iconify icon sets; web code imports `~/ui/icons/*.gen`.
        files: ["apps/web/generator/icons.ts"],
        rules: {
          "no-restricted-imports": restrictImports(
            SOURCE_IMPORTS,
            ICON_IMPORTS,
          ),
        },
      },
      {
        files: [
          "apps/web/src/routes/**/*.ts",
          "apps/web/src/routes/**/*.tsx",
          "apps/web/src/domains/*.{ts,tsx}",
          "apps/web/src/domains/*/ui/**/*.{ts,tsx}",
        ],
        excludeFiles: TEST_FILES,
        rules: {
          "no-restricted-imports": restrictImports([
            ...WEB_SOURCE_IMPORTS,
            {
              patterns: [
                {
                  regex: "(^|/)ui/surfaces/page-header(\\.tsx)?$",
                  importNames: ["PageWrapper", "PageLayout"],
                  message:
                    "Use Page from ~/entity/page/page instead of importing PageWrapper directly.",
                },
              ],
            },
          ]),
        },
      },
      {
        files: WEB_SERVER_TS,
        excludeFiles: TEST_FILES,
        rules: {
          "eslint/no-restricted-globals": ["error", ...SERVER_GLOBALS],
          "eslint/no-restricted-properties": restrictProperties(
            PG_POOL_PROPERTIES,
            WEB_UI_PROPERTIES,
            SERVER_PROPERTIES,
          ),
          "cubby/no-rqb-object-where": "error",
          "cubby/no-server-process-env-mutation": "error",
        },
      },
      {
        files: [
          ...WEB_SERVER_TS,
          "apps/web/tests/**/*.ts",
          "apps/web/tooling/**/*.ts",
        ],
        rules: {
          "cubby/no-flat-rqb-query": "error",
        },
      },
      {
        files: WEB_SERVER_TS,
        excludeFiles: [
          ...TEST_FILES,
          "apps/web/src/server/generic/list/repo/**",
        ],
        rules: {
          "no-restricted-imports": restrictImports(SERVER_IMPORTS),
        },
      },
      {
        files: ["apps/web/src/domains/run/server/repo/purpose-policy.ts"],
        rules: {
          "no-restricted-imports": restrictImports([
            ...SERVER_IMPORTS,
            {
              patterns: [
                {
                  regex: "run-purposes",
                  message:
                    "Keep run-purposes out of purpose-policy.ts so domain imports stay off the Worker Env graph.",
                },
              ],
            },
          ]),
        },
      },
      {
        files: TEST_FILES,
        rules: {
          "cubby/no-pnpm-in-tests": "error",
          "no-restricted-imports": restrictImports([SEED_IMPORTS]),
        },
      },
      {
        files: [
          "**/*.test.mjs",
          "**/*.fixtures.ts",
          "**/*.fixtures.tsx",
          "apps/web/tests/**",
          "apps/web/tooling/**",
          "apps/web/src/lib/test/**",
          "apps/web/src/server/testing/**",
          "apps/web/vitest.config.ts",
        ],
        excludeFiles: TEST_FILES,
        rules: {
          "no-restricted-imports": restrictImports([
            SEED_IMPORTS,
            PG_POOL_IMPORTS,
          ]),
        },
      },
      {
        files: ["apps/web/tooling/test/integration-global-setup.ts"],
        rules: {
          "no-restricted-imports": restrictImports([
            SEED_IMPORTS,
            PG_POOL_IMPORTS,
            {
              patterns: [
                {
                  group: [
                    "../../src/env",
                    "../../src/server/**",
                    "../../src/domains/*/server/**",
                    "~/env",
                    "~/server/**",
                    "~/domains/*/server/**",
                  ],
                  allowTypeImports: true,
                  message:
                    "Vitest's globalSetup runs in the main process before test.env applies, so an env or server import fails env.ts validation. Keep this file on the tooling database helpers.",
                },
              ],
            },
          ]),
        },
      },
      {
        // Last so its allowlist replaces every broader import scope. Dynamic
        // import() stays behind cubby/no-arbitrary-dynamic-import.
        files: ["apps/web/src/domains/purchase-agent/server/**/*.ts"],
        excludeFiles: TEST_FILES,
        rules: {
          "no-restricted-imports": restrictImports([
            ...SERVER_IMPORTS,
            PURCHASE_AGENT_IMPORTS,
          ]),
          "eslint/no-restricted-properties": restrictProperties(
            PG_POOL_PROPERTIES,
            WEB_UI_PROPERTIES,
            SERVER_PROPERTIES,
            ["env", "exports"].map((property) => ({
              property,
              message: PURCHASE_AGENT_AMBIENT,
            })),
          ),
          "eslint/no-restricted-globals": [
            "error",
            ...SERVER_GLOBALS,
            ...["process", "globalThis", "self", "require"].map((name) => ({
              name,
              message: PURCHASE_AGENT_AMBIENT,
            })),
          ],
        },
      },
    ],
  },
});
