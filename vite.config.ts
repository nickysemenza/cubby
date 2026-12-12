import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}":
      "vp lint --fix --no-error-on-unmatched-pattern",
    "*": "vp fmt --no-error-on-unmatched-pattern",
    // Any package.json (basename match) or the workspace file.
    "{package.json,pnpm-workspace.yaml}": () =>
      "pnpm install --lockfile-only --frozen-lockfile --ignore-scripts",
    // Whole-repo unused-code check; --cache keeps a warm run near a second.
    "*.{js,jsx,ts,tsx,mjs,cjs,mts,cts,css,json}": () => [
      "knip --no-gitignore --treat-config-hints-as-errors --cache",
      "pnpm knip:production",
    ],
  },
  fmt: {
    printWidth: 80,
    tabWidth: 2,
    useTabs: false,
    endOfLine: "lf",
    singleQuote: false,
    jsxSingleQuote: false,
    semi: true,
    trailingComma: "all",
    proseWrap: "preserve",
    sortImports: false,
    sortTailwindcss: false,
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
    ],
    jsPlugins: [
      {
        name: "cubby",
        specifier: "./tools/oxlint/cubby/index.ts",
      },
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
    categories: {
      correctness: "error",
      suspicious: "error",
    },
    options: {
      denyWarnings: true,
      reportUnusedDisableDirectives: "error",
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
      complexity: [
        "error",
        {
          max: 50,
        },
      ],
      "eslint/no-restricted-properties": [
        "error",
        {
          property: "invalidateQueries",
          message:
            "Call `invalidateOperationTags` instead; direct `invalidateQueries` calls bypass operation-descriptor cache tags.",
        },
      ],
      "cubby/no-module-mocking": "error",
      "cubby/no-unsafe-sql-array-interpolation": "error",
      "cubby/require-safety-comment-for-type-assertion": [
        "error",
        {
          allowLiteralTypes: true,
        },
      ],
      "cubby/no-unsafe-identifiers": "error",
      "cubby/no-raw-enum-literal-in-sql": "error",
      "cubby/no-record-set-query-expansion": "error",
      "cubby/no-hand-rolled-plural": "error",
      "cubby/domain-layers": "error",
      "cubby/no-domain-barrel": "error",
      "cubby/no-deep-relative-imports": "error",
      "cubby/no-ordinary-dialog-bypass": "error",
      "eslint/no-shadow": "off",
      "eslint/no-underscore-dangle": "off",
      "typescript/no-explicit-any": "error",
      "react/exhaustive-deps": "error",
      "react/no-array-index-key": "error",
      "react/rules-of-hooks": "error",
      "react/no-unstable-nested-components": [
        "error",
        {
          allowAsProps: true,
        },
      ],
      "react/react-in-jsx-scope": "off",
      "react/capitalized-calls": "off",
      "react/error-boundaries": "off",
      "react/exhaustive-effect-dependencies": "off",
      "react/globals": "off",
      "react/hooks": "off",
      "react/immutability": "off",
      "react/incompatible-library": "off",
      "react/invariant": "off",
      "react/memo-dependencies": "off",
      "react/no-deriving-state-in-effects": "off",
      "react/preserve-manual-memoization": "off",
      "react/purity": "off",
      "react/refs": "off",
      "react/rule-suppression": "off",
      "react/set-state-in-effect": "off",
      "react/set-state-in-render": "off",
      "react/static-components": "off",
      "react/syntax": "off",
      "react/todo": "off",
      "react/unsupported-syntax": "off",
      "react/use-memo": "off",
      "react/void-use-memo": "off",
      "unicorn/consistent-function-scoping": "off",
      "unicorn/no-array-reverse": "off",
      "unicorn/no-array-sort": "off",
      "vitest/require-mock-type-parameters": "off",
      "vitest/require-to-throw-message": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    overrides: [
      {
        files: [
          "apps/web/src/ui/surfaces/overlay.tsx",
          "apps/web/src/ui/surfaces/nested-sheet.tsx",
          "apps/web/src/ui/primitives/dialog.tsx",
          "apps/web/src/ui/primitives/sheet.tsx",
          "apps/web/src/ui/primitives/command.tsx",
          "apps/web/src/entity/entity-media/photo-viewer.tsx",
          "apps/web/src/entity/relationships/graph-explorer.tsx",
          "apps/web/src/entity/hooks/use-entity-preview.tsx",
          "apps/web/src/ui/surfaces/floating-inspector.tsx",
        ],
        rules: {
          "cubby/no-ordinary-dialog-bypass": "off",
        },
      },
      {
        files: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "**/*.fixtures.ts",
          "**/*.fixtures.tsx",
          "**/tests/**",
          "**/test/**",
          "**/__fixtures__/**",
          "**/test-support/**",
          "**/tooling/**",
          "packages/*/src/testing.ts",
        ],
        rules: {
          "cubby/no-unsafe-identifiers": "off",
        },
      },
      {
        files: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "**/*.fixtures.ts",
          "**/*.fixtures.tsx",
          "**/tests/**",
          "**/test/**",
          "**/__fixtures__/**",
          "**/test-support/**",
        ],
        rules: {
          "cubby/require-safety-comment-for-type-assertion": "off",
        },
      },
      {
        files: ["apps/web/src/integrations/tanstack-query/operation-cache.ts"],
        rules: {
          "eslint/no-restricted-properties": "off",
        },
      },
      {
        files: ["apps/web/src/server/generic/**/*.ts"],
        excludeFiles: ["**/*.test.ts"],
        rules: {
          "cubby/no-entity-roster": "error",
        },
      },
      {
        files: ["apps/web/src/server/**/*.ts", "apps/web/src/server/**/*.tsx"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "**/*.fixtures.ts",
          "**/*.fixtures.tsx",
          "**/*.live-eval.ts",
          "apps/web/src/server/**/generated/**",
          "apps/web/src/server/**/*.gen.ts",
        ],
        rules: {
          "cubby/no-arbitrary-dynamic-import": "error",
        },
      },
      {
        files: ["apps/web/src/server/**/*.ts", "packages/*/src/**/*.ts"],
        excludeFiles: ["**/*.test.ts"],
        rules: {
          "cubby/require-soft-delete-filter": "error",
          "cubby/no-raw-deleted-at-predicate": "error",
        },
      },
      {
        files: ["apps/web/src/server/**/operations/**/*.ts"],
        excludeFiles: ["**/*.test.ts", "**/*.fixtures.ts"],
        rules: {
          "cubby/no-plain-error-refusal": "error",
        },
      },
      {
        files: [
          "apps/web/src/integrations/tanstack-query/operation-overrides.ts",
        ],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "@tanstack/react-start",
                  allowTypeImports: true,
                  message:
                    "The client operation overrides (loaded by the browser catalog) must stay free of eager server/runtime imports. Import types only, and dispatch through the operation catalog (~/integrations/tanstack-query/operation-catalog).",
                },
                {
                  name: "@cubby/db",
                  allowTypeImports: true,
                  message:
                    "The client operation overrides (loaded by the browser catalog) must stay free of eager server/runtime imports. Import types only, and dispatch through the operation catalog (~/integrations/tanstack-query/operation-catalog).",
                },
              ],
              patterns: [
                {
                  group: ["~/server/**"],
                  allowTypeImports: true,
                  message:
                    "The client operation overrides (loaded by the browser catalog) must stay free of eager server/runtime imports. Import types only, and dispatch through the operation catalog (~/integrations/tanstack-query/operation-catalog).",
                },
                {
                  group: ["~/features/ai/server-functions/**"],
                  allowTypeImports: true,
                  message:
                    "The client operation overrides (loaded by the browser catalog) must stay free of eager server/runtime imports. Import types only, and dispatch through the operation catalog (~/integrations/tanstack-query/operation-catalog).",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/web/src/server/domains/purchase-agent/**/*.ts"],
        excludeFiles: ["**/*.test.ts"],
        rules: {
          "cubby/purchase-agent-boundary": "error",
        },
      },
      {
        files: ["apps/web/src/**/*.ts", "apps/web/src/**/*.tsx"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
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
          "cubby/no-error-toast-in-handler": "error",
          "cubby/multi-filter-spec": "error",
        },
      },
      {
        files: ["apps/web/src/ui/primitives/error-details.tsx"],
        rules: {
          "cubby/no-error-toast-in-handler": "off",
        },
      },
      {
        files: ["apps/web/tooling/test/test-setup.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: [
                    "../../src/server/**",
                    "!../../src/server/db/database",
                    "!../../src/server/db/database-runtime",
                    "!../../src/server/db/drizzle-schema",
                    "!../../src/server/db/db-pg-tracing",
                  ],
                  allowTypeImports: true,
                  message:
                    "test-setup.ts doubles as vitest's globalSetup, which runs before test.env applies, and most of ~/server pulls in env.ts validation that would fail there. Only db/database, db/database-runtime, db/drizzle-schema, and db/db-pg-tracing are safe to import eagerly; import anything else lazily with import() inside the function that needs it.",
                },
                {
                  group: ["../../src/env", "~/env", "~/server/**"],
                  allowTypeImports: true,
                  message:
                    "test-setup.ts doubles as vitest's globalSetup, which runs before test.env applies; an eager env/server import fails env.ts validation before it can pass. Import lazily with import() inside the function that needs it.",
                },
              ],
            },
          ],
        },
      },
      {
        files: [
          "packages/schemas/src/entity-definitions/**/*.ts",
          "packages/schemas/src/relationship-query-definitions.ts",
          "packages/schemas/src/entity-link-catalog.ts",
          "packages/schemas/src/entity-attachment.ts",
          "packages/schemas/src/automatic-rule.ts",
          "packages/schemas/src/entity-integrity.ts",
          "packages/schemas/src/*-fields.ts",
          "packages/schemas/src/product-raw-read.ts",
          "packages/schemas/src/recipe-raw-read.ts",
          "packages/schemas/src/ingredient-raw-read.ts",
          "packages/schemas/src/inventory-raw-read.ts",
          "packages/schemas/src/image-raw-read.ts",
          "packages/schemas/src/meal-raw-read.ts",
          "packages/schemas/src/location-raw-read.ts",
          "packages/schemas/src/project-tool-raw-read.ts",
          "packages/schemas/src/scan-raw-read.ts",
          "packages/schemas/src/ai-evaluation.ts",
          "packages/schemas/src/suggestion-reference.ts",
          "packages/schemas/src/workflow-runs.ts",
          "packages/schemas/src/job.ts",
          "packages/schemas/src/mailbox-research.ts",
          "packages/schemas/src/mail-coverage-control.ts",
          "packages/schemas/src/shipment-evidence.ts",
          "packages/schemas/src/email-actions.ts",
          "packages/schemas/src/email-observations.ts",
          "packages/schemas/src/import-source.ts",
          "packages/schemas/src/execution-authorization.ts",
          "packages/schemas/src/base-entity.ts",
          "packages/schemas/src/date-range.ts",
          "packages/schemas/src/codec.ts",
          "packages/schemas/src/group-keys.ts",
          "packages/schemas/src/data-quality-facets.ts",
          "packages/schemas/src/data-quality-shape.ts",
          "packages/schemas/src/field-provenance.ts",
          "packages/schemas/src/expense-line-kind.ts",
          "packages/schemas/src/external-id.ts",
          "packages/schemas/src/entity-collection.ts",
          "packages/schemas/src/entity-detail-summary.ts",
          "packages/schemas/src/entity-report-slots.ts",
          "packages/schemas/src/field-resolution.ts",
          "packages/schemas/src/related-record-signals.ts",
          "packages/schemas/src/field-explanation-evidence.ts",
          "packages/schemas/src/field-outcome.ts",
          "packages/schemas/src/derived-value.ts",
          "packages/schemas/src/spending-classification.ts",
          "packages/schemas/src/financial-reconciliation.ts",
          "packages/schemas/src/purchase-evidence-policy.ts",
          "packages/schemas/src/purchase-order-identity.ts",
          "packages/schemas/src/emoji.ts",
          "packages/schemas/src/garden-guide.ts",
          "packages/schemas/src/image-summary.ts",
          "packages/schemas/src/field-envelope.ts",
          "packages/schemas/src/entity-core.ts",
          "packages/schemas/src/display-images.ts",
          "packages/schemas/src/image-processing.ts",
          "packages/schemas/src/image-identification.ts",
          "packages/schemas/src/inventory-ownership.ts",
          "packages/schemas/src/work-diagnostic-facts.ts",
          "packages/schemas/src/expense-beneficiaries.ts",
          "packages/schemas/src/email-relationship-facts.ts",
          "packages/schemas/src/meal-classification.ts",
          "packages/schemas/src/meal-shared.ts",
          "packages/schemas/src/money.ts",
          "packages/schemas/src/pagination.ts",
          "packages/schemas/src/nutrition.ts",
          "packages/schemas/src/photo-categories.ts",
          "packages/schemas/src/photo-run-input.ts",
          "packages/schemas/src/recipe-shared.ts",
          "packages/schemas/src/progress.ts",
          "packages/schemas/src/run-work-progress.ts",
          "packages/schemas/src/run-waiting-on.ts",
          "packages/schemas/src/unitmapping.ts",
        ],
        excludeFiles: ["**/*.test.ts", "packages/schemas/src/entity-fields.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  regex: "(^|/)generated(/|$)",
                  message:
                    "Entity declarations, and the helper modules they import, are the generator's input: they must not import generated artifacts, a canonical entity schema module (one built from generated field schemas), app code, or the WASM boundary. See docs/entities.md.",
                },
                {
                  regex:
                    "^(\\.{1,2}/|@cubby/schemas/)(device|run|financial-account|financial-transaction|garden-entry|image-sighting|image|ingredient|inventory|ledger-party|ledger-transfer|location|meal-nutrition|meal|plant|planting|product-category|product|project|purchase|recipe|usda|vendor-account|vendor|wish)(\\.[jt]s)?$",
                  message:
                    "Entity declarations, and the helper modules they import, are the generator's input: they must not import generated artifacts, a canonical entity schema module (one built from generated field schemas), app code, or the WASM boundary. See docs/entities.md.",
                },
                {
                  regex: "^(~/|@cubby/recipebridge(/|$))|(^|/)apps/",
                  message:
                    "Entity declarations, and the helper modules they import, are the generator's input: they must not import generated artifacts, a canonical entity schema module (one built from generated field schemas), app code, or the WASM boundary. See docs/entities.md.",
                },
              ],
            },
          ],
        },
      },
      {
        files: [
          "apps/web/src/server/**/*.ts",
          "apps/web/src/cf-server.ts",
          "packages/*/src/**/*.ts",
        ],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "**/*.live-eval.ts",
          "packages/worker-tracing/src/log.ts",
        ],
        rules: {
          "eslint/no-console": "error",
        },
      },
      {
        files: ["apps/web/src/**/*.ts", "apps/web/src/**/*.tsx"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "**/*.live-eval.ts",
          "apps/web/src/lib/number-format.ts",
        ],
        rules: {
          "cubby/no-ad-hoc-number-format": "error",
          "cubby/no-unbounded-page-size": "error",
        },
      },
      {
        files: ["apps/web/src/**/*.ts", "apps/web/src/**/*.tsx"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "apps/web/src/lib/household-date.ts",
        ],
        rules: {
          "cubby/no-ad-hoc-calendar-day": "error",
        },
      },
      {
        files: ["apps/web/src/server/**/*.ts"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "**/*.live-eval.ts",
          "apps/web/src/server/entity-kernel/execute.ts",
        ],
        rules: {
          "cubby/no-kernel-action-guard": "error",
        },
      },
      {
        files: ["apps/web/src/**/*.tsx"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "**/*.live-eval.ts",
          "apps/web/src/ui/primitives/**",
        ],
        rules: {
          "cubby/no-raw-table": "error",
          "cubby/no-hand-rolled-record-list": "error",
          "cubby/no-native-select": "error",
          "cubby/no-native-number-date-input": "error",
          "cubby/no-placeholder-entity-ref-name": "error",
          "cubby/no-raw-entity-shortcode": "error",
          "cubby/no-raw-details": "error",
        },
      },
      {
        files: [
          "apps/web/src/features/command-menu/command-menu.tsx",
          "apps/web/src/features/command-menu/entity-palette-actions.tsx",
          "apps/web/src/features/labels/label-sheet.tsx",
        ],
        rules: {
          "cubby/no-raw-entity-shortcode": "off",
        },
      },
      {
        files: [
          "apps/web/src/ui/domain/facts.tsx",
          "apps/web/src/entity/entity-detail/record-signals.tsx",
          "apps/web/src/entity/entity-detail/report-slot.tsx",
          "apps/web/src/entity/entity-detail/detail-activity.tsx",
          "apps/web/src/entity/suggestions/queue/automatic-changes.tsx",
          "apps/web/src/entity/platform/entity-reference-graph.tsx",
        ],
        rules: {
          "cubby/no-raw-details": "off",
        },
      },
      {
        files: [
          "apps/web/**/*.test.ts",
          "apps/web/**/*.test.tsx",
          "apps/web/tooling/**/*.ts",
          "apps/web/tests/**/*.ts",
        ],
        rules: {
          "cubby/no-hand-parsed-create-input": "error",
        },
      },
      {
        files: [
          "apps/web/src/features/ai/ai-usage-page.tsx",
          "apps/web/src/ui/data-ink/kit.tsx",
          "apps/web/src/features/developer/mcp-usage-dashboard.tsx",
          "apps/web/src/features/labels/label-summary.tsx",
          "apps/web/src/features/nutrition/nutrient-density-stats.tsx",
          "apps/web/src/features/performance/index.tsx",
          "apps/web/src/features/recipe/cookbook-import/run-report-panel.tsx",
          "apps/web/src/entity/presentation/nutrients-summary.tsx",
          "apps/web/src/ui/data-ink/recipe-cost-treemap.tsx",
          "apps/web/src/app/cookbooks/cookbook-run-report.tsx",
          "apps/web/src/features/purchase/financial-settlement.tsx",
          "apps/web/src/features/purchase/purchase-import-run-detail.tsx",
          "apps/web/src/entity/display/detail-field-renderers/image-capture.tsx",
          "apps/web/src/lib/format-duration.ts",
          "apps/web/src/lib/wasm-execution.ts",
          "apps/web/src/server/domains/calendar/service/ics.ts",
          "apps/web/src/server/domains/financial-transaction/repo/financial-transaction-allocations.ts",
          "apps/web/src/server/domains/product/repo/match/product-match-ranking.ts",
        ],
        rules: {
          "cubby/no-ad-hoc-number-format": "off",
        },
      },
      {
        files: ["packages/schemas/src/pagination.ts"],
        rules: {
          "eslint/no-console": "off",
        },
      },
      {
        files: [
          "apps/web/src/entity/entity-detail/entity-relation-table.tsx",
          "apps/web/src/entity/merge/entity-merge-dialog.tsx",
          "apps/web/src/features/performance/index.tsx",
          "apps/web/src/features/docs/components/guide-doc.tsx",
          "apps/web/src/features/project/charts/task-status-board.tsx",
          "apps/web/src/entity/prose/markdown.tsx",
          "apps/web/src/ui/data-ink/cross-tab-table.tsx",
        ],
        rules: {
          "cubby/no-raw-table": "off",
        },
      },
      {
        files: ["apps/web/src/ui/primitives/**"],
        rules: {
          "cubby/require-safety-comment-for-type-assertion": "off",
          "cubby/no-swallowed-catch": "off",
          "eslint/no-unmodified-loop-condition": "off",
          "jsx-a11y/click-events-have-key-events": "off",
          "jsx-a11y/control-has-associated-label": "off",
          "jsx-a11y/interactive-supports-focus": "off",
          "jsx-a11y/label-has-associated-control": "off",
          "jsx-a11y/no-noninteractive-element-interactions": "off",
          "jsx-a11y/prefer-tag-over-role": "off",
          "react/no-array-index-key": "off",
          "react/exhaustive-deps": "off",
          "typescript/no-explicit-any": "off",
          "unicorn/no-new-array": "off",
        },
      },
      {
        files: ["apps/web/src/**/*.ts", "apps/web/src/**/*.tsx"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "**/*.live-eval.ts",
        ],
        rules: {
          "cubby/no-dark-variant": "error",
          "cubby/prefer-size-utility": "error",
          "cubby/no-inline-rgba-shadow": "error",
          "cubby/no-hardcoded-color-class": "error",
          "cubby/no-sub-floor-text-size": "error",
          "cubby/no-raw-kbd": "error",
          "cubby/no-unstable-hook-default": "error",
          "cubby/require-use-queries-combine": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "@base-ui/react",
                  importNames: [
                    "Combobox",
                    "Select",
                    "Autocomplete",
                    "ToggleGroup",
                  ],
                  message:
                    'Use Picker (mode "search", "choose", or "segmented"; `multiple` for several) instead of Base UI value controls; it owns rows, pictures, and keyboard behavior.',
                },
                {
                  name: "~/ui/primitives/toggle-group",
                  message:
                    'Use Picker (mode "search", "choose", or "segmented"; `multiple` for several) instead of ~/ui/primitives/toggle-group; it owns rows, pictures, and keyboard behavior.',
                },
              ],
              patterns: [
                {
                  regex: "^d3(?:/|-|$)",
                  message:
                    "Use Nivo charts or shared UI visualizations instead of importing d3 directly.",
                },
                {
                  regex: "^drizzle-seed$",
                  message:
                    "Use buildEntity / createEntity and Faker from apps/web/tooling/factories instead of drizzle-seed.",
                },
                {
                  regex:
                    "^@base-ui/react/(?:combobox|select|autocomplete|toggle-group)$",
                  message:
                    'Use Picker (mode "search", "choose", or "segmented"; `multiple` for several) instead of Base UI value controls; it owns rows, pictures, and keyboard behavior.',
                },
              ],
            },
          ],
        },
      },
      {
        files: [
          "apps/web/src/ui/primitives/**",
          "apps/web/src/ui/forms/picker.tsx",
        ],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  regex: "^d3(?:/|-|$)",
                  message:
                    "Use Nivo charts or shared UI visualizations instead of importing d3 directly.",
                },
                {
                  regex: "^drizzle-seed$",
                  message:
                    "Use buildEntity / createEntity and Faker from apps/web/tooling/factories instead of drizzle-seed.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/web/src/**/*.ts", "apps/web/src/**/*.tsx"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "**/*.live-eval.ts",
          "apps/web/src/ui/primitives/**",
          "apps/web/src/ui/data-ink/currency-value.tsx",
        ],
        rules: {
          "cubby/no-undefined-money-class": "error",
        },
      },
      {
        files: ["apps/web/src/**/*.ts", "apps/web/src/**/*.tsx"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "apps/web/src/ui/data-ink/table/column-layout.ts",
        ],
        rules: {
          "cubby/no-direct-column-layout": "error",
        },
      },
      {
        files: ["apps/web/src/**/*.ts", "apps/web/src/**/*.tsx"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "apps/web/src/lib/clipboard.ts",
        ],
        rules: {
          "cubby/no-direct-clipboard-write": "error",
        },
      },
      {
        files: [
          "apps/web/src/routes/**/*.ts",
          "apps/web/src/routes/**/*.tsx",
          "apps/web/src/features/**/*.ts",
          "apps/web/src/features/**/*.tsx",
        ],
        excludeFiles: ["**/*.test.ts", "**/*.test.tsx"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "@base-ui/react",
                  importNames: [
                    "Combobox",
                    "Select",
                    "Autocomplete",
                    "ToggleGroup",
                  ],
                  message:
                    'Use Picker (mode "search", "choose", or "segmented"; `multiple` for several) instead of Base UI value controls; it owns rows, pictures, and keyboard behavior.',
                },
                {
                  name: "~/ui/primitives/toggle-group",
                  message:
                    'Use Picker (mode "search", "choose", or "segmented"; `multiple` for several) instead of ~/ui/primitives/toggle-group; it owns rows, pictures, and keyboard behavior.',
                },
              ],
              patterns: [
                {
                  regex: "^d3(?:/|-|$)",
                  message:
                    "Use Nivo charts or shared UI visualizations instead of importing d3 directly.",
                },
                {
                  regex: "^drizzle-seed$",
                  message:
                    "Use buildEntity / createEntity and Faker from apps/web/tooling/factories instead of drizzle-seed.",
                },
                {
                  regex:
                    "^@base-ui/react/(?:combobox|select|autocomplete|toggle-group)$",
                  message:
                    'Use Picker (mode "search", "choose", or "segmented"; `multiple` for several) instead of Base UI value controls; it owns rows, pictures, and keyboard behavior.',
                },
                {
                  regex: "(^|/)ui/surfaces/page-wrapper(\\.tsx)?$",
                  message:
                    "Use Page from ~/entity/page/page instead of importing PageWrapper directly.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/web/src/server/**/*.ts"],
        excludeFiles: ["**/*.test.ts", "**/*.live-eval.ts"],
        rules: {
          "eslint/no-restricted-globals": [
            "error",
            {
              name: "setInterval",
              message:
                "Use `leased` from `~/server/lib/effect-runtime` instead of `setInterval` in server code.",
            },
          ],
          "eslint/no-restricted-properties": [
            "error",
            {
              property: "invalidateQueries",
              message:
                "Call `invalidateOperationTags` instead; direct `invalidateQueries` calls bypass operation-descriptor cache tags.",
            },
            {
              object: "globalThis",
              property: "setInterval",
              message:
                "Use `leased` from `~/server/lib/effect-runtime` instead of `setInterval` in server code.",
            },
          ],
          "cubby/no-rqb-object-where": "error",
          "cubby/no-server-process-env-mutation": "error",
        },
      },
      {
        files: ["apps/web/src/server/**/*.ts", "packages/*/src/**/*.ts"],
        excludeFiles: ["**/*.test.ts", "**/*.live-eval.ts"],
        rules: {
          "cubby/no-unparenthesized-sql-or-in-and": "error",
        },
      },
      {
        files: [
          "apps/web/src/server/**/*.ts",
          "apps/web/tests/**/*.ts",
          "apps/web/tooling/**/*.ts",
        ],
        rules: {
          "cubby/no-flat-rqb-query": "error",
        },
      },
      {
        files: ["apps/web/src/server/**/*.ts"],
        excludeFiles: [
          "**/*.test.ts",
          "apps/web/src/server/generic/list/repo/**",
        ],
        rules: {
          "no-restricted-imports": [
            "error",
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
          ],
        },
      },
      {
        files: ["apps/web/src/server/domains/run/repo/purpose-policy.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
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
        files: ["apps/web/**/*.ts", "apps/web/**/*.tsx", "packages/**/*.ts"],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "apps/web/tooling/db/postgres-pool.ts",
          "apps/web/src/server/db.ts",
          "apps/web/src/server/db/database.ts",
        ],
        rules: {
          "cubby/no-raw-pg-pool": "error",
        },
      },
      {
        files: [
          "apps/web/src/**/*.ts",
          "apps/web/src/**/*.tsx",
          "packages/*/src/**/*.ts",
        ],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
          "packages/shared/src/money.ts",
        ],
        rules: {
          "cubby/no-manual-cent-rounding": "error",
        },
      },
      {
        files: [
          "apps/web/src/**/*.ts",
          "apps/web/src/**/*.tsx",
          "packages/*/src/**/*.ts",
        ],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "packages/worker-tracing/src/sentry-dsn.ts",
        ],
        rules: {
          "cubby/no-hardcoded-sentry-dsn": "error",
        },
      },
      {
        files: [
          "apps/web/src/**/*.ts",
          "apps/web/src/**/*.tsx",
          "packages/*/src/**/*.ts",
        ],
        excludeFiles: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "packages/shared/src/ai/gateway-request.ts",
          "apps/web/src/server/ai/chatgpt/session.ts",
        ],
        rules: {
          "cubby/no-direct-ai-provider-url": "error",
        },
      },
      {
        files: [
          "**/*.test.ts",
          "**/*.test.tsx",
          "**/*.spec.ts",
          "**/*.spec.tsx",
        ],
        rules: {
          "cubby/no-disabled-or-retried-tests": "error",
          "cubby/no-pnpm-in-tests": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "drizzle-seed",
                  message:
                    "Use buildEntity / createEntity and Faker from apps/web/tooling/factories instead of drizzle-seed.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/web/tests/e2e/**/*.spec.ts"],
        rules: {
          "cubby/no-e2e-worker-scoped-use": "error",
        },
      },
    ],
  },
});
