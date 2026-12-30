import { userId } from "@cubby/schemas/identifiers";
import {
  mailboxCoverage,
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { startMailDiscovery } from "~/domains/purchase-import/server/operations/gmail/discovery";
import { checkpointMailboxCoverage } from "~/domains/purchase-import/server/repo/gmail/persistence";
import { setMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { account, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { aiUsage, mailboxCursor, run, runOperation } from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

// Failure modes: an owned Workflow Run incorrectly needs a coordinator session;
// frozen scope disappears; another member sees private mailbox evidence or
// transcripts; delegated agents or non-members read another member's Run; a
// readiness read wakes or changes work.
// Missing historical query/policy fields must not prevent status reads or imply
// a known full-mailbox, classification-only execution scope.
describe("member discovery readiness through MCP", () => {
  const ctx = withTestDb("mcp");

  it.each([
    { mailboxId: "synthetic-legacy-mailbox" },
    { mailboxId: "synthetic-legacy-mailbox", scopedQueries: [] },
    { mailboxId: "synthetic-legacy-mailbox", executionPolicy: "import" },
  ])(
    "reads legacy discovery status without reconstructing missing frozen scope: %j",
    async (input) => {
      const party = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic legacy discovery owner",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const discovery = await insertWithShortcode(ctx.db, "run", {
        purpose: "mail_discovery",
        trigger: "scheduled",
        status: "completed",
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic legacy discovery owner",
        actorEmail: "legacy-discovery@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: party.kind,
        ledgerPartyId: party.id,
        startedAt: new Date(),
        endedAt: new Date(),
        input: mailboxDiscoveryInput.parse({
          mailboxId: input.mailboxId,
          scopedQueries: [],
        }),
      });
      // Historical JSON predates the current typed launch contract.
      await getDb(ctx.db).execute(sql`UPDATE "Run"
      SET input = ${JSON.stringify(input)}::jsonb WHERE id = ${discovery.id}`);
      const before = await getDb(ctx.db).select().from(run);
      const mcpContext = requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const result = await callMcpTool(
        createMcpServer(),
        "run_read",
        { action: "work_snapshot", input: { runId: discovery.shortcode } },
        mcpContext,
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        runId: discovery.shortcode,
        status: "completed",
        mailDiscovery: {
          scope: {
            mailboxId: input.mailboxId,
            scopedQueries:
              "scopedQueries" in input ? { total: 0, sample: [] } : null,
            executionPolicy: "executionPolicy" in input ? "import" : null,
          },
          emails: { coverage: "incomplete", items: [] },
        },
      });
      expect(await getDb(ctx.db).select().from(run)).toEqual(before);
      expect(await getDb(ctx.db).select().from(runOperation)).toEqual([]);
      expect(await getDb(ctx.db).select().from(mailboxCursor)).toEqual([]);
    },
  );

  it("reads frozen scope and checkpoints without execution, withholds mail evidence from sibling members, and refuses delegated Pi and non-members", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic discovery owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const mailboxId = "synthetic-readiness-mailbox";
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId, enabled: true });
    await startMailDiscovery(ctx.db);
    const [discovery] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.purpose, "mail_discovery"));
    if (!discovery) throw new Error("Synthetic discovery missing");
    const id = discovery.id;
    expect(discovery.status).toBe("running");
    const coverage = mailboxCoverage.parse({
      version: 1,
      baselineHistoryId: "100",
      broad: { pageToken: "synthetic-next-page", completed: false },
      // More queries than a status read returns (QUERY_SAMPLE=10), the first two finished.
      scoped: Array.from({ length: 13 }, (_, index) => ({
        key: `merchant:synthetic shop ${index}`,
        query: `"synthetic shop ${index}"`,
        pageToken: null,
        completed: index < 2,
      })),
      history: { historyId: "110", pageToken: null, targetHistoryId: null },
    });
    await checkpointMailboxCoverage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      from: null,
      to: coverage,
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        progress: mailboxDiscoveryProgress.parse({
          attempt: 2,
          phase: "listing",
          pagesDone: 3,
          saved: 7,
          page: {
            messageIds: ["synthetic-message-1", "synthetic-message-2"],
            events: [],
            startCoverage: coverage,
            nextCoverage: coverage,
          },
        }),
      })
      .where(eq(run.id, id));
    await getDb(ctx.db)
      .insert(aiUsage)
      .values([
        {
          runId: id,
          feature: "mail-relevance",
          provider: "test",
          model: "synthetic",
          operation: "classify",
          durationMs: 10,
          attempt: 1,
          chargedCost: 0.25,
        },
        {
          runId: id,
          feature: "mail-relevance",
          provider: "test",
          model: "synthetic",
          operation: "classify",
          durationMs: 20,
          attempt: 2,
          chargedCost: null,
        },
      ]);
    const beforeRuns = await getDb(ctx.db).select().from(run);
    const beforeReceipts = await getDb(ctx.db).select().from(runOperation);
    const beforeCursor = await getDb(ctx.db).select().from(mailboxCursor);
    const mcpContext = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const read = (
      action: "work_snapshot" | "transcript",
      runId = discovery.shortcode,
      context = mcpContext,
    ) =>
      callMcpTool(
        createMcpServer(),
        "run_read",
        { action, input: { runId } },
        context,
      );
    const status = await read("work_snapshot");
    expect(status.isError).not.toBe(true);
    expect(status.structuredContent).toMatchObject({
      workProgress: {
        current: {
          phase: "listing",
          unit: "pages",
          processed: 3,
          total: null,
          failures: 0,
          etaSeconds: null,
        },
      },
      mailDiscovery: {
        scope: {
          mailboxId,
          scopedQueries: { total: 0, sample: [] },
          executionPolicy: "import",
        },
        checkpoint: {
          attempt: 2,
          phase: "listing",
          pagesDone: 3,
          saved: 7,
          page: { messageCount: 2, eventCount: 0 },
        },
        mailbox: {
          historyId: "110",
          coverage: {
            baselineHistoryId: "100",
            scoped: {
              total: 13,
              completed: 2,
              pending: 11,
              nextPending: coverage.scoped.slice(2, 12),
            },
          },
        },
        usage: {
          callCount: 2,
          retryCount: 1,
          chargedCost: 0.25,
          chargedUnpricedCount: 1,
        },
      },
    });
    expect(await read("transcript")).toMatchObject({
      structuredContent: {
        status: "absent",
        messages: [],
        settlements: [],
        nextCursor: null,
      },
    });
    const foreignUserId = userId.parse("synthetic-foreign-discovery-user");
    await getDb(ctx.db).insert(user).values({
      id: foreignUserId,
      name: "Synthetic other discovery member",
      email: "foreign-discovery@example.test",
    });
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other discovery member",
      kind: "member",
      userId: foreignUserId,
    });
    const foreignContext = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: foreignUserId } }),
    );
    // Sibling direct household member sees ordinary Run metadata with
    // `mailDiscovery: null` (ADR 0044), while transcript stays owner-only.
    const siblingSnapshot = await read(
      "work_snapshot",
      discovery.shortcode,
      foreignContext,
    );
    expect(siblingSnapshot.isError).not.toBe(true);
    expect(siblingSnapshot.structuredContent).toMatchObject({
      runId: discovery.shortcode,
      status: "running",
      mailDiscovery: null,
      mailReclassification: null,
    });
    expect(JSON.stringify(siblingSnapshot.structuredContent)).not.toContain(
      mailboxId,
    );
    expect(
      (await read("transcript", discovery.shortcode, foreignContext)).isError,
    ).toBe(true);

    // Delegated Pi and non-member logins are still refused.
    const delegatedPiContext = {
      ...foreignContext,
      actorContext: {
        ...foreignContext.actorContext,
        agentId: "pi:synthetic",
      },
    };
    expect(
      (await read("work_snapshot", discovery.shortcode, delegatedPiContext))
        .isError,
    ).toBe(true);
    expect(
      (await read("transcript", discovery.shortcode, delegatedPiContext))
        .isError,
    ).toBe(true);

    const outsiderUserId = userId.parse("synthetic-outsider-discovery-user");
    await getDb(ctx.db).insert(user).values({
      id: outsiderUserId,
      name: "Synthetic outsider discovery user",
      email: "outsider-discovery@example.test",
    });
    const outsiderContext = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: outsiderUserId } }),
    );
    expect(
      (await read("work_snapshot", discovery.shortcode, outsiderContext))
        .isError,
    ).toBe(true);
    expect(
      (await read("transcript", discovery.shortcode, outsiderContext)).isError,
    ).toBe(true);
    expect(await getDb(ctx.db).select().from(run)).toEqual(beforeRuns);
    expect(await getDb(ctx.db).select().from(runOperation)).toEqual(
      beforeReceipts,
    );
    expect(await getDb(ctx.db).select().from(mailboxCursor)).toEqual(
      beforeCursor,
    );
  });
});
