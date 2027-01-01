import { priceCreateInput } from "@cubby/schemas/entities/price";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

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
      operation: "entity.detail" | "entity.list",
      input: object,
      status = 200,
    ) => {
      executedSql.length = 0;
      const started = performance.now();
      const response = await handleOperationRequest(
        new Request(`https://cubby.example/api/operations/${operation}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(browser && { "x-cubby-surface": "browser" }),
          },
          body: JSON.stringify({ operation, input }),
        }),
      );
      const body = await response.text();
      const elapsed = performance.now() - started;
      if (response.status !== status)
        throw new Error(
          `Expected HTTP ${status}, received ${response.status}: ${body}`,
        );
      const queries = executedSql.length;
      const data = response.ok
        ? responseData.parse(JSON.parse(body)).data
        : undefined;
      return { data, bytes: Buffer.byteLength(body), queries, elapsed };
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
