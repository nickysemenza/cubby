import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setCfEnv } from "~/server/cf-env";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";

import { publishInBackground, publishBackgroundTasks } from "./publish";

// Intent must not depend on queue acceptance. A rejected authoritative write
// must leave neither execution nor scheduled pass work.
describe("durable task intent", () => {
  const ctx = withTestDb();
  let machinery: HouseholdMachineryFake;
  const task = {
    kind: "maintenance.purchase-discovery",
    requestedAt: "2026-01-01T00:00:00.000Z",
  } as const;

  beforeEach(() => {
    machinery = new HouseholdMachineryFake();
    setCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: machinery.namespace }));
  });
  afterEach(() => {
    setCfEnv(undefined);
  });

  it("persists intent when no queue producer is installed", async () => {
    await publishInBackground(ctx.db, [task], { source: "synthetic-test" });
    const entry = await machinery.getScheduledPass("purchase.discovery");
    expect(entry).toMatchObject({
      name: "purchase.discovery",
      cursor: null,
    });
    expect(entry?.state).not.toBe("idle");
  });

  it("omits explicitly undefined optional fields from durable input", async () => {
    await publishBackgroundTasks(ctx.db, [{ ...task, runId: undefined }], {
      source: "synthetic-optional",
    });
    const saved = await machinery.getScheduledPass("purchase.discovery");
    expect(saved?.cursor).toBeNull();
  });

  it("rolls back intent with the authoritative write", async () => {
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        await publishBackgroundTasks(tx, [task], { source: "synthetic-test" });
        expect(
          await machinery.getScheduledPass("purchase.discovery"),
        ).toBeNull();
        throw new Error("Synthetic rejected mutation");
      }),
    ).rejects.toThrow("Synthetic rejected mutation");
    expect(await machinery.getScheduledPass("purchase.discovery")).toBeNull();
  });
});
