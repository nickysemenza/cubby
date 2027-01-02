import { deviceFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/device";
import { priceFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/price";
import { purchaseFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/purchase";
import { shipmentFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/shipment";
import { wishlistItemFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/wishlistItem";
import { and, eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import {
  lockShipmentWrites,
  updateShipmentRowWithIdentity,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
import {
  detailPresentationSchema,
  listInlineEditSchema,
} from "~/entity/model/read-presentation";
import { operationResultSchema } from "~/lib/operation-result";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  auditLog,
  device,
  price,
  purchase,
  shipment,
  vendor,
  wishlistItem,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import {
  entityMcpUpdateCommandSchema,
  type EntityKernelEntity,
} from "~/server/entity-kernel/contracts";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { withEntityActionStates } from "~/server/generic/actions/entity-action-states";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import { entityListPresentation } from "./entity-presentation.server";
import { readListWithInlineEdit } from "./list-inline-edit.server";
import { createOperationDispatch } from "./operation-dispatch.server";

const deviceDetailOut = deviceFieldEnvelopeSchemas.detail;
const priceDetailOut = priceFieldEnvelopeSchemas.detail;
const purchaseDetailOut = purchaseFieldEnvelopeSchemas.detail;
const shipmentDetailOut = shipmentFieldEnvelopeSchemas.detail;
const wishlistItemDetailOut = wishlistItemFieldEnvelopeSchemas.detail;

describe("HTTP editor revisions", () => {
  const ctx = withTestDb("web");

  const seedPrice = async ({ withSeller = true } = {}) => {
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic priced item",
    });
    const seller = withSeller
      ? await insertFieldsFixture(ctx.db, "vendor", {
          name: "Synthetic price seller",
        })
      : null;
    return insertFieldsFixture(ctx.db, "price", {
      productId: product.id,
      vendorId: seller?.id ?? null,
      seenOn: "2026-04-10",
      price: 250n,
      amountValue: 2,
      amountUnit: "each",
      note: "Synthetic shelf tag",
    });
  };

  const request = async (
    operation: "entity.detail" | "entity.list" | "entity.mutate",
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

  const openPresentedDetail = async (
    entity: EntityKernelEntity,
    shortcode: string,
  ) => {
    const response = await request("entity.detail", {
      entity,
      shortcode,
      presentation: { version: 1, surface: "page" },
    });
    expect(response).toMatchObject({ status: 200 });
    const result = operationResultSchema.parse(response.json);
    if (!result.ok) throw new Error(result.error.message);
    const { presentation } = z
      .object({ presentation: detailPresentationSchema })
      .parse(result.data);
    return { data: result.data, presentation };
  };

  const openDetail = async <T>(
    entity: EntityKernelEntity,
    shortcode: string,
    schema: { parse(input: unknown): T },
  ) => {
    const { data, presentation } = await openPresentedDetail(entity, shortcode);
    expect(presentation.revision).toEqual(expect.any(String));
    return { ...schema.parse(data), presentation };
  };
  const detail = (shortcode: string) =>
    openDetail("price", shortcode, priceDetailOut);

  const audits = (entity: EntityKernelEntity, id: string) =>
    getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, entity),
          eq(auditLog.entityId, id),
          eq(auditLog.action, "update"),
        ),
      );
  const priceAudits = (id: string) => audits("price", id);

  const seedWishlist = async () => {
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic wish",
    });
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic recipient",
      kind: "guest",
    });
    return insertFieldsFixture(ctx.db, "wishlistItem", {
      productId: product.id,
      ledgerPartyId: party.id,
      tags: ["Original"],
      boughtAt: new Date("2026-04-10T17:09:15.123Z"),
    });
  };

  const seedDevice = () =>
    insertFieldsFixture(ctx.db, "device", {
      name: "Synthetic phone",
      platform: "ios",
    });

  const presentedList = async (
    entity: EntityKernelEntity,
    ids: string[],
    options?: {
      full?: boolean;
      surface?: "page" | "native";
      includeActions?: boolean;
    },
  ) => {
    const response = await request("entity.list", {
      entity,
      filters: { ids },
      presentation: { version: 1, surface: options?.surface ?? "page" },
      includeCount: false,
      includeTotals: false,
      includeActions: options?.includeActions,
      ...(options?.full ? {} : { fields: ["id"] }),
    });
    expect(response).toMatchObject({ status: 200 });
    const result = operationResultSchema.parse(response.json);
    if (!result.ok) throw new Error(result.error.message);
    return z
      .object({
        items: z.array(
          z.object({
            id: z.string(),
            inlineEdit: listInlineEditSchema.optional(),
          }),
        ),
      })
      .parse(result.data).items;
  };

  it("uses the same opening revisions in browser lists and details", async () => {
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic inline seller",
    });
    const receipt = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-04-10",
    });
    const parcel = await insertFieldsFixture(ctx.db, "shipment", {
      name: "Synthetic inline shipment",
    });
    const quote = await seedPrice();
    const wish = await seedWishlist();
    const phone = await seedDevice();
    for (const [entity, id, field] of [
      ["price", quote.shortcode, "note"],
      ["purchase", receipt.shortcode, "notes"],
      ["shipment", parcel.shortcode, "purpose"],
      ["wishlistItem", wish.shortcode, "note"],
      ["device", phone.shortcode, "name"],
    ] as const) {
      const { presentation } = await openPresentedDetail(entity, id);
      expect(presentation.revision).toEqual(expect.any(String));
      const [row] = await presentedList(entity, [id]);
      expect(row).toEqual({
        id,
        inlineEdit: {
          fields: presentation.editor?.intents.full,
          revision: presentation.revision,
        },
      });
      expect(row?.inlineEdit?.fields).toContain(field);
    }
    expect(
      await presentedList("device", [phone.shortcode], { full: true }),
    ).toEqual(await presentedList("device", [phone.shortcode]));
    for (const options of [
      { surface: "native" },
      { includeActions: false },
    ] as const)
      expect(await presentedList("device", [phone.shortcode], options)).toEqual(
        [{ id: phone.shortcode }],
      );
  });

  it("batches list revisions and refuses a stale Device name after a same-timestamp change", async () => {
    const phones = await Promise.all([
      seedDevice(),
      seedDevice(),
      seedDevice(),
    ]);
    const ids = phones.map(({ shortcode }) => shortcode);
    const load = (ids: string[]) =>
      withDatabaseOperationMetrics(async (metrics) => {
        const rows = await presentedList("device", ids);
        expect(rows).toHaveLength(ids.length);
        return { rows, queryCount: metrics.queryCount };
      });
    const one = await load(ids.slice(0, 1));
    const many = await load(ids);
    expect(one.queryCount).toBeGreaterThan(0);
    expect(many.queryCount).toBe(one.queryCount);
    const phone = phones[0];
    const expectedRevision = many.rows.find(({ id }) => id === phone.shortcode)
      ?.inlineEdit?.revision;
    expect(expectedRevision).toEqual(expect.any(String));
    await getDb(ctx.db)
      .update(device)
      .set({ name: "Synthetic newer device name", updatedAt: phone.updatedAt })
      .where(eq(device.id, phone.id));
    const command = {
      entity: "device",
      action: "update",
      id: phone.shortcode,
      data: { name: "Synthetic older Device draft" },
    };
    expect(
      await request("entity.mutate", { ...command, expectedRevision }),
    ).toMatchObject({ status: 409, json: { reason: "RECORD_EDIT_STALE" } });
    expect(
      await openDetail("device", phone.shortcode, deviceDetailOut),
    ).toMatchObject({
      name: "Synthetic newer device name",
      updatedAt: phone.updatedAt,
    });
    const [current] = await presentedList("device", [phone.shortcode]);
    expect(current?.inlineEdit?.revision).not.toBe(expectedRevision);
    expect(
      await request("entity.mutate", {
        ...command,
        expectedRevision: current?.inlineEdit?.revision,
      }),
    ).toMatchObject({ status: 200 });
  });

  it("binds the list revision to the row read before an intervening commit", async () => {
    const phone = await seedDevice();
    const opened = await openPresentedDetail("device", phone.shortcode);
    const context = entityKernelContextSchema.parse(
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );
    const presentation = await entityListPresentation(
      "device",
      { version: 1, surface: "page" },
      ctx.actor,
      true,
    );
    const operations = await listOperations("device");
    const page = await readListWithInlineEdit(
      context,
      "device",
      presentation,
      async (snapshot) => {
        const listing = await operations.listFields(
          snapshot,
          {
            filters: { ids: [phone.shortcode] },
            includeCount: false,
          },
          ["id", "name"],
        );
        await getDb(ctx.db)
          .update(device)
          .set({
            name: "Synthetic concurrent name",
            updatedAt: phone.updatedAt,
          })
          .where(eq(device.id, phone.id));
        return { items: withEntityActionStates("device", listing.items) };
      },
    );
    expect(page.items).toMatchObject([
      {
        id: phone.shortcode,
        name: phone.name,
        inlineEdit: { revision: opened.presentation.revision },
      },
    ]);
    const current = await openDetail(
      "device",
      phone.shortcode,
      deviceDetailOut,
    );
    expect(current.name).toBe("Synthetic concurrent name");
    expect(current.presentation.revision).not.toBe(
      opened.presentation.revision,
    );
  });

  async function raceEditorSaves(edit: object, secondData: object) {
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
      // Omit the loser's attempt key so receipt locking cannot mask
      // contention on the record's mutation locks.
      loser: () =>
        request(
          "entity.mutate",
          { ...edit, data: secondData },
          { attempt: null },
        ),
    });
    expect(loser).toMatchObject({
      status: 409,
      json: { code: "CONFLICT", reason: "RECORD_EDIT_STALE" },
    });
    expect(await request("entity.mutate", edit, { attempt })).toEqual(winner);
    return attempt;
  }

  it("serializes Wishlist edits of stored tags and accepts the reloaded form", async () => {
    const saved = await seedWishlist();
    const open = () =>
      openDetail("wishlistItem", saved.shortcode, wishlistItemDetailOut);
    const opened = await open();
    const edit = {
      action: "update",
      entity: "wishlistItem",
      id: saved.shortcode,
    };
    await raceEditorSaves(
      {
        ...edit,
        expectedRevision: opened.presentation.revision,
        data: { tags: ["Keep", "keep", "Second"] },
      },
      { tags: [] },
    );
    const current = await open();
    expect(current.tags).toEqual(["Keep", "Second"]);
    expect(current.boughtAt).toEqual(opened.boughtAt);
    expect(await audits("wishlistItem", saved.id)).toEqual([
      { changes: { tags: { from: ["Original"], to: ["Keep", "Second"] } } },
    ]);
    expect(
      await request("entity.mutate", {
        ...edit,
        expectedRevision: current.presentation.revision,
        data: { tags: [], boughtAt: null },
      }),
    ).toMatchObject({ status: 200 });
    expect(await open()).toMatchObject({ tags: [], boughtAt: null });
    const [row] = await getDb(ctx.db)
      .select({ tags: wishlistItem.tags, boughtAt: wishlistItem.boughtAt })
      .from(wishlistItem)
      .where(eq(wishlistItem.id, saved.id));
    expect(row).toEqual({ tags: [], boughtAt: null });
  });

  it("checks a Device link created behind the lock without a new timestamp", async () => {
    const saved = await seedDevice();
    const open = () => openDetail("device", saved.shortcode, deviceDetailOut);
    const opened = await open();
    const edit = {
      action: "update",
      entity: "device",
      id: saved.shortcode,
      data: { name: "Synthetic renamed phone", productId: null },
    };
    const { winner: hardware, loser } = await raceUniqueInsert(ctx, {
      winner: ({ markWinnerReady, releaseSignal }) =>
        withTransactionDatabase(ctx.db, async (db) => {
          const product = await insertFieldsFixture(db, "product", {
            name: "Synthetic hardware",
          });
          await getDb(db)
            .update(device)
            .set({ productId: product.id, updatedAt: saved.updatedAt })
            .where(eq(device.id, saved.id));
          markWinnerReady();
          await releaseSignal;
          return product;
        }),
      loser: () =>
        request(
          "entity.mutate",
          { ...edit, expectedRevision: opened.presentation.revision },
          { attempt: null },
        ),
    });
    expect(loser).toMatchObject({
      status: 409,
      json: { reason: "RECORD_EDIT_STALE" },
    });
    const current = await open();
    expect(current).toMatchObject({
      fields: {
        productId: {
          current: { assignment: { kind: "value", value: hardware.shortcode } },
        },
      },
      updatedAt: opened.updatedAt,
      name: opened.name,
    });
    expect(await audits("device", saved.id)).toEqual([]);
    expect(
      await request("entity.mutate", {
        ...edit,
        expectedRevision: current.presentation.revision,
      }),
    ).toMatchObject({ status: 200 });
    expect(await open()).toMatchObject({
      name: edit.data.name,
      fields: {
        productId: { current: { assignment: { kind: "inherit" } } },
      },
    });
    const [row] = await getDb(ctx.db)
      .select({ name: device.name, productId: device.productId })
      .from(device)
      .where(eq(device.id, saved.id));
    expect(row).toEqual(edit.data);
  });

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

  it("checks a Price seller created behind the lock without a new timestamp", async () => {
    const saved = await seedPrice({ withSeller: false });
    const opened = await detail(saved.shortcode);
    const { winner: seller, loser } = await raceUniqueInsert(ctx, {
      winner: ({ markWinnerReady, releaseSignal }) =>
        withTransactionDatabase(ctx.db, async (db) => {
          const seller = await insertFieldsFixture(db, "vendor", {
            name: "Synthetic new seller",
          });
          await getDb(db)
            .update(price)
            .set({ vendorId: seller.id, updatedAt: saved.updatedAt })
            .where(eq(price.id, saved.id));
          markWinnerReady();
          await releaseSignal;
          return seller;
        }),
      loser: () =>
        request(
          "entity.mutate",
          {
            action: "update",
            entity: "price",
            id: saved.shortcode,
            expectedRevision: opened.presentation.revision,
            data: { vendorId: null },
          },
          { attempt: null },
        ),
    });
    expect(loser).toMatchObject({
      status: 409,
      json: { reason: "RECORD_EDIT_STALE" },
    });
    expect(await detail(saved.shortcode)).toMatchObject({
      vendorId: seller.shortcode,
      updatedAt: opened.updatedAt,
    });
    expect(await priceAudits(saved.id)).toEqual([]);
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
    const attempt = await raceEditorSaves(edit, {
      note: "Second guarded note",
    });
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

  it("keeps the MCP schema and the unguarded Purchase update compatible", async () => {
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
    expect(await request("entity.mutate", guarded)).toMatchObject({
      status: 409,
      json: { reason: "RECORD_EDIT_STALE" },
    });
    const response = await request("entity.mutate", edit);
    expect(response).toMatchObject({ status: 200 });
  });

  it("serializes a Shipment carrier handoff, preserving unrelated tracking identities and replaying its attempt", async () => {
    const seedCarrier = (name: string) =>
      insertFieldsFixture(ctx.db, "vendor", { name });
    const [first, second, third] = await Promise.all([
      seedCarrier("First carrier"),
      seedCarrier("Handoff carrier"),
      seedCarrier("Other carrier"),
    ]);
    const primary = "SYNTHETIC1001";
    const absorbed = {
      carrierId: second.shortcode,
      carrierName: second.name,
      trackingNumber: primary,
    };
    const retained = {
      carrierId: third.shortcode,
      carrierName: third.name,
      trackingNumber: "SYNTHETIC1002",
    };
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/parcel",
          externalKey: "editor-test-scan",
          capturedAt: "2026-04-10T09:00:00Z",
          content: "Synthetic scan",
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: primary,
            distinctPackageEvidence: null,
            carrierId: first.shortcode,
            carrierName: first.name,
            trackingNumber: primary,
            extraTrackingNumbers: [absorbed, retained],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "editor-test-scan",
                kind: "in_transit",
                timeBasis: "stated_event",
                time: { kind: "date", value: "2026-04-10" },
                rawStatus: "Synthetic transit",
                location: null,
                carrierId: first.shortcode,
                carrierName: first.name,
                trackingNumber: primary,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [saved] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.trackingNumber, primary));
    if (!saved)
      throw new Error("Synthetic shipment evidence did not create a parcel");
    const before = await audits("shipment", saved.id);
    const opened = await openDetail(
      "shipment",
      saved.shortcode,
      shipmentDetailOut,
    );
    expect(opened.extraTrackingNumbers).toEqual([absorbed, retained]);
    const edit = {
      action: "update",
      entity: "shipment",
      id: saved.shortcode,
      expectedRevision: opened.presentation.revision,
      data: { carrierId: second.shortcode, purpose: "return" },
    };
    await raceEditorSaves(edit, {
      carrierId: third.shortcode,
      purpose: "outgoing",
    });
    const [row] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.id, saved.id));
    expect(row).toMatchObject({
      carrierId: second.id,
      purpose: "return",
      trackingNumber: primary,
      extraTrackingNumbers: [retained],
    });
    const current = await openDetail(
      "shipment",
      saved.shortcode,
      shipmentDetailOut,
    );
    expect(current).toMatchObject({
      carrierId: second.shortcode,
      purpose: "return",
      extraTrackingNumbers: [retained],
    });
    const after = await audits("shipment", saved.id);
    expect(after.map(({ changes }) => changes)).toEqual(
      expect.arrayContaining([
        {
          carrierId: { from: first.id, to: second.id },
          extraTrackingNumbers: { from: [absorbed, retained], to: [retained] },
        },
        { purpose: { from: "incoming", to: "return" } },
      ]),
    );
    expect(after).toHaveLength(before.length + 2);

    // The independent keyed removal still rejects a reference that no longer exists.
    const removed = await request("entity.mutate", {
      action: "update",
      entity: "shipment",
      id: saved.shortcode,
      data: {
        extraTrackingNumbers: [
          {
            op: "remove",
            key: { carrierId: second.shortcode, trackingNumber: primary },
          },
        ],
      },
    });
    expect(removed).toMatchObject({
      json: { reason: "COLLECTION_PATCH_PRECONDITION_FAILED" },
    });
    expect(await audits("shipment", saved.id)).toEqual(after);

    // Exercise the identity advisory lock independently of the money gate.
    // The fixture takes only that lock and touches the row after the HTTP
    // writer waits. Taking the row first would reverse these two locks.
    const evidenceChange = await raceUniqueInsert(ctx, {
      winner: ({ markWinnerReady, releaseSignal }) =>
        withTransactionDatabase(ctx.db, async (db) => {
          await lockShipmentWrites(db);
          markWinnerReady();
          await releaseSignal;
          await updateShipmentRowWithIdentity(db, saved.id, {
            extraTrackingNumbers: [],
            updatedAt: current.updatedAt,
          });
        }),
      loser: () =>
        request(
          "entity.mutate",
          {
            ...edit,
            expectedRevision: current.presentation.revision,
            data: { purpose: "incoming" },
          },
          { attempt: null },
        ),
    });
    expect(evidenceChange.loser).toMatchObject({
      status: 409,
      json: { reason: "RECORD_EDIT_STALE" },
    });
    const updated = await openDetail(
      "shipment",
      saved.shortcode,
      shipmentDetailOut,
    );
    expect(updated).toMatchObject({
      purpose: "return",
      updatedAt: current.updatedAt,
      extraTrackingNumbers: [],
    });
    expect(await audits("shipment", saved.id)).toEqual(after);
  });

  it("serializes scoped and exclusive Purchase edits, replays the winner, and saves zero from a reload", async () => {
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic seller",
    });
    const saved = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-04-10",
      statedTotal: 1000n,
      notes: "Original note",
    });
    const open = () =>
      openDetail("purchase", saved.shortcode, purchaseDetailOut);
    const opened = await open();
    const update = {
      action: "update",
      entity: "purchase",
      id: saved.shortcode,
    };
    const edit = {
      ...update,
      expectedRevision: opened.presentation.revision,
      data: { notes: "Scoped edit" },
    };
    await raceEditorSaves(edit, {
      notes: "Stale edit",
      statedTotal: 0,
    });
    expect(await audits("purchase", saved.id)).toEqual([
      { changes: { notes: { from: "Original note", to: "Scoped edit" } } },
    ]);
    const current = await open();
    expect(current).toMatchObject({ notes: "Scoped edit", statedTotal: 10 });
    expect(
      await request("entity.mutate", {
        ...update,
        expectedRevision: current.presentation.revision,
        data: { statedTotal: 0, notes: null },
      }),
    ).toMatchObject({ status: 200 });
    expect(await open()).toMatchObject({ notes: null, statedTotal: 0 });
    const [row] = await getDb(ctx.db)
      .select()
      .from(purchase)
      .where(eq(purchase.id, saved.id));
    expect(row).toMatchObject({ statedTotal: 0n, notes: null });
    expect(await audits("purchase", saved.id)).toHaveLength(2);

    // A current editor token conveys no authority to undo a cancellation.
    const correction = {
      ...update,
      data: { undoCancellation: "synthetic-receipt" },
    };
    expect(
      await request("entity.mutate", {
        ...correction,
        expectedRevision: (await open()).presentation.revision,
      }),
    ).toMatchObject({ status: 400, json: { reason: "CONSTRAINT_VIOLATION" } });
    expect(await request("entity.mutate", correction)).toMatchObject({
      status: 409,
      json: { reason: "RECORD_WORK_STALE" },
    });
    expect(await audits("purchase", saved.id)).toHaveLength(2);
  });

  it("uses Purchase assignments rather than inherited policy and checks stored values at the same timestamp", async () => {
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic order seller",
      itemizationExpectation: "required",
    });
    const category = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic category",
    });
    const points = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic points program",
      identity: { kind: "other" },
    });
    const saved = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-04-10",
      statedTotal: 1000n,
      sourceCurrency: "CAD",
      sourceStatedTotalMinor: 800,
      fxStatus: "manual",
      fxRate: 1.25,
      fxRateDate: "2026-04-10",
      pointsAccountId: points.id,
      pointsUsed: 10000,
      spendingCategoryId: category.id,
    });
    const open = () =>
      openDetail("purchase", saved.shortcode, purchaseDetailOut);
    const opened = await open();
    expect(opened.fields.itemizationExpectation).toMatchObject({
      current: { assignment: { kind: "inherit" } },
      result: { decision: { outcome: { value: "required" } } },
    });
    expect(opened.fields.spendingCategoryId.current.assignment).toMatchObject({
      kind: "value",
      value: category.shortcode,
    });
    await getDb(ctx.db)
      .update(vendor)
      .set({ itemizationExpectation: "not_expected" })
      .where(eq(vendor.id, seller.id));
    const inherited = await open();
    expect(inherited.fields.itemizationExpectation.result).toMatchObject({
      decision: { outcome: { value: "not_expected" } },
    });
    expect(inherited.presentation.revision).toBe(opened.presentation.revision);
    const edit = {
      action: "update",
      entity: "purchase",
      id: saved.shortcode,
      expectedRevision: opened.presentation.revision,
      data: { itemizationExpectation: "unknown" },
    };
    await getDb(ctx.db)
      .update(purchase)
      .set({
        itemizationExpectation: "required",
        updatedAt: saved.updatedAt,
      })
      .where(eq(purchase.id, saved.id));
    const current = await open();
    expect(current.updatedAt).toEqual(opened.updatedAt);
    expect(await request("entity.mutate", edit)).toMatchObject({
      status: 409,
      json: { reason: "RECORD_EDIT_STALE" },
    });
    expect(
      await request("entity.mutate", {
        ...edit,
        expectedRevision: current.presentation.revision,
        data: { itemizationExpectation: null },
      }),
    ).toMatchObject({ status: 200 });
    expect((await open()).fields.itemizationExpectation).toMatchObject({
      current: { assignment: { kind: "inherit" } },
      result: { decision: { outcome: { value: "not_expected" } } },
    });
    expect(await audits("purchase", saved.id)).toEqual([
      { changes: { itemizationExpectation: { from: "required", to: null } } },
    ]);
  });

  it("adds no database queries to negotiated details", async () => {
    const quote = await seedPrice();
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic query-count seller",
    });
    const parcel = await insertFieldsFixture(ctx.db, "shipment", {
      name: "Synthetic query-count shipment",
    });
    const receipt = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-04-10",
    });
    const wish = await seedWishlist();
    const phone = await seedDevice();
    for (const [entity, shortcode] of [
      ["price", quote.shortcode],
      ["shipment", parcel.shortcode],
      ["purchase", receipt.shortcode],
      ["wishlistItem", wish.shortcode],
      ["device", phone.shortcode],
    ]) {
      await request("entity.detail", { entity, shortcode });
      const countQueries = (input: unknown) =>
        withDatabaseOperationMetrics(async (metrics) => {
          expect(await request("entity.detail", input)).toMatchObject({
            status: 200,
          });
          return metrics.queryCount;
        });
      const plain = await countQueries({ entity, shortcode });
      const negotiated = await countQueries({
        entity,
        shortcode,
        presentation: { version: 1, surface: "page" },
      });
      expect(plain).toBeGreaterThan(0);
      expect(negotiated).toBe(plain);
    }
  });

  it("uses one more database query for a guarded stored save", async () => {
    const wish = await seedWishlist();
    const phone = await seedDevice();
    for (const [entity, id, first, second] of [
      [
        "wishlistItem",
        wish.shortcode,
        { tags: ["First"] },
        { tags: ["Second"] },
      ],
      ["device", phone.shortcode, { name: "First" }, { name: "Second" }],
    ] as const) {
      const countQueries = (input: unknown) =>
        withDatabaseOperationMetrics(async (metrics) => {
          expect(
            await request("entity.mutate", input, { attempt: null }),
          ).toMatchObject({ status: 200 });
          return metrics.queryCount;
        });
      const edit = { action: "update", entity, id };
      const plain = await countQueries({ ...edit, data: first });
      const { presentation } = await openPresentedDetail(entity, id);
      expect(presentation.revision).toEqual(expect.any(String));
      const guarded = await countQueries({
        ...edit,
        expectedRevision: presentation.revision,
        data: second,
      });
      expect(guarded).toBe(plain + 1);
    }
  });

  it("keeps link and gallery edits outside the stored-row revision", async () => {
    for (const entity of ["artist", "plant"] as const) {
      const { shortcode } = await insertFieldsFixture(ctx.db, entity, {
        name: "Synthetic record",
      });
      const { presentation } = await openPresentedDetail(entity, shortcode);
      expect(presentation.editor).toBeDefined();
      expect(presentation.revision).toBeUndefined();
      expect(
        await request("entity.mutate", {
          action: "update",
          entity,
          id: shortcode,
          expectedRevision: "synthetic-revision",
          data: { name: "Synthetic changed name" },
        }),
      ).toMatchObject({ status: 400 });
    }
  });
});
