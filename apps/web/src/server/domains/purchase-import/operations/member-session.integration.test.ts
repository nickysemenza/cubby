import { eq, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { readResearchBasis } from "~/server/ai/fields/research-record";
import { getDb } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { expireStaleRuns } from "~/server/domains/purchase-import/operations/run-review";
import {
  completeMemberSessionAssignment,
  heartbeatMemberSession,
  readMemberSession,
  startMemberSession,
} from "~/server/domains/run/repo/member-session";
import { insertOperation } from "~/server/domains/run/repo/run-operation";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { householdWrite, resolveForRead } from "~/server/kernel/api";
import { createMcpServer } from "~/server/mcp/server";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { callMcpTool, listMcpTools } from "~/server/testing/mcp-test-utils";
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
});
