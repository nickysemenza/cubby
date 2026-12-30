import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { beforeEach, afterEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { readResearchBasis } from "~/server/ai/fields/research-record";
import { withConnection } from "~/server/db";
import { INTERACTIVE_CONNECTIONS } from "~/server/db/db-runtime-resolver";
import { getDb } from "~/server/db/helpers/core";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { run as runTable } from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createImageFixture } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createMcpServer } from "./server";
import type { ToolArguments } from "./tools/tool-registration";

describe("MCP write connection budget", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());
  it("starts selected reconciliation and field Sweeps through member MCP dispatch", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic checking",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const records = [];
    for (let i = 0; i < 50; i++) {
      const posting = await insertWithShortcode(
        ctx.db,
        "financialTransaction",
        {
          accountId: account.id,
          kind: "purchase",
          status: "posted",
          amount: 400n,
          postedDate: "2026-09-02",
        },
      );
      records.push({ entity: "financialTransaction", id: posting.shortcode });
    }
    const request = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    // Occupy all interactive leases inside this request. The failed dispatch
    // must have a definite outcome before a caller retries it.
    const holdConnections = <T>(
      count: number,
      fn: () => Promise<T>,
    ): Promise<T> =>
      count <= 0
        ? fn()
        : withConnection(ctx.db, () => holdConnections(count - 1, fn));
    const stopped = await callMcpTool(
      createMcpServer(),
      "run",
      { action: "sweep", input: { families: [{ family: "field" }] } },
      {
        ...request,
        currentParty: () =>
          holdConnections(INTERACTIVE_CONNECTIONS, request.currentParty),
      },
    );
    expect(stopped.isError).toBe(true);
    expect(JSON.stringify(stopped.content)).toContain(
      "DATABASE_CONNECTION_TIMEOUT",
    );
    expect(JSON.stringify(stopped.content)).toContain("No Sweep was created");
    expect(
      await getDb(ctx.db)
        .select({ id: runTable.id })
        .from(runTable)
        .where(eq(runTable.purpose, "sweep")),
    ).toEqual([]);
    const field = await callMcpTool(
      createMcpServer(),
      "run",
      { action: "sweep", input: { families: [{ family: "field" }] } },
      request,
    );
    expect(field.isError ? field.content : null).toBeNull();
    expect(field.structuredContent).toHaveProperty("runId");

    const session = {
      ...request,
      actorContext: {
        ...ctx.actor,
        agentId: "member-session:synthetic-replay",
      },
      headers: new Headers({ "idempotency-key": "synthetic-replay" }),
    };
    const args = {
      action: "sweep",
      input: { families: [{ family: "reconciliation", records }] },
    };
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // A concurrent money writer holds the money lock: a reconciliation Sweep
    // starts without waiting on it (ADR 0036).
    const blocker = getDb(ctx.db).transaction(async (tx) => {
      await acquireMoneyLock(tx);
      locked.resolve();
      await release.promise;
    });
    await Promise.race([locked.promise, blocker]);
    let first;
    try {
      first = await callMcpTool(createMcpServer(), "run", args, session);
    } finally {
      release.resolve();
      await blocker;
    }
    const replay = await callMcpTool(createMcpServer(), "run", args, session);
    expect(first.isError ? first.content : null).toBeNull();
    expect(replay.structuredContent).toEqual(first.structuredContent);
  }, 60000);

  it("dispatches member write families with the production connection budgets", async () => {
    const request = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const session = {
      ...request,
      requestOrigin: "mcp" as const,
      actorContext: {
        ...ctx.actor,
        agentId: "member-session:synthetic-writes",
      },
    };
    const call = async (
      tool: string,
      args: ToolArguments,
      actor: typeof ctx.actor = session.actorContext,
    ) => {
      const response = await callMcpTool(
        createMcpServer(),
        tool,
        tool === "entity"
          ? {
              ...args,
              input: {
                ...(typeof args.input === "object" && args.input !== null
                  ? args.input
                  : {}),
                resultDetail: "full",
              },
            }
          : args,
        { ...session, actorContext: actor },
      );
      expect(response.isError ? response.content : null).toBeNull();
      return response.structuredContent;
    };
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const makeVendor = async (name: string) =>
      z.object({ item: z.object({ id: z.string() }) }).parse(
        await call("entity", {
          action: "create",
          input: {
            entity: "vendor",
            data: { name },
          },
        }),
      ).item.id;
    const vendorId = await makeVendor("Synthetic garden shop");
    const other = await makeVendor("Synthetic garden supplies");
    await call("entity", {
      action: "update",
      input: {
        entity: "vendor",
        id: vendorId,
        data: {
          website: "https://garden.example.test",
          orderEvidence: "online_account",
        },
      },
    });
    await call("entity", {
      action: "merge",
      input: {
        entity: "vendor",
        data: { keepId: vendorId, mergeIds: [other] },
      },
    });
    const image = await createImageFixture(ctx.db, "synthetic-retry", {
      status: "UPLOADED",
    });
    await call("image", { action: "retry", input: { id: image.shortcode } });
    await call("finance", {
      action: "record",
      input: {
        import: {
          source: "monarch",
          fingerprint: "synthetic-write",
          label: "Synthetic ledger",
          rowCountDeclared: 1,
        },
        rows: [
          {
            accountDescriptor: "Synthetic account",
            statementDate: "2026-09-01",
            providerAmount: -12,
            rawDescription: "SYNTHETIC RECORD",
            rowPosition: 1,
          },
        ],
      },
    });
    const mailboxId = "synthetic-source";
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-order",
      sender: "shop@example.test",
      subject: "Synthetic order confirmation",
      receivedAt: new Date("2026-09-20T12:00:00Z"),
      checksum: "a".repeat(64),
      content: {
        snippet: null,
        bodyText: "Synthetic trowel $18.50",
        bodyHtml: null,
      },
    });
    if (!mail) throw new Error("Missing synthetic retained mail");
    const prepareInput = {
      _runExecution: {
        operationId: "prepare:syn-100",
        itemOperationIds: ["prepare-item:syn-100"],
      },
      orders: [
        {
          vendorId: vendorId,
          stableOrderId: "syn-100",
          itemOperationId: "prepare-item:syn-100",
          source: {
            kind: "mail_message",
            externalKey: `gmail:${mailboxId}:${mail.messageId}`,
            checksum: mail.rawChecksum,
          },
          evidenceChecksum: mail.rawChecksum,
          extractionRevision: "synthetic@1",
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYN-100",
              orderedAt: "2026-09-20T12:00:00.000Z",
              merchant: "Synthetic garden shop",
              currency: "USD",
              printedGrandTotal: 18.5,
              lines: [
                {
                  title: "Synthetic trowel",
                  amount: 18.5,
                  lineKind: "principal",
                },
              ],
              payments: [],
              allShipmentsDelivered: false,
            },
          },
          lineIds: ["syn-100:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    };

    const prepared = z.object({ runId: z.string() }).parse(
      await call("purchase_import", {
        action: "prepare",
        input: { ...prepareInput },
      }),
    );
    const commit = {
      prepareOperationId: "prepare:syn-100",
      defaultTrade: "other",
      resolutions: [
        {
          stableOrderId: "syn-100",
          stableLineId: "syn-100:line-1",
          resolution: { kind: "new" },
        },
      ],
    };
    await call("run", {
      action: "commit_prepared",
      input: {
        runId: prepared.runId,
        operationId: "commit:syn-100",
        ...commit,
      },
    });
    await call("purchase_import", {
      action: "commit",
      input: { ...commit },
      _runExecution: { run: prepared.runId, operationId: "commit:syn-100" },
    });
    const assignment = z.object({ run: z.string() }).parse(
      await call("run", {
        action: "member_session_start",
        input: { records: [vendorId] },
      }),
    );
    const target = {
      entity: "vendor" as const,
      id: vendorId,
      field: "itemizationExpectation",
    };
    const { basis } = await readResearchBasis(ctx.db, target);
    await call("field_authority", {
      action: "research",
      input: {
        ...target,
        run: assignment.run,
        basis,
        value: "required",
        confidence: 0.9,
        sources: [
          { url: "https://garden.example.test", note: "Synthetic source" },
        ],
        model: "synthetic",
      },
    });
  }, 60000);
});
