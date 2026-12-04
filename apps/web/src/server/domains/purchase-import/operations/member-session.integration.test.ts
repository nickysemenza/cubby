import { buildActorContext, systemActor } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { userId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { readResearchBasis } from "~/server/ai/fields/research-record";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { createExpense } from "~/server/domains/expense/repo/crud";
import { attachExistingImageToEntity } from "~/server/domains/image/repo/image";
import { updateProduct } from "~/server/domains/product/repo/crud";
import { expireStaleRuns } from "~/server/domains/purchase-import/operations/run-review";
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
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { householdWrite, resolveForRead } from "~/server/kernel/api";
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
});
