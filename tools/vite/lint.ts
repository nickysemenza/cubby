import type { UserConfig } from "vite-plus";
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

const DISPLAY_EXCLUSIONS = [
  ...TEST_FILES,
  "apps/web/src/**/*.gen.*",
  "apps/web/src/**/*.stories.*",
];

type ImportOptions = Extract<
  Extract<DummyRuleMap["no-restricted-imports"], unknown[]>[1],
  { patterns?: unknown }
>;
type ImportPattern = NonNullable<ImportOptions["patterns"]>[number];
type PropertyBan = Extract<
  DummyRuleMap["no-restricted-properties"],
  unknown[]
>[1];

const DEEP_RELATIVE_IMPORTS: ImportPattern[] = [
  {
    regex: "^(?:\\.\\./){2,}\\.\\.(?:/|$)",
    message:
      "Avoid 3+ level relative imports (../../../*); use a workspace package (@cubby/*, cubby/*), subpath import (#web/*), or ~/ alias instead.",
  },
];
const OVERLAY_MESSAGE =
  "Use Overlay for ordinary dialogs/panels. DialogTrigger remains available. Specialized low-level surfaces require an exact-path exception in tools/vite/lint.ts.";
const DIALOG_IMPORTS: ImportPattern[] = [
  {
    regex: "(?:^|/)(?:ui/)?primitives/(?:dialog|sheet)(?:\\.[cm]?[jt]sx?)?$",
    allowImportNames: ["DialogTrigger"],
    message: OVERLAY_MESSAGE,
  },
];
const TEST_HELPER_IMPORTS: ImportPattern[] = [
  {
    regex:
      "(?:^|/)(?:server/testing|lib/test)(?:/|$)|^\\.{1,2}/(?:\\.\\./)*test(?:ing)?(?:/|$)|\\.fixtures(?:\\.(?:[cm]?[jt]sx?|json))?$",
    message:
      "Import ~/server/testing/*, ~/lib/test/*, and *.fixtures only from test files, fixtures, or tooling. Move code production needs out of the test helper.",
  },
];
const MODULE_MOCK_MESSAGE =
  "Replace module mocking with dependency injection through a real interface, service layer, or faithful test implementation.";
const PG_POOL_MESSAGE =
  "Use the shared PostgreSQL pool/lease helpers (`tooling/db/postgres-pool.ts`, `tooling/test/test-database-lease.ts`, or `server/db.ts`) instead of a raw pg Pool.";
const WEB_IMPORTS: ImportPattern[] = [
  {
    regex: "^d3(?:/|-|$)",
    message:
      "Use Nivo charts or shared UI visualizations instead of importing d3 directly.",
  },
];
const LIST_QUERY_IMPORTS: ImportPattern[] = [
  {
    regex: "(^|/)db/helpers/query(\\.ts)?$",
    importNames: ["executeListQueryWithCount", "executeListQueryWithoutCount"],
    message:
      "Use listScaffold instead of executeListQueryWithCount / executeListQueryWithoutCount.",
  },
];

// Overrides replace the rule options. Spread the patterns each scope inherits.
const SOURCE_IMPORTS = [
  ...DEEP_RELATIVE_IMPORTS,
  ...DIALOG_IMPORTS,
  ...TEST_HELPER_IMPORTS,
];
const WEB_SOURCE_IMPORTS = [...SOURCE_IMPORTS, ...WEB_IMPORTS];
const SERVER_IMPORTS = [...WEB_SOURCE_IMPORTS, ...LIST_QUERY_IMPORTS];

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

function restrictProperties(
  ...groups: PropertyBan[][]
): ["error", ...PropertyBan[]] {
  return ["error", QUERY_INVALIDATION, ...groups.flat()];
}

const PURCHASE_AGENT_AMBIENT =
  "The purchase agent may not reach Worker environments, loopback bindings, or ambient globals: they are outside its narrowed environment (environment.ts).";
const PURCHASE_AGENT_IMPORTS: ImportPattern[] = [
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
];

export const lint: NonNullable<UserConfig["lint"]> = {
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
    "eslint/no-restricted-properties": restrictProperties(),
    "cubby/no-raw-enum-literal-in-sql": "error",
    "cubby/sql-parameter-shape": "error",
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
        mock: MODULE_MOCK_MESSAGE,
        doMock: MODULE_MOCK_MESSAGE,
      },
    ],
    "vite-plus/prefer-vite-plus-imports": "error",
    "no-restricted-imports": ["error", { patterns: SOURCE_IMPORTS }],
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
        "apps/web/src/domains/purchase-import/server/operations/run-service-executor.ts",
        "apps/web/src/domains/shop/server/operations/account-actor.ts",
        "apps/web/src/server/workflows/runs/run-purposes.ts",
        "apps/web/src/server/observability/tracing.ts",
        "apps/web/src/server/entity-kernel/plugins.ts",
        "apps/web/src/server/entity-kernel/metadata/canonical-edit-validator.server.ts",
        "apps/web/src/server/workflows/background-tasks/dispatch-v4.ts",
        // Cold-start lazy dispatchers: defer heavy MCP, repair, and Run step graphs.
        "apps/web/src/domains/purchase-import/server/operations/agent-services.ts",
        "apps/web/src/server/workflows/targeted-repair.ts",
        "apps/web/src/server/workflows/runs/run-step-executor.ts",
        "apps/web/src/server/mcp/server.ts",
        "apps/web/src/server/mcp/http-handler.ts",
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
      files: ["apps/web/src/**/index.ts", "apps/web/src/**/index.tsx"],
      rules: { "cubby/no-barrel-reexport": "error" },
    },
    {
      files: [...WEB_SOURCE, "packages/schemas/src/**/*.ts"],
      excludeFiles: [
        ...TEST_FILES,
        // Loose on purpose: it lists possible duplicates for a member to judge.
        "apps/web/src/server/generic/problems/repo/detectors-integrity.ts",
        // Compares two spellings printed on one page; an open PR owns the file.
        "apps/web/src/domains/purchase-agent/server/service/browser-tools.ts",
      ],
      rules: {
        "cubby/no-ad-hoc-order-key": "error",
      },
    },
    {
      files: ["apps/web/src/**/*.{js,jsx,ts,tsx}"],
      excludeFiles: [...DISPLAY_EXCLUSIONS, "apps/web/src/lib/**"],
      rules: {
        "cubby/no-inline-display-format": "error",
      },
    },
    {
      files: ["apps/web/src/**/*.{js,jsx,ts,tsx}"],
      excludeFiles: [
        ...DISPLAY_EXCLUSIONS,
        "apps/web/src/lib/number-format.ts",
      ],
      rules: {
        "cubby/no-raw-to-fixed": "error",
      },
    },
    {
      files: ["apps/web/src/**/*.{js,jsx,ts,tsx}"],
      excludeFiles: DISPLAY_EXCLUSIONS,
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
        "cubby/no-arbitrary-text-size": "error",
        "cubby/no-arbitrary-spacing": "error",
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
        "no-restricted-imports": ["error", { patterns: WEB_SOURCE_IMPORTS }],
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
      files: [
        "apps/web/src/ui/primitives/**/*.{ts,tsx}",
        "apps/web/src/ui/surfaces/**/*.{ts,tsx}",
        "apps/web/src/domains/home/ui/**/*.{ts,tsx}",
        "apps/web/src/domains/shell/ui/**/*.{ts,tsx}",
        "apps/web/src/entity/navigation/**/*.{ts,tsx}",
        "apps/web/src/entity/entity-detail/page/**/*.{ts,tsx}",
      ],
      excludeFiles: [...TEST_FILES, "**/*.gen.*"],
      rules: { "cubby/strict-spacing-scale": "error" },
    },
    {
      // These surfaces own the dialog and sheet primitives.
      files: [
        "apps/web/src/ui/surfaces/overlay.tsx",
        "apps/web/src/ui/surfaces/floating-inspector.tsx",
        "apps/web/src/entity/entity-media/photo-viewer.tsx",
        "apps/web/src/entity/relationships/graph-explorer.tsx",
        "apps/web/src/entity/hooks/use-entity-preview.tsx",
        "apps/web/src/ui/primitives/dialog.tsx",
        "apps/web/src/ui/primitives/sheet.tsx",
        "apps/web/src/ui/primitives/command.tsx",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              ...DEEP_RELATIVE_IMPORTS,
              ...TEST_HELPER_IMPORTS,
              ...WEB_IMPORTS,
            ],
          },
        ],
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
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              ...WEB_SOURCE_IMPORTS,
              {
                regex: "(^|/)ui/surfaces/page-header(\\.tsx)?$",
                importNames: ["PageWrapper", "PageLayout"],
                message:
                  "Use Page from ~/entity/page/page instead of importing PageWrapper directly.",
              },
            ],
          },
        ],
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
      excludeFiles: [...TEST_FILES, "apps/web/src/server/generic/list/repo/**"],
      rules: {
        "no-restricted-imports": ["error", { patterns: SERVER_IMPORTS }],
      },
    },
    {
      files: ["apps/web/src/domains/run/server/repo/purpose-policy.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              ...SERVER_IMPORTS,
              {
                regex: "run-purposes",
                message:
                  "Keep run-purposes out of purpose-policy.ts so domain imports stay off the Worker Env graph.",
              },
            ],
          },
        ],
      },
    },
    {
      // The registry is the one file that spells model ids.
      files: ["apps/**/*.{ts,tsx}", "packages/**/*.ts"],
      excludeFiles: [
        "packages/schemas/src/values/ai/models.ts",
        "**/*.gen.*",
        "**/generated/**",
      ],
      rules: { "cubby/no-model-id-literal": "error" },
    },
    {
      files: TEST_FILES,
      rules: {
        "cubby/no-pnpm-in-tests": "error",
        "no-restricted-imports": [
          "error",
          { patterns: [...DEEP_RELATIVE_IMPORTS, ...DIALOG_IMPORTS] },
        ],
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
        "no-restricted-imports": [
          "error",
          { patterns: [...DEEP_RELATIVE_IMPORTS, ...DIALOG_IMPORTS] },
        ],
      },
    },
    {
      // Last so its allowlist replaces every broader import scope. Dynamic
      // import() stays behind cubby/no-arbitrary-dynamic-import.
      files: ["apps/web/src/domains/purchase-agent/server/**/*.ts"],
      excludeFiles: [...TEST_FILES, "**/*.fixtures.ts", "**/*.fixtures.tsx"],
      rules: {
        "no-restricted-imports": [
          "error",
          { patterns: [...SERVER_IMPORTS, ...PURCHASE_AGENT_IMPORTS] },
        ],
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
};
