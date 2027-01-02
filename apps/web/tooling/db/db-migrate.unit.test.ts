import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import {
  closeMigrationPoolBounded,
  migrateDatabase,
  pendingLockTargets,
  refreshSearchedSpend,
  resolveActivePostTxIndexes,
  transactionalIndexStatement,
} from "./db-migrate";

it("removes only the index concurrency modifier, preserving SQL data", () => {
  expect(transactionalIndexStatement("SELECT 'CONCURRENTLY';")).toBe(
    "SELECT 'CONCURRENTLY';",
  );
  expect(
    transactionalIndexStatement(
      '-- cubby:outside-transaction\nCREATE UNIQUE INDEX CONCURRENTLY "CONCURRENTLY" ON t (v);',
    ),
  ).toBe(
    '-- cubby:outside-transaction\nCREATE UNIQUE INDEX  "CONCURRENTLY" ON t (v);',
  );
  expect(
    transactionalIndexStatement('DROP INDEX CONCURRENTLY "CONCURRENTLY";'),
  ).toBe('DROP INDEX  "CONCURRENTLY";');
});

it("preserves quoted SQL and comments while rewriting later index statements", () => {
  const preserved = [
    `SELECT 'a''; DROP INDEX CONCURRENTLY literal;', "a""; DROP INDEX CONCURRENTLY identifier;";`,
    String.raw`SELECT E'a\'; DROP INDEX CONCURRENTLY escaped;';`,
    String.raw`SELECT E'a'
-- continuation
'\'; DROP INDEX CONCURRENTLY continued;';`,
    `DO $body$ BEGIN RAISE NOTICE $$; DROP INDEX CONCURRENTLY dollar;$$; END $body$;`,
    `/* outer /* nested */ ; DROP INDEX CONCURRENTLY comment; */`,
    `-- ; DROP INDEX CONCURRENTLY line_comment;\r`,
    `SELECT E'normal'\n-- apostrophe '\n;`,
    `SELECT begin atomic FROM t;`,
  ].join("\n");
  const create = `CrEaTe/*a*/UNIQUE -- b\n INDEX/*c*/CONCURRENTLY/*d*/"concurrently" ON t (v);`;
  const drop = `DROP INDEX CONCURRENTLY\tIF EXISTS "concurrently";`;
  expect(
    transactionalIndexStatement([preserved, create, drop].join("\n")),
  ).toBe(
    [
      preserved,
      create.replace("CONCURRENTLY", ""),
      drop.replace("CONCURRENTLY", ""),
    ].join("\n"),
  );
});

it.each([
  "CREATE INDEX concurrently$archive ON t (v);",
  "DROP INDEX concurrentlyé;",
  'CREATE INDEX "CONCURRENTLY" ON t (v);',
  "CREATE INDEX existing ON t ((coalesce(v, 'CONCURRENTLY')));",
  "REINDEX INDEX CONCURRENTLY existing;",
])("preserves %s", (source) => {
  expect(transactionalIndexStatement(source)).toBe(source);
});

it("recognizes the statement after a SQL-standard routine body", () => {
  const body = `CREATE FUNCTION f(i int) RETURNS int LANGUAGE SQL BEGIN ATOMIC
    SELECT CASE WHEN i = 1 THEN 2 ELSE 3 END;
    SELECT begin atomic FROM t;
    CREATE INDEX CONCURRENTLY nested_idx ON t (v);
    SELECT 4;
  END;`;
  expect(
    transactionalIndexStatement(`${body}\nDROP INDEX CONCURRENTLY old_idx;`),
  ).toBe(`${body}\nDROP INDEX  old_idx;`);
});

// Runner failures: applying the contract past an expand boundary, skipping a
// pending predecessor, accepting changed hashes/unknown receipts, or mutating a
// database already beyond the requested boundary. PostgreSQL is the only fake.
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  roots
    .splice(0)
    .forEach((root) =>
      rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
    );
});

function fixture(failure?: { text: string; code: string; times: number }) {
  let failures = failure?.times ?? 0;
  const migrationsFolder = mkdtempSync(
    join(tmpdir(), "cubby-migration-boundary-"),
  );
  roots.push(migrationsFolder);
  const migrations = [
    ["19700101000001_base", "SELECT 'synthetic_base';"],
    ["19700101000002_expand", "SELECT 'synthetic_expand';"],
    ["19700101000003_contract", "SELECT 'synthetic_contract';"],
  ] as const;
  const statements: string[] = migrations.map(([, text]) => text);
  const entries = migrations.map(([tag, text], index) => {
    const folder = join(migrationsFolder, tag);
    mkdirSync(folder);
    writeFileSync(join(folder, "migration.sql"), text);
    return {
      tag,
      when: (index + 1) * 1000,
      hash: createHash("sha256").update(text).digest("hex"),
    };
  });
  const applied: Array<{
    hash: string;
    created_at: string;
    name: string | undefined;
    has_name: boolean;
  }> = entries.slice(0, 1).map((entry) => ({
    hash: entry.hash,
    created_at: String(entry.when),
    name: entry.tag,
    has_name: true,
  }));
  const writes: string[] = [];
  const rollbacks: string[] = [];
  const executed: string[] = [];
  const client = new Client();
  const queryImpl = async (...args: unknown[]) => {
    const query = z.object({ text: z.string() }).parse(args[0]);
    const text = query.text.trim();
    if (failure?.text === text && failures > 0) {
      failures -= 1;
      throw Object.assign(new Error("Synthetic failure"), {
        code: failure.code,
      });
    }
    let rows: object[] = [];
    if (text.includes("pending_lock_targets")) rows = [];
    else if (text.includes("to_regclass"))
      rows = [{ exists: applied.length > 0 }];
    else if (text.includes("FROM pg_class")) rows = [{ count: 0 }];
    else if (text.includes("information_schema.tables")) rows = [{ exists: 1 }];
    else if (text.includes("pg_catalog.pg_attribute"))
      rows = ["id", "hash", "created_at", "name", "applied_at"].map(
        (column_name) => ({ column_name }),
      );
    else if (
      text.includes("ORDER BY created_at, id") ||
      text.includes("select id, hash, created_at, name")
    )
      rows = [...applied];
    else if (text.includes("order by created_at desc limit 1"))
      rows = applied.slice(-1);
    else if (text === "rollback") rollbacks.push(text);
    else if (
      text !== "begin" &&
      text !== "commit" &&
      text !== "SELECT pg_backend_pid() AS pid" &&
      !text.includes("pg_advisory_xact_lock") &&
      !text.startsWith("SET LOCAL ")
    ) {
      writes.push(text);
      if (statements.includes(text)) executed.push(text);
    }
    return { rows, rowCount: rows.length, command: "", oid: 0, fields: [] };
  };
  client.query = vi.fn(queryImpl);
  return {
    db: drizzle({ client: client, paramsInErrors: true }),
    migrationsFolder,
    entries,
    applied,
    writes,
    rollbacks,
    executed,
  };
}

it("applies every pending predecessor through the exact boundary without executing the contract", async () => {
  const state = fixture();
  state.applied.length = 0;
  await migrateDatabase(state.db, {
    migrationsFolder: state.migrationsFolder,
    through: "19700101000002_expand",
  });
  expect(state.executed).toEqual([
    "SELECT 'synthetic_base';",
    "SELECT 'synthetic_expand';",
  ]);
});

it("rewrites only the modifier in the SQL sent by the migration runner", async () => {
  const state = fixture();
  const folder = "19700101000002_expand";
  const path = join(state.migrationsFolder, folder, "migration.sql");
  const insert = `INSERT INTO t (v) VALUES ('CONCURRENTLY');`;
  const source = `${insert}\nCREATE INDEX CONCURRENTLY idx ON t (v);`;
  writeFileSync(path, source);

  await migrateDatabase(state.db, {
    migrationsFolder: state.migrationsFolder,
    through: folder,
  });

  expect(state.writes).toContain(`${insert}\nCREATE INDEX  idx ON t (v);`);
  expect(readFileSync(path, "utf8")).toBe(source);
});

it.each(["55P03", "40P01"])(
  "rolls back and retries lock contention %s across the pending series",
  async (code) => {
    const failed = "SELECT 'synthetic_contract';";
    const state = fixture({ text: failed, code, times: 1 });
    await migrateDatabase(state.db, {
      migrationsFolder: state.migrationsFolder,
      lockRetryDelayMs: 0,
    });
    expect(state.rollbacks).toEqual(["rollback"]);
    // The whole pending series repeats after the rollback, not just its tail.
    expect(state.executed).toEqual([
      "SELECT 'synthetic_expand';",
      "SELECT 'synthetic_expand';",
      failed,
    ]);
  },
);

it("fails at once on any other migration error, and bounds lock retries", async () => {
  const attempts = async (code: string) => {
    const state = fixture({
      text: "SELECT 'synthetic_expand';",
      code,
      times: Number.POSITIVE_INFINITY,
    });
    await expect(
      migrateDatabase(state.db, {
        migrationsFolder: state.migrationsFolder,
        lockRetryDelayMs: 0,
      }),
    ).rejects.toThrow("Failed query");
    return state.rollbacks.length;
  };
  expect(await attempts("23505")).toBe(1);
  expect(await attempts("55P03")).toBe(6);
});

it("applies a missing predecessor even when a later migration is already recorded", async () => {
  const state = fixture();
  const last = state.entries.at(-1);
  if (!last) throw new Error("Synthetic migration missing");
  state.applied.push({
    hash: last.hash,
    created_at: String(last.when),
    name: last.tag,
    has_name: true,
  });
  await migrateDatabase(state.db, { migrationsFolder: state.migrationsFolder });
  expect(state.executed).toEqual(["SELECT 'synthetic_expand';"]);
});

it.each([
  { name: "unknown exact tag", through: "unknown", change: "unknown" },
  {
    name: "an already later applied prefix",
    through: "19700101000002_expand",
    change: "beyond",
  },
  {
    name: "an unknown legacy receipt",
    through: "19700101000002_expand",
    change: "prefix",
  },
  {
    name: "an edited applied migration hash",
    through: "19700101000002_expand",
    change: "hash",
  },
  {
    name: "an unnamed v1 receipt",
    through: "19700101000002_expand",
    change: "order",
  },
])("refuses $name before any write", async ({ through, change }) => {
  const state = fixture();
  if (change === "beyond")
    state.applied.push(
      ...state.entries.slice(1).map((entry) => ({
        hash: entry.hash,
        created_at: String(entry.when),
        name: entry.tag,
        has_name: true,
      })),
    );
  const firstApplied = state.applied[0];
  if (!firstApplied) throw new Error("Synthetic migration fixture incomplete");
  if (change === "prefix") firstApplied.name = "synthetic-missing-migration";
  if (change === "hash") firstApplied.hash = "synthetic-edited-hash";
  if (change === "order") firstApplied.name = undefined;
  await expect(
    migrateDatabase(state.db, {
      migrationsFolder: state.migrationsFolder,
      through,
    }),
  ).rejects.toThrow(/Refusing to migrate/);
  expect(state.writes).toEqual([]);
});

it("refuses a non-positive or non-finite timeoutMs before touching the database", async () => {
  const state = fixture();
  for (const timeoutMs of [0, -10, Number.POSITIVE_INFINITY, Number.NaN]) {
    await expect(
      migrateDatabase(state.db, {
        migrationsFolder: state.migrationsFolder,
        timeoutMs,
      }),
    ).rejects.toThrow(/timeoutMs must be a positive finite number/);
  }
  expect(state.writes).toEqual([]);
});

it("loads without transitive generated-file imports so db:migrate runs before codegen", () => {
  const migratePath = fileURLToPath(
    new URL("./db-migrate.ts", import.meta.url),
  );
  const repoRoot = resolve(dirname(migratePath), "../../../..");
  const schemasRoot = join(repoRoot, "packages/schemas");
  const schemasPkg = z
    .object({ exports: z.record(z.string(), z.string()) })
    .parse(JSON.parse(readFileSync(join(schemasRoot, "package.json"), "utf8")));

  const resolveExport = (subpath: string): string | null => {
    const exact = schemasPkg.exports[subpath];
    if (exact) return join(schemasRoot, exact);
    for (const [pattern, target] of Object.entries(schemasPkg.exports)) {
      const star = pattern.indexOf("*");
      if (star === -1) continue;
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
        const matched = subpath.slice(
          prefix.length,
          subpath.length - suffix.length,
        );
        return join(schemasRoot, target.replace("*", matched));
      }
    }
    return null;
  };

  const isGeneratedPath = (filePath: string) =>
    filePath.includes("/generated/") ||
    filePath.endsWith(".gen.ts") ||
    filePath.endsWith(".gen");

  const resolveLocal = (fromFile: string, specifier: string): string | null => {
    if (specifier.startsWith("@cubby/schemas/")) {
      return resolveExport(`./${specifier.slice("@cubby/schemas/".length)}`);
    }
    if (!specifier.startsWith(".")) return null;
    const base = resolve(dirname(fromFile), specifier);
    const candidates = [base, `${base}.ts`, join(base, "index.ts")];
    for (const candidate of candidates) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    }
    // Detect ungenerated local targets even on a clean checkout before codegen.
    if (isGeneratedPath(base)) {
      return base.endsWith(".ts") ? base : `${base}.ts`;
    }
    return null;
  };

  const seen = new Set<string>();
  const stack: Array<{ file: string; chain: string[] }> = [
    { file: migratePath, chain: [migratePath] },
  ];
  const generatedChains: string[] = [];
  const importPattern = /(?:from|import)\s+["']([^"']+)["']/gu;

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current.file)) continue;
    seen.add(current.file);
    if (isGeneratedPath(current.file)) {
      generatedChains.push(current.chain.join(" -> "));
      continue;
    }
    const source = readFileSync(current.file, "utf8");
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[1];
      if (!specifier) continue;
      const target = resolveLocal(current.file, specifier);
      if (target) {
        stack.push({ file: target, chain: [...current.chain, target] });
      }
    }
  }

  expect(generatedChains).toEqual([]);
});

it("scopes both SearchDocument branches in refreshSearchedSpend by entityKind to avoid full table scans", async () => {
  const executed: Array<{ text: string; values: unknown[] }> = [];
  const client = new Client();
  client.query = vi.fn(async (...args: unknown[]) => {
    const parsed = z
      .object({ text: z.string(), values: z.array(z.unknown()).optional() })
      .parse(args[0]);
    const values =
      parsed.values ?? (Array.isArray(args[1]) ? (args[1] as unknown[]) : []);
    executed.push({ text: parsed.text, values });
    return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
  });
  const db = drizzle({ client, paramsInErrors: true });

  await refreshSearchedSpend(db);

  expect(executed).toHaveLength(1);
  const { text, values } = executed[0]!;
  const entityKindPredicates = [
    ...text.matchAll(/d\."entityKind" = \$(\d+)/gu),
  ];
  expect(entityKindPredicates).toHaveLength(2);
  const boundKinds = entityKindPredicates.map(
    (match) => values[Number(match[1]) - 1],
  );
  expect(boundKinds).toEqual(["purchase", "vendor"]);
});

it("takes a dropped trigger's table lock up front, before any index builds", () => {
  const targets = pendingLockTargets([
    `CREATE INDEX "synthetic_idx" ON "Indexed" ("id")`,
    `DROP TRIGGER IF EXISTS "synthetic_capture" ON "Captured"`,
    `DROP TRIGGER plain_capture ON public.plain`,
  ]);
  expect(targets.tables).toEqual([`"Captured"`, "public.plain"]);
  expect(targets.shared).toEqual([`"Indexed"`]);
});

it("surfaces pool-close errors and bounds shutdown without hiding a primary migration error", async () => {
  const prevExitCode = process.exitCode;
  try {
    const errors: unknown[] = [];
    const closeFailure = new Error("synthetic pool close failure");
    await expect(
      closeMigrationPoolBounded(
        { end: () => Promise.reject(closeFailure) },
        { onError: (err) => errors.push(err) },
      ),
    ).rejects.toThrow("synthetic pool close failure");
    expect(errors).toEqual([closeFailure]);

    // When a primary migration error already exists, log closeFailure without replacing it.
    errors.length = 0;
    await expect(
      closeMigrationPoolBounded(
        { end: () => Promise.reject(closeFailure) },
        { hasPrimaryError: true, onError: (err) => errors.push(err) },
      ),
    ).resolves.toBeUndefined();
    expect(errors).toEqual([closeFailure]);

    // When pool.end() hangs past timeout, invoke bounded timeout exit.
    errors.length = 0;
    const exits: number[] = [];
    await closeMigrationPoolBounded(
      { end: () => new Promise<void>(() => {}) },
      {
        timeoutMs: 20,
        onError: (err) => errors.push(err),
        onTimeoutExit: (code) => exits.push(code),
      },
    );
    expect(errors).toHaveLength(1);
    expect(exits).toEqual([1]);
  } finally {
    process.exitCode = prevExitCode;
  }
});

it("tracks active post-tx indexes in order and removes indexes dropped by DROP INDEX or DROP TABLE", () => {
  const active = resolveActivePostTxIndexes([
    {
      sql: [
        '-- cubby:post-tx-index\nCREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_keep" ON "KeepTable" ("id");',
        '-- cubby:post-tx-index\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "idx_drop_direct" ON "KeepTable" ("code");',
        '-- cubby:post-tx-index\nCREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_drop_table" ON "GoneTable" ("id");',
        '-- cubby:post-tx-index\nCREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_recreate" ON "KeepTable" ("label");',
      ],
    },
    {
      sql: [
        'DROP INDEX CONCURRENTLY IF EXISTS "idx_drop_direct";',
        'DROP TABLE IF EXISTS public."GoneTable" CASCADE;',
        'DROP INDEX "idx_recreate";',
      ],
    },
    {
      sql: [
        '-- cubby:post-tx-index\nCREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_recreate" ON "KeepTable" ("label") WHERE "label" IS NOT NULL;',
      ],
    },
  ]);

  expect(active.map((entry) => entry.quotedTarget)).toEqual([
    '"idx_keep"',
    '"idx_recreate"',
  ]);
  expect(active[1]?.source).toContain('WHERE "label" IS NOT NULL');
});
