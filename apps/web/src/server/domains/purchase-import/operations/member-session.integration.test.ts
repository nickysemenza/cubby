import { buildActorContext, systemActor } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { userId } from "@cubby/schemas/identifiers";
import { recordGapsPage } from "@cubby/schemas/kernel/work";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { eq, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { readResearchBasis } from "~/server/ai/fields/research-record";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import {
  evidenceBinding,
  factKey,
  recordKey,
  scopeState,
} from "~/server/db/kernel-schema";
import {
  financialTransactionAllocation,
  run,
  sourceOrderObservation,
} from "~/server/db/schema";
import { createExpense } from "~/server/domains/expense/repo/crud";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { attachExistingImageToEntity } from "~/server/domains/image/repo/image";
import { updateProduct } from "~/server/domains/product/repo/crud";
import { expireStaleRuns } from "~/server/domains/purchase-import/operations/run-review";
import { orderEventKey } from "~/server/domains/purchase-import/policy/payment-keys";
import { updatePurchase } from "~/server/domains/purchase/repo/purchase";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  completeMemberSessionAssignment,
  heartbeatMemberSession,
  readMemberSession,
  startMemberSession,
} from "~/server/domains/run/repo/member-session";
import { insertOperation } from "~/server/domains/run/repo/run-operation";
import {
  memberRecordHasWork,
  memberRecordStillOwed,
} from "~/server/domains/work/service/member-record-work";
import { readRecordWorkQueue } from "~/server/domains/work/service/work-queue-read";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import {
  decide,
  householdWrite,
  reconcileNow,
  resolveForRead,
} from "~/server/kernel/api";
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

describe("Member session assignments", () => {
  const ctx = withTestDb();
  it("serializes competing sessions, recovers an expired assignment, and requires a matching receipt for completion", async () => {
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic session vendor",
      orderEvidence: "receipt_only",
    });
    const id = vendor.output.id;
    const now = Date.now();
    const start = () =>
      startMemberSession(
        ctx.db,
        ctx.actor,
        [id],
        async (source) => {
          expect(source).toBe(ctx.db);
          // An independent writer can enter while this eligibility read is open.
          await householdWrite(ctx.db, async (tx) => {
            await getDb(tx).execute(sql`SELECT 1`);
          });
          return true;
        },
        now,
      );
    const attempts = await Promise.allSettled([start(), start()]);
    const winner = attempts.find((item) => item.status === "fulfilled");
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(attempts.filter((item) => item.status === "rejected")).toHaveLength(
      1,
    );
    if (!winner || winner.status !== "fulfilled")
      throw new Error("No session acquired the record");
    expect(
      (await readMemberSession(ctx.db, ctx.actor, winner.value.run))
        .assignments,
    ).toMatchObject([{ record: id, state: "claimed" }]);
    await expect(
      heartbeatMemberSession(
        ctx.db,
        ctx.actor,
        winner.value.run,
        now + 31 * 60_000,
      ),
    ).rejects.toThrow(/expired/);
    const sweep = await expireStaleRuns(ctx.db, new Date(now + 31 * 60_000));
    expect(sweep.expired).toBeGreaterThanOrEqual(1);
    await expect(
      heartbeatMemberSession(ctx.db, ctx.actor, winner.value.run),
    ).rejects.toThrow(/not running/);
    const replacement = await startMemberSession(
      ctx.db,
      ctx.actor,
      [id],
      async () => true,
      now + 31 * 60_000,
    );
    const [session] = await getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.shortcode, replacement.run));
    const record = await resolveForRead(ctx.db, id);
    if (!session || !record)
      throw new Error("Synthetic session target missing");
    const readWork = vi.fn(async () => false);
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        winner.value.run,
        id,
        readWork,
      ),
    ).rejects.toThrow(/assignment is not active/);
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        readWork,
      ),
    ).rejects.toThrow(/receipt/);
    expect(readWork).toHaveBeenCalledExactlyOnceWith(ctx.db, id, false);
    await insertOperation(getDb(ctx.db), {
      runId: session.id,
      operationId: "synthetic-outcome",
      kind: "target_outcome",
      inputFingerprint: "synthetic",
      state: "completed",
      result: {
        target: {
          entityId: record.id,
          entityKind: record.entity,
          state: "completed",
        },
      },
    });
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async () => true,
      ),
    ).rejects.toThrow(/remaining Agent work/);
    await setDataException(
      ctx.db,
      {
        entityId: id,
        check: "vendor_website",
        reason: "not_applicable",
        note: "The synthetic supplier trades offline.",
        run: replacement.run,
      },
      ctx.actor,
    );
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async () => true,
      ),
    ).rejects.toThrow(/remaining Agent work/);
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async (_db, _record, researchReceipt) => {
          expect(researchReceipt).toBe(true);
          return false;
        },
      ),
    ).toEqual({ completed: true, runCompleted: true });
    expect(
      (await readMemberSession(ctx.db, ctx.actor, replacement.run)).assignments,
    ).toMatchObject([{ record: id, state: "completed" }]);
  });
  it.each(["api", "mcp"] as const)(
    "records %s field research under its active assignment",
    async (channel) => {
      const vendor = await createRepoIdentity(ctx, "vendor", {
        name: "Synthetic research vendor",
        website: null,
      });
      const id = vendor.output.id;
      const started = await startMemberSession(
        ctx.db,
        ctx.actor,
        [id],
        async () => true,
      );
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
          "idempotency-key": "synthetic-research-operation",
        }),
        actorContext: {
          ...ctx.actor,
          channel,
          agentId: "member-session:synthetic-session",
          oauthClientId: channel === "mcp" ? "synthetic-session" : null,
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
        run: started.run,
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
          .parse(await callHttp("suggestion.research", input)).data;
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
      expect(
        (await readMemberSession(ctx.db, ctx.actor, started.run)).assignments,
      ).toMatchObject([{ record: id, state: "claimed" }]);
      expect(
        await completeMemberSessionAssignment(
          ctx.db,
          ctx.actor,
          started.run,
          id,
          async () => false,
        ),
      ).toEqual({ completed: true, runCompleted: true });
    },
  );

  it("completes settled Products without conversion snapshots, accepts ordinary updates, and still rejects remaining work or non-member writes", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic session member",
      userId: ctx.actor.userId,
    });
    const otherUserId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db)
      .insert(user)
      .values({
        id: otherUserId,
        name: "Synthetic other member",
        email: `other-${otherUserId}@example.test`,
        emailVerified: true,
      });
    const otherActor = buildActorContext(otherUserId, "web");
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
    const stillOwed = (
      db: typeof ctx.db,
      id: string,
      researchReceipt: boolean,
    ) =>
      memberRecordStillOwed(
        db,
        { actor: ctx.actor, id, memberPartyId: member.id },
        researchReceipt,
      );
    const session = await startMemberSession(
      ctx.db,
      ctx.actor,
      [product.id],
      (db, id) =>
        memberRecordHasWork(db, {
          actor: ctx.actor,
          id,
          memberPartyId: member.id,
        }),
    );

    // Non-member, system, and unchanged audit entries cannot satisfy the session receipt.
    await logAuditEntry(ctx.db, ctx.actor, {
      entityKind: "product",
      entityId: product.entityId,
      action: "update",
      changes: { model: { from: null, to: null } },
    });
    await logAuditEntry(ctx.db, systemActor(), {
      entityKind: "product",
      entityId: product.entityId,
      action: "update",
      changes: { notes: { from: null, to: "System touch" } },
    });
    await logAuditEntry(ctx.db, otherActor, {
      entityKind: "product",
      entityId: product.entityId,
      action: "update",
      changes: { notes: { from: null, to: "Other member touch" } },
    });
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        product.id,
        async () => false,
      ),
    ).rejects.toThrow(/matching session receipt/);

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

    // Settling the last research check via ordinary product update completes
    // even when QualitySnapshot and ProductConversionCoverage are absent.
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

    // A reopened session cannot reuse the prior session's committed update.
    const reopened = await startMemberSession(
      ctx.db,
      ctx.actor,
      [product.id],
      async () => true,
    );
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        reopened.run,
        product.id,
        async () => false,
      ),
    ).rejects.toThrow(/matching session receipt/);
  });

  it("recognizes committed Purchase itemization and Purchase-linked Expense writes during the active lease", async () => {
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic itemization vendor",
    });
    const order = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-04-10",
    });
    const session = await startMemberSession(
      ctx.db,
      ctx.actor,
      [order.output.id],
      async () => true,
    );
    const importRun = await ensureRun(ctx.db, ctx.actor, {
      purpose: "file_import",
      trigger: "manual",
      execution: false,
    });
    await insertOperation(getDb(ctx.db), {
      runId: importRun,
      operationId: "commit-conflict",
      kind: "commit_purchase_import",
      inputFingerprint: "synthetic-conflict",
      state: "completed",
      result: {
        items: [{ purchaseId: order.output.id, outcome: "conflict" }],
      },
    });
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        order.output.id,
        async () => false,
      ),
    ).rejects.toThrow(/matching session receipt/);

    await insertOperation(getDb(ctx.db), {
      runId: importRun,
      operationId: "commit-updated",
      kind: "commit_purchase_import",
      inputFingerprint: "synthetic-updated",
      state: "completed",
      result: {
        items: [{ purchaseId: order.output.id, outcome: "updated" }],
      },
    });
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        order.output.id,
        async () => {
          await createExpense(
            ctx.db,
            makeExpenseInput({
              name: "Synthetic concurrent line",
              purchaseId: order.output.id,
              cost: 3,
            }),
            ctx.actor,
          );
          // Model a transaction that chose its timestamp before preflight but
          // became visible only after the work read.
          await getDb(ctx.db).execute(sql`
            UPDATE "Purchase" SET "updatedAt" = '2000-01-01'::timestamp
            WHERE shortcode = ${order.output.id}
          `);
          return false;
        },
      ),
    ).rejects.toThrow(/record changed during the work check/i);
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        order.output.id,
        async () => false,
      ),
    ).toEqual({ completed: true, runCompleted: true });

    const secondSession = await startMemberSession(
      ctx.db,
      ctx.actor,
      [order.output.id],
      async () => true,
    );
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        secondSession.run,
        order.output.id,
        async () => false,
      ),
    ).rejects.toThrow(/matching session receipt/);
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic itemized line",
        purchaseId: order.output.id,
        cost: 12.5,
      }),
      ctx.actor,
    );
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        secondSession.run,
        order.output.id,
        async () => false,
      ),
    ).toEqual({ completed: true, runCompleted: true });
  });

  const assertPurchaseEventClaim = async (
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
    const otherMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic other purchase party",
      userId: otherUserId,
    });
    const otherActor = buildActorContext(otherUserId, "web");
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
      sourceKind: "file",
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
      .insert(factKey)
      .values({
        key: `purchaseEvent:${scopeKey}`,
        factKind: "orderObservation",
        factId: observation.id,
      });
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

    const quality = (
      await loadDataQualities(ctx.db, "purchase", [order.entityId], "live")
    ).get(order.entityId);
    expect(quality?.gaps.map((gap) => gap.check)).toContain(
      "purchase_itemization",
    );

    const request = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const otherRequest = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: otherUserId } }),
    );

    const readResult = await callMcpTool(
      createMcpServer(),
      "machinery_read",
      { action: "read", input: { entity: "purchase", id: order.output.id } },
      request,
      {},
    );
    expect(readResult.isError).not.toBe(true);
    expect(readResult.structuredContent).toMatchObject({
      machinery: {
        stage: "waiting",
        nextActor: "agent",
        gaps: {
          items: [
            expect.objectContaining({
              kind: "decision",
              workClass: "agent_work",
              actor: "agent",
              cause:
                "purchaseEvent.order.reviewed-product-identity-accepted-item",
              input: "the reviewed Product identity for this accepted item",
              actions: [],
              declaredBy: expect.objectContaining({
                scopeKind: "purchaseEvent",
              }),
            }),
          ],
        },
      },
    });

    const gapsResult = await callMcpTool(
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
    expect(gapsResult.isError).not.toBe(true);
    expect(
      recordGapsPage
        .parse(gapsResult.structuredContent)
        .items.map((item) => item.shortcode),
    ).toContain(order.output.id);

    // Record detail Work queue (without memberWorkOnly) keeps kernel gaps in the Machinery panel.
    expect(
      (
        await readRecordWorkQueue(ctx.db, {
          id: order.output.id,
          memberPartyId: member.id,
          memberOnly: false,
        })
      ).items.some((item) => item.key.startsWith("kernel-gap:")),
    ).toBe(false);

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
      .object({ run: z.string() })
      .parse(startResult.structuredContent);

    // Unrelated Purchase edit satisfies receipt check, but completion stays refused while purchaseEvent agent work remains open.
    await updatePurchase(
      ctx.db,
      order.output.id,
      { notes: "Synthetic session check note" },
      ctx.actor,
    );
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

    // Other member cannot see or claim this private Purchase.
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
    const otherStart = await callMcpTool(
      createMcpServer(),
      "run",
      {
        action: "member_session_start",
        input: { records: [order.output.id] },
      },
      otherRequest,
      {},
    );
    expect(otherStart.isError).toBe(true);

    // A Purchase with ONLY a purchase_itemization quality gap and no agent work stays unclaimable.
    const qualityOnlyOrder = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-04-13",
    });
    expect(
      await memberRecordHasWork(ctx.db, {
        actor: ctx.actor,
        id: qualityOnlyOrder.output.id,
        memberPartyId: member.id,
      }),
    ).toBe(false);

    // A Purchase with ONLY a member_hold or evidence_wait gap stays unclaimable.
    const holdOrder = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-04-13",
    });
    const waitOrder = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-04-13",
    });
    await getDb(ctx.db)
      .insert(recordKey)
      .values([
        {
          scopeKind: "purchaseEvent",
          scopeKey: `order:synthetic-hold-${holdOrder.entityId}`,
          entity: "purchase",
          naturalKey: "purchase",
          entityId: holdOrder.entityId,
        },
        {
          scopeKind: "purchaseEvent",
          scopeKey: `order:synthetic-wait-${waitOrder.entityId}`,
          entity: "purchase",
          naturalKey: "purchase",
          entityId: waitOrder.entityId,
        },
      ]);
    await getDb(ctx.db)
      .insert(scopeState)
      .values([
        {
          scopeKind: "purchaseEvent",
          scopeKey: `order:synthetic-hold-${holdOrder.entityId}`,
          version: 1,
          rules: "synthetic-hold",
          stage: "needs_you",
          gaps: [
            {
              kind: "decision",
              input: "whether these order records are the same",
              actor: "you",
              workClass: "member_hold",
              holdKind: "duplicate",
              cause: "purchaseEvent.order.duplicate",
              roster: "stable",
              since: "2026-04-13T12:00:00.000Z",
              until: null,
              inputHash: null,
              actions: [
                {
                  channel: "identity",
                  kind: "distinct",
                  subject: `purchase:${holdOrder.entityId}`,
                  field: `purchase:${order.entityId}`,
                  label: "Different purchases",
                },
              ],
            },
          ],
        },
        {
          scopeKind: "purchaseEvent",
          scopeKey: `order:synthetic-wait-${waitOrder.entityId}`,
          version: 1,
          rules: "synthetic-wait",
          stage: "waiting",
          gaps: [
            {
              kind: "evidence",
              input: "the bank charge",
              actor: "source:the bank",
              workClass: "evidence_wait",
              holdKind: null,
              cause: "purchaseEvent.order.bank-charge",
              roster: "stable",
              since: "2026-04-13T12:00:00.000Z",
              until: null,
              inputHash: null,
              actions: [],
            },
          ],
        },
      ]);
    expect(
      await memberRecordHasWork(ctx.db, {
        actor: ctx.actor,
        id: holdOrder.output.id,
        memberPartyId: member.id,
      }),
    ).toBe(false);
    expect(
      await memberRecordHasWork(ctx.db, {
        actor: ctx.actor,
        id: waitOrder.output.id,
        memberPartyId: member.id,
      }),
    ).toBe(false);

    // Bank-booked Purchase owned only via another member's tender stays fenced from this member.
    const otherAccount = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic other member card",
      identity: { kind: "cash" },
      ledgerPartyId: otherMember.shortcode,
    });
    const tenderOnlyOrder = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-04-13",
    });
    const otherCharge = await seedBankTransaction(ctx.db, {
      accountId: otherAccount.entityId,
      kind: "purchase",
      status: "posted",
      amount: 2500n,
      transactionDate: "2026-04-13",
      postedDate: "2026-04-13",
    });
    await withKernelApply(null, async () => {
      await getDb(ctx.db).insert(financialTransactionAllocation).values({
        purchaseId: tenderOnlyOrder.entityId,
        transactionId: otherCharge.id,
        amountMinor: 2500n,
      });
    });
    await getDb(ctx.db)
      .insert(recordKey)
      .values({
        scopeKind: "purchaseEvent",
        scopeKey: `order:synthetic-tender-${tenderOnlyOrder.entityId}`,
        entity: "purchase",
        naturalKey: "purchase",
        entityId: tenderOnlyOrder.entityId,
      });
    await getDb(ctx.db)
      .insert(scopeState)
      .values({
        scopeKind: "purchaseEvent",
        scopeKey: `order:synthetic-tender-${tenderOnlyOrder.entityId}`,
        version: 1,
        rules: "synthetic-tender-agent",
        stage: "waiting",
        gaps: [
          {
            kind: "decision",
            input:
              "how recorded aggregate spending transfers to the priced order lines",
            actor: "agent",
            workClass: "agent_work",
            holdKind: null,
            cause:
              "purchaseEvent.order.how-recorded-aggregate-spending-transfers-pr",
            roster: "stable",
            since: "2026-04-13T12:00:00.000Z",
            until: null,
            inputHash: null,
            actions: [],
          },
        ],
      });
    expect(
      await memberRecordHasWork(ctx.db, {
        actor: ctx.actor,
        id: tenderOnlyOrder.output.id,
        memberPartyId: member.id,
      }),
    ).toBe(false);
    expect(
      await memberRecordHasWork(ctx.db, {
        actor: otherActor,
        id: tenderOnlyOrder.output.id,
        memberPartyId: otherMember.id,
      }),
    ).toBe(true);

    // A Product with ONLY a product_display_image gap (non-orphaned, unstocked, brand/model/category filled) stays unclaimable.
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
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic display-image product expense",
        purchaseId: qualityOnlyOrder.output.id,
        productId: displayImageOnly.id,
        cost: 10,
      }),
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
    expect(productQuality?.gaps.map((gap) => gap.check)).toEqual([
      "product_display_image",
    ]);
    expect(
      await memberRecordHasWork(ctx.db, {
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
    const [settledScope] = await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: scopeKey },
    ]);
    expect(
      settledScope?.gaps.some((gap) => gap.workClass === "agent_work"),
    ).toBe(false);
    const settledQuality = (
      await loadDataQualities(ctx.db, "purchase", [order.entityId], "live")
    ).get(order.entityId);
    expect(settledQuality?.gaps.map((gap) => gap.check)).not.toContain(
      "purchase_itemization",
    );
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

    // Any kernel-gap with offered actions listed by machinery_read.gaps is claimable,
    // while an optional fields gap with empty actions stays unclaimable.
    const fieldsOrder = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-04-14",
    });
    const emptyFieldsOrder = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-04-14",
    });
    await getDb(ctx.db)
      .insert(scopeState)
      .values([
        {
          scopeKind: "fields",
          scopeKey: `purchase:${fieldsOrder.entityId}`,
          version: 1,
          rules: "synthetic-fields-review",
          stage: "waiting",
          gaps: [
            {
              kind: "decision",
              input: "Review Notes",
              actor: "agent",
              workClass: "agent_work",
              holdKind: null,
              cause: "fields.review",
              roster: "stable",
              since: "2026-04-14T12:00:00.000Z",
              until: null,
              inputHash: null,
              actions: [
                {
                  channel: "assignment",
                  kind: "set",
                  subject: `purchase:${fieldsOrder.entityId}`,
                  field: "notes",
                  value: "Synthetic reviewed note",
                  label: "Use this value",
                },
              ],
            },
          ],
        },
        {
          scopeKind: "fields",
          scopeKey: `purchase:${emptyFieldsOrder.entityId}`,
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
        },
      ]);
    expect(
      await memberRecordHasWork(ctx.db, {
        actor: ctx.actor,
        id: fieldsOrder.output.id,
        memberPartyId: member.id,
      }),
    ).toBe(true);
    expect(
      await memberRecordHasWork(ctx.db, {
        actor: ctx.actor,
        id: emptyFieldsOrder.output.id,
        memberPartyId: member.id,
      }),
    ).toBe(false);
  };

  it.each(["order key", "transaction key"] as const)(
    "surfaces and claims purchaseEvent agent_work with a %s while preserving authority and quality guards",
    async (keyKind) => {
      expect.hasAssertions();
      await assertPurchaseEventClaim(keyKind);
    },
  );
});
