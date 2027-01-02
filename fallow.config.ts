import type { BoundaryRule, BoundaryZone, FallowConfig } from "fallow/config";

const webZone = <Name extends string>(
  name: Name,
  ...patterns: readonly string[]
) => ({ name, root: "apps/web/src", patterns }) as const;

// First matching zone wins. Keep role folders and composition roots above broader zones.
const ZONES = [
  webZone("roots", "server/entity-kernel/{plugins,scaffolds}.ts"),
  webZone("d-repo", "domains/*/server/repo.*", "domains/*/server/repo/**"),
  webZone("g-repo", "server/generic/*/repo.*", "server/generic/*/repo/**"),
  webZone(
    "d-service",
    "domains/*/server/service.*",
    "domains/*/server/service/**",
  ),
  webZone(
    "g-service",
    "server/generic/*/service.*",
    "server/generic/*/service/**",
  ),
  webZone(
    "d-operations",
    "domains/*/server/operations.*",
    "domains/*/server/operations/**",
  ),
  webZone(
    "g-operations",
    "server/generic/*/operations.*",
    "server/generic/*/operations/**",
  ),
  webZone("domain", "domains/*/server/**"),
  webZone("core", "server/{entity-kernel,generic,mcp}/**"),
  webZone("ai-policy", "server/ai/policy.*", "server/ai/policy/**"),
  webZone(
    "ai-repo",
    "server/ai/repo.*",
    "server/ai/repo/**",
    "server/ai/*/repo.*",
    "server/ai/*/repo/**",
  ),
  webZone("ai", "server/ai.*", "server/ai/**"),
  webZone("http", "server/http.*", "server/http/**"),
  webZone(
    "entry",
    "server/{worker,workflows,mcp}.*",
    "server/{worker,workflows}/**",
    "server/kernel/modules.ts",
    // The lazy operation-handler registry composes domain entry points.
    "server/operation-runtime/operation-handlers.server.ts",
  ),
  webZone("wasm", "server/{wasm,wasm-media,wasm-html,wasm-telemetry}.ts"),
  webZone("fresh", "server/db/freshness.*", "server/db/freshness/**"),
  webZone(
    "internal",
    "server/db/{schema,helpers,database-runtime,repository-access,*tables}.*",
    "server/db/{schema,helpers,database-runtime,repository-access,*tables}/**",
    "server/db/*schema*.*",
  ),
  webZone(
    "generated-db",
    "server/generated/{declared-edges,entity-edges,entity-table-definitions,entity-tables,identity-storage-tables}.gen.*",
  ),
  webZone("db", "server/db.*", "server/db/**"),
  webZone("platform", "server/**"),
  webZone(
    "feature",
    "domains/*/ui/**",
    "domains/{registry,plugin-helpers,plugin-loader}.*",
  ),
  webZone("ui-x", "ui/**/*.tsx"),
  webZone("ui", "ui/**"),
  webZone("entity-x", "entity/**/*.tsx"),
  webZone("entity", "entity/**"),
  webZone("integrations-x", "integrations/**/*.tsx"),
  webZone("integrations", "integrations/**"),
  webZone("browser", "routes/**", "**/*.tsx"),
  webZone("env", "env.ts"),
  webZone("shared", "**"),
  {
    name: "setup",
    patterns: ["apps/web/tooling/test/integration-global-setup.ts"],
  },
  {
    name: "packages",
    patterns: ["packages/**"],
  },
  {
    name: "other",
    patterns: [
      "tools/**",
      "apps/chrome/**",
      "apps/apple/**",
      "apps/web/*",
      "apps/web/{tooling,tests,generator,drizzle,public}/**",
      "*.*",
      "crates/**",
      "fixtures/**",
      ".github/**",
      ".agents/**",
    ],
  },
] as const satisfies readonly BoundaryZone[];

type ZoneName = (typeof ZONES)[number]["name"];

const ALL_ZONES: readonly ZoneName[] = ZONES.map((zone) => zone.name);
const DOMAIN_SERVER: readonly ZoneName[] = [
  "d-repo",
  "d-service",
  "d-operations",
  "domain",
];
const ALL_REPOS: readonly ZoneName[] = ["d-repo", "g-repo", "ai-repo"];
const ALL_SERVICES: readonly ZoneName[] = ["d-service", "g-service"];
const ALL_OPERATIONS: readonly ZoneName[] = ["d-operations", "g-operations"];
const CLIENT_JSX_AND_FEATURE: readonly ZoneName[] = [
  "feature",
  "ui-x",
  "entity-x",
  "integrations-x",
  "browser",
];
const SERVER_AND_ENV: readonly ZoneName[] = [
  "roots",
  "d-repo",
  "g-repo",
  "d-service",
  "g-service",
  "d-operations",
  "g-operations",
  "domain",
  "core",
  "ai-policy",
  "ai-repo",
  "ai",
  "http",
  "entry",
  "wasm",
  "fresh",
  "internal",
  "generated-db",
  "db",
  "platform",
  "env",
];

function profile(
  from: ZoneName | readonly ZoneName[],
  spec: {
    readonly allow?: readonly ZoneName[];
    readonly deny?: readonly ZoneName[];
    readonly typeOnly?: readonly ZoneName[];
  },
): BoundaryRule[] {
  const sources = typeof from === "string" ? [from] : from;
  return sources.map((source) => {
    if (spec.allow) return { from: source, allow: [...spec.allow] };
    const denied = new Set<ZoneName>(spec.deny ?? []);
    const typeOnly = (spec.typeOnly ?? []).filter(
      (zone) => zone !== source && !denied.has(zone),
    );
    const typeOnlySet = new Set<ZoneName>(typeOnly);
    const allow = ALL_ZONES.filter(
      (zone) => zone !== source && !denied.has(zone) && !typeOnlySet.has(zone),
    );
    return {
      from: source,
      allow,
      allowTypeOnly: typeOnly,
    };
  });
}

// 13 boundary profiles covering the 31 constrained zones (packages and other are unrestricted).
const BOUNDARY_RULES: readonly BoundaryRule[] = [
  // Pure AI policy imports only itself and workspace packages, types included.
  ...profile("ai-policy", { allow: ["packages"] }),
  // Platform, WASM, AI, generated-db, and unlayered domain helpers stay off domain service/operations and client JSX.
  ...profile(["platform", "wasm", "ai", "generated-db", "domain"], {
    typeOnly: ["d-service", "d-operations", ...CLIENT_JSX_AND_FEATURE],
  }),
  // Database layers never value-import repos, services, operations, or client JSX.
  ...profile(["db", "internal", "fresh"], {
    typeOnly: [
      ...ALL_REPOS,
      ...ALL_SERVICES,
      ...ALL_OPERATIONS,
      ...CLIENT_JSX_AND_FEATURE,
    ],
  }),
  // Composition roots, entry points, HTTP, and domain operations compose any server layer, never client JSX.
  ...profile(["entry", "http", "roots", "d-operations"], {
    typeOnly: CLIENT_JSX_AND_FEATURE,
  }),
  // Domain and AI repos stay off services, operations, AI model code, HTTP values, and client JSX.
  ...profile(["d-repo", "ai-repo"], {
    typeOnly: [
      ...ALL_SERVICES,
      ...ALL_OPERATIONS,
      "ai",
      "http",
      ...CLIENT_JSX_AND_FEATURE,
    ],
  }),
  // Generic repos additionally stay off all domain server zones, types included.
  ...profile("g-repo", {
    deny: DOMAIN_SERVER,
    typeOnly: [
      "g-service",
      "g-operations",
      "ai",
      "http",
      ...CLIENT_JSX_AND_FEATURE,
    ],
  }),
  // Domain services reach the database only through repos and freshness (never internal/generated-db).
  ...profile("d-service", {
    deny: ["internal", "generated-db"],
    typeOnly: [...ALL_OPERATIONS, "db", ...CLIENT_JSX_AND_FEATURE],
  }),
  // Generic services stay off domain server zones as well as internal/generated-db.
  ...profile("g-service", {
    deny: [...DOMAIN_SERVER, "internal", "generated-db"],
    typeOnly: ["g-operations", "db", ...CLIENT_JSX_AND_FEATURE],
  }),
  // Generic operations and server core stay off domain server zones and client JSX.
  ...profile(["g-operations", "core"], {
    deny: DOMAIN_SERVER,
    typeOnly: CLIENT_JSX_AND_FEATURE,
  }),
  // Entity-free UI kit never imports Worker WASM, domain server, features, entity, or integrations.
  ...profile(["ui", "ui-x"], {
    deny: ["wasm"],
    typeOnly: [
      ...DOMAIN_SERVER,
      "feature",
      "entity-x",
      "entity",
      "integrations-x",
      "integrations",
    ],
  }),
  // Generic entity platform stays off Worker WASM, domain server, and domain UI features.
  ...profile(["entity", "entity-x"], {
    deny: ["wasm"],
    typeOnly: [...DOMAIN_SERVER, "feature"],
  }),
  // Browser, features, integrations, env, and shared stay off Worker WASM and domain server values.
  ...profile(
    ["env", "shared", "browser", "feature", "integrations", "integrations-x"],
    {
      deny: ["wasm"],
      typeOnly: DOMAIN_SERVER,
    },
  ),
  // Integration global setup stays off server and env values.
  ...profile("setup", { typeOnly: SERVER_AND_ENV }),
];

const TEST_AND_TOOLING_EXCLUDES = [
  "**/*.{test,spec}.{ts,tsx}",
  "**/*.test.mjs",
  "**/*.fixtures.{ts,tsx}",
  "apps/web/tests/**",
  "apps/web/tooling/**",
  "apps/web/src/lib/test/**",
  "apps/web/src/server/testing/**",
  "apps/web/vitest.config.ts",
] as const;

const SOURCE_TEST_EXCLUDES = [
  "**/*.{test,spec}.{ts,tsx}",
  "**/*.fixtures.{ts,tsx}",
  "**/*.live-eval.ts",
] as const;

const DIALOG_EXCLUDES = [
  "apps/web/src/ui/surfaces/{overlay,floating-inspector}.tsx",
  "apps/web/src/entity/{entity-media/photo-viewer,relationships/graph-explorer,hooks/use-entity-preview}.tsx",
  "apps/web/src/ui/primitives/{dialog,sheet,command}.tsx",
] as const;

const DIALOG_MESSAGE =
  "Use Overlay for ordinary dialogs/panels. DialogTrigger remains available. Specialized low-level surfaces require an exact-path exception in fallow.config.ts.";

const PICKER_EXCLUDES = [
  ...TEST_AND_TOOLING_EXCLUDES,
  "apps/web/src/ui/primitives/**",
  "apps/web/src/ui/forms/picker.tsx",
] as const;

const PICKER_MESSAGE =
  'Use Picker (mode "search", "choose", or "segmented"; `multiple` for several) instead of Base UI value controls; it owns rows, pictures, and keyboard behavior.';

const config: FallowConfig = {
  minimumVersion: "4.2.0",
  // Runtime and generated entry points that are reached by conventions or filenames.
  entry: [
    "apps/chrome/src/background.ts",
    "apps/chrome/src/cubby-bridge.ts",
    "apps/chrome/src/options.ts",
    "apps/web/src/server/worker/cf-server.ts",
    "apps/web/src/lib/sentry-cf-shim.ts",
    "apps/web/src/entity/generated/entity-port-checks.gen.ts",
    "apps/web/src/entity/generated/attribute-icon-data.*.gen.ts",
    "apps/web/src/server/boundary-checks.ts",
    "apps/web/src/server/generated/entity-port-checks.gen.ts",
    "apps/web/src/server/http/routes/route-checks.gen.ts",
    "apps/web/src/lib/generated/route-page-checks.gen.ts",
    "apps/web/src/server/worker-bindings.ts",
    "apps/web/src/types/js-self-profile.d.ts",
    "packages/schemas/src/**/*.typecheck.ts",
    "apps/chrome/native-host/host.mjs",
    "apps/chrome/src/page-overlay.css",
    "apps/web/src/start.ts",
  ],
  // Non-JS Apple tree, WASM outputs, and CSS/JSON design tokens have no workspace package.json.
  ignoreWorkspaces: [
    "apps/apple",
    "apps/switchblade",
    "packages/wasm",
    "packages/design-tokens",
  ],
  ignoreDependencies: ["cf"],
  rules: {
    "duplicate-export": "off",
    "duplicate-export-alias": "error",
    "circular-dependency": "error",
    "unused-file": "error",
    "unused-dev-dependency": "error",
    "unused-enum-member": "error",
    "unused-class-member": "off",
    "unused-namespace-member": "error",
    "unlisted-binary": "error",
    "unresolved-import": "error",
    "unused-catalog-entry": "error",
    "unresolved-catalog-reference": "error",
    "unused-export": "error",
    "unused-type": "error",
    "unused-dependency": "error",
    "unlisted-dependency": "error",
    "boundary-violation": "error",
    "boundary-coverage": "error",
    "policy-violation": "error",
    "high-cyclomatic-complexity": "error",
    "high-cognitive-complexity": "error",
    "code-duplication": "warn",
  },
  ignoreBinaries: ["screencapture"],
  // Generated schema exports form shared contracts. Tests and fixtures may cross layers for setup.
  overrides: [
    {
      files: ["packages/schemas/src/generated/entity-contracts.*.gen.ts"],
      rules: {
        "unused-export": "off",
        "unused-type": "off",
      },
    },
    {
      files: ["packages/schemas/src/generated/entity-metadata.*.gen.ts"],
      rules: {
        "unused-export": "off",
      },
    },
    {
      files: ["packages/schemas/src/values/shortcode-named.ts"],
      rules: {
        "unused-export": "off",
        "unused-type": "off",
      },
    },
    {
      files: [
        "apps/web/src/**/*.{test.ts,test.tsx,spec.ts,spec.tsx,fixtures.ts,fixtures.tsx,live-eval.ts}",
      ],
      rules: {
        "boundary-violation": "off",
      },
    },
  ],
  // Tooling and test entry points count for reachability outside production.
  supportEntry: [
    "fallow.config.ts",
    "tools/check-public-shortcodes.ts",
    "apps/chrome/scripts/*.ts",
    "apps/chrome/tests/**/*.ts",
    "apps/web/cloudflare.config.ts",
    "apps/web/generator/main.ts",
    "apps/web/tooling/ai/mail-prompt-stdin.ts",
    "apps/web/tooling/ai/mail-replay-stdin.ts",
    "apps/web/tooling/db/db-migrate.ts",
    "apps/web/tooling/usda/cli.ts",
    "apps/web/tooling/dev/index.ts",
    "apps/web/tooling/e2e/local-e2e.ts",
    "apps/web/tooling/native/sim-e2e.ts",
    "apps/web/tooling/workerd/build-cf.ts",
    "apps/web/tooling/workerd/cold-request-bench.ts",
    "apps/web/tooling/workerd/do-sql.ts",
    "apps/web/tooling/workerd/upload-sentry-sourcemaps.ts",
    "apps/web/tests/**/*.{ts,tsx}",
    "apps/web/tooling/ai/agent-eval-model.ts",
    "apps/web/tooling/ai/live-gateway.ts",
    "apps/web/tooling/checks/migration-contraction.ts",
    "apps/web/tooling/db/db-check.ts",
    "apps/web/tooling/dev/preview/main.tsx",
    "apps/web/tooling/dev/worker.ts",
    "apps/web/tooling/local-providers/local-offline-peers.ts",
    "apps/web/tooling/native/mac-import-e2e.ts",
    "apps/web/tooling/test/integration-teardown.ts",
    "apps/web/tooling/test/preview-start-storage.fixtures.ts",
    "apps/web/tooling/test/integration-global-setup.ts",
    "apps/web/tooling/workerd/calendar-test-worker.ts",
    "apps/web/tooling/workerd/catalog-input.ts",
    "apps/web/tooling/workerd/workers-test.cloudflare.config.ts",
    "apps/web/tooling/db/drizzle/*.config.ts",
    "tools/oxlint/cubby/index.ts",
    "apps/web/generator/publish.ts",
    "apps/web/tooling/test/{ui,preview}-test-setup.ts",
  ],
  production: {
    ignore: [
      "apps/web/src/**/*.fixtures.{ts,tsx}",
      "apps/web/src/server/testing/**",
      "apps/web/src/domains/purchase-import/server/service/agent-model-eval.score.ts",
      "apps/web/src/domains/purchase-import/server/service/mail-replay-report.ts",
      "apps/web/src/entity/model/read-schemas/{list,detail}-contracts.ts",
      // These three modules render the reference schema for db:check.
      "apps/web/src/server/workflows/derived-views.ts",
      "apps/web/src/domains/product/server/repo/cost-sql.ts",
      "apps/web/src/domains/project/server/repo/start-date-sql.ts",
      "tools/**",
      "fallow.config.ts",
      "apps/apple/tooling/**",
      "apps/chrome/{scripts,tests}/**",
      "apps/web/{generator,tests,tooling}/**",
      "apps/web/{cloudflare,vitest}.config.ts",
    ],
  },
  workspaces: {
    settings: {
      "apps/web": {
        ignoreDependencies: [
          "shadcn",
          // Required peer of @tanstack/browser-db-sqlite-persistence.
          "@journeyapps/wa-sqlite",
        ],
      },
      "packages/schemas": {
        includeEntryExports: true,
      },
    },
  },
  // Require an external consumer for every handwritten export, including types and interfaces.
  ignoreExportsUsedInFile: false,
  // Drizzle foreign-key callbacks defer evaluation between generated definitions and these tables.
  circularDependencies: {
    ignoreLazyImports: true,
    allow: [
      [
        "apps/web/src/server/generated/entity-table-definitions.gen.ts",
        "apps/web/src/server/db/tables/mail.ts",
      ],
      [
        "apps/web/src/server/generated/entity-table-definitions.gen.ts",
        "apps/web/src/server/db/tables/media.ts",
      ],
      [
        "apps/web/src/server/generated/entity-table-definitions.gen.ts",
        "apps/web/src/server/db/tables/mail.ts",
        "apps/web/src/server/db/tables/ai-usage.ts",
      ],
    ],
  },
  // The Chrome build copies these stylesheets from packages/design-tokens.
  ignoreUnresolvedImports: ["./brand.css", "./orchard.css"],
  ignorePatterns: ["**/.lint-fixture-*/**"],
  // Check structural clones in handwritten production sources. Compare against the PR base.
  duplication: {
    enabled: true,
    mode: "structural",
    near: false,
    minTokens: 50,
    minLines: 5,
    minOccurrences: 2,
    ignore: [
      "apps/web/src/routes/_authenticated/(generated)/**",
      "**/*.test.*",
      "**/*.spec.*",
      "**/*.fixtures.*",
      "**/*.gen.*",
      "**/testing/**",
      "apps/web/tests/**",
      "apps/web/tooling/**",
      "apps/web/generator/**",
      "apps/chrome/tests/**",
      "apps/chrome/scripts/**",
      "apps/apple/**",
      "tools/**",
      "fixtures/**",
    ],
  },
  health: {
    maxCyclomatic: 50,
    maxCognitive: 25,
    maxCrap: 0,
    cyclomaticPolicy: "standard",
    ignore: [
      "**/*.gen.{ts,tsx,json}",
      "apps/web/src/routes/_authenticated/(generated)/**",
    ],
  },
  boundaries: {
    zones: ZONES,
    rules: BOUNDARY_RULES,
    coverage: {
      requireAllFiles: true,
      allowUnmatched: [],
    },
  },
  // Specifier and named import bans supplement the resolved boundary graph.
  rulePacks: [
    {
      version: 1,
      name: "cubby",
      rules: [
        {
          id: "icons",
          kind: "banned-import",
          specifiers: ["@phosphor-icons/*", "@iconify/*", "@iconify-json/*"],
          files: [],
          exclude: ["apps/web/generator/icons.ts"],
          message:
            "Import `~/ui/icons/<name>.gen` (add the name to packages/schemas/src/values/icons.ts and run `pnpm generate`), or the `Icon` types from `~/ui/icon`.",
        },
        {
          id: "dialog",
          kind: "banned-import",
          specifiers: ["@base-ui/react"],
          files: [],
          exclude: DIALOG_EXCLUDES,
          denyNames: ["Dialog"],
          message: DIALOG_MESSAGE,
        },
        {
          id: "dialog-path",
          kind: "banned-import",
          specifiers: ["@base-ui/react/dialog"],
          files: [],
          exclude: DIALOG_EXCLUDES,
          message: DIALOG_MESSAGE,
        },
        {
          id: "tests",
          kind: "banned-import",
          specifiers: ["vitest", "vite-plus/test", "@cubby/schemas/testing"],
          files: [],
          exclude: TEST_AND_TOOLING_EXCLUDES,
          message:
            "Keep test packages in tests, fixtures, or tooling. Move code production needs out of the test helper.",
        },
        {
          id: "pool",
          kind: "banned-import",
          specifiers: ["pg"],
          files: [],
          exclude: [
            "**/*.{test,spec}.{ts,tsx}",
            "apps/web/src/server/db.ts",
            "apps/web/tooling/db/postgres-pool.ts",
          ],
          denyNames: ["Pool"],
          ignoreTypeOnly: true,
          message:
            "Use the shared PostgreSQL pool/lease helpers (`tooling/db/postgres-pool.ts`, `tooling/test/test-database-lease.ts`, or `server/db.ts`) instead of a raw pg Pool.",
        },
        {
          id: "seed",
          kind: "banned-import",
          specifiers: ["drizzle-seed"],
          files: ["apps/web/src/**/*.{ts,tsx}", ...TEST_AND_TOOLING_EXCLUDES],
          exclude: [],
          message:
            "Use buildEntity / createEntity and Faker from apps/web/tooling/factories instead of drizzle-seed.",
        },
        {
          id: "picker",
          kind: "banned-import",
          specifiers: ["@base-ui/react"],
          files: ["apps/web/src/**/*.{ts,tsx}"],
          exclude: PICKER_EXCLUDES,
          denyNames: ["Combobox", "Select", "Autocomplete", "ToggleGroup"],
          message: PICKER_MESSAGE,
        },
        {
          id: "picker-path",
          kind: "banned-import",
          specifiers: [
            "@base-ui/react/combobox",
            "@base-ui/react/select",
            "@base-ui/react/autocomplete",
            "@base-ui/react/toggle-group",
          ],
          files: ["apps/web/src/**/*.{ts,tsx}"],
          exclude: PICKER_EXCLUDES,
          message: PICKER_MESSAGE,
        },
        {
          id: "toggle",
          kind: "banned-import",
          specifiers: ["~/ui/primitives/toggle-group"],
          files: ["apps/web/src/**/*.{ts,tsx}"],
          exclude: [
            ...PICKER_EXCLUDES,
            "apps/web/src/domains/system/ui/ui-catalog/layer-primitives.tsx",
          ],
          message: PICKER_MESSAGE,
        },
        {
          id: "shortcode",
          kind: "banned-import",
          specifiers: ["@cubby/schemas/values/shortcode"],
          files: [
            "apps/web/src/server/**/*.ts",
            "apps/web/src/domains/*/server/**/*.ts",
          ],
          exclude: [
            ...TEST_AND_TOOLING_EXCLUDES,
            "apps/web/src/server/entity-kernel/repo/entity-identity-writer.ts",
          ],
          denyNames: ["generateShortcode"],
          message:
            "Omit `shortcode` on insert: entity-identity-writer draws it, and draws again when it is taken.",
        },
        {
          id: "route",
          kind: "banned-import",
          specifiers: [
            "#web/route-page/*",
            "#web/generated-route-page/*",
            "#web/route-registry",
          ],
          files: ["apps/web/src/**/*.{ts,tsx}"],
          exclude: [
            ...SOURCE_TEST_EXCLUDES,
            // These generated assertions verify the route aliases at compile time.
            "apps/web/src/lib/generated/route-page-checks.gen.ts",
            "apps/web/src/routes/**",
          ],
          message:
            "Keep route-page and route-registry imports in route modules. Import the owning feature directly outside the router.",
        },
        {
          id: "chrome",
          kind: "banned-import",
          specifiers: ["#web/route-chrome"],
          files: ["apps/web/src/**/*.{ts,tsx}"],
          exclude: [
            ...SOURCE_TEST_EXCLUDES,
            // These generated assertions verify the route aliases at compile time.
            "apps/web/src/lib/generated/route-page-checks.gen.ts",
            "apps/web/src/routes/**",
            "apps/web/src/router.tsx",
          ],
          message: "Keep route-chrome imports in route modules and the router.",
        },
        {
          id: "wasm",
          kind: "banned-import",
          specifiers: ["@cubby/recipebridge/media", "@cubby/recipebridge/html"],
          files: ["apps/web/src/**/*.{ts,tsx}"],
          exclude: SOURCE_TEST_EXCLUDES,
          zones: [
            "env",
            "shared",
            "ui",
            "ui-x",
            "entity",
            "entity-x",
            "feature",
            "integrations",
            "integrations-x",
            "browser",
          ],
          message:
            "Use the server WASM boundary for media and HTML processing.",
        },
        {
          id: "guard",
          kind: "banned-import",
          specifiers: [
            "#web/guard-session-boundary",
            "#web/source-release-boundary",
            "#web/year-in-review-boundary",
          ],
          files: ["apps/web/src/**/*.{ts,tsx}"],
          exclude: SOURCE_TEST_EXCLUDES,
          zones: ["d-repo", "g-repo", "ai-repo"],
          ignoreTypeOnly: true,
          message:
            "Keep HTTP boundary values out of repositories. Import only the types a repository needs.",
        },
        {
          id: "operations",
          kind: "banned-call",
          files: ["apps/web/src/**/*.tsx"],
          exclude: SOURCE_TEST_EXCLUDES,
          callees: [
            "defineContract",
            "defineOperationDomain",
            "*.defineContract",
            "*.defineOperationDomain",
          ],
          message:
            "Define operation contracts in .ts modules and import them from UI code.",
        },
      ],
    },
  ],
};

export default config;
