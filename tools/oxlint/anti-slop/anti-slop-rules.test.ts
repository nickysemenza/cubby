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
import { afterAll, beforeAll, test } from "vitest";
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

function runOxlint(
  fixturePath: string | string[],
  configuration = ".oxlintrc.json",
): OxlintDiagnostic[] {
  const result = spawnSync(
    process.execPath,
    [
      join(repoRoot, "node_modules/oxlint/bin/oxlint"),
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
  ] as const) {
    const directory = realpathSync(mkdtempSync(join(root, ".lint-fixture-")));
    fixtureRoots.push(directory);
    const files = readdirSync(fixtureDirectory).filter(
      (file) =>
        file.endsWith(".txt") &&
        (scope === "global" ||
          file.startsWith("require-soft-delete-filter-") ||
          file === "native-source-alias.txt" ||
          file === "no-ordinary-dialog-relative.txt"),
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
});
afterAll(() => {
  for (const directory of fixtureRoots)
    rmSync(directory, { recursive: true, maxRetries: 5 });
});

function lintFixture(
  ruleName: string,
  fixtureName: string,
  plugin = "anti-slop",
) {
  return fixtureRuns
    .get(`global:${fixtureName}`)!
    .filter((diagnostic) => diagnostic.code === `${plugin}(${ruleName})`);
}

/** Scoped fixtures must match apps/web/src/server overrides in the real config. */
function lintScopedFixture(
  ruleName: string,
  fixtureName: string,
  plugin = "cubby",
) {
  return fixtureRuns
    .get(`scoped:${fixtureName}`)!
    .filter((diagnostic) => diagnostic.code === `${plugin}(${ruleName})`);
}

test("type assertions need a SAFETY comment unless they narrow to literal types", () => {
  const diagnostics = lintFixture(
    "require-safety-comment-for-type-assertion",
    "require-safety-comment-for-type-assertion.txt",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [6, 6, 7],
  );
});

test("deep module imports are rejected across static, dynamic, type and require forms", () => {
  const diagnostics = lintFixture(
    "no-deep-relative-imports",
    "no-deep-relative-imports.txt",
    "cubby",
  );
  assert.deepEqual(
    diagnostics
      .map((diagnostic) => diagnostic.labels[0]?.span.line)
      .sort((a, b) => (a ?? 0) - (b ?? 0)),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
});

test("application source cannot bypass guards with the native Node source alias", () => {
  const diagnostics = lintScopedFixture(
    "no-deep-relative-imports",
    "native-source-alias.txt",
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line).sort(),
    [1, 2, 3],
  );
  assert.deepEqual(
    lintFixture("no-deep-relative-imports", "native-source-alias.txt", "cubby"),
    [],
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
      (diagnostic) =>
        diagnostic.code === "cubby(no-record-set-query-expansion)",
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
    "no-unsafe-sql-array-interpolation",
    "no-unsafe-sql-array-interpolation.txt",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [7, 8],
  );
});

test("only the operation cache may call TanStack invalidation directly", () => {
  const diagnostics = lintFixture(
    "no-direct-query-invalidation",
    "no-direct-query-invalidation.txt",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [5, 6],
  );
});

test("unsafe helper declarations are rejected everywhere", () => {
  const diagnostics = lintFixture(
    "no-unsafe-identifiers",
    "no-unsafe-identifiers-declaration.txt",
    "cubby",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [1],
  );
});

test("importing an unsafe helper by alias is rejected, and calling the alias is rejected", () => {
  const diagnostics = lintFixture(
    "no-unsafe-identifiers",
    "no-unsafe-identifiers-import-and-call.txt",
    "cubby",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [1, 2],
  );
});

test("namespace imports and member-access calls of unsafe helpers are rejected", () => {
  const diagnostics = lintFixture(
    "no-unsafe-identifiers",
    "no-unsafe-identifiers-member-and-namespace.txt",
    "cubby",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [1, 2, 3],
  );
});

test("importing the test-only identifier module outside test paths is rejected", () => {
  const diagnostics = lintFixture(
    "no-unsafe-identifiers",
    "no-unsafe-identifiers-testing-module-import.txt",
    "cubby",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [1],
  );
});

test("re-exports and non-static module loading of the test-only module are rejected", () => {
  const diagnostics = lintFixture(
    "no-unsafe-identifiers",
    "no-unsafe-identifiers-module-bypass-imports.txt",
    "cubby",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [1, 2, 3, 4, 5],
  );
});

test("computed, destructured, and indirect-module bypasses of unsafe helpers are rejected", () => {
  const diagnostics = lintFixture(
    "no-unsafe-identifiers",
    "no-unsafe-identifiers-adversarial-bypasses.txt",
    "cubby",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [1, 2, 3, 6, 7],
  );
});

test("branded assertions are rejected, including generic, array, and structural forms", () => {
  const diagnostics = lintFixture(
    "no-unsafe-identifiers",
    "no-unsafe-identifiers-branded-assertions.txt",
    "cubby",
  );

  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [6, 7, 8, 10, 12, 14, 16, 18, 20, 22, 25, 28, 31, 32],
  );
});

test("unrelated protocol ids that merely look branded are not classified as branded", () => {
  const diagnostics = lintFixture(
    "no-unsafe-identifiers",
    "no-unsafe-identifiers-allowed-unbranded-assertion.txt",
    "cubby",
  );

  assert.deepEqual(diagnostics, []);
});

// `branded-assertion`'s cross-file provenance walk (an asserted-to type imported
// from another module, itself branded at its declaration site) is documented,
// accepted non-coverage: a single-file oxlint rule cannot see another file's AST.
// The deleted `check-unsafe-identifiers.ts` fixtures `brand-provenance-source.txt`
// / `brand-provenance-consumer.txt` exercised exactly that cross-file case (4
// violations) and are deleted rather than ported — see docs/agents/validation.md.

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
  const diagnostics = lintScopedFixture(
    "require-soft-delete-filter",
    "require-soft-delete-filter-external-identifier.txt",
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [9],
  );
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

// Imported names, not local aliases or JSX spelling, define the boundary.
test("ordinary dialogs cannot bypass Overlay but triggers and confirmations remain available", () => {
  const diagnostics = lintFixture(
    "no-ordinary-dialog-bypass",
    "no-ordinary-dialog-bypass.txt",
    "cubby",
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [1, 2, 3, 4, 5, 6, 7, 8, 13, 14, 15],
  );
});

// Reuse the scoped harness so parallel Knip scans exclude the temporary file.
test("relative dialog imports resolve against the caller", () => {
  const diagnostics = lintScopedFixture(
    "no-ordinary-dialog-bypass",
    "no-ordinary-dialog-relative.txt",
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.labels[0]?.span.line),
    [1, 2, 3],
  );
});

test("ui, react-query, and clipboard rules reject unmigrated patterns", () => {
  const root = join(repoRoot, "apps", "web", "src");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const fixture = join(directory, "fixture.tsx");
  writeFileSync(
    fixture,
    readFileSync(join(fixtureDirectory, "cubby-ui-rules.tsx.txt"), "utf8"),
  );
  try {
    const byCode = new Map<string, number[]>();
    for (const d of runOxlint(fixture)) {
      const list = byCode.get(d.code) ?? [];
      list.push(d.labels[0]?.span.line ?? 0);
      byCode.set(d.code, list);
    }
    assert.deepEqual(byCode.get("cubby(no-unstable-hook-default)"), [2]);
    assert.deepEqual(byCode.get("cubby(require-use-queries-combine)"), [3]);
    assert.deepEqual(byCode.get("cubby(no-direct-clipboard-write)"), [12]);
    assert.deepEqual(byCode.get("cubby(no-direct-column-layout)"), [13, 14]);
    assert.deepEqual(byCode.get("cubby(no-dark-variant)"), [16]);
    assert.deepEqual(byCode.get("cubby(prefer-size-utility)"), [16]);
    assert.deepEqual(byCode.get("cubby(no-inline-rgba-shadow)"), [16]);
    assert.deepEqual(byCode.get("cubby(no-hardcoded-color-class)"), [16]);
    assert.deepEqual(byCode.get("cubby(no-raw-kbd)"), [17]);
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
    const byCode = new Map<string, number[]>();
    for (const d of runOxlint(fixture)) {
      const list = byCode.get(d.code) ?? [];
      list.push(d.labels[0]?.span.line ?? 0);
      byCode.set(d.code, list);
    }
    assert.deepEqual(byCode.get("cubby(no-server-set-interval)"), [10]);
    assert.deepEqual(byCode.get("cubby(no-server-process-env-mutation)"), [11]);
    assert.deepEqual(byCode.get("cubby(no-suggestion-table-insert)"), [12]);
    assert.deepEqual(byCode.get("cubby(no-rqb-object-where)"), [13]);
    // Nested `with`/`extras`/spread reads (13, 19, 20) stay on RQB.
    assert.deepEqual(byCode.get("cubby(no-flat-rqb-query)"), [17, 18]);
    assert.deepEqual(byCode.get("cubby(no-raw-pg-pool)"), [14]);
    assert.deepEqual(byCode.get("cubby(no-hardcoded-sentry-dsn)"), [15]);
    assert.deepEqual(byCode.get("cubby(no-direct-ai-provider-url)"), [16]);
    assert.deepEqual(
      byCode.get("cubby(no-unparenthesized-sql-or-in-and)"),
      [21],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hygiene rules reject skipped/retried tests, worker-splitting test.use, and spawning pnpm", () => {
  const root = join(repoRoot, "apps", "web", "tests", "e2e");
  const directory = mkdtempSync(join(root, ".lint-fixture-"));
  const fixture = join(directory, "fixture.spec.ts");
  writeFileSync(
    fixture,
    readFileSync(join(fixtureDirectory, "cubby-test-hygiene.txt"), "utf8"),
  );
  try {
    const byCode = new Map<string, number[]>();
    for (const d of runOxlint(fixture)) {
      const list = byCode.get(d.code) ?? [];
      list.push(d.labels[0]?.span.line ?? 0);
      byCode.set(d.code, list);
    }
    assert.deepEqual(byCode.get("cubby(no-disabled-or-retried-tests)"), [7, 8]);
    assert.deepEqual(byCode.get("cubby(no-e2e-worker-scoped-use)"), [9]);
    assert.deepEqual(byCode.get("cubby(no-pnpm-in-tests)"), [11]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
