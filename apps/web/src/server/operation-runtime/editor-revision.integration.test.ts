import { priceDetailOut } from "@cubby/schemas/entities/price";
import { and, eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { detailPresentationSchema } from "~/entity/model/read-presentation";
import { operationResultSchema } from "~/lib/operation-result";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { auditLog, price, vendor } from "~/server/db/schema";
import { entityMcpUpdateCommandSchema } from "~/server/entity-kernel/contracts";
import { editorRevision } from "~/server/entity-kernel/editor-revision";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createOperationDispatch } from "./operation-dispatch.server";

describe("HTTP editor revisions", () => {
  const ctx = withTestDb("web");

  const seedPrice = async () => {
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic priced item",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic price seller",
    });
    return insertFieldsFixture(ctx.db, "price", {
      productId: product.id,
      vendorId: vendor.id,
      seenOn: "2026-04-10",
      price: 250n,
      amountValue: 2,
      amountUnit: "each",
      note: "Synthetic shelf tag",
    });
  };

  const request = async (
    operation: "entity.detail" | "entity.mutate",
    input: unknown,
    options: { attempt?: string | null; db?: Database } = {},
  ) => {
    const auth = requireActor(
      createTestRequestContext(options.db ?? ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(
          { ...auth, actorContext: ctx.actor },
          {
            channel: "browser",
            credential: "cookie",
          },
        ),
    });
    const response = await handleOperationRequest(
      new Request(`https://cubby.example/api/operations/${operation}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cubby-surface": "browser",
          ...(operation === "entity.mutate" &&
            options.attempt !== null && {
              "idempotency-key": options.attempt ?? crypto.randomUUID(),
            }),
        },
        body: JSON.stringify({ operation, input }),
      }),
    );
    const json: unknown = await response.json();
    return { status: response.status, json };
  };

  const detail = async (shortcode: string) => {
    const response = await request("entity.detail", {
      entity: "price",
      shortcode,
      presentation: { version: 1, surface: "page" },
    });
    expect(response).toMatchObject({ status: 200 });
    const result = operationResultSchema.parse(response.json);
    if (!result.ok) throw new Error(result.error.message);
    const { presentation } = z
      .object({ presentation: detailPresentationSchema })
      .parse(result.data);
    expect(presentation.revision).toEqual(expect.any(String));
    return { ...priceDetailOut.parse(result.data), presentation };
  };

  const priceAudits = (id: string) =>
    getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "price"),
          eq(auditLog.entityId, id),
          eq(auditLog.action, "update"),
        ),
      );

  it("rejects a stale edit after an unguarded save and accepts a fresh detail revision", async () => {
    const saved = await seedPrice();
    const opened = await detail(saved.shortcode);
    const expectedRevision = opened.presentation.revision;
    expect(expectedRevision).toEqual(expect.any(String));
    const update = { action: "update", entity: "price", id: saved.shortcode };
    const legacy = await request("entity.mutate", {
      ...update,
      data: { price: 0, amount: { value: 3, unit: "each" }, vendorId: null },
    });
    expect(legacy).toMatchObject({ status: 200 });
    const auditsBefore = await priceAudits(saved.id);
    expect(auditsBefore).toHaveLength(1);

    const refused = await request("entity.mutate", {
      ...update,
      expectedRevision,
      data: { note: "Stale note", estimated: true },
    });
    expect(refused).toMatchObject({
      status: 409,
      json: { code: "CONFLICT", reason: "RECORD_EDIT_STALE" },
    });
    expect(await priceAudits(saved.id)).toEqual(auditsBefore);
    const current = await detail(saved.shortcode);
    expect(current).toMatchObject({
      price: 0,
      amount: { value: 3, unit: "each" },
      vendorId: null,
      note: opened.note,
      estimated: false,
    });

    const retry = await request("entity.mutate", {
      ...update,
      expectedRevision: current.presentation.revision,
      data: { note: null },
    });
    expect(retry).toMatchObject({ status: 200 });
    expect(await detail(saved.shortcode)).toMatchObject({
      price: 0,
      note: null,
    });
    expect(await priceAudits(saved.id)).toHaveLength(2);
  });

  it("checks current values even when the timestamp did not move", async () => {
    const saved = await seedPrice();
    const opened = await detail(saved.shortcode);
    const expectedRevision = opened.presentation.revision;
    await getDb(ctx.db)
      .update(price)
      .set({ estimated: true, updatedAt: saved.updatedAt })
      .where(eq(price.id, saved.id));
    expect((await detail(saved.shortcode)).updatedAt).toEqual(opened.updatedAt);

    const refused = await request("entity.mutate", {
      action: "update",
      entity: "price",
      id: saved.shortcode,
      expectedRevision,
      data: { estimated: false },
    });
    expect(refused).toMatchObject({
      status: 409,
      json: { reason: "RECORD_EDIT_STALE" },
    });
    expect(await detail(saved.shortcode)).toMatchObject({ estimated: true });
    expect(await priceAudits(saved.id)).toEqual([]);
  });

  it("can edit a historical Price whose retired seller appears empty in detail", async () => {
    const saved = await seedPrice();
    if (!saved.vendorId) throw new Error("Synthetic Price has no seller");
    await getDb(ctx.db)
      .update(vendor)
      .set({ deletedAt: new Date() })
      .where(eq(vendor.id, saved.vendorId));
    const opened = await detail(saved.shortcode);
    expect(opened.vendorId).toBeNull();
    const response = await request("entity.mutate", {
      action: "update",
      entity: "price",
      id: saved.shortcode,
      expectedRevision: opened.presentation.revision,
      data: { vendorId: null },
    });
    expect(response).toMatchObject({ status: 200 });
    expect(await priceAudits(saved.id)).toEqual([
      { changes: { vendorId: { from: saved.vendorId, to: null } } },
    ]);
  });

  it("serializes two guarded HTTP saves and replays the winner's original attempt", async () => {
    const saved = await seedPrice();
    const expectedRevision = (await detail(saved.shortcode)).presentation
      .revision;
    const edit = {
      action: "update",
      entity: "price",
      id: saved.shortcode,
      expectedRevision,
      data: { note: "First guarded note" },
    };
    const attempt = crypto.randomUUID();
    const { winner, loser } = await raceUniqueInsert(ctx, {
      winner: ({ markWinnerReady, releaseSignal }) =>
        withTransactionDatabase(ctx.db, async (db) => {
          const response = await request("entity.mutate", edit, {
            attempt,
            db,
          });
          expect(response).toMatchObject({ status: 200 });
          markWinnerReady();
          await releaseSignal;
          return response;
        }),
      loser: () =>
        // Receipt insertion also locks its Run. Omit the second key to expose
        // contention on the Price row itself.
        request(
          "entity.mutate",
          { ...edit, data: { note: "Second guarded note" } },
          { attempt: null },
        ),
    });
    expect(loser).toMatchObject({
      status: 409,
      json: { reason: "RECORD_EDIT_STALE" },
    });
    expect(await request("entity.mutate", edit, { attempt })).toEqual(winner);
    const current = await detail(saved.shortcode);
    expect(current.note).toBe("First guarded note");
    expect(
      await request(
        "entity.mutate",
        { ...edit, expectedRevision: current.presentation.revision },
        { attempt },
      ),
    ).toMatchObject({
      status: 409,
      json: { reason: "RUN_OPERATION_REPLAY_CONFLICT" },
    });
    expect(await priceAudits(saved.id)).toEqual([
      { changes: { note: { from: saved.note, to: current.note } } },
    ]);
  });

  it("keeps MCP input and rejects a guard on a Purchase explicitly", async () => {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic purchase seller",
    });
    const saved = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-04-10",
    });
    const edit = {
      action: "update",
      entity: "purchase",
      id: saved.shortcode,
      data: { notes: "Synthetic purchase note" },
    };
    const guarded = { ...edit, expectedRevision: "synthetic-revision" };
    expect(entityMcpUpdateCommandSchema.parse(guarded)).toEqual(
      entityMcpUpdateCommandSchema.parse(edit),
    );
    expect(await editorRevision("purchase", saved)).toBeUndefined();
    expect(await request("entity.mutate", guarded)).toMatchObject({
      status: 400,
      json: { reason: "CONSTRAINT_VIOLATION" },
    });
    const response = await request("entity.mutate", edit);
    expect(response).toMatchObject({ status: 200 });
  });
});
