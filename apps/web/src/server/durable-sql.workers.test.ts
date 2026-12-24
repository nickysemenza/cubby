import {
  createExecutionContext,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

import {
  durableSqlBinding,
  type DurableSqlEntrypointRpc,
} from "./durable-sql-rpc";

it("inspects each SQLite namespace and restricts data changes to one explicit write", async () => {
  const operator: DurableSqlEntrypointRpc =
    createExecutionContext().exports.DurableObjectSql;
  const name = crypto.randomUUID();
  for (const binding of durableSqlBinding.options) {
    const objectName =
      binding === "USDA_RELEASE"
        ? "2088-02.g1"
        : binding === "PURCHASE_IMPORT_RUN"
          ? `import-run:${name}`
          : name;
    const stub = env[binding].getByName(objectName);
    await stub.operatorSql({ kind: "schema" });
    await evictDurableObject(stub);
    const id = stub.id.toString();
    const schema = await operator.execute({ binding, id }, { kind: "schema" });
    expect(schema).toMatchObject({
      ok: true,
      columns: ["type", "name", "tbl_name", "sql"],
      rowsWritten: 0,
    });
    if (!schema.ok) throw new Error(schema.error);
    expect(schema.rows.every((row) => !String(row[1]).startsWith("_"))).toBe(
      true,
    );
    const restoredName = await runInDurableObject(
      stub,
      (_instance, state) => state.id.name,
    );
    expect(restoredName).toBe(objectName);
  }
  const coordinator = env.PURCHASE_IMPORT_RUN.getByName(`import-run:${name}`);
  await runInDurableObject(coordinator, (_instance, state) => {
    state.storage.sql.exec(
      "CREATE TABLE cubby_retirement_fence (fenced INTEGER)",
    );
  });
  expect(
    await operator.execute(
      { binding: "PURCHASE_IMPORT_RUN", id: coordinator.id.toString() },
      { kind: "schema" },
    ),
  ).toEqual({
    ok: false,
    error: "Import Run coordinator retired.",
  });
  const stub = env.AI_RESPONSE_CACHE.getByName(name);
  const target = {
    binding: "AI_RESPONSE_CACHE",
    id: stub.id.toString(),
  } as const;
  const query = (sql: string, write = false, params: string[] = []) =>
    operator.execute(target, { kind: "query", sql, params, write });
  const insert =
    "INSERT INTO responses (key, value) VALUES (?, ?) RETURNING key";
  const params = ["example", "value; '(quoted)'"];
  expect((await query(insert, false, params)).ok).toBe(false);
  expect(await query(insert, true, params)).toMatchObject({
    ok: true,
    rows: [["example"]],
    rowsWritten: expect.any(Number),
  });
  expect(
    await query(
      "WITH selected AS (SELECT value FROM responses WHERE key = ?) SELECT * FROM selected; -- one statement",
      false,
      ["example"],
    ),
  ).toMatchObject({ ok: true, rows: [[params[1]]], rowsWritten: 0 });
  for (const [sql, write] of [
    ["WITH selected AS (SELECT 1) DELETE FROM responses", false],
    ["DELETE FROM responses; SELECT 1", true],
    ["CREATE TABLE other (id INTEGER)", true],
    ["SELECT * FROM '__miniflare_do_name'", false],
    ["SELECT * FROM pragma_table_list", false],
    ["DELETE FROM __drizzle_migrations", true],
  ] as const)
    expect((await query(sql, write)).ok).toBe(false);
  expect(await query("SELECT value FROM responses")).toMatchObject({
    ok: true,
    rows: [[params[1]]],
  });

  await query("UPDATE responses SET value = NULL, lease_expires_at = 0", true);
  await evictDurableObject(stub);
  expect(await query("SELECT key FROM responses")).toMatchObject({
    ok: true,
    rows: [["example"]],
  });
  await stub.readOrClaim("other", false);
  // Cold wakes no longer full-scan to prune unrelated expired leases; expired
  // rows are reclaimed on demand when their own key is claimed.
  expect(await query("SELECT key FROM responses ORDER BY key")).toMatchObject({
    ok: true,
    rows: [["example"], ["other"]],
  });
  expect(await stub.readOrClaim("example", false)).toMatchObject({
    kind: "claimed",
  });

  const many = await query(
    "INSERT INTO responses (key) WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<102) SELECT CAST(v AS TEXT) FROM n RETURNING key",
    true,
  );
  expect(many).toMatchObject({ ok: true, truncated: true });
  if (!many.ok) throw new Error(many.error);
  expect(many.rowsWritten).toBeGreaterThanOrEqual(102);
  expect(many.rows).toHaveLength(100);
  expect(await query("SELECT COUNT(*) FROM responses")).toMatchObject({
    ok: true,
    rows: [[104]],
  });
  expect(await query("SELECT zeroblob(16)")).toMatchObject({
    ok: true,
    rows: [[{ base64: "AAAAAAAAAAAAAAAAAAAAAA==" }]],
  });
  expect(await query("SELECT zeroblob(900000)")).toMatchObject({
    ok: true,
    rows: [],
    truncated: true,
  });
});
