import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, test } from "vite-plus/test";
import { fileURLToPath } from "node:url";

const repoRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const fixtureDirectory = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

interface OxlintLabel {
  span: { line: number };
}

interface OxlintDiagnostic {
  filename: string;
  code: string;
  labels: OxlintLabel[];
}

interface OxlintOutput {
  diagnostics: OxlintDiagnostic[];
}

function linesByCode(diagnostics: readonly OxlintDiagnostic[]) {
  const byCode = new Map<string, number[]>();
  for (const diagnostic of diagnostics) {
    const lines = byCode.get(diagnostic.code) ?? [];
    lines.push(diagnostic.labels[0]?.span.line ?? 0);
    byCode.set(diagnostic.code, lines);
  }
  return byCode;
}

function runOxlint(
  fixturePath: string | string[],
  configuration = "vite.config.ts",
): OxlintDiagnostic[] {
  const result = spawnSync(
    process.execPath,
    [
      join(repoRoot, "node_modules/vite-plus/bin/vp"),
      "lint",
      "--config",
      configuration,
      "--format",
      "json",
      ...[fixturePath].flat(),
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );

  assert.equal(result.signal, null, result.stderr);
  assert.ok(
    result.status === 0 || result.status === 1,
    `Oxlint exited ${result.status}: ${result.stderr}`,
  );
  const output: OxlintOutput = JSON.parse(result.stdout);
  return output.diagnostics;
}

function fixtureFilename(fixtureName: string): string {
  return fixtureName.endsWith(".tsx.txt")
    ? fixtureName.replace(/\.txt$/, "")
    : fixtureName.replace(/\.txt$/, ".ts");
}

// Each scope shares one CLI process; diagnostic filenames keep assertions
// independent while the scoped files still exercise the real override globs.
const fixtureRuns = new Map<string, OxlintDiagnostic[]>();
const fixtureRoots: string[] = [];
beforeAll(() => {
  for (const [scope, root] of [
    ["global", tmpdir()],
    ["scoped", join(repoRoot, "apps/web/src/server")],
    ["domain", join(repoRoot, "apps/web/src/domains/product/server")],
  ] as const) {
    const directory = realpathSync(mkdtempSync(join(root, ".lint-fixture-")));
    fixtureRoots.push(directory);
    const files = readdirSync(fixtureDirectory).filter(
      (file) =>
        file.endsWith(".txt") &&
        (scope === "global" ||
          file.startsWith("require-soft-delete-filter-") ||
          file === "no-ordinary-dialog-relative.txt" ||
          file === "no-ad-hoc-order-key.txt" ||
          file === "no-inline-display-format.txt" ||
          file === "no-swallowed-catch.txt"),
    );
    const paths = files.map((file) => {
      const path = join(directory, fixtureFilename(file));
      writeFileSync(path, readFileSync(join(fixtureDirectory, file), "utf8"));
      return path;
    });
    const diagnostics = runOxlint(paths);
    assert.ok(
      diagnostics.length > 0,
      `${scope} lint run must report known violations`,
    );
    assert.ok(
      diagnostics.every((diagnostic) =>
        paths.includes(realpathSync(resolve(repoRoot, diagnostic.filename))),
      ),
    );
    for (const [index, file] of files.entries())
      fixtureRuns.set(
        `${scope}:${file}`,
        diagnostics.filter(
          (diagnostic) =>
            realpathSync(resolve(repoRoot, diagnostic.filename)) ===
            paths[index],
        ),
      );
  }
}, 30_000);
afterAll(() => {
  for (const directory of fixtureRoots)
    rmSync(directory, { recursive: true, maxRetries: 5 });
});

function lintFixture(ruleName: string, fixtureName: string, plugin = "cubby") {
  return fixtureRuns
    .get(`global:${fixtureName}`)!
    .filter((diagnostic) => diagnostic.code === `${plugin}(${ruleName})`);
}

test("layout guardrails catch narrow-container hazards in their configured scopes", () => {
  const source = join(repoRoot, "apps/web/src");
  const ui = mkdtempSync(join(source, "ui/.lint-fixture-"));
  const app = mkdtempSync(join(source, "domains/.lint-fixture-"));
  fixtureRoots.push(ui, app);
  const fixture = readFileSync(
    join(fixtureDirectory, "cubby-layout.tsx.txt"),
    "utf8",
  );
  const catalog = join(ui, "ui-catalog");
  mkdirSync(catalog);
  const files = [
    join(ui, "layout.tsx"),
    join(ui, "layout.test.tsx"),
    join(catalog, "layout.tsx"),
    join(app, "layout.tsx"),
  ] as const;
  for (const file of files) writeFileSync(file, fixture);
  const diagnostics = runOxlint([...files]);
  const lines = (rule: string, file: string) =>
    diagnostics
      .filter(
        (entry) =>
          entry.code === `cubby(${rule})` &&
          resolve(repoRoot, entry.filename) === file,
      )
      .map((entry) => entry.labels[0]?.span.line)
      .sort((left, right) => (left ?? 0) - (right ?? 0));
  const [primitive, testFile, catalogFile, domainFile] = files;
  const flex = "no-flex-wrap-zero-basis";
  const grid = "no-viewport-grid-in-ui";
  assert.deepEqual(lines(flex, primitive), [6, 8]);
  assert.deepEqual(lines(flex, domainFile), [6, 8]);
  assert.deepEqual(lines(flex, testFile), []);
  assert.deepEqual(lines(grid, primitive), [3, 4, 16]);
  for (const file of [testFile, catalogFile, domainFile])
    assert.deepEqual(lines(grid, file), []);
});

/** Scoped fixtures must match apps/web/src/server overrides in the real config. */
function lintScopedFixture(
  ruleName: string,
  fixtureName: string,
  plugin = "cubby",
) {
  const matching = (scope: string) =>
    fixtureRuns
      .get(`${scope}:${fixtureName}`)!
      .filter((diagnostic) => diagnostic.code === `${plugin}(${ruleName})`);
  const platform = matching("scoped");
  const diagnosticLines = (items: readonly OxlintDiagnostic[]) =>
    items
      .map((diagnostic) => diagnostic.labels[0]?.span.line ?? 0)
      .sort((left, right) => left - right);
  assert.deepEqual(
    diagnosticLines(matching("domain")),
    diagnosticLines(platform),
    fixtureName,
  );
  return platform;
}

test("inline display formats are rejected in handwritten app code", () => {
  const fixture = "no-inline-display-format.txt";
  const rule = "no-inline-display-format";
  assert.deepEqual(
    lintScopedFixture(rule, fixture)
      .map((diagnostic) => diagnostic.labels[0]?.span.line)
      .sort((left, right) => (left ?? 0) - (right ?? 0)),
    [1, 2, 3, 4, 9, 10, 11, 12],
  );
  assert.deepEqual(lintFixture(rule, fixture), []);
});

test("order and tracking numbers are cleaned only by their shared normalizers", () => {
  assert.deepEqual(
    lintScopedFixture("no-ad-hoc-order-key", "no-ad-hoc-order-key.txt")
      .map((diagnostic) => diagnostic.labels[0]?.span.line)
      .sort((left, right) => (left ?? 0) - (right ?? 0)),
    [2, 3, 4, 5, 6, 7],
  );
});

test("swallowed catch checks honor scoped comments and conditional exits", () => {
  const diagnostics = lintScopedFixture(
    "no-swallowed-catch",
    "no-swallowed-catch.txt",
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [6, 12, 17, 30],
  );
});

test("raw enum values in Drizzle SQL are rejected", () => {
  // The rule is global, so an OS-tmpdir fixture runs it; a fixture under
  // apps/web/src/server races the generator's import-boundary scan in CI.
  const diagnostics = lintFixture(
    "no-raw-enum-literal-in-sql",
    "no-raw-enum-literal-in-sql.txt",
    "cubby",
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [2, 6],
  );
});

test("record-set query expansion is rejected in repositories", () => {
  const root = join(repoRoot, "apps", "web", "src", "server");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const repo = join(directory, "repo");
  mkdirSync(repo);
  const fixture = join(repo, "fixture.ts");
  writeFileSync(
    fixture,
    readFileSync(
      join(fixtureDirectory, "no-record-set-query-expansion.txt"),
      "utf8",
    ),
  );
  try {
    const diagnostics = runOxlint(fixture).filter(
      (diagnostic) => diagnostic.code === "cubby(sql-parameter-shape)",
    );
    assert.deepEqual(
      diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
      [2, 3, 6],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("sql array interpolation requires typed helpers", () => {
  const diagnostics = lintFixture(
    "sql-parameter-shape",
    "no-unsafe-sql-array-interpolation.txt",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [7, 8],
  );
});

test("only the operation cache may call TanStack invalidation directly", () => {
  const diagnostics = lintFixture(
    "no-restricted-properties",
    "no-direct-query-invalidation.txt",
    "eslint",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [5, 6],
  );
});

test("Drizzle exists() over a soft-deletable table with no guard is rejected", () => {
  const diagnostics = lintScopedFixture(
    "require-soft-delete-filter",
    "require-soft-delete-filter-missing-drizzle-exists.txt",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [9],
  );
});

test("moved table definitions retain soft-delete enforcement through shared factories", () => {
  for (const fixture of [
    "require-soft-delete-filter-external-identifier.txt",
    "require-soft-delete-filter-generated-task.txt",
  ]) {
    const diagnostics = lintScopedFixture(
      "require-soft-delete-filter",
      fixture,
    );
    assert.deepEqual(
      diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
      [9],
      fixture,
    );
  }
});

test("a raw sql EXISTS over a soft-deletable table with no guard is rejected", () => {
  const diagnostics = lintScopedFixture(
    "require-soft-delete-filter",
    "require-soft-delete-filter-missing-sql-template.txt",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [6],
  );
});

test("an includes-deleted audit comment opts an EXISTS subquery out", () => {
  const diagnostics = lintScopedFixture(
    "require-soft-delete-filter",
    "require-soft-delete-filter-audited-comment.txt",
  );

  assert.deepEqual(diagnostics, []);
});

test("a notDeleted() predicate inside the subquery satisfies the guard", () => {
  const diagnostics = lintScopedFixture(
    "require-soft-delete-filter",
    "require-soft-delete-filter-notdeleted-present.txt",
  );

  assert.deepEqual(diagnostics, []);
});

// Primitive paths are checked for static imports and re-exports.
test("ordinary dialogs cannot bypass Overlay but triggers and confirmations remain available", () => {
  const diagnostics = lintFixture(
    "no-restricted-imports",
    "no-ordinary-dialog-bypass.txt",
    "eslint",
  );
  assert.deepEqual(
    [
      ...new Set(diagnostics.map(({ labels }) => labels[0]?.span.line ?? 0)),
    ].sort((left, right) => left - right),
    [1, 2, 3, 4, 10],
  );
});

// Reuse the scoped harness so parallel Fallow scans exclude the temporary file.
test("relative dialog imports resolve against the caller", () => {
  const diagnostics = lintScopedFixture(
    "no-restricted-imports",
    "no-ordinary-dialog-relative.txt",
    "eslint",
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [1, 2],
  );
});

test("ui and clipboard rules reject unmigrated patterns", () => {
  const root = join(repoRoot, "apps", "web", "src");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const fixture = join(directory, "fixture.tsx");
  writeFileSync(
    fixture,
    readFileSync(join(fixtureDirectory, "cubby-ui-rules.tsx.txt"), "utf8"),
  );
  try {
    const byCode = linesByCode(runOxlint(fixture));
    assert.deepEqual(
      byCode.get("eslint(no-restricted-properties)"),
      [8, 9, 10],
    );
    assert.deepEqual(byCode.get("cubby(no-dark-variant)"), [12]);
    assert.deepEqual(byCode.get("cubby(prefer-size-utility)"), [12]);
    assert.deepEqual(byCode.get("cubby(no-inline-rgba-shadow)"), [12]);
    assert.deepEqual(byCode.get("cubby(no-hardcoded-color-class)"), [12]);
    assert.deepEqual(byCode.get("cubby(no-arbitrary-spacing)"), [12]);
    assert.deepEqual(byCode.get("cubby(no-arbitrary-text-size)"), [12]);
    assert.deepEqual(byCode.get("react(forbid-elements)"), [13]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("server safety and boundary rules reject intervals, raw pools, RQB objects, flat RQB reads, and unparenthesized OR", () => {
  const root = join(repoRoot, "apps", "web", "src", "server");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const fixture = join(directory, "fixture.ts");
  writeFileSync(
    fixture,
    readFileSync(join(fixtureDirectory, "cubby-server-rules.txt"), "utf8"),
  );
  try {
    const byCode = linesByCode(runOxlint(fixture));
    assert.deepEqual(byCode.get("eslint(no-restricted-globals)"), [10]);
    assert.deepEqual(byCode.get("cubby(no-server-process-env-mutation)"), [11]);
    assert.deepEqual(byCode.get("cubby(no-rqb-object-where)"), [12]);
    // Nested `with`/`extras`/spread reads (12, 18, 19) stay on RQB.
    assert.deepEqual(byCode.get("cubby(no-flat-rqb-query)"), [16, 17]);
    assert.deepEqual(byCode.get("eslint(no-restricted-properties)"), [13]);
    assert.deepEqual(byCode.get("cubby(no-hardcoded-sentry-dsn)"), [14]);
    assert.deepEqual(byCode.get("cubby(no-direct-ai-provider-url)"), [15]);
    assert.deepEqual(
      byCode.get("cubby(no-unparenthesized-sql-or-in-and)"),
      [20],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("model ids are named through the registry in code, templates, comments and patterns", () => {
  const root = join(repoRoot, "apps/web/src/server");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const fixture = join(directory, "fixture.test.ts");
  writeFileSync(
    fixture,
    readFileSync(join(fixtureDirectory, "no-model-id-literal.txt"), "utf8"),
  );
  try {
    assert.deepEqual(
      runOxlint(fixture)
        .filter(({ code }) => code === "cubby(no-model-id-literal)")
        .map(({ labels }) => labels[0]?.span.line)
        .sort((a = 0, b = 0) => a - b),
      [3, 4, 5, 6],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hygiene rule rejects spawning pnpm inside tests", () => {
  const root = join(repoRoot, "apps", "web", "tests", "e2e");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const fixture = join(directory, "fixture.spec.ts");
  writeFileSync(
    fixture,
    readFileSync(join(fixtureDirectory, "cubby-test-hygiene.txt"), "utf8"),
  );
  try {
    const byCode = linesByCode(runOxlint(fixture));
    assert.deepEqual(byCode.get("cubby(no-pnpm-in-tests)"), [3]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the purchase agent may import only allowed modules and no ambient state", () => {
  const root = join(repoRoot, "apps/web/src/domains/purchase-agent/server");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  try {
    const fixture = join(directory, "fixture.ts");
    writeFileSync(
      fixture,
      [
        'export { createLogger } from "~/server/observability/log";',
        'export { piTelemetry } from "~/server/observability/pi";',
        'export * from "~/server/observability/native-tracing";',
        'export * from "~/server/observability/worker-sentry";',
        'export * from "./sub/../../x";',
        'export * from "./sub/sibling";',
        'export * from "cubby/agent-skills/../secrets.md?raw";',
        "export const env = (ctx: { env: unknown }) => ctx.env;",
        'export const loop = (ctx: { ["exports"]: unknown }) => ctx["exports"];',
        "export const ambient = () => [process, globalThis, self];",
      ].join("\n"),
    );
    const byCode = linesByCode(runOxlint(fixture));
    const lines = (code: string) =>
      byCode.get(code)?.toSorted((left, right) => left - right);
    assert.deepEqual(lines("eslint(no-restricted-imports)"), [3, 4, 5, 7]);
    assert.deepEqual(lines("eslint(no-restricted-properties)"), [8, 9]);
    assert.deepEqual(lines("eslint(no-restricted-globals)"), [10, 10, 10]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("index barrels cannot re-export from other files", () => {
  const root = join(repoRoot, "apps/web/src/server/generic");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  try {
    const fixture = join(directory, "index.ts");
    writeFileSync(
      fixture,
      [
        'export { a } from "./a";',
        'export * from "./b";',
        'import type { Row } from "~/domains/product/server/repo/crud";',
        "export type { Row };",
      ].join("\n"),
    );
    const messages = runOxlint(fixture)
      .filter(({ code }) => code === "cubby(no-barrel-reexport)")
      .map(({ labels }) => labels[0]?.span.line ?? 0);
    assert.deepEqual(messages, [1, 2]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("data-ink rules enforce formatting, chart hygiene, table primitives, and SVG bans", () => {
  const root = join(repoRoot, "apps/web/src/domains/product/ui");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const fixture = join(directory, "fixture.tsx");
  writeFileSync(
    fixture,
    readFileSync(
      join(fixtureDirectory, "cubby-data-ink-rules.tsx.txt"),
      "utf8",
    ),
  );
  try {
    const byCode = linesByCode(runOxlint(fixture));
    assert.deepEqual(byCode.get("cubby(no-raw-table-primitive)"), [1]);
    assert.deepEqual(byCode.get("cubby(no-raw-to-fixed)"), [5]);
    assert.deepEqual(byCode.get("cubby(no-dual-y-axis)"), [10]);
    assert.deepEqual(byCode.get("cubby(no-pie-chart)"), [20]);
    assert.deepEqual(byCode.get("cubby(require-chart-card)"), [30]);
    assert.deepEqual(byCode.get("cubby(no-raw-svg-chart)"), [32]);
    assert.deepEqual(
      byCode.get("cubby(no-repeated-matrix-currency)"),
      [46, 50],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("require-chart-card recognizes shared wrapper imports only", () => {
  const root = join(repoRoot, "apps/web/src/domains/product/ui");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const fixture = join(directory, "fixture.tsx");
  const source = [
    'import { ChartCard } from "~/ui/data-ink/chart-card";',
    'import { EChart } from "~/ui/data-ink/echarts";',
    "export function OkChart() {",
    '  return <ChartCard rows={[]} rowsLabel="r"><EChart option={{}} ariaLabel="ok" /></ChartCard>;',
    "}",
  ].join("\n");
  try {
    writeFileSync(fixture, source);
    const hits = runOxlint(fixture).filter(
      ({ code }) => code === "cubby(require-chart-card)",
    );
    assert.deepEqual(hits, []);
    writeFileSync(
      fixture,
      source.replace("~/ui/data-ink/chart-card", "./unrelated"),
    );
    const unrelated = runOxlint(fixture).filter(
      ({ code }) => code === "cubby(require-chart-card)",
    );
    assert.deepEqual(
      unrelated.map(({ labels }) => labels[0]?.span.line),
      [4],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("no-repeated-matrix-currency catches referenced local renderCell functions in JSX and object properties", () => {
  const root = join(repoRoot, "apps/web/src/domains/product/ui");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const fixture = join(directory, "fixture.tsx");
  writeFileSync(
    fixture,
    [
      'import { formatCurrency } from "~/lib/number-format";',
      "const renderCell = (v: number) => formatCurrency(v);",
      "const objCell = (v: number) => formatCurrency(v);",
      "const Matrix = (_p: { getCell: (v: number) => string }) => null;",
      "export const col = { renderCell: objCell };",
      "export const Example = () => <Matrix getCell={renderCell} />;",
    ].join("\n"),
  );
  try {
    const hits = runOxlint(fixture)
      .filter(({ code }) => code === "cubby(no-repeated-matrix-currency)")
      .map(({ labels }) => labels[0]?.span.line ?? 0)
      .sort((a, b) => a - b);
    assert.deepEqual(hits, [2, 3]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("sql-parameter-shape catches CallExpression interpolations inside IN (sql.join(...))", () => {
  const root = join(repoRoot, "apps/web/src/server");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const fixture = join(directory, "fixture.ts");
  writeFileSync(
    fixture,
    [
      'import { sql } from "drizzle-orm";',
      "export const bad = (ids: string[]) => sql`id IN (${sql.join(ids.map((id) => sql`${String(id)}`), sql`, `)})`;",
      "export const badParam = (ids: string[]) => sql`id IN (${sql.join(ids.map((id) => sql`${sql.param(id)}`), sql`, `)})`;",
      "export const okRaw = (cols: string[]) => sql`id IN (${sql.join(cols.map((c) => sql.raw(c)), sql`, `)})`;",
    ].join("\n"),
  );
  try {
    const hits = runOxlint(fixture)
      .filter(({ code }) => code === "cubby(sql-parameter-shape)")
      .map(({ labels }) => labels[0]?.span.line ?? 0)
      .sort((a, b) => a - b);
    assert.deepEqual(hits, [2, 3]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
