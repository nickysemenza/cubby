import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { decision, device } from "~/server/db/schema";
import { derivedSink } from "~/server/generic/derived/repo/compute";
import { readCapturedWrites } from "~/server/generic/derived/repo/write-capture";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { runDerivedDrainObligations } from "~/server/workflows/background-tasks/dispatch-v4";
import { derivedComputes } from "~/server/workflows/derived-computes";

import { insertFieldsFixture } from "../fields.fixtures";
import { applyDirectFieldAuthorityAction } from "./direct-field-actions";

describe("Direct field authority refill", () => {
  const ctx = withTestDb();

  it("commits a clear and retains its refill until the queue accepts it", async () => {
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic laptop",
    });
    const record = await insertWithShortcode(ctx.db, "device", {
      name: "Synthetic laptop device",
      platform: "macos",
      productId: product.id,
    });
    const matchesRefill = (body: unknown) =>
      typeof body === "object" &&
      body !== null &&
      "kind" in body &&
      body.kind === "field_fill" &&
      "recordId" in body &&
      body.recordId === record.id;
    let reject = true;
    const send = vi.fn(async (body: unknown) => {
      if (matchesRefill(body) && reject)
        throw new Error("Synthetic queue rejection");
    });
    const clear = () =>
      applyDirectFieldAuthorityAction(
        ctx.db,
        ctx.actor,
        {
          entity: "device",
          id: record.shortcode,
          field: "productId",
          action: "clear",
        },
        async () => {
          throw new Error("Unexpected Product restore");
        },
      );
    const computes = {
      ...derivedComputes,
      "product.conversionCoverage": derivedSink({
        prepare: async () => null,
        publish: async () => {},
      }),
      "product.food": async () => new Map(),
    };
    const drain = () =>
      drainDerivedWrites(ctx.db, computes, {
        afterRefresh: async (writes, broad) => {
          await runDerivedDrainObligations(ctx.db, writes, broad);
        },
      });

    await withCfEnv(
      fromPartial<Env>({ BACKGROUND_QUEUE: { send } }),
      async () => {
        expect(await clear()).toEqual({ holder: "open" });
        const db = getDb(ctx.db);
        expect(
          await db
            .select({ productId: device.productId })
            .from(device)
            .where(eq(device.id, record.id)),
        ).toEqual([{ productId: null }]);
        const decisions = await db
          .select({ id: decision.id, kind: decision.kind })
          .from(decision)
          .where(eq(decision.subject, `device:${record.id}`));
        const release = decisions.find(({ kind }) => kind === "release");
        expect(release).toBeDefined();
        const pending = async () =>
          (await readCapturedWrites(ctx.db, 1000)).some(
            ({ table, entityId }) =>
              table === "Decision" && entityId === release?.id,
          );
        expect(await pending()).toBe(true);
        expect((await drain()).failure).toEqual(
          new Error("Synthetic queue rejection"),
        );
        expect(await pending()).toBe(true);
        await expect(clear()).rejects.toThrow(/holds no value/);

        reject = false;
        expect((await drain()).failure).toBeUndefined();
        expect(await pending()).toBe(false);
        expect((await drain()).failure).toBeUndefined();
        const attempts = send.mock.calls.flat().filter(matchesRefill);
        expect(attempts).toEqual(
          Array.from({ length: 2 }, () => ({
            version: 4,
            kind: "field_fill",
            entity: "device",
            recordId: record.id,
            fields: ["productId"],
          })),
        );
      },
    );
  });
});
