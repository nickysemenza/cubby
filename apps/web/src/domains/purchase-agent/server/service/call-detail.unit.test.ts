import { DatabaseSync } from "node:sqlite";

import type { SqlStorage } from "@cloudflare/workers-types";
import { it, expect } from "vite-plus/test";

import { saveCallDetail, storedCallDetail } from "./call-detail";

function storage(db: DatabaseSync) {
  return {
    exec(query: string, ...bindings: (number | string)[]) {
      const stmt = db.prepare(query);
      return {
        toArray: () => stmt.all(...bindings),
        rows: query.startsWith("SELECT") ? null : stmt.run(...bindings),
      };
    },
  } as unknown as SqlStorage;
}
it("retains the first result privately and limits each Run independently", async () => {
  using db = new DatabaseSync(":memory:");
  using other = new DatabaseSync(":memory:");
  const sql = storage(db);
  const ref = "b".repeat(64);
  expect(storedCallDetail(sql, ref).status).toBe(404);
  const args = { order: "SYN-100", password: "private" };
  expect(saveCallDetail(sql, ref, { args, result: { quantity: 2 } })).toBe(
    true,
  );
  expect(saveCallDetail(sql, ref, { args, result: { quantity: 5 } })).toBe(
    true,
  );
  const response = storedCallDetail(sql, ref);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({
    args: { order: "SYN-100", password: "[redacted]" },
    result: { quantity: 2 },
  });
  expect(storedCallDetail(storage(other), ref).status).toBe(404);
  const value = { body: "é".repeat(120000) };
  for (let n = 0; n < 69; n++)
    expect(saveCallDetail(sql, String(n), value)).toBe(true);
  expect(saveCallDetail(sql, "overflow", value)).toBe(false);
  expect(storedCallDetail(sql, "overflow").status).toBe(404);
  expect(saveCallDetail(sql, ref, value)).toBe(true);
});
