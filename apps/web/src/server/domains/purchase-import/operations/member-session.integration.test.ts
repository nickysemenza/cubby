import { entitySchema } from "@cubby/schemas/entity";
import { userId } from "@cubby/schemas/identifiers";
import { recordGapsPage } from "@cubby/schemas/kernel/work";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { readResearchBasis } from "~/server/ai/fields/research-record";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  evidenceBinding,
  recordKey,
  scopeState,
} from "~/server/db/kernel-schema";
import { sourceOrderObservation } from "~/server/db/schema";
import { createExpense } from "~/server/domains/expense/repo/crud";
import { attachExistingImageToEntity } from "~/server/domains/image/repo/image";
import { updateProduct } from "~/server/domains/product/repo/crud";
import { expireStaleRuns } from "~/server/domains/purchase-import/operations/run-review";
import { orderEventKey } from "~/server/domains/purchase-money/policy/payment-keys";
import {
  completeMemberSessionAssignment,
  readMemberSession,
  startMemberSession,
} from "~/server/domains/run/repo/member-session";
import { memberRecordStillOwed } from "~/server/domains/work/service/member-record-work";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { decide, reconcileNow } from "~/server/kernel/api";
import { createMcpServer } from "~/server/mcp/server";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { callMcpTool, listMcpTools } from "~/server/testing/mcp-test-utils";
import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductIdentityFixture,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

describe("Member sessions (lightweight batch provenance & direct MCP edits)", () => {
  const ctx = withTestDb();

  it("allows concurrent lightweight batch Runs without leases or receipt checks, and expires only after the 2-hour inactivity cutoff", async () => {
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic session vendor",
      orderEvidence: "receipt_only",
    });
    const id = vendor.output.id;
    const attempts = await Promise.allSettled([
      startMemberSession(ctx.db, ctx.actor, [id]),
      startMemberSession(ctx.db, ctx.actor, [id]),
    ]);
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(
      2,
    );
    const [first, second] = attempts.map((item) => {
      if (item.status !== "fulfilled") throw item.reason;
      return item.value;
    });
    expect(
      (await readMemberSession(ctx.db, ctx.actor, first!.run)).assignments,
    ).toEqual([{ record: id, state: "active" }]);

    // No 30-minute lease expiry: still active after 31 minutes.
    const thirtyOneMin = new Date(Date.now() + 31 * 60_000);
    await expireStaleRuns(ctx.db, thirtyOneMin);
    expect(
      (await readMemberSession(ctx.db, ctx.actor, first!.run)).assignments,
    ).toEqual([{ record: id, state: "active" }]);

    // Remaining work still blocks completion.
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        first!.run,
        id,
        async () => true,
      ),
    ).rejects.toThrow(/remaining Agent work/);

    // Once no work remains, completion succeeds without requiring a separate RunOperation receipt.
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        first!.run,
        id,
        async () => false,
      ),
    ).toEqual({ completed: true, runCompleted: true });
    expect(
      (await readMemberSession(ctx.db, ctx.actor, first!.run)).assignments,
    ).toEqual([{ record: id, state: "completed" }]);

    // Standard 2-hour inactivity sweep marks the untouched second Run stale ("released").
    const sweep = await expireStaleRuns(
      ctx.db,
      new Date(Date.now() + 125 * 60_000),
    );
    expect(sweep.expired).toBeGreaterThanOrEqual(1);
    expect(
      (await readMemberSession(ctx.db, ctx.actor, second!.run)).assignments,
    ).toEqual([{ record: id, state: "released" }]);
  });

  it.each(["api", "mcp"] as const)(
    "records %s field research and data exceptions directly without requiring a Member session",
    async (channel) => {
      const vendor = await createRepoIdentity(ctx, "vendor", {
        name: "Synthetic direct research vendor",
        website: null,
      });
      const id = vendor.output.id;
      const target = {
        entity: "vendor" as const,
        id,
        field: "itemizationExpectation",
      };
      const basis = await readResearchBasis(ctx.db, target);
      const context = requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const session = {
        ...context,
        headers: new Headers({
          "idempotency-key": "synthetic-direct-research",
        }),
        actorContext: {
          ...ctx.actor,
          channel,
          agentId: "member-session:synthetic-direct",
          oauthClientId: channel === "mcp" ? "synthetic-direct" : null,
        },
      };
      const http = createOperationDispatch({
        authenticate: async () =>
          systemPrincipal(session, { channel: "cli", credential: "api-key" }),
      }).handleOperationRequest;
      const callHttp = async (operation: string, input: unknown) => {
        const response = await http(
          new Request(`https://cubby.example/api/operations/${operation}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ operation, input }),
          }),
        );
        const body: unknown = await response.json();
        expect(response.status).toBe(200);
        return body;
      };
      const input = {
        ...target,
        basis: basis.basis,
        value: "required",
        confidence: 0.9,
        sources: [
          {
            url: "https://synthetic.example.test",
            note: "Synthetic official site",
          },
        ],
        model: "synthetic",
      };
      const { tools } = await listMcpTools(createMcpServer(), session, {});
      expect(await callHttp("mcp.listTools", null)).toMatchObject({
        ok: true,
        data: { tools: JSON.parse(JSON.stringify(tools)) },
      });
      const writeHttp = async () =>
        z
          .object({ ok: z.literal(true), data: z.unknown() })
          .parse(await callHttp("fieldAuthority.research", input)).data;
      const writeMcp = async () => {
        const result = await callMcpTool(
          createMcpServer(),
          "suggestions",
          { action: "research", input },
          session,
        );
        if (result.isError) throw new Error(JSON.stringify(result.content));
        return result.structuredContent;
      };
      const [first, replay] =
        channel === "api" ? [writeHttp, writeMcp] : [writeMcp, writeHttp];
      const recorded = await first();
      expect(recorded).toMatchObject({ status: "recorded" });
      expect(await replay()).toEqual(recorded);

      // Direct member MCP research wait succeeds with checkedAt and no Member session Run.
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic direct research product" }),
        ctx.actor,
      );
      const {
        rows: [clock],
      } = await getDb(ctx.db).execute<{ time: string }>(
        sql`SELECT clock_timestamp()::text AS time`,
      );
      await setDataException(
        ctx.db,
        {
          entityId: product.id,
          check: "product_brand",
          reason: "research_no_public_source",
          note: "Checked synthetic catalogs with no brand listing.",
          checkedAt: new Date(clock!.time).toISOString(),
        },
        session.actorContext,
      );
    },
  );

  it("completes settled Products without conversion snapshots and still rejects remaining work", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic session member",
      userId: ctx.actor.userId,
    });
    const brand = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic verified brand",
    });
    const category = await createRepoIdentity(ctx, "productCategory", {
      name: "Synthetic verified category",
    });
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic session shelf" }),
      ctx.actor,
    );
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic unrefreshed product" }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: product.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );
    const cover = await createImageFixture(ctx.db, "synthetic-verified-cover");
    const stillOwed = (db: typeof ctx.db, id: string) =>
      memberRecordStillOwed(db, {
        actor: ctx.actor,
        id,
        memberPartyId: member.id,
      });
    const session = await startMemberSession(ctx.db, ctx.actor, [product.id]);

    // Verify image, brand, and identifier while leaving product_category open:
    // real remaining Agent work still refuses completion.
    await updateProduct(
      ctx.db,
      product.entityId,
      { brandId: brand.output.id, model: "SYN-4200" },
      ctx.actor,
    );
    await attachExistingImageToEntity(
      ctx.db,
      { targetId: product.id, imageId: cover.shortcode },
      ctx.actor,
    );
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        product.id,
        stillOwed,
      ),
    ).rejects.toThrow(/no remaining Agent work/);

    // Settling the last research check completes even when QualitySnapshot and
    // ProductConversionCoverage are absent.
    await updateProduct(
      ctx.db,
      product.entityId,
      { categoryId: category.entityId },
      ctx.actor,
    );
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        product.id,
        stillOwed,
      ),
    ).toEqual({ completed: true, runCompleted: true });
    const [publishedSnapshot] = await getDb(ctx.db).execute<{ id: string }>(
      sql`SELECT "entityId"::text AS id FROM "QualitySnapshot"
        WHERE "entityId" = ${product.entityId} AND kind = ${entitySchema.enum.product}`,
      "objects",
    );
    expect(publishedSnapshot?.id).toBe(product.entityId);
  });

  const assertPurchaseEventVisibility = async (
    keyKind: "order key" | "transaction key",
  ) => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic purchase claim member",
      userId: ctx.actor.userId,
    });
    const otherUserId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db)
      .insert(user)
      .values({
        id: otherUserId,
        name: "Synthetic other purchase member",
        email: `other-purchase-${otherUserId}@example.test`,
        emailVerified: true,
      });
    await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic other purchase party",
      userId: otherUserId,
    });
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic online retailer",
      orderEvidence: "online_account",
    });
    const order = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-04-12",
      orderId: "SYN-CLAIM-1001",
    });
    const lump = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic lump aggregate",
        purchaseId: order.output.id,
        cost: 25,
        lineBasis: "allocation",
      }),
      ctx.actor,
    );
    const extraction = importExtractionOutcome.parse({
      status: "ready",
      candidate: {
        orderId: "SYN-CLAIM-1001",
        orderedAt: "2026-04-12",
        merchant: "Synthetic online retailer",
        currency: "USD",
        printedGrandTotal: 25,
        lines: [
          {
            title: "Synthetic retailer item",
            quantity: 1,
            amount: 25,
            lineKind: "principal",
          },
        ],
        payments: [],
      },
    });
    const orderKey = orderEventKey({
      ledgerPartyId: member.id,
      vendorId: vendor.entityId,
      orderKey: `vendor:${vendor.entityId}/order/syn-claim-1001`,
      sourceKind: "vendor_export",
      sourceExternalKey: "synthetic-order-claim-1001",
      sourceClaimId: null,
      extraction,
    });
    const scopeKey = keyKind === "order key" ? orderKey : crypto.randomUUID();
    const [observation] = await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: member.id,
        vendorId: vendor.entityId,
        purchaseId: order.entityId,
        orderKey: `vendor:${vendor.entityId}/order/syn-claim-1001`,
        sourceKind: "vendor_export",
        sourceExternalKey: "synthetic-order-claim-1001",
        checksum: "a".repeat(64),
        contentFingerprint: "synthetic-fingerprint-claim-1001",
        extraction,
        productBindings: [
          {
            lineIndex: 0,
            productId: null,
            stableLineId: "line-0",
            createProduct: true,
          },
        ],
      })
      .returning({ id: sourceOrderObservation.id });
    if (!observation) throw new Error("Synthetic order observation missing");
    await getDb(ctx.db)
      .insert(recordKey)
      .values([
        {
          scopeKind: "purchaseEvent",
          scopeKey,
          entity: "purchase",
          naturalKey: "purchase",
          entityId: order.entityId,
        },
        {
          scopeKind: "purchaseEvent",
          scopeKey,
          entity: "expense",
          naturalKey: "order-total",
          entityId: lump.entityId,
        },
      ]);
    await getDb(ctx.db)
      .update(sourceOrderObservation)
      .set({
        factKeys: sql`array_append(${sourceOrderObservation.factKeys}, ${`purchaseEvent:${scopeKey}`})`,
      })
      .where(sql`${sourceOrderObservation.id} = ${observation.id}`);
    await getDb(ctx.db)
      .insert(evidenceBinding)
      .values({
        scopeKind: "purchaseEvent",
        scopeKey: `payment:${observation.id}`,
        factKind: "orderObservation",
        factId: observation.id,
        eventKey: scopeKey,
        basis: "proven",
      });

    await reconcileNow(ctx.db, [{ kind: "purchaseEvent", key: scopeKey }]);

    const request = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const otherRequest = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: otherUserId } }),
    );

    const readResult = await callMcpTool(
      createMcpServer(),
      "machinery_read",
      {
        action: "gaps",
        input: {
          entity: ["purchase"],
          order: "oldest",
          cause: "kernel-gap/purchaseEvent/decision/agent_work",
          resultDetail: "full",
        },
      },
      request,
      {},
    );
    expect(readResult.isError).not.toBe(true);
    expect(
      recordGapsPage
        .parse(readResult.structuredContent)
        .items.map((item) => item.shortcode),
    ).toContain(order.output.id);

    // Other member cannot see this private Purchase's gaps.
    const otherGaps = await callMcpTool(
      createMcpServer(),
      "machinery_read",
      {
        action: "gaps",
        input: {
          entity: ["purchase"],
          order: "oldest",
          cause: "kernel-gap/purchaseEvent/decision/agent_work",
          resultDetail: "full",
        },
      },
      otherRequest,
      {},
    );
    expect(
      recordGapsPage
        .parse(otherGaps.structuredContent)
        .items.map((item) => item.shortcode),
    ).not.toContain(order.output.id);

    // Optional batch Run tracks the order, rejects premature completion, and completes once settled.
    const startResult = await callMcpTool(
      createMcpServer(),
      "run",
      {
        action: "member_session_start",
        input: { records: [order.output.id] },
      },
      request,
      {},
    );
    expect(startResult.isError).not.toBe(true);
    const started = z
      .object({ run: z.string(), records: z.array(z.string()) })
      .parse(startResult.structuredContent);
    expect(started.records).toEqual([order.output.id]);

    const prematureComplete = await callMcpTool(
      createMcpServer(),
      "run",
      {
        action: "member_session_complete",
        input: { run: started.run, record: order.output.id },
      },
      request,
      {},
    );
    expect(prematureComplete.isError).toBe(true);

    // A Product with only product_display_image or product_image gaps has no owed research work.
    const brand = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic display-image brand",
    });
    const category = await createRepoIdentity(ctx, "productCategory", {
      name: "Synthetic display-image category",
    });
    const displayImageOnly = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic display-image-only product",
        brandId: brand.output.id,
        model: "SYN-IMG-ONLY",
        categoryId: category.output.id,
      }),
      ctx.actor,
    );
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic image-only shelf" }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: displayImageOnly.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );
    const productQuality = (
      await loadDataQualities(
        ctx.db,
        "product",
        [displayImageOnly.entityId],
        "live",
      )
    ).get(displayImageOnly.entityId);
    expect(productQuality?.gaps.map((gap) => gap.check)).toEqual(
      expect.arrayContaining(["product_image", "product_display_image"]),
    );
    expect(
      await memberRecordStillOwed(ctx.db, {
        actor: ctx.actor,
        id: displayImageOnly.id,
        memberPartyId: member.id,
      }),
    ).toBe(false);

    // Resolving the accepted line's Product identity clears the purchaseEvent gap and allows session completion.
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `purchaseEvent:${scopeKey}`,
        field: "line:line-0",
        value: { kind: "existing", productId: displayImageOnly.entityId },
        scopes: [{ kind: "purchaseEvent", key: scopeKey }],
      },
    ]);
    await reconcileNow(ctx.db, [{ kind: "purchaseEvent", key: scopeKey }]);
    const completeResult = await callMcpTool(
      createMcpServer(),
      "run",
      {
        action: "member_session_complete",
        input: { run: started.run, record: order.output.id },
      },
      request,
      {},
    );
    expect(completeResult.isError).not.toBe(true);
    expect(completeResult.structuredContent).toEqual({
      completed: true,
      runCompleted: true,
    });

    // Actionless fields agent_work gap surfaces without executableAgentOnly filtering.
    const fieldsOrder = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-04-14",
    });
    await getDb(ctx.db)
      .insert(scopeState)
      .values({
        scopeKind: "fields",
        scopeKey: `purchase:${fieldsOrder.entityId}`,
        version: 1,
        rules: "synthetic-empty-fields",
        stage: "waiting",
        gaps: [
          {
            kind: "decision",
            input: "Optional field without offered action",
            actor: "agent",
            workClass: "agent_work",
            holdKind: null,
            cause: "fixture.empty-fields",
            roster: "stable",
            since: "2026-04-14T12:00:00.000Z",
            until: null,
            inputHash: null,
            actions: [],
          },
        ],
      });
    const { syncWorkItemsForScopes } = await import("~/server/kernel/api");
    await syncWorkItemsForScopes(ctx.db, [
      { kind: "fields", key: `purchase:${fieldsOrder.entityId}` },
    ]);
    expect(
      await memberRecordStillOwed(ctx.db, {
        actor: ctx.actor,
        id: fieldsOrder.output.id,
        memberPartyId: member.id,
      }),
    ).toBe(true);
  };

  it.each(["order key", "transaction key"] as const)(
    "surfaces purchaseEvent agent_work with a %s while preserving authority and quality guards",
    async (keyKind) => {
      expect.hasAssertions();
      await assertPurchaseEventVisibility(keyKind);
    },
  );
});
