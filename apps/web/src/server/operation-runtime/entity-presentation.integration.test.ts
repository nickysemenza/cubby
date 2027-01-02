import { priceCreateInput } from "@cubby/schemas/entity-contracts/price";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { recordPrice } from "~/domains/price/server/repo/price";
import {
  entityListMetaSchema,
  type PresentationRequest,
} from "~/entity/model/read-presentation";
import {
  loadEntityDetailSchemas,
  loadEntityListSchemas,
} from "~/entity/model/read-schemas/loaders";
import { readPathValue } from "~/entity/read-path";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { logTestDatabaseQueries } from "~/server/testing/log-database-queries";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import {
  ingredientRef,
  insertEntityAttachments,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createOperationDispatch } from "./operation-dispatch.server";

const responseData = z.object({ ok: z.literal(true), data: z.unknown() });
const wireRecord = z.looseObject({});
const listPage = z.object({
  items: z.array(z.looseObject({ id: z.string() })),
  meta: entityListMetaSchema,
  selectedFields: z.array(z.string()).optional(),
});
const presentationFor = (
  surface: PresentationRequest["surface"],
): PresentationRequest => ({
  version: 1,
  surface,
});

describe("negotiated HTTP entity presentation", () => {
  const ctx = withTestDb("mcp");
  const actor = (db = ctx.db) =>
    requireActor(
      createTestRequestContext(db, {
        auth: { userId: ctx.actor.userId },
      }),
    );

  function httpSession(access: "browser" | "native" | "agent" = "browser") {
    const { loggedDb, executedSql } = logTestDatabaseQueries(ctx.db);
    const context = actor(loggedDb);
    const browser = access === "browser";
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(
          access === "agent"
            ? {
                ...context,
                actorContext: {
                  ...context.actorContext,
                  agentId: "synthetic-agent",
                },
              }
            : context,
          {
            channel: browser ? "browser" : "native",
            credential: browser ? "cookie" : "bearer",
          },
        ),
    });
    return async (
      operation: "entity.detail" | "entity.list" | "entity.mutate",
      input: object,
      status: number | readonly number[] = 200,
    ) => {
      executedSql.length = 0;
      const started = performance.now();
      const response = await handleOperationRequest(
        new Request(`https://cubby.example/api/operations/${operation}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(browser && { "x-cubby-surface": "browser" }),
            ...(operation === "entity.mutate" && {
              "idempotency-key": crypto.randomUUID(),
            }),
          },
          body: JSON.stringify({ operation, input }),
        }),
      );
      const body = await response.text();
      const elapsed = performance.now() - started;
      const allowedStatuses = typeof status === "number" ? [status] : status;
      if (!allowedStatuses.includes(response.status))
        throw new Error(
          `Expected HTTP ${allowedStatuses.join(" or ")}, received ${response.status}: ${body}`,
        );
      const queries = executedSql.length;
      const payload: unknown = JSON.parse(body);
      const data = response.ok ? responseData.parse(payload).data : undefined;
      const reason = response.ok ? undefined : wireRecord.parse(payload).reason;
      return {
        data,
        reason,
        status: response.status,
        bytes: Buffer.byteLength(body),
        queries,
        elapsed,
      };
    };
  }

  async function seedFreePrice() {
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Price product",
    });
    const result = await recordPrice(
      ctx.db,
      priceCreateInput.parse({
        productId: parseShortcodeFor("product", product.shortcode),
        seenOn: "2026-10-04",
        price: 0,
        amount: { value: 1, unit: "each" },
      }),
      ctx.actor,
    );
    return result.shortcode;
  }

  async function compare(
    http: ReturnType<typeof httpSession>,
    operation: "entity.detail" | "entity.list",
    input: Record<string, unknown> & { entity: string; fields?: string[] },
    surface: PresentationRequest["surface"],
  ) {
    const legacy = await http(operation, input);
    const offered = await http(operation, {
      ...input,
      presentation: presentationFor(surface),
    });
    expect(legacy.queries).toBeGreaterThan(0);
    const priceEditorPage =
      operation === "entity.list" &&
      input.entity === "price" &&
      surface === "page";
    // One receipt projection per page plus the snapshot's BEGIN and COMMIT.
    expect(offered.queries).toBe(legacy.queries + (priceEditorPage ? 3 : 0));
    const { presentation: _, ...body } = wireRecord.parse(offered.data);
    if (operation === "entity.list") {
      const { presentation: _list, ...meta } = wireRecord.parse(body.meta);
      body.meta = meta;
      body.items = z
        .array(wireRecord)
        .parse(body.items)
        .map(({ inlineEdit: _edit, ...row }) => row);
    }
    expect(body).toEqual(legacy.data);
    console.info("HTTP presentation", {
      operation,
      entity: input.entity,
      surface,
      selected: input.fields !== undefined,
      legacyBytes: legacy.bytes,
      bytes: offered.bytes,
      sql: offered.queries,
      legacyMs: Math.round(legacy.elapsed),
      ms: Math.round(offered.elapsed),
    });
    return offered.data;
  }

  it("preserves Price zero, null detail, and both legacy list branches", async () => {
    const shortcode = await seedFreePrice();
    const http = httpSession();
    const offered = await compare(
      http,
      "entity.detail",
      { entity: "price", shortcode },
      "page",
    );
    const { detailOutput } = await loadEntityDetailSchemas("price");
    const item = detailOutput.parse(offered);
    const { presentation } = item;
    expect(readPathValue(item, "price")).toBe(0);
    expect(readPathValue(item, "vendorId")).toBeNull();
    expect(presentation).toMatchObject({
      version: 1,
      surface: "page",
      revision: expect.any(String),
      actions: expect.arrayContaining(["edit"]),
      sections: expect.arrayContaining([
        {
          id: "about",
          place: "main",
          folded: false,
          keepWhenEmpty: false,
          emptyActions: ["edit"],
        },
      ]),
      editor: {
        intents: {
          full: [
            "productId",
            "vendorId",
            "seenOn",
            "price",
            "amount",
            "estimated",
            "sourceUrl",
            "note",
          ],
        },
      },
    });
    const order = presentation?.sections.map(({ id }) => id);
    expect(order?.[0]).toBe("about");

    const filters = { ids: [shortcode] };
    const { selectedListOutput, listOutput } =
      await loadEntityListSchemas("price");
    for (const fields of [["price"], undefined]) {
      const result = await compare(
        http,
        "entity.list",
        { entity: "price", filters, fields },
        "page",
      );
      const parsed = (fields ? selectedListOutput : listOutput).parse(result);
      const {
        meta: { presentation: page },
        items,
      } = parsed;
      expect(page).toMatchObject({
        version: 1,
        surface: "page",
        columns: expect.arrayContaining(["price"]),
        actions: expect.arrayContaining(["create", "edit"]),
        mobile: { subtitle: ["vendorId", "seenOn"], trailing: ["price"] },
      });
      expect(page?.createFields).toBeUndefined();
      expect(items).toHaveLength(1);
      expect(readPathValue(items[0], "price")).toBe(0);
      expect(items[0]).toMatchObject({
        inlineEdit: {
          fields: presentation?.editor?.intents.full,
          revision: presentation?.revision,
        },
      });
      expect(items[0]).not.toHaveProperty("presentation");
    }

    const native = httpSession("native");
    const nativeList = {
      entity: "price",
      filters,
      pagination: { pageIndex: 0, pageSize: 1 },
      includeTotals: false,
    };
    const nativePlan = listPage.parse(
      await compare(native, "entity.list", nativeList, "native"),
    ).meta.presentation;
    expect(nativePlan?.createFields).toEqual([
      "productId",
      "vendorId",
      "seenOn",
      "price",
      "amount",
      "estimated",
      "sourceUrl",
      "note",
    ]);
    const presentedNativeList = {
      ...nativeList,
      presentation: presentationFor("native"),
    };
    const suppressedNative = listPage.parse(
      (
        await native("entity.list", {
          ...presentedNativeList,
          includeActions: false,
        })
      ).data,
    ).meta.presentation;
    expect(suppressedNative?.actions).toEqual([]);
    expect(suppressedNative?.createFields).toBeUndefined();

    const suppressed = listPage.parse(
      (
        await http("entity.list", {
          entity: "price",
          filters,
          fields: ["price"],
          includeActions: false,
          presentation: presentationFor("inspector"),
        })
      ).data,
    );
    expect(suppressed.meta.presentation).toMatchObject({
      columns: [
        "productId",
        "vendorId",
        "seenOn",
        "price",
        "amount",
        "unitPrice",
        "estimated",
      ],
      actions: [],
    });
    expect(suppressed.items[0]).not.toHaveProperty("actions");

    const missing = generateShortcode("price");
    expect(
      (
        await http("entity.detail", {
          entity: "price",
          shortcode: missing,
          presentation: presentationFor("page"),
        })
      ).data,
    ).toBeNull();
    const emptyList = listPage.parse(
      (
        await http("entity.list", {
          entity: "price",
          filters: { ids: [missing] },
          fields: ["price"],
          presentation: presentationFor("page"),
        })
      ).data,
    );
    expect(emptyList.items).toEqual([]);
    expect(emptyList.meta.presentation?.actions).toEqual(
      expect.arrayContaining(["create", "edit"]),
    );
    await http(
      "entity.detail",
      {
        entity: "price",
        shortcode,
        presentation: { version: 2, surface: "page" },
      },
      400,
    );
    await http(
      "entity.list",
      {
        entity: "price",
        filters,
        presentation: { version: 1, surface: "mobile" },
      },
      400,
    );

    const agent = httpSession("agent");
    const restricted = detailOutput.parse(
      (
        await agent("entity.detail", {
          entity: "price",
          shortcode,
          presentation: presentationFor("native"),
        })
      ).data,
    ).presentation;
    expect(restricted?.actions).toEqual([]);
    expect(restricted?.editor).toBeUndefined();
    const restrictedList = listPage.parse(
      (await agent("entity.list", presentedNativeList)).data,
    ).meta.presentation;
    expect(restrictedList?.actions).toEqual([]);
    expect(restrictedList?.createFields).toBeUndefined();

    const kernel = entityKernelContextSchema.parse(actor());
    const mcp = createMcpServer();
    for (const action of ["get", "list"]) {
      const result = await callMcpTool(
        mcp,
        "entity_read",
        {
          action,
          input: {
            entity: "price",
            ...(action === "get" ? { id: shortcode } : { filters }),
          },
        },
        kernelRequestContext(kernel),
        { entityKernel: kernel },
      );
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.structuredContent)).toContain(shortcode);
      expect(JSON.stringify(result.structuredContent)).not.toContain(
        '"presentation"',
      );
    }
  });

  it("projects browser workflows and their row fields only for the member's ordinary page", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shipment seller",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      date: "2026-10-01",
      vendorId: vendor.id,
    });
    const shipment = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic incoming box",
      purpose: "incoming",
      purchaseId: purchase.id,
    });
    const input = {
      entity: "shipment",
      filters: { ids: [shipment.shortcode] },
      fields: ["displayName"],
    };
    const browser = httpSession();
    const pageRead = await browser("entity.list", {
      ...input,
      presentation: presentationFor("page"),
    });
    const page = listPage.parse(pageRead.data);
    const workflows = ["findReceipt", "investigateOnly", "findPurchase"];
    expect(page.meta.presentation?.actions).toEqual(
      expect.arrayContaining(workflows),
    );
    expect(page.selectedFields).toEqual(input.fields);
    expect(page.items[0]).toMatchObject({
      actions: expect.arrayContaining(
        workflows.map((id) => ({ id, enabled: true, reason: null })),
      ),
    });
    expect(readPathValue(page.items[0], "purchaseId")).toBe(purchase.shortcode);

    const legacy = await browser("entity.list", input);
    const native = await httpSession("native")("entity.list", {
      ...input,
      presentation: presentationFor("native"),
    });
    const suppressed = await browser("entity.list", {
      ...input,
      includeActions: false,
      presentation: presentationFor("page"),
    });
    const agent = await httpSession("agent")("entity.list", {
      ...input,
      presentation: presentationFor("page"),
    });
    const withPurchase = await browser("entity.list", {
      ...input,
      fields: [...input.fields, "purchaseId"],
    });
    // A guarded page adds BEGIN, one batched revision read and COMMIT.
    expect(pageRead.queries).toBe(withPurchase.queries + 3);
    expect(page.items[0]).toMatchObject({
      inlineEdit: { revision: expect.any(String) },
    });
    for (const read of [legacy, native, suppressed, agent]) {
      const result = listPage.parse(read.data);
      expect(result.items[0]).not.toHaveProperty("inlineEdit");
      for (const action of workflows) {
        expect(result.meta.presentation?.actions ?? []).not.toContain(action);
        expect(result.items[0]?.actions ?? []).not.toContainEqual(
          expect.objectContaining({ id: action }),
        );
      }
      expect(readPathValue(result.items[0], "purchaseId")).toBeUndefined();
    }
  });

  it("preserves Shipment tracking and Purchase inspector links, editor intents and folded evidence", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic purchase vendor",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      date: "2026-10-01",
      vendorId: vendor.id,
    });
    const shipment = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic empty tracking box",
      purpose: "incoming",
      purchaseId: purchase.id,
    });
    const http = httpSession("native");
    const shipmentDetail = await compare(
      http,
      "entity.detail",
      { entity: "shipment", shortcode: shipment.shortcode },
      "native",
    );
    const shipmentSchema = await loadEntityDetailSchemas("shipment");
    const { presentation: shipmentPlan } =
      shipmentSchema.detailOutput.parse(shipmentDetail);
    expect(shipmentPlan).toMatchObject({
      surface: "native",
      editor: { intents: { full: ["purpose", "carrierId"] } },
    });
    expect(shipmentPlan?.sections[0]).toMatchObject({
      id: "tracking",
      place: "main",
    });

    const browser = httpSession();
    const purchaseDetail = await compare(
      browser,
      "entity.detail",
      { entity: "purchase", shortcode: purchase.shortcode },
      "inspector",
    );
    const purchaseSchema = await loadEntityDetailSchemas("purchase");
    const { presentation: purchasePlan } =
      purchaseSchema.detailOutput.parse(purchaseDetail);
    expect(purchasePlan?.sections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "products", place: "record" }),
        expect.objectContaining({ id: "runs", place: "main", folded: true }),
      ]),
    );
    expect(purchasePlan?.editor?.intents).toMatchObject({
      vendor: ["vendorId"],
      identity: ["date", "orderId", "notes"],
    });

    for (const entity of ["shipment", "purchase"] as const) {
      const result = await compare(
        http,
        "entity.list",
        {
          entity,
          filters: {},
          fields: ["displayName"],
          includeTotals: false,
        },
        "native",
      );
      const {
        meta: { presentation },
        items,
      } = listPage.parse(result);
      expect(items).toHaveLength(1);
      expect(presentation?.mobile.meta.length).toBeGreaterThan(0);
      expect(presentation?.actions).toContain("edit");
      expect(presentation?.actions.includes("create")).toBe(
        entity === "purchase",
      );
    }
  });

  async function openGalleryEditor(entity: "recipe" | "purchase") {
    const makeImage = () =>
      createUploadedImageRecord(ctx.db, {
        key: `images/${crypto.randomUUID()}.jpg`,
        filename: "synthetic.jpg",
        contentType: "image/jpeg",
        size: 100,
      });
    const [first, second, appended] = await Promise.all([
      makeImage(),
      makeImage(),
      makeImage(),
    ]);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic attachment vendor",
    });
    const ingredient = await insertWithShortcode(ctx.db, "ingredient", {
      name: "Synthetic recipe ingredient",
    });
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic shared photo owner",
    });
    await insertEntityAttachments(ctx.db, {
      entityId: project.id,
      imageId: first.id,
    });
    const createData =
      entity === "recipe"
        ? {
            name: "Synthetic recipe with photos",
            sections: [
              {
                ingredients: [ingredientRef(ingredient.shortcode)],
                instructions: [{ instruction: "Simmer" }],
              },
            ],
          }
        : { vendorId: vendor.shortcode, date: "2026-10-01" };
    const http = httpSession("native");
    const presentation = presentationFor("native");
    const list = await http("entity.list", {
      entity,
      filters: {},
      presentation,
    });
    expect(listPage.parse(list.data).meta.presentation?.createFields).toContain(
      "pendingImageIds",
    );
    const created = await http("entity.mutate", {
      action: "create",
      entity,
      data: {
        ...createData,
        pendingImageIds: [first.shortcode, second.shortcode],
      },
    });
    const {
      item: { id },
    } = z.object({ item: z.object({ id: z.string() }) }).parse(created.data);
    const { detailOutput } = await loadEntityDetailSchemas(entity);
    const open = async () => {
      const reply = await http("entity.detail", {
        entity,
        shortcode: id,
        presentation,
      });
      return {
        order: z
          .object({
            attachments: z.array(z.object({ id: z.string() })),
          })
          .parse(reply.data)
          .attachments.map((item) => item.id),
        plan: detailOutput.parse(reply.data).presentation,
      };
    };
    const opened = await open();
    expect(opened.order).toEqual([first.shortcode, second.shortcode]);
    expect(opened.plan?.editor?.intents.full).toEqual(
      expect.arrayContaining([
        "pendingImageIds",
        "removeImageIds",
        "imageOrder",
      ]),
    );
    return {
      first: first.shortcode,
      second: second.shortcode,
      appended: appended.shortcode,
      opened,
      open,
      http,
      update: { action: "update", entity, id },
    };
  }

  it("preserves native Recipe photo addition, reorder and removal", async () => {
    const { first, second, appended, http, open, update } =
      await openGalleryEditor("recipe");
    await http("entity.mutate", {
      ...update,
      data: { pendingImageIds: [appended] },
    });
    expect((await open()).order).toEqual([first, second, appended]);
    await http("entity.mutate", {
      ...update,
      data: { imageOrder: [appended, second], removeImageIds: [first] },
    });
    expect((await open()).order).toEqual([appended, second]);
  });

  it("serializes competing Purchase photo edits and appends without overwriting a newer order", async () => {
    const { first, second, appended, http, open, opened, update } =
      await openGalleryEditor("purchase");
    const expectedRevision = z.string().parse(opened.plan?.revision);
    await http("entity.mutate", {
      ...update,
      data: { imageOrder: [second, first] },
    });
    const current = await open();
    expect(current.order).toEqual([second, first]);
    // The gallery-only reorder advanced its revision without changing the scalar fingerprint.
    const scalarRevision = (revision?: string) =>
      revision?.split(".").slice(0, 2).join(".");
    expect(scalarRevision(current.plan?.revision)).toBe(
      scalarRevision(expectedRevision),
    );
    expect(current.plan?.revision).not.toBe(expectedRevision);
    await http(
      "entity.mutate",
      {
        ...update,
        expectedRevision: scalarRevision(expectedRevision),
        data: { removeImageIds: [first] },
      },
      400,
    );
    const stale = await http(
      "entity.mutate",
      { ...update, expectedRevision, data: { removeImageIds: [first] } },
      409,
    );
    expect(stale.reason).toBe("RECORD_EDIT_STALE");
    await http("entity.mutate", {
      ...update,
      expectedRevision,
      data: { pendingImageIds: [appended] },
    });
    const added = await open();
    expect(added.order).toEqual([second, first, appended]);

    const removedOrder = [appended, second];
    const remove = {
      ...update,
      expectedRevision: added.plan?.revision,
      data: { imageOrder: removedOrder, removeImageIds: [first] },
    };
    const movedOrder = [first, appended, second];
    const [removed, moved] = await Promise.all([
      http("entity.mutate", remove, [200, 409]),
      http(
        "entity.mutate",
        { ...remove, data: { imageOrder: movedOrder } },
        [200, 409],
      ),
    ]);
    expect([removed.status, moved.status].toSorted((a, b) => a - b)).toEqual([
      200, 409,
    ]);
    expect(
      [removed, moved].find((result) => result.status === 409)?.reason,
    ).toBe("RECORD_EDIT_STALE");
    const winner = await open();
    expect(winner.order).toEqual(
      removed.status === 200 ? removedOrder : movedOrder,
    );
    if (removed.status === 409) {
      await http("entity.mutate", {
        ...remove,
        expectedRevision: winner.plan?.revision,
      });
    }
    expect((await open()).order).toEqual(removedOrder);
  });

  it("projects Task's ordinary parent and blockers and accepts both through native writes", async () => {
    const parent = await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic task parent",
    });
    const blocker = await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic task blocker",
    });
    const http = httpSession("native");
    const entity = "task";
    const presentation = presentationFor("native");
    const listed = await http("entity.list", {
      entity,
      filters: {},
      presentation,
    });
    const create = listPage.parse(listed.data).meta.presentation?.createFields;
    expect(create).toContain("parentTaskId");
    expect(create).not.toContain("blockedByIds");
    expect(create).not.toContain("sortOrder");
    const created = await http("entity.mutate", {
      action: "create",
      entity,
      data: {
        name: "Synthetic subtask",
        parentTaskId: parent.shortcode,
        trade: "planning",
      },
    });
    const {
      item: { id },
    } = z.object({ item: z.object({ id: z.string() }) }).parse(created.data);
    const { detailOutput } = await loadEntityDetailSchemas(entity);
    const open = async () =>
      detailOutput.parse(
        (await http("entity.detail", { entity, shortcode: id, presentation }))
          .data,
      );
    const opening = await open();
    expect(readPathValue(opening, "parentTaskId")).toBe(parent.shortcode);
    expect(opening.presentation?.editor?.intents.full).toEqual(
      expect.arrayContaining(["parentTaskId", "blockedByIds"]),
    );
    expect(opening.presentation?.editor?.intents.full).not.toContain("notes");
    expect(opening.presentation?.editor?.intents.full).not.toContain(
      "sortOrder",
    );
    await http("entity.mutate", {
      action: "update",
      entity,
      id,
      data: { parentTaskId: null, blockedByIds: [blocker.shortcode] },
    });
    const saved = await open();
    expect(readPathValue(saved, "parentTaskId")).toBeNull();
    expect(readPathValue(saved, "blockedByIds")).toEqual([blocker.shortcode]);
  });

  it("offers the descendant filter on empty Project relations", async () => {
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic project",
      kind: "household",
    });
    const { detailOutput } = await loadEntityDetailSchemas("project");
    for (const surface of ["native", "page"] as const) {
      const result = await httpSession()("entity.detail", {
        entity: "project",
        shortcode: project.shortcode,
        presentation: presentationFor(surface),
      });
      const plan = detailOutput.parse(result.data).presentation;
      expect(
        plan?.sections.find((section) => section.id === "purchases")
          ?.emptyActions,
      ).toContain("include-descendants");
    }
  });

  it("keeps an answer report in place while its independent read is empty", async () => {
    const expense = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic report expense",
      cost: 0n,
      costType: "materials",
    });
    const result = await httpSession()("entity.detail", {
      entity: "expense",
      shortcode: expense.shortcode,
      presentation: presentationFor("page"),
    });
    const { detailOutput } = await loadEntityDetailSchemas("expense");
    expect(
      detailOutput.parse(result.data).presentation?.sections,
    ).toContainEqual({
      id: "attribution-summary",
      place: "main",
      folded: false,
      keepWhenEmpty: true,
      emptyActions: [],
    });
  });
});
