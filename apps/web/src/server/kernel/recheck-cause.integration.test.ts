import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { scopeDirty, scopeState } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { MAX_SCOPE_ATTEMPTS } from "./claim";
import { loadProductionKernel } from "./production-loader";
import { reviveParkedScopes } from "./recheck-cause";

describe("reviveParkedScopes", () => {
  const ctx = withTestDb();
  const KIND = "purchaseEvent";

  async function park(options: {
    version: number;
    availableAt: "infinity" | "hourly";
    attempts?: number;
  }) {
    const { registry } = await loadProductionKernel();
    const reconciler = registry.reconcilers.get(KIND);
    if (!reconciler) throw new Error(`no ${KIND} reconciler`);
    const key = `synthetic:${crypto.randomUUID()}`;
    const db = getDb(ctx.db);
    await db.insert(scopeState).values({
      scopeKind: KIND,
      scopeKey: key,
      version: options.version,
      rules: reconciler.rules,
      stage: "stuck",
      errorClass: "failed",
      error: "synthetic 23505",
    });
    await db.insert(scopeDirty).values({
      scopeKind: KIND,
      scopeKey: key,
      lane: reconciler.lane,
      reason: "synthetic",
      attempts: options.attempts ?? MAX_SCOPE_ATTEMPTS,
      availableAt:
        options.availableAt === "infinity"
          ? sql`'infinity'::timestamp`
          : sql`now() + interval '1 hour'`,
      lastError: "synthetic 23505",
    });
    return { key };
  }

  async function read(key: string) {
    const { rows } = await repositoryQueries(ctx.db).execute<{
      attempts: number;
      due: boolean;
      lastError: string | null;
      version: number;
    }>(sql`
      SELECT d.attempts, d."availableAt" <= now() AS due, d."lastError", s.version
      FROM "ScopeDirty" d
      JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
      WHERE d."scopeKind" = ${KIND} AND d."scopeKey" = ${key}`);
    return rows[0];
  }

  const revive = async () => {
    const { registry } = await loadProductionKernel();
    return withTransactionDatabase(ctx.db, (tx) =>
      reviveParkedScopes(tx, registry, { limit: 50 }),
    );
  };

  it("revives a scope parked under an older reconciler version once", async () => {
    const { registry } = await loadProductionKernel();
    const current = registry.reconcilers.get(KIND)?.version ?? 0;
    const infinite = await park({
      version: current - 1,
      availableAt: "infinity",
    });
    const hourly = await park({
      version: current - 1,
      availableAt: "hourly",
      attempts: MAX_SCOPE_ATTEMPTS + 1,
    });

    expect(await revive()).toBeGreaterThanOrEqual(2);
    for (const { key } of [infinite, hourly])
      expect(await read(key)).toEqual({
        attempts: 0,
        due: true,
        lastError: null,
        version: current,
      });

    // The revived visit fails again under the current version: no second revival.
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "ScopeDirty" SET attempts = ${MAX_SCOPE_ATTEMPTS},
        "availableAt" = 'infinity'::timestamp, "lastError" = 'synthetic 23505'
      WHERE "scopeKind" = ${KIND} AND "scopeKey" = ${infinite.key}`);
    await revive();
    expect(await read(infinite.key)).toMatchObject({
      attempts: MAX_SCOPE_ATTEMPTS,
      due: false,
    });
  });

  it("leaves a scope parked under the current reconciler version", async () => {
    const { registry } = await loadProductionKernel();
    const current = registry.reconcilers.get(KIND)?.version ?? 0;
    const parked = await park({ version: current, availableAt: "infinity" });

    await revive();

    expect(await read(parked.key)).toEqual({
      attempts: MAX_SCOPE_ATTEMPTS,
      due: false,
      lastError: "synthetic 23505",
      version: current,
    });
  });
});
