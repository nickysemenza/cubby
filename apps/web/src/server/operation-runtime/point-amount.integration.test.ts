import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { getDb } from "~/server/db/helpers/core";
import { inventoryEntry, location, price } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { listAuditLog } from "~/server/generic/audit-log/operations/audit-log.server";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createOperationDispatch } from "./operation-dispatch.server";

const point = { value: 2, unit: "each" };
const range = { ...point, upperValue: 3 };
const mutationId = z.object({ item: z.object({ id: z.string() }) });

function mutationTransport(ctx: ReturnType<typeof withTestDb>) {
  const requestContext = () =>
    requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
  const httpMutation = (input: object, operation = "entity.mutate") => {
    const context = requestContext();
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(
          {
            ...context,
            actorContext: { ...context.actorContext, channel: "web" },
          },
          { channel: "browser", credential: "cookie" },
        ),
    });
    return handleOperationRequest(
      new Request(`https://cubby.example/api/operations/${operation}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cubby-surface": "browser",
          "idempotency-key": randomUUID(),
        },
        body: JSON.stringify({ operation, input }),
      }),
    );
  };
  return { requestContext, httpMutation };
}

const expectValidationError = async (
  request: Response | Promise<Response>,
  field?: string,
) => {
  const response = await request;
  const body: unknown = await response.json();
  expect({ status: response.status, body }).toMatchObject({
    status: 400,
    body: { reason: "INVALID_INPUT" },
  });
  if (field) {
    expect(body).toMatchObject({
      validationIssues: expect.arrayContaining([
        expect.objectContaining({ path: expect.arrayContaining([field]) }),
      ]),
    });
  }
};

describe("point-amount entity writes", () => {
  const ctx = withTestDb("mcp");
  const { requestContext, httpMutation } = mutationTransport(ctx);
  const mcpMutation = (action: "create" | "update", input: object) => {
    const entityKernel = entityKernelContextSchema.parse(requestContext());
    return callMcpTool(
      createMcpServer(),
      "entity",
      { action, input },
      kernelRequestContext(entityKernel),
      { entityKernel },
    );
  };

  it("validates Price ranges before HTTP and MCP writes and keeps free prices and partial edits", async () => {
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Price widget",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Price seller",
    });
    const data = {
      productId: product.shortcode,
      vendorId: vendor.shortcode,
      seenOn: "2026-10-01",
      price: 0,
      note: "Original note",
      amount: point,
    };
    const create = { entity: "price", data: { ...data, amount: range } };
    const rows = () =>
      getDb(ctx.db).select().from(price).where(eq(price.productId, product.id));
    await expectValidationError(
      httpMutation({ action: "create", ...create }),
      "upperValue",
    );
    expect((await mcpMutation("create", create)).isError).toBe(true);
    expect(await rows()).toEqual([]);

    const created = await mcpMutation("create", { entity: "price", data });
    expect(created.isError).not.toBe(true);
    const {
      item: { id },
    } = mutationId.parse(created.structuredContent);
    const [before] = await rows();
    expect(before).toMatchObject({
      shortcode: id,
      price: 0n,
      amountValue: 2,
      amountUnit: "each",
      vendorId: vendor.id,
      note: "Original note",
    });
    const audit = () =>
      listAuditLog(ctx.db, {
        entityKind: "price",
        entityId: before!.id,
        limit: 20,
      });
    const beforeAudit = await audit();
    const update = { action: "update", entity: "price", id };
    const invalidEdit = { amount: range, price: 1, note: "Rejected note" };
    await expectValidationError(
      httpMutation({ ...update, data: invalidEdit }),
      "upperValue",
    );
    expect(
      (await mcpMutation("update", { entity: "price", id, data: invalidEdit }))
        .isError,
    ).toBe(true);
    await expectValidationError(
      httpMutation({ ...update, data: { amount: { ...point, value: 0 } } }),
      "value",
    );
    await expectValidationError(
      httpMutation({ ...update, data: { amount: null } }),
    );
    expect(await rows()).toEqual([before]);
    expect(await audit()).toEqual(beforeAudit);

    const edited = await mcpMutation("update", {
      entity: "price",
      id,
      data: { amount: { ...point, value: 4 }, note: null },
    });
    expect(edited.isError).not.toBe(true);
    const cleared = await httpMutation({ ...update, data: { vendorId: null } });
    expect(cleared.status).toBe(200);
    expect(await rows()).toMatchObject([
      {
        price: 0n,
        amountValue: 4,
        amountUnit: "each",
        vendorId: null,
        note: null,
      },
    ]);

    const free = await httpMutation({
      action: "create",
      entity: "price",
      data: {
        productId: product.shortcode,
        seenOn: "2026-10-02",
        price: 0,
        amount: point,
      },
    });
    expect(free.status).toBe(200);
    const reply = z.object({ data: mutationId }).parse(await free.json());
    expect(await rows()).toContainEqual(
      expect.objectContaining({
        shortcode: reply.data.item.id,
        price: 0n,
        estimated: false,
        vendorId: null,
        note: null,
      }),
    );
  });

  it("validates Inventory ranges before HTTP creates and recounts", async () => {
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Inventory widget",
    });
    const home = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Inventory home",
      type: "house",
    });
    const location = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Inventory shelf",
      type: "room",
      parentId: home.id,
    });
    const create = { action: "create", entity: "inventory" };
    const data = {
      productId: product.shortcode,
      locationId: location.shortcode,
    };
    const rows = () =>
      getDb(ctx.db)
        .select()
        .from(inventoryEntry)
        .where(eq(inventoryEntry.productId, product.id));
    await expectValidationError(
      httpMutation({ ...create, data: { ...data, amount: range } }),
      "upperValue",
    );
    expect(await rows()).toEqual([]);

    const created = await httpMutation({
      ...create,
      data: { ...data, amount: point },
    });
    expect(created.status).toBe(200);
    const [before] = await rows();
    expect(before).toMatchObject({
      amountValue: 2,
      amountUnit: "each",
      placement: "stock",
    });
    await expectValidationError(
      httpMutation({
        action: "update",
        entity: "inventory",
        id: before!.shortcode,
        data: { amount: range, placement: "installed" },
      }),
      "upperValue",
    );
    expect(await rows()).toEqual([before]);
  });
});

describe("point-amount inventory commands", () => {
  const ctx = withTestDb("mcp");
  const { httpMutation } = mutationTransport(ctx);
  const invoke = (operation: string, input: object) =>
    httpMutation(input, operation);

  const fixture = async () => {
    const home = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic stock home",
      type: "house",
    });
    const room = (name: string) =>
      insertWithShortcode(ctx.db, "location", {
        name,
        type: "room",
        parentId: home.id,
      });
    const source = await room("Synthetic source");
    const target = await room("Synthetic target");
    const product = (name: string) =>
      insertWithShortcode(ctx.db, "product", { name });
    const first = await product("Synthetic first");
    const second = await product("Synthetic second");
    const fresh = await product("Synthetic new");
    const stock = (productId: typeof first.id) =>
      insertWithShortcode(ctx.db, "inventory", {
        productId,
        locationId: source.id,
        amountValue: 5,
        amountUnit: point.unit,
      });
    const existing = await stock(first.id);
    const sibling = await stock(second.id);
    const db = getDb(ctx.db);
    const rows = () =>
      db
        .select()
        .from(inventoryEntry)
        .where(
          inArray(inventoryEntry.productId, [first.id, second.id, fresh.id]),
        )
        .orderBy(inventoryEntry.id);
    return {
      db,
      source,
      target,
      first,
      second,
      fresh,
      existing,
      sibling,
      rows,
    };
  };

  it.each(["existing", "new"] as const)(
    "rejects a ranged bulk add to a %s slot atomically",
    async (slot) => {
      const { source, first, second, fresh, rows } = await fixture();
      const product = slot === "existing" ? first : fresh;
      const submit = (amount: typeof range | typeof point) =>
        invoke("inventory.bulkAdd", {
          locationId: source.shortcode,
          items: [
            { productId: second.shortcode, amount: point },
            { productId: product.shortcode, amount },
          ],
        });
      const before = await rows();
      const invalid = await submit(range);
      expect.soft(await rows()).toEqual(before);
      await expectValidationError(invalid, "upperValue");
      await expectValidationError(
        await submit({ ...point, value: 0 }),
        "value",
      );
      expect(await rows()).toEqual(before);

      const valid = await submit(point);
      expect(valid.status).toBe(200);
      expect(await valid.json()).toMatchObject({
        data: {
          createdCount: slot === "new" ? 1 : 0,
          mergedCount: slot === "new" ? 1 : 2,
        },
      });
      expect(await rows()).toContainEqual(
        expect.objectContaining({
          productId: product.id,
          locationId: source.id,
          amountValue: slot === "new" ? 2 : 7,
          amountUnit: "each",
        }),
      );
    },
  );

  it("rejects a ranged recount without committing a sibling decision or stamping the location", async () => {
    const { db, source, existing, sibling, rows } = await fixture();
    const before = await rows();
    const stamp = async () => {
      const [row] = await db
        .select({ value: location.lastBulkInventory })
        .from(location)
        .where(eq(location.id, source.id));
      return row?.value;
    };
    const originalStamp = await stamp();
    const submit = (amount: typeof range | typeof point) =>
      invoke("inventory.reconcileSession", {
        locationId: source.shortcode,
        expectedInventoryEntryIds: [existing.shortcode, sibling.shortcode],
        snapshotUpdatedAt: new Date(
          Math.max(...before.map((row) => row.updatedAt.getTime())),
        ),
        resolutions: [
          { kind: "verify", inventoryEntryId: sibling.shortcode },
          { kind: "adjust", inventoryEntryId: existing.shortcode, amount },
        ],
      });
    const invalid = await submit(range);
    expect(await rows()).toEqual(before);
    expect(await stamp()).toBe(originalStamp);
    await expectValidationError(invalid, "upperValue");
    await expectValidationError(await submit({ ...point, value: 0 }), "value");
    expect(await rows()).toEqual(before);
    expect(await stamp()).toBe(originalStamp);

    expect((await submit(point)).status).toBe(200);
    expect(await rows()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: existing.id,
          amountValue: 2,
          amountUnit: "each",
          verifiedAt: expect.any(Date),
        }),
        expect.objectContaining({
          id: sibling.id,
          amountValue: 5,
          verifiedAt: expect.any(Date),
        }),
      ]),
    );
    expect(await stamp()).toBeInstanceOf(Date);
  });

  it.each(["inventory.moveEntries", "inventory.resolveScanStrays"])(
    "%s rejects ranged transfers atomically and accepts point and whole-entry moves",
    async (operation) => {
      const { source, target, first, existing, sibling, rows } =
        await fixture();
      const submit = (quantity: typeof range | typeof point) =>
        invoke(
          operation,
          operation === "inventory.moveEntries"
            ? {
                items: [
                  {
                    inventoryEntryId: sibling.shortcode,
                    targetLocationId: target.shortcode,
                  },
                  {
                    inventoryEntryId: existing.shortcode,
                    targetLocationId: target.shortcode,
                    quantity,
                  },
                ],
              }
            : {
                targetLocationId: target.shortcode,
                moves: [
                  { entryId: sibling.shortcode },
                  { entryId: existing.shortcode, quantity },
                ],
              },
        );
      const before = await rows();
      const invalid = await submit(range);
      expect.soft(await rows()).toEqual(before);
      await expectValidationError(invalid, "upperValue");
      await expectValidationError(
        await submit({ ...point, value: 0 }),
        "value",
      );
      expect(await rows()).toEqual(before);

      expect((await submit(point)).status).toBe(200);
      expect(await rows()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: existing.id,
            locationId: source.id,
            amountValue: 3,
            amountUnit: "each",
          }),
          expect.objectContaining({
            productId: first.id,
            locationId: target.id,
            amountValue: 2,
            amountUnit: "each",
          }),
          expect.objectContaining({
            id: sibling.id,
            locationId: target.id,
            amountValue: 5,
            amountUnit: "each",
          }),
        ]),
      );
    },
  );
});
