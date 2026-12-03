import { backgroundWork } from "@cubby/schemas/kernel/background-work";
import { needsYouPage } from "@cubby/schemas/kernel/work";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { fieldAsk } from "~/server/ai/fields/ask";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { readResearchBasis } from "~/server/ai/fields/research-record";
import { withConnection } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { run as runTable } from "~/server/db/schema";
import { retainedMailFixture } from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { requireActor } from "~/server/http/request-context";
import { askRetryBatches } from "~/server/kernel/api";
import { cancelExternalAsk } from "~/server/kernel/ask";
import { publishOwedAskRetries } from "~/server/kernel/ask-retry-publication";
import { productionKernel } from "~/server/kernel/kernel";
import { ASK, RECORD_WAITER } from "~/server/kernel/vocab";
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
    // Occupy both strong leases inside this request. The failed dispatch must
    // have a definite outcome before a caller retries it.
    const stopped = await callMcpTool(
      createMcpServer(),
      "run",
      { action: "sweep", families: [{ family: "field" }] },
      {
        ...request,
        currentParty: () =>
          withConnection(ctx.db, () =>
            withConnection(ctx.db, request.currentParty),
          ),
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
      {
        action: "sweep",
        families: [{ family: "field" }],
      },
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
      families: [
        {
          family: "reconciliation",
          records,
        },
      ],
    };
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blocker = getDb(ctx.db).transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE "ScopeState" IN ACCESS EXCLUSIVE MODE`);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const first = await callMcpTool(
      createMcpServer(),
      "run",
      args,
      session,
    ).finally(async () => {
      release.resolve();
      await blocker;
    });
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
        tool === "entity" ? { ...args, resultDetail: "full" } : args,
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
          entity: "vendor",
          data: { name },
        }),
      ).item.id;
    const vendorId = await makeVendor("Synthetic garden shop");
    const other = await makeVendor("Synthetic garden supplies");
    await call("entity", {
      action: "update",
      entity: "vendor",
      id: vendorId,
      data: { website: "https://garden.example.test" },
    });
    await call("entity", {
      action: "merge",
      entity: "vendor",
      data: { keepId: vendorId, mergeIds: [other] },
    });
    const image = await createImageFixture(ctx.db, "synthetic-retry", {
      status: "UPLOADED",
    });
    await call("image", { action: "retry", id: image.shortcode });
    await call("finance", {
      action: "record",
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

    const prepared = z
      .object({ runId: z.string() })
      .parse(
        await call("purchase_import", { action: "prepare", ...prepareInput }),
      );
    const background = async () =>
      backgroundWork.parse(
        await call("machinery_read", {
          action: "background_work",
          resultDetail: "full",
        }),
      );
    const containsPreparation = (snapshot: z.output<typeof backgroundWork>) =>
      snapshot.groups.some(
        (group) =>
          group.label === "Prepared import" &&
          group.samples.some((target) => target.run?.id === prepared.runId),
      );
    expect(containsPreparation(await background())).toBe(true);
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
      runId: prepared.runId,
      operationId: "commit:syn-100",
      ...commit,
    });
    await call("purchase_import", {
      action: "commit",
      _runExecution: { run: prepared.runId, operationId: "commit:syn-100" },
      ...commit,
    });
    expect(containsPreparation(await background())).toBe(false);
    const vendor = await resolveOrThrow(ctx.db, "vendor", vendorId);
    const { rows: addedAsks } = await getDb(ctx.db).execute<{
      id: string;
      hash: string;
    }>(sql`WITH added AS (
      INSERT INTO "Ask" ("inputHash",feature,producer,"promptVersion",input,state,attempts,"sentAt")
      SELECT h,${fieldAsk.feature},${fieldAsk.producer},${fieldAsk.promptVersion},${JSON.stringify({ input: { entity: "vendor", field: "itemizationExpectation", recordId: vendor, row: {}, precedents: [] } })}::jsonb,${ASK.unknown},1,now()
      FROM unnest(ARRAY['synthetic-paid-a','synthetic-paid-b','synthetic-paid-c']) h RETURNING id, "inputHash"
    ), linked AS (
      INSERT INTO "AskScope" ("askId","scopeKind","scopeKey")
      SELECT id,${RECORD_WAITER},${"vendor:" + vendor} FROM added
    ) SELECT id, "inputHash" AS hash FROM added`);
    await getDb(ctx.db).execute(
      sql`INSERT INTO "AiUsage" (feature,provider,model,operation,"standardCost","durationMs") VALUES (${fieldAsk.feature},'fixture','synthetic','test',0.50,1)`,
    );
    const [batch] = await askRetryBatches(ctx.db, party.id);
    if (!batch) throw new Error("Missing paid retry batch");
    expect(batch.inputHashes).toHaveLength(3);
    await publishOwedAskRetries(ctx.db, (await productionKernel()).registry);
    const paidHolds = async () => {
      const member = { ...session.actorContext, agentId: null };
      const summary = needsYouPage.parse(
        await call(
          "machinery_read",
          { action: "needs_you", summary: true, resultDetail: "full" },
          member,
        ),
      );
      expect(
        summary.groups?.some(({ holdKind }) => holdKind === "paid_spend"),
      ).toBe(false);
      const [group] = summary.paidRetryGroups ?? [];
      if (!group) return [];
      return needsYouPage.parse(
        await call(
          "machinery_read",
          {
            action: "needs_you",
            cluster: group.key,
            pageSize: 50,
            resultDetail: "full",
          },
          member,
        ),
      ).items;
    };
    expect(await paidHolds()).toMatchObject([batch.item]);
    const cancelled = addedAsks.find(({ hash }) => hash === "synthetic-paid-a");
    if (!cancelled) throw new Error("Missing Ask to cancel");
    await cancelExternalAsk(ctx.db, cancelled.id);
    const [remaining] = await askRetryBatches(ctx.db, party.id);
    if (!remaining) throw new Error("Missing remaining paid retry batch");
    expect(remaining.inputHashes).toEqual([
      "synthetic-paid-b",
      "synthetic-paid-c",
    ]);
    const { item } = remaining;
    expect(await paidHolds()).toMatchObject([item]);
    const { label: _label, ...answer } = item.actions[0]!;
    await call(
      "machinery",
      {
        action: "decide",
        entity: item.entity,
        id: item.shortcode,
        decisions: [answer],
        basis: {
          input: item.firstGap,
          since: item.since,
          actions: item.actions,
        },
      },
      { ...session.actorContext, agentId: null },
    );
    expect(await paidHolds()).toEqual([]);
    const assignment = z.object({ run: z.string() }).parse(
      await call("run", {
        action: "member_session_start",
        records: [vendorId],
      }),
    );
    const target = {
      entity: "vendor" as const,
      id: vendorId,
      field: "itemizationExpectation",
    };
    const { basis } = await readResearchBasis(ctx.db, target);
    await call("suggestions", {
      action: "research",
      ...target,
      run: assignment.run,
      basis,
      value: "required",
      confidence: 0.9,
      sources: [
        { url: "https://garden.example.test", note: "Synthetic source" },
      ],
      model: "synthetic",
    });
  }, 60000);
});
