import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { test } from "vite-plus/test";
import { D_OPERATIONS_SQL_RATCHET } from "../../fallow.config.ts";

const repo = resolve(import.meta.dirname, "../..");
const web = "apps/web/src";

interface Finding {
  rule: string;
  location: { path: string; line: number };
  details: {
    from_path?: string;
    to_path?: string;
    rule_id?: string;
  };
}

function fixture(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "cubby-fallow-"));
  try {
    cpSync(join(repo, "fallow.config.ts"), join(root, "fallow.config.ts"));
    write(root, "pnpm-workspace.yaml", "packages: [apps/*]\n");
    write(
      root,
      "package.json",
      JSON.stringify({ name: "fixture", private: true }),
    );
    write(
      root,
      "apps/web/package.json",
      JSON.stringify({
        name: "@cubby/web",
        type: "module",
        imports: {
          "#web/src/*": "./src/*",
          "#web/guard-session-boundary": {
            types: "./src/lib/guard-session-boundary.d.ts",
            default: "./src/server/http/guard-session.boundary.ts",
          },
        },
      }),
    );
    write(
      root,
      "apps/web/tsconfig.json",
      JSON.stringify({ compilerOptions: { paths: { "~/*": ["./src/*"] } } }),
    );
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function write(root: string, file: string, text: string) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function startWeb(root: string, files: readonly string[]) {
  // Fallow checks rule packs on reachable modules.
  write(
    root,
    "apps/web/cloudflare.config.ts",
    files
      .map((file) => `import "./${file.slice("apps/web/".length)}";`)
      .join("\n"),
  );
}

function fallow(root: string, command: string, ...args: string[]): Finding[] {
  const result = spawnSync(
    join(repo, "node_modules/.bin/fallow"),
    [
      "--code-config",
      "allow",
      command,
      "--format",
      "json",
      "--no-cache",
      ...args,
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(result.signal, null, result.stderr);
  assert.ok(result.status === 0 || result.status === 1, result.stderr);
  const report: { findings: Finding[] } = JSON.parse(result.stdout);
  return report.findings;
}

/**
 * `importer > target = violation`, where `>:` marks a type-only import, `-`
 * means allowed, and `D/`, `S/`, `src/` abbreviate the web source roots.
 */
const CASES = `
# Server roles import only the same or a lower layer, in any domain.
D/product/server/repo/crud.ts > D/product/server/service/product.service.ts = upward
D/product/server/service.ts > D/recipe/server/operations.server.ts = upward
D/product/server/operations.server.ts > D/recipe/server/repo.ts = -
D/wish/server/repo.ts > D/product/server/repo/crud.ts = -
D/product-category/server/repo.ts > D/product/server/repo/crud.ts = -
D/example/server/repo/read.ts > D/example/server/service/update = upward
# Repos stay off ai/ (except ai repos and policy) and value imports of http/.
D/image/server/repo/image.ts > S/ai/gateway = repoAi
D/image/server/repo/image.ts > S/http/request-context = repoHttp
D/image/server/repo/image.ts >: S/http/request-context = -
D/product/server/repo/merge.ts > S/ai/repo/ai-usage = -
D/run/server/repo/ai-work-state.ts > S/ai/evaluation/repo/ai-evaluation = -
D/product/server/repo/product-variant-evidence.ts > S/ai/policy/refresh-manifest = -
# Services reach the database only through repos and freshness.
D/image/server/service/image-storage.service.ts >: S/db/schema = serviceDb
D/image/server/service/image-storage.service.ts > S/db/helpers = serviceDb
D/image/server/service/image-storage.service.ts > S/db = serviceDb
D/image/server/service/image-storage.service.ts >: S/db = -
D/image/server/service/image-storage.service.ts >: S/db/database = -
D/image/server/service/image-storage.service.ts >: S/generated/identity-storage-tables.gen = serviceDb
D/image/server/service/image-storage.service.ts >: S/db/external-identifier-tables = serviceDb
D/image/server/service/image-storage.service.ts >: S/db/repository-access.boundary = serviceDb
D/image/server/service/image-storage.service.ts >: S/db/helpers/core = serviceDb
D/image/server/service/image-storage.service.ts >: S/db/money-lock = serviceDb
D/image/server/service/image-storage.service.ts >: S/db/retained-tables = serviceDb
D/image/server/service/image-storage.service.ts >: S/db/database-runtime = serviceDb
D/run/server/service/execution-context.ts >: S/db/auth.schema = serviceDb
D/recipe/server/service/recipe.service.ts > S/db/freshness/client = -
D/example/server/service/update > S/db/tables/items = serviceDb
# Domain operations may compose db-tx, but never value-import db-tables or generated-db.
D/example/server/operations/run.ts > S/db/helpers/core = -
D/example/server/operations/run.ts > S/db/repository-access.boundary = -
D/example/server/operations/run.ts > S/db/money-lock = -
D/example/server/operations/run.ts > S/db/schema = opsDbTables
D/example/server/operations/run.ts >: S/db/schema = -
D/example/server/operations/run.ts > S/db/helpers/query = opsDbTables
D/example/server/operations/run.ts > S/generated/entity-table-definitions.gen = opsGenDb
D/example/server/operations/run.ts >: S/generated/entity-table-definitions.gen = -
# Domain policies stay pure: no DB/repo/platform value imports; type-only DB/repo/core allowed.
D/example/server/policy/rules.ts > D/product/server/repo/crud = policyImpure
D/example/server/policy/rules.ts >: D/product/server/repo/crud = -
D/example/server/policy/rules.ts > S/db/schema = policyImpure
D/example/server/policy/rules.ts >: S/db/retained-tables = -
D/example/server/policy/rules.ts >: S/generated/entity-table-definitions.gen = -
D/example/server/policy/rules.ts > S/db/helpers/core = policyImpure
D/example/server/policy/rules.ts > S/clients/scraper = policyImpure
D/example/server/policy/rules.ts > D/vendor/server/policy/other = -
D/example/server/policy/rules.ts > S/ai/policy/refresh-manifest = -
D/example/server/policy/rules.ts > S/errors/app-error = -
D/example/server/policy/rules.ts > S/wasm-capture = -
D/example/server/policy/rules.ts > D/shop/variant = -
# ai/repo ranks as repo; ai/policy imports only itself, types included.
S/ai/repo/ai-refresh.ts > S/ai/decision-model = repoAi
S/db/computed/relations.ts > S/ai/repo/ai-usage = upward
S/ai/policy/features.ts > S/ai/run-feature = policyImpure
S/ai/policy/features.ts >: S/ai/run-feature = policyImpure
S/ai/policy/refresh-manifest.ts > S/ai/policy/field-decisions = -
# Platform and generic code never reach a domain's service or operations.
S/entity-kernel/actions.ts > D/product/server/service/product.service = platformUpward
S/generic/entity-timeline/index.ts > D/product/server/operations/product.server = platformUpward
S/generic/merge/operations/merge.server.ts > D/product/server/service/product.service = platformUpward
S/generic/list/service/read.ts > D/example/server/service/update = platformUpward
D/purchase-import/server/gmail/server.ts > D/product/server/service/product.service = platformUpward
# Server core leaves domain code to composition roots.
S/mcp/tools.ts > D/product/server/repo/crud = serverCoreDomain
S/generic/list/repo/read.ts >: D/product/server/repo/crud = serverCoreDomain
S/entity-kernel/plugins.ts > D/product/server/repo/crud = -
S/mcp/purchase-agent-protocol.ts > D/purchase-import/server/operations/mail-tool = serverCoreDomain
S/mcp/auth.ts > D/run/server/repo/agent-delegation-token.ts = serverCoreDomain
S/clients/scraper.ts > D/product/server/repo/crud = -
# Tests and fixtures can reach the implementation they exercise.
D/product/server/repo/crud.test.ts > D/product/server/service/product.service.ts = -
D/product/server/repo/crud.fixtures.ts > D/product/server/service/product.service.ts = -
# Entry points import like operations and stay importable.
S/worker/http.ts > D/calendar/server/service/feed = -
S/http/request-services.ts > D/recipe/server/service/recipe-costing.service = -
S/operation-runtime/operation-handlers.server.ts > D/account/server/operations/account.server.ts = -
S/workflows/ai-refresh.ts > D/run/server/service/ai-refresh = -
D/run/server/repo/run.ts > S/workflows/runs/execution = -
# Server code stays off browser modules; client code stays off server code.
D/example/server/service/update > D/example/ui/plugin = serverRoute
D/example/ui/plugin > D/example/server/repo/read.ts = domainServer
D/example/ui/plugin > D/example/labels = -
# ui/ -> entity/ -> features, never upward; type-only imports pass.
src/ui/surfaces/stack.tsx > src/entity/entities = uiUpward
src/ui/list.ts > D/example/ui/plugin = uiUpward
src/ui/machinery/value-mark.tsx > src/entity/fields/field-resolution.tsx = uiUpward
src/ui/machinery/value-mark.tsx > D/product/ui/detail.tsx = uiUpward
src/ui/machinery/value-mark.tsx > src/integrations/tanstack-query/cache-tags.ts = uiUpward
src/entity/entities.tsx > D/product/ui/slots = entityUpward
src/entity/list.ts > D/example/ui/plugin = entityUpward
src/entity/entities.tsx >: D/product/ui/slots = -
D/product/ui/slots.tsx > src/entity/entities = -
# ui/ and entity/ stay off domain-shared and domain-contracts values.
src/ui/domain/state-badge.tsx > D/run/shop-rate-limit-wait = uiDomainShared
src/ui/list.ts > D/product/product.contract = uiDomainContract
src/ui/domain/state-badge.tsx >: D/run/shop-rate-limit-wait = -
src/entity/entities.tsx > D/inventory/catalog-grouping = entityDomainShared
src/entity/list.ts > D/product/product.contract = entityDomainContract
D/run/ui/view.tsx > D/run/shop-rate-limit-wait = -
# Production code never imports test helpers or fixture modules.
src/lib/prod.ts > S/testing/mock-db = prodTestHelper
D/product/server/repo/crud.ts > D/product/server/repo/crud.fixtures.ts = prodTestHelper
src/ui/surfaces/stack.tsx > src/lib/test/render.ts = prodTestHelper
`;

function sourceFile(path: string) {
  const file = path
    .replace(/^D\//u, "src/domains/")
    .replace(/^S\//u, "src/server/")
    .replace(/^src\//u, web + "/");
  return /\.tsx?$/u.test(file) ? file : file + ".ts";
}

function importPath(from: string, to: string, index: number) {
  if (index % 3 === 0)
    return "~/" + to.slice(web.length + 1).replace(/\.tsx?$/u, "");
  if (index % 3 === 1) return "#web/src/" + to.slice(web.length + 1);
  const relative = posix.relative(posix.dirname(from), to);
  return relative.startsWith(".") ? relative : "./" + relative;
}

const matrix = CASES.trim()
  .split("\n")
  .filter((line) => !line.startsWith("#"));

test.each([">", ">:"])("enforces the layer matrix for %s imports", (kind) => {
  fixture((root) => {
    const sources = new Map<string, string[]>();
    const expected: string[] = [];
    for (const [index, line] of matrix.entries()) {
      const match = /^(\S+) (>:?) (\S+) = (\S+)$/u.exec(line);
      assert.ok(match, `malformed case: ${line}`);
      const [, importer = "", arrow, target = "", outcome] = match;
      if (arrow !== kind) continue;
      const from = sourceFile(importer);
      const to = sourceFile(target);
      const specifier = JSON.stringify(importPath(from, to, index));
      const alias = `Binding${index}`;
      const declaration =
        kind === ">:"
          ? index % 2 === 0
            ? `import type { Row as ${alias} } from ${specifier};`
            : `import { type Row as ${alias} } from ${specifier};`
          : index % 3 === 0
            ? `export { value as ${alias} } from ${specifier};`
            : index % 3 === 1
              ? `void import(${specifier});`
              : `import { value as ${alias} } from ${specifier};`;
      const imports = sources.get(from) ?? [];
      imports.push(declaration);
      sources.set(from, imports);
      if (!sources.has(to)) sources.set(to, []);
      if (outcome !== "-") expected.push(`${from} -> ${to}`);
    }
    for (const [file, imports] of sources) {
      write(
        root,
        file,
        [
          ...imports,
          "export const value = 1;",
          "export type Row = number;",
        ].join("\n"),
      );
    }
    const findings = fallow(root, "architecture");
    assert.ok(
      findings.every((finding) => finding.rule === "boundary-violation"),
    );
    assert.deepEqual(
      findings
        .map(({ details }) => `${details.from_path} -> ${details.to_path}`)
        .sort(),
      expected.sort(),
    );
  });
});

test.each(["value", "type"])(
  "keeps Worker WASM out of client %s imports",
  (binding) => {
    fixture((root) => {
      for (const name of ["wasm", "wasm-media", "wasm-html", "wasm-capture"])
        write(
          root,
          `${web}/server/${name}.ts`,
          "export type Row = number; export const value = 1;",
        );
      const specifiers = [
        "@cubby/recipebridge/media",
        "@cubby/recipebridge/html",
        "~/server/wasm",
        "~/server/wasm-media",
        "~/server/wasm-html",
        "~/server/wasm-capture",
        "#web/src/server/wasm.ts",
        "../../../server/wasm",
      ];
      const lines = specifiers.map((specifier, index) =>
        binding === "type"
          ? `import type { Row as Binding${index} } from "${specifier}";`
          : `import { value as Binding${index} } from "${specifier}";`,
      );
      const client = `${web}/domains/recipe/ui/view.tsx`;
      const scraper = `${web}/server/clients/scraper.ts`;
      write(root, client, lines.join("\n"));
      write(root, scraper, lines.slice(0, -1).join("\n"));
      startWeb(root, [client, scraper]);
      const findings = fallow(root, "architecture");
      assert.ok(findings.every(({ location }) => location.path === client));
      assert.deepEqual(
        new Set(
          findings
            .filter(({ rule }) => rule === "boundary-violation")
            .map(({ details }) => details.to_path),
        ),
        new Set(
          ["wasm", "wasm-media", "wasm-html", "wasm-capture"].map(
            (name) => `${web}/server/${name}.ts`,
          ),
        ),
      );
      assert.deepEqual(
        findings
          .filter(({ rule }) => rule === "policy-violation")
          .map(({ location, details }) => [location.line, details.rule_id]),
        [
          [1, "wasm"],
          [2, "wasm"],
        ],
      );
    });
  },
);

test("guards conditional HTTP aliases and integration setup while allowing type imports", () => {
  fixture((root) => {
    const repo = `${web}/domains/wish/server/repo.ts`;
    const helper = `${web}/lib/auth-guard.ts`;
    const setup = "apps/web/tooling/test/integration-global-setup.ts";
    const source =
      'import { guard } from "#web/guard-session-boundary"; void guard;';
    write(
      root,
      repo,
      [
        source,
        'import type { Guard } from "#web/guard-session-boundary";',
        'import { value as otherRepo } from "../../product/server/repo/crud";',
        'import { value as dbHelper } from "~/server/db/helpers";',
        'import { z } from "zod";',
        "export type Local = Guard; void [z, otherRepo, dbHelper];",
      ].join("\n"),
    );
    write(root, helper, source);
    write(
      root,
      setup,
      'import { value } from "~/env";\nimport type { Setup } from "~/server/http/setup-type";\nexport type Local = Setup; void value;',
    );
    write(
      root,
      `${web}/env.ts`,
      "export const value = 1; export type Env = number;",
    );
    write(
      root,
      `${web}/domains/product/server/repo/crud.ts`,
      "export const value = 1;",
    );
    write(root, `${web}/server/db/helpers.ts`, "export const value = 1;");
    write(
      root,
      `${web}/lib/guard-session-boundary.d.ts`,
      "export type Guard = string; export const guard: Guard;",
    );
    write(
      root,
      `${web}/server/http/guard-session.boundary.ts`,
      "export type Guard = string; export const guard: Guard = 'ok';",
    );
    write(
      root,
      `${web}/server/http/setup-type.ts`,
      "export type Setup = number;",
    );
    startWeb(root, [repo, helper]);
    const findings = fallow(root, "architecture");
    assert.ok(
      findings.every(
        ({ location }) => location.path === repo || location.path === setup,
      ),
    );
    assert.deepEqual(
      findings
        .filter(({ rule }) => rule === "policy-violation")
        .map(({ location, details }) => [
          location.path,
          location.line,
          details.rule_id,
        ]),
      [[repo, 1, "guard"]],
    );
    assert.deepEqual(
      findings
        .filter(({ location }) => location.path === setup)
        .map(({ rule, details }) => [rule, details.to_path]),
      [["boundary-violation", `${web}/env.ts`]],
    );
  });
});

test("enforces banned imports with the same owner exceptions as the source tree", () => {
  fixture((root) => {
    const surface = [
      'import { Dialog as Modal } from "@base-ui/react";',
      'import { DialogTrigger, AlertDialog } from "@base-ui/react";',
      'import * as BaseUI from "@base-ui/react";',
      'export { Dialog as Panel } from "@base-ui/react";',
      'export * from "@base-ui/react/dialog";',
      'void import("@base-ui/react/dialog");',
      'const required = require("@base-ui/react/dialog");',
      'import { Button } from "@base-ui/react/button";',
    ].join("\n");
    const policyCases = [
      [
        `${web}/widget.tsx`,
        surface,
        [
          "1:dialog",
          "3:dialog",
          "3:picker",
          "4:dialog",
          "5:dialog",
          "5:dialog-path",
          "5:picker",
          "6:dialog",
          "6:dialog-path",
          "6:picker",
          "7:dialog",
          "7:dialog-path",
          "7:picker",
        ],
      ],
      [
        `${web}/ui/surfaces/overlay.tsx`,
        'import { Dialog } from "@base-ui/react";\nexport { Dialog } from "@base-ui/react/dialog";\nexport { Dialog as PrimDialog } from "~/ui/primitives/dialog";\nexport { Sheet } from "~/ui/primitives/sheet";',
        [],
      ],
      [
        `${web}/dialog-caller.tsx`,
        'import { DialogTrigger } from "~/ui/primitives/dialog";\nimport { Dialog } from "~/ui/primitives/dialog";\nimport { Sheet } from "~/ui/primitives/sheet";\nexport const x = [DialogTrigger, Dialog, Sheet];',
        ["2:dialog-primitive", "3:dialog-primitive"],
      ],
      [
        `${web}/field.tsx`,
        'import { Select } from "@base-ui/react";\nimport { Combobox } from "@base-ui/react/combobox";',
        ["1:picker", "2:picker", "2:picker-path"],
      ],
      [
        `${web}/ui/forms/picker.tsx`,
        'import { Select } from "@base-ui/react";',
        [],
      ],
      [
        `${web}/ui/primitives/select.tsx`,
        'import { Select } from "@base-ui/react";',
        [],
      ],
      [
        `${web}/route-view.tsx`,
        'export * from "#web/route-page/widget";\nexport * from "#web/route-chrome";',
        ["1:route", "2:chrome"],
      ],
      [
        `${web}/routes/view.tsx`,
        'export * from "#web/route-page/widget";\nexport * from "#web/route-chrome";',
        [],
      ],
      [
        `${web}/define.tsx`,
        "export const result = defineContract();",
        ["1:operations"],
      ],
      [
        `${web}/server/pool.ts`,
        'import { Pool } from "pg";\nimport type { Pool as PoolType } from "pg";\nimport pg from "pg";\nexport const p = new pg.Pool();',
        ["1:pool", "4:pool-call"],
      ],
      [
        `${web}/server/db.ts`,
        'import { Pool } from "pg";\nimport pg from "pg";\nexport const p = [Pool, new pg.Pool()];',
        [],
      ],
      [
        "apps/web/tooling/db/postgres-pool.ts",
        'import { Pool } from "pg";',
        [],
      ],
      [
        `${web}/domains/example/server/operations/direct-sql.ts`,
        'import { eq } from "drizzle-orm";\nimport type { SQL } from "drizzle-orm";\nexport type Q = SQL;\nexport const x = eq;',
        ["1:operations-drizzle"],
      ],
      [
        `${web}/domains/example/server/policy/direct-sql.ts`,
        'import { sql } from "drizzle-orm";\nimport type { SQL } from "drizzle-orm";\nexport type Q = SQL;\nexport const x = sql;',
        ["1:policy-drizzle"],
      ],
      [
        `${web}/lib/specs.ts`,
        'import { test } from "vite-plus/test";\nimport { fixture } from "@cubby/schemas/testing";',
        ["1:tests", "2:tests"],
      ],
      [
        `${web}/lib/specs.test.ts`,
        'import { test } from "vitest";\nimport "drizzle-seed";',
        ["2:seed"],
      ],
      [
        `${web}/lib/specs.fixtures.ts`,
        'import { fixture } from "@cubby/schemas/testing";\nimport "drizzle-seed";',
        ["2:seed"],
      ],
      [
        `${web}/server/testing/mock-db.ts`,
        'import { test } from "vitest";',
        [],
      ],
      [
        "apps/web/tooling/use-testing.ts",
        'import { fixture } from "@cubby/schemas/testing";',
        [],
      ],
      [
        `${web}/icon.tsx`,
        'import { icons } from "@iconify-json/ph";',
        ["1:icons"],
      ],
      [
        "apps/web/generator/icons.ts",
        'import { icons } from "@iconify-json/ph";',
        [],
      ],
      [
        `${web}/feature.tsx`,
        'import { ToggleGroup } from "~/ui/primitives/toggle-group";',
        ["1:toggle"],
      ],
      [
        `${web}/domains/system/ui/ui-catalog/layer-primitives.tsx`,
        'import { ToggleGroup } from "~/ui/primitives/toggle-group";',
        [],
      ],
      [
        `${web}/server/entity-kernel/repo/writer.ts`,
        'import { generateShortcode as generate } from "@cubby/schemas/values/shortcode";',
        ["1:shortcode"],
      ],
      [
        `${web}/server/entity-kernel/repo/entity-identity-writer.ts`,
        'import { generateShortcode } from "@cubby/schemas/values/shortcode";',
        [],
      ],
    ] as const;
    for (const [path, code] of policyCases) write(root, path, code);
    startWeb(
      root,
      policyCases.map(([path]) => path),
    );
    const findings = fallow(root, "architecture");
    assert.ok(findings.every(({ rule }) => rule === "policy-violation"));
    assert.deepEqual(
      findings
        .map(
          ({ location, details }) =>
            `${location.path}:${location.line}:${details.rule_id}`,
        )
        .sort(),
      policyCases
        .flatMap(([path, , expected]) =>
          expected.map((finding) => `${path}:${finding}`),
        )
        .sort(),
    );
  });
});

test("detects unreachable files, unused dependencies, static cycles and duplicate export aliases", () => {
  fixture((root) => {
    write(
      root,
      "package.json",
      JSON.stringify({
        name: "fixture",
        private: true,
        scripts: { start: "node tools/start.ts" },
        dependencies: { unused: "1.0.0" },
      }),
    );
    write(
      root,
      "tools/start.ts",
      'import { a } from "./a.ts"; console.log(a);',
    );
    write(
      root,
      "tools/a.ts",
      'import { b } from "./b.ts"; export const a = () => b; export { a as alias };',
    );
    write(
      root,
      "tools/b.ts",
      'import { a } from "./a.ts"; export const b = () => a;',
    );
    write(root, "tools/orphan.ts", 'export const orphan = "fixture";');
    const findings = [
      ...fallow(root, "dead-code"),
      ...fallow(root, "architecture"),
    ];
    for (const [rule, path] of [
      ["unused-file", "tools/orphan.ts"],
      ["unused-dependency", "package.json"],
      ["circular-dependency", "tools/a.ts"],
      ["duplicate-export-alias", "tools/a.ts"],
    ]) {
      assert.ok(
        findings.some(
          (finding) => finding.rule === rule && finding.location.path === path,
        ),
        `${rule}: ${JSON.stringify(findings)}`,
      );
    }
  });
});

test("D_OPERATIONS_SQL_RATCHET stays sorted, unique, and free of stale entries", () => {
  const sorted = [...D_OPERATIONS_SQL_RATCHET].sort();
  assert.deepEqual(
    [...D_OPERATIONS_SQL_RATCHET],
    sorted,
    "Keep D_OPERATIONS_SQL_RATCHET sorted alphabetically.",
  );
  assert.equal(
    new Set(D_OPERATIONS_SQL_RATCHET).size,
    D_OPERATIONS_SQL_RATCHET.length,
    "D_OPERATIONS_SQL_RATCHET must not contain duplicate entries.",
  );

  const importPattern =
    /(?:^|\n)\s*(?:import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/gu;
  const stale: string[] = [];
  for (const rel of D_OPERATIONS_SQL_RATCHET) {
    const abs = join(repo, web, rel);
    if (!existsSync(abs)) {
      stale.push(`${rel} (file missing)`);
      continue;
    }
    const text = readFileSync(abs, "utf8");
    let hasSqlOrTableValueImport = false;
    for (const match of text.matchAll(importPattern)) {
      const clause = match[2] ?? "";
      const named = /\{([\s\S]*)\}/u.exec(clause)?.[1];
      const isTypeOnly =
        Boolean(match[1]) ||
        (named !== undefined &&
          named
            .replace(/\/\*[\s\S]*?\*\//gu, "")
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
            .every((part) => part.startsWith("type ")));
      if (isTypeOnly) continue;
      const spec = match[3] ?? "";
      if (
        spec === "drizzle-orm" ||
        spec.startsWith("drizzle-orm/") ||
        /^~\/server\/generated\/(?:declared-edges|entity-edges|entity-table-definitions|entity-tables|identity-storage-tables)\.gen$/u.test(
          spec,
        ) ||
        /^~\/server\/db\/(?:schema|database-runtime|tables\/|.*schema.*|.*tables.*|helpers\/(?!core$|deadlock-retry$))/u.test(
          spec,
        )
      ) {
        hasSqlOrTableValueImport = true;
        break;
      }
    }
    if (!hasSqlOrTableValueImport) stale.push(rel);
  }
  assert.deepEqual(
    stale,
    [],
    `Stale entries in D_OPERATIONS_SQL_RATCHET no longer value-import drizzle-orm, db-tables, or generated-db (remove them from fallow.config.ts):\n${stale.join("\n")}`,
  );
});
