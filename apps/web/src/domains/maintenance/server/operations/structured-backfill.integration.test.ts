/**
 * Failures: the set-based backfill overwrote a member-held field, gave a
 * Product a Brand another Product holds under its name, lost the AuditLog undo
 * rows, grew statements with the page, or a unique violation aborted the page
 * instead of replaying it per Product.
 */
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, inArray } from "drizzle-orm";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import * as productCrud from "~/domains/product/server/repo/crud";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { enqueueFieldFillAfterCommit } from "~/server/ai/fields/repo/field-decisions";
import { withCfEnv } from "~/server/cf-env";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { auditLog, product } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";

import { writeBackfillPage } from "./converge-product-identity";
import {
  applyBackfillPage,
  loadBackfillGuards,
  resolveExplicitBrands,
  type AgreedStructuredIdentity,
  type BackfillProductRow,
} from "./structured-backfill";

const agreed = (
  fields: Partial<AgreedStructuredIdentity>,
): AgreedStructuredIdentity => ({
  brandId: null,
  model: null,
  color: null,
  size: null,
  ...fields,
});

const pageRow = (row: {
  id: string;
  shortcode: string;
  name: string;
}): BackfillProductRow => ({
  id: row.id,
  shortcode: row.shortcode,
  name: row.name,
  brandId: null,
  model: null,
  color: null,
  size: null,
  attributes: {},
});

describe("structured identity backfill page", () => {
  const ctx = withTestDb();

  it("fills empty fields set-based, skipping held fields and Brand peers, with audit rows", async () => {
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Ridge Works",
    });
    const brandId = brand.id;
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Peer Name",
      brandId,
    });
    const shell = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Trail Shell",
    });
    const fleece = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Fleece",
    });
    const peer = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Peer Name",
    });
    // A member cleared the fleece's color: backfill must never refill it.
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "none",
        subject: `product:${fleece.id}`,
        slot: "color",
        field: "color",
        value: null,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    const rows = [shell, fleece, peer]
      .map(pageRow)
      .sort((a, b) => a.id.localeCompare(b.id));
    const identities = new Map([
      [shell.id, agreed({ brandId, model: "TS-100", size: "US M" })],
      [fleece.id, agreed({ model: "FL-2", color: "Navy" })],
      [peer.id, agreed({ brandId, color: "Olive" })],
    ]);

    const result = await expectStatementBudget(
      () => applyBackfillPage(ctx.db, ctx.actor, rows, identities, 50),
      { statements: 12, parameters: 40 },
    );

    expect(result.written.sort()).toEqual(
      [shell.id, fleece.id, peer.id].sort(),
    );
    expect(result.skippedMemberCleared).toBe(1);
    expect(result.skippedCollisions).toBe(1);
    const after = new Map(
      (
        await getDb(ctx.db)
          .select()
          .from(product)
          .where(inArray(product.id, [shell.id, fleece.id, peer.id]))
      ).map((row) => [row.id, row]),
    );
    expect(after.get(shell.id)).toMatchObject({
      brandId,
      model: "TS-100",
      size: "US M",
    });
    expect(after.get(fleece.id)).toMatchObject({ model: "FL-2", color: null });
    expect(after.get(peer.id)).toMatchObject({
      brandId: null,
      color: "Olive",
    });

    const audits = await getDb(ctx.db)
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "product"),
          inArray(auditLog.entityId, [shell.id, fleece.id, peer.id]),
          eq(auditLog.action, "update"),
        ),
      );
    expect(audits).toHaveLength(3);
    const shellAudit = audits.find((row) => row.entityId === shell.id);
    expect(shellAudit?.changes).toMatchObject({
      brandId: { from: null, to: brandId },
      model: { from: null, to: "TS-100" },
    });

    const brandDecisions = await getDb(ctx.db)
      .select()
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          eq(decision.slot, "brandId"),
          inArray(decision.subject, [
            `product:${shell.id}`,
            `product:${fleece.id}`,
            `product:${peer.id}`,
          ]),
        ),
      );
    expect(brandDecisions.map((row) => [row.subject, row.kind])).toEqual([
      [`product:${shell.id}`, "set"],
    ]);
  });

  it.each(["set", "per Product"] as const)(
    "tells variants apart and drops only a size that would duplicate one (%s)",
    async (path) => {
      const { id: brandId } = await insertFieldsFixture(ctx.db, "vendor", {
        name: "Synthetic Variant Works",
      });
      const make = (values: {
        brandId?: string;
        size?: string;
        attributes?: Record<string, string>;
      }) =>
        insertFieldsFixture(ctx.db, "product", {
          name: "Synthetic Variant",
          ...values,
        } as never);
      await make({ brandId, size: "M", attributes: { edition: "1" } });
      const other = { attributes: { edition: "2" } };
      const twin = { brandId, attributes: { edition: "1" } };
      const [unbranded, sizeless] = [await make(other), await make(twin)];
      const rows = [
        { ...pageRow(unbranded), ...other },
        { ...pageRow(sizeless), ...twin },
      ] as BackfillProductRow[];
      let attempted = 0;
      const outcome = await writeBackfillPage(
        ctx.db,
        ctx.actor,
        rows,
        new Map([
          [unbranded.id, agreed({ brandId, size: "M" })],
          [sizeless.id, agreed({ size: "M", model: "SV-1" })],
        ]),
        50,
        path === "set"
          ? undefined
          : async () => {
              attempted += 1;
              throw Object.assign(new Error("duplicate key value"), {
                code: "23505",
                constraint: "Product_name_brandId_key",
              });
            },
      );
      expect(outcome).toMatchObject({ updated: 2, skippedCollisions: 1 });
      const stored = await getDb(ctx.db)
        .select({
          id: product.id,
          brandId: product.brandId,
          size: product.size,
          model: product.model,
        })
        .from(product)
        .where(inArray(product.id, [unbranded.id, sizeless.id]));
      expect(new Map(stored.map(({ id, ...row }) => [id, row]))).toEqual(
        new Map([
          [unbranded.id, { brandId, size: "M", model: null }],
          [sizeless.id, { brandId, size: null, model: "SV-1" }],
        ]),
      );
      expect(attempted).toBe(path === "set" ? 0 : 1);
      const audits = await getDb(ctx.db)
        .select({ action: auditLog.action, changes: auditLog.changes })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityKind, "product"),
            eq(auditLog.entityId, sizeless.id),
            eq(auditLog.action, "update"),
          ),
        );
      expect(audits).toContainEqual({
        action: "update",
        changes: expect.objectContaining({
          model: { from: null, to: "SV-1" },
        }),
      });
    },
  );

  it("resolves every explicit brand in one statement, and returns backfill guards for a dry-run request", async () => {
    const maker = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Canyon Gear",
      aliases: ["Canyon Gear Co"],
    });
    await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Twin One",
      aliases: ["Synthetic Twin"],
    });
    await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Twin Two",
      aliases: ["Synthetic Twin"],
    });
    const resolved = await expectStatementBudget(
      () =>
        resolveExplicitBrands(ctx.db, [
          "Synthetic Canyon Gear",
          "Canyon Gear Co",
          "Synthetic Twin",
          "Synthetic Unknown Maker",
        ]),
      { statements: 1, parameters: 40 },
    );
    expect(Object.fromEntries(resolved)).toEqual({
      "Synthetic Canyon Gear": maker.id,
      "Canyon Gear Co": maker.id,
      "Synthetic Twin": null,
      "Synthetic Unknown Maker": null,
    });

    const kettle = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Kettle",
    });
    const identities = new Map([
      [kettle.id, agreed({ brandId: maker.id, model: "K-1" })],
    ]);
    const guards = await loadBackfillGuards(
      ctx.db,
      [pageRow(kettle)],
      identities,
      { lock: false },
    );
    expect(guards.current.get(kettle.id)?.name).toBe("Synthetic Kettle");
    expect([...guards.liveBrands]).toEqual([maker.id]);
    expect(guards.identityPeers.size).toBe(0);
  });

  it("never queues field_fill without a committed transaction", async () => {
    const lamp = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Rollback Lamp",
    });
    const messages: Array<{
      version?: number;
      kind: string;
      entity?: string;
      recordId?: string;
    }> = [];
    const queueEnv = fromPartial<Env>({
      BACKGROUND_QUEUE: {
        sendBatch: async (
          batch: Iterable<{
            body: {
              version?: number;
              kind: string;
              entity?: string;
              recordId?: string;
            };
          }>,
        ) => {
          for (const { body } of batch) messages.push(body);
        },
      },
    });
    const identities = new Map([[lamp.id, agreed({ model: "RL-1" })]]);

    await withCfEnv(queueEnv, async () => {
      // Raw transaction has no withTransaction commit boundary: must reject without publishing.
      await expect(
        getDb(ctx.db).transaction(async (rawTx) => {
          await enqueueFieldFillAfterCommit(rawTx, "product", lamp.id);
        }),
      ).rejects.toThrow(
        "After-commit work requires a transaction opened with withTransaction",
      );
      expect(messages).toEqual([]);

      // Rolled-back outer transaction must drop queued field_fill jobs.
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          await applyBackfillPage(
            tx,
            ctx.actor,
            [pageRow(lamp)],
            identities,
            50,
          );
          expect(messages).toEqual([]);
          throw new Error("Synthetic backfill rollback");
        }),
      ).rejects.toThrow("Synthetic backfill rollback");
      expect(messages).toEqual([]);

      // Committed backfill publishes field_fill once after commit.
      await applyBackfillPage(
        ctx.db,
        ctx.actor,
        [pageRow(lamp)],
        identities,
        50,
      );
    });

    const [row] = await getDb(ctx.db)
      .select({ model: product.model })
      .from(product)
      .where(eq(product.id, lamp.id));
    expect(row?.model).toBe("RL-1");
    expect(messages.filter((message) => message.kind === "field_fill")).toEqual(
      [
        {
          version: 4,
          kind: "field_fill",
          entity: "product",
          recordId: lamp.id,
        },
      ],
    );
  });

  it("projects active legacy sizeSystem holds onto size until a newer size release supersedes them", async () => {
    const heldShoe = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Held Loafer",
    });
    const releasedShoe = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Released Loafer",
    });
    const t1 = new Date("2026-01-01T00:00:00.000Z");
    const t2 = new Date("2026-01-02T00:00:00.000Z");
    await getDb(ctx.db)
      .insert(decision)
      .values([
        {
          channel: "assignment",
          kind: "none",
          subject: `product:${heldShoe.id}`,
          slot: "sizeSystem",
          field: "sizeSystem",
          value: null,
          actorKind: "member",
          actorId: ctx.actor.userId,
          at: t1,
        },
        {
          channel: "assignment",
          kind: "none",
          subject: `product:${releasedShoe.id}`,
          slot: "sizeSystem",
          field: "sizeSystem",
          value: null,
          actorKind: "member",
          actorId: ctx.actor.userId,
          at: t1,
        },
        {
          channel: "assignment",
          kind: "release",
          subject: `product:${releasedShoe.id}`,
          slot: "size",
          field: "size",
          value: null,
          actorKind: "member",
          actorId: ctx.actor.userId,
          at: t2,
        },
      ]);

    const rows = [heldShoe, releasedShoe]
      .map(pageRow)
      .sort((a, b) => a.id.localeCompare(b.id));
    const identities = new Map([
      [heldShoe.id, agreed({ size: "IT 38" })],
      [releasedShoe.id, agreed({ size: "IT 39" })],
    ]);

    const result = await applyBackfillPage(
      ctx.db,
      ctx.actor,
      rows,
      identities,
      50,
    );
    expect(result.skippedMemberCleared).toBe(1);
    expect(result.written).toEqual([releasedShoe.id]);

    const after = new Map(
      (
        await getDb(ctx.db)
          .select({ id: product.id, size: product.size })
          .from(product)
          .where(inArray(product.id, [heldShoe.id, releasedShoe.id]))
      ).map((r) => [r.id, r.size]),
    );
    expect(after.get(heldShoe.id)).toBeNull();
    expect(after.get(releasedShoe.id)).toBe("IT 39");
  });

  it("does not inflate skippedMemberCleared or double-count skippedCollisions when per-product replay rolls back on brand-name collision", async () => {
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Rollback Brand",
    });
    // Seed a peer matching (brandId, name) so findProductIdentityPeer increments
    // the local collision counter and drops brandId (leaving model in patch),
    // then simulate a concurrent brand-name collision thrown by updateProduct so
    // the transaction rolls back.
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Colliding Coat",
      brandId: brand.id,
    });
    const target = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Colliding Coat",
    });
    // Hold color so plan.held.length === 1 inside the transaction.
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "none",
        subject: `product:${target.id}`,
        slot: "color",
        field: "color",
        value: null,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });

    const updateSpy = vi
      .spyOn(productCrud, "updateProduct")
      .mockRejectedValueOnce(
        createAppError("PRODUCT_ALREADY_EXISTS", "Synthetic brand collision"),
      );
    let outcome: Awaited<ReturnType<typeof writeBackfillPage>>;
    try {
      outcome = await writeBackfillPage(
        ctx.db,
        ctx.actor,
        [pageRow(target)],
        new Map([
          [
            target.id,
            agreed({
              brandId: brand.id,
              model: "RC-99",
              color: "Forest",
            }),
          ],
        ]),
        50,
        async () => {
          throw Object.assign(new Error("duplicate key value"), {
            code: "23505",
            constraint: "Product_name_brandId_key",
          });
        },
      );
    } finally {
      updateSpy.mockRestore();
    }

    expect(outcome).toMatchObject({
      scanned: 1,
      updated: 0,
      skippedMemberCleared: 0,
      skippedCollisions: 1,
    });
  });
});
