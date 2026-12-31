import type { ActorContext } from "@cubby/schemas/context";
import { runEntityId, runShortcode, userId } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailboxDiscoveryInput } from "@cubby/schemas/mailbox-research";
import { runCommand } from "@cubby/schemas/run-commands";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { type JSONType, z } from "zod";

import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { admitMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { account, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { appSettings, run as runTable } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { requireActor } from "~/server/http/request-context";
import { withMcpPrincipal } from "~/server/mcp/principal-context";
import { createMcpServer } from "~/server/mcp/server";
import { RunTaskStore } from "~/server/mcp/tasks";
import { createTestRequestContext } from "~/server/testing/request-context";

import { callMcpTool, mcpTestPrincipal } from "../testing/mcp-test-utils";

// Failure modes: lifecycle controls are unavailable; approval leaks through the
// narrower surface; delegated agents or non-members stop foreign Runs; retries
// mutate settled attempts or start duplicate successors instead of reusing
// their retained lineage.
describe("Run lifecycle through MCP", () => {
  const ctx = withTestDb("mcp");

  beforeEach(() => {
    setCfEnv(fromPartial<Env>({}));
  });
  afterEach(() => setCfEnv(undefined));

  // Reads the Run as an agent does, then sends the command it was offered.
  const call = async (
    runId: string,
    command: string,
    actor: Partial<ActorContext> = {},
  ) => {
    const base = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: actor.userId ?? ctx.actor.userId },
      }),
    );
    const request = {
      ...base,
      actorContext: { ...base.actorContext, ...actor },
    };
    const tool = (name: string, args: Parameters<typeof callMcpTool>[2]) =>
      callMcpTool(createMcpServer(), name, args, request, {
        entityKernel: entityKernelContextSchema.parse(request),
      });
    const read = await tool("entity_read", {
      action: "get",
      input: { entity: "run", id: runId, fields: ["availableCommands"] },
    });
    const { availableCommands } = z
      .object({
        item: z.object({ availableCommands: z.array(runCommand) }),
      })
      .parse(read.structuredContent).item;
    return tool("run", {
      action: "command",
      input: {
        runId,
        command,
        revision:
          availableCommands.find(({ id }) => id === command)?.revision ??
          "not-offered",
      },
    });
  };

  const prepare = async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic import member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: member.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-order",
      sender: "orders@example.test",
      subject: "Synthetic order",
      receivedAt: new Date("2026-09-01T18:00:00Z"),
      checksum: "a".repeat(64),
      content: { snippet: null, bodyText: "Synthetic order", bodyHtml: null },
    });
    if (!mail) throw new Error("Synthetic retained mail did not persist");
    const [admission] = await admitMailImport(ctx.db, {
      ledgerPartyId: member.id,
      userId: ctx.actor.userId,
      messageIds: [mail.id],
    });
    if (!admission) throw new Error("Synthetic Run was not admitted");
    return admission.row;
  };

  it("stops an owned agent Run and reuses one immutable retry successor before restarting", async () => {
    const original = await prepare();
    const stopped = await call(original.shortcode, "cancel");
    expect(stopped.isError).not.toBe(true);
    const [persisted] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.id, original.id))
      .limit(1);
    expect(persisted).toMatchObject({
      status: "cancelled",
      failureCode: "user_cancelled",
    });
    const retried = await call(original.shortcode, "retry");
    expect(retried.isError).not.toBe(true);
    const successor = z
      .object({
        successor: z.object({ publicId: runShortcode, created: z.boolean() }),
      })
      .parse(retried.structuredContent).successor;
    expect(successor.created).toBe(true);
    const replay = await call(original.shortcode, "retry");
    expect(replay.isError).not.toBe(true);
    expect(replay.structuredContent).toMatchObject({
      successor: { publicId: successor.publicId, created: false },
    });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(runTable)
          .where(eq(runTable.id, original.id))
          .limit(1)
      )[0],
    ).toMatchObject({
      status: "cancelled",
      failureCode: "user_cancelled",
      endedAt: persisted!.endedAt,
    });
    expect((await call(successor.publicId, "cancel")).isError).not.toBe(true);
    const restarted = await call(successor.publicId, "restart");
    expect(restarted.isError).not.toBe(true);
    const next = z
      .object({ successor: z.object({ publicId: runShortcode }) })
      .parse(restarted.structuredContent).successor;
    expect(next.publicId).not.toBe(successor.publicId);
    const [nextRow] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.shortcode, next.publicId))
      .limit(1);
    const [previous] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.shortcode, successor.publicId))
      .limit(1);
    if (!nextRow || !previous) throw new Error("Expected both successor Runs");
    expect(nextRow.predecessorRunId).toBe(previous.id);
  });

  it("cancels a Run task once and reports a finished one as cancelled", async () => {
    const original = await prepare();
    const principal = mcpTestPrincipal(
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );
    const cancel = () =>
      withMcpPrincipal(principal, () =>
        new RunTaskStore().cancel(original.shortcode),
      );
    const read = async () =>
      (
        await getDb(ctx.db)
          .select()
          .from(runTable)
          .where(eq(runTable.id, original.id))
      )[0];
    expect(await cancel()).toBe(true);
    const cancelled = await read();
    expect(cancelled?.status).toBe("cancelled");
    expect(await cancel()).toBe(true);
    expect(await read()).toEqual(cancelled);
  });

  it("lets the Pi working on a Run read its cancel command and send it", async () => {
    const own = await prepare();
    const pi = { agentId: "pi:synthetic", runId: own.id };
    expect((await call(own.shortcode, "pause", pi)).isError).toBe(true);
    const cancelled = await call(own.shortcode, "cancel", pi);
    expect(cancelled.structuredContent).toMatchObject({
      run: { status: "cancelled" },
      successor: null,
    });
  });

  it("lets a sibling household member control a Run while refusing delegated Pi and non-members", async () => {
    const original = await prepare();
    const foreignUserId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: foreignUserId,
      name: "Synthetic other member",
      email: "other@example.test",
    });
    const foreign = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
      userId: foreignUserId,
    });
    const outsiderUserId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: outsiderUserId,
      name: "Synthetic outsider",
      email: "outsider@example.test",
    });
    await getDb(ctx.db)
      .update(runTable)
      .set({ ledgerPartyId: foreign.id, actorUserId: foreignUserId })
      .where(eq(runTable.id, original.id));
    const readStatus = async () =>
      (
        await getDb(ctx.db)
          .select()
          .from(runTable)
          .where(eq(runTable.id, original.id))
          .limit(1)
      )[0];
    // A delegated Pi working on another Run and a login without a member link
    // cannot stop another member's Run.
    expect(
      (
        await call(original.shortcode, "cancel", {
          agentId: "pi:synthetic",
          runId: runEntityId.parse(crypto.randomUUID()),
        })
      ).isError,
    ).toBe(true);
    expect(
      (await call(original.shortcode, "cancel", { userId: outsiderUserId }))
        .isError,
    ).toBe(true);
    expect(await readStatus()).toMatchObject({ status: "running" });

    // A sibling direct household member can control the Run (ADR 0044), while
    // the Run keeps its original member ownership.
    expect((await call(original.shortcode, "cancel")).isError).not.toBe(true);
    expect(await readStatus()).toMatchObject({
      status: "cancelled",
      failureCode: "user_cancelled",
      ledgerPartyId: foreign.id,
      actorUserId: foreignUserId,
    });
  });
});

// Failure modes: the Mail import switch or discovery is unreachable through
// MCP; an MCP caller without a member link, naming a mailbox it does not own,
// or acting as a delegated agent turns import on or launches discovery.
describe("Mail import switch and discovery through MCP", () => {
  const ctx = withTestDb("mcp");
  const mailboxId = "synthetic-mcp-approval-mailbox";
  const CONSOLE_LIMIT =
    '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2099-11-01 at 00:00 UTC."}}';
  // The egress Durable Object's credit refusals, as funding reads see them.
  let creditRefusal: { until: number; reason: string } | null = null;
  let openaiCreditRefusal: { until: number; reason: string } | null = null;
  const OPENAI_EMPTY = '{"error":{"code":"credit_balance_exhausted"}}';

  beforeEach(() => {
    creditRefusal = null;
    openaiCreditRefusal = null;
    setCfEnv(
      fromPartial<Env>({
        AI_GATEWAY_EGRESS: {
          getByName: () => ({
            fundingRefusals: async () => ({
              credit: creditRefusal,
              openaiCredit: openaiCreditRefusal,
            }),
            resetFundingRefusal: async (source?: string) => {
              if (!source || source === "credit") creditRefusal = null;
              if (!source || source === "openaiCredit")
                openaiCreditRefusal = null;
            },
          }),
        },
      }),
    );
  });
  afterEach(() => setCfEnv(undefined));

  const call = (
    tool: string,
    input: Record<string, JSONType>,
    delegatedRunId?: string,
  ) => {
    const request = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    return callMcpTool(createMcpServer(), tool, input, request, {
      entityKernel: entityKernelContextSchema.parse(request),
      ...(delegatedRunId && {
        purchaseAgent: { runId: delegatedRunId, grantId: "synthetic-grant" },
      }),
    });
  };
  const connect = (accountId: string) =>
    getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
  const enable = (mailbox = mailboxId) => ({
    action: "set_mail_import",
    input: { mailboxId: mailbox, enabled: true },
  });

  it("turns Mail import on and starts discovery for an owned mailbox", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic MCP approval member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await connect(mailboxId);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic MCP discovery vendor",
    });
    // Coverage must expose unsearched relationships without inventing an account
    // or claiming that absent sender identity means Gmail contains no matches.
    const coverage = await call("purchase_import_read", {
      action: "mail_coverage",
    });
    expect(coverage.isError).not.toBe(true);
    expect(coverage.structuredContent).toMatchObject({
      mailboxes: [{ mailboxId, enabled: false, canControl: true }],
      rows: [
        {
          vendorId: vendor.shortcode,
          vendorAccountId: null,
          state: "no_search_identity",
          searchGap: {
            problem: "No website, no order sender",
            fix: "add_identity",
          },
          scanned: 0,
          retained: 0,
          linkedPurchases: 0,
        },
      ],
    });
    expect(
      (await call("purchase_import_read", { action: "mail_import" }))
        .structuredContent,
    ).toMatchObject({ mailboxes: [{ mailboxId, enabled: false }] });
    expect(
      (
        await call("purchase_import", {
          action: "discover_mail",
          input: { mailboxId },
        })
      ).isError,
    ).not.toBe(true);
    const [classificationOnly] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.purpose, "mail_discovery"));
    expect(
      mailboxDiscoveryInput.parse(classificationOnly?.input).executionPolicy,
    ).toBe("classification_only");
    if (!classificationOnly)
      throw new Error("Expected classifier discovery Run");
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(runTable.id, classificationOnly.id));
    const enabled = await call("purchase_import", enable());
    expect(enabled.isError).not.toBe(true);
    expect(enabled.structuredContent).toMatchObject({
      mailboxes: [{ mailboxId, enabled: true }],
    });

    const discovered = await call("purchase_import", {
      action: "discover_mail",
      input: { mailboxId },
    });
    expect(discovered.isError).not.toBe(true);
    expect(discovered.structuredContent).toEqual({ started: 1, running: 0 });
    const [discovery] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.status, "running"));
    if (!discovery) throw new Error("Expected discovery Run");
    expect(mailboxDiscoveryInput.parse(discovery.input)).toMatchObject({
      mailboxId,
      executionPolicy: "import",
    });
  });

  // Failure modes: household funding (spend, a recorded credit refusal with
  // its raw reason, the plan state) is missing from MCP; the refusal cannot
  // be reset; member discovery does not start.
  it("reports household funding, resets a credit refusal, and starts discovery", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic MCP approval member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await connect(mailboxId);
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic MCP discovery vendor",
    });
    const until = Date.parse("2099-11-01T00:00:00Z");
    creditRefusal = { until, reason: CONSOLE_LIMIT };
    openaiCreditRefusal = { until, reason: OPENAI_EMPTY };
    expect(
      (await call("ai_funding_read", { action: "status" })).structuredContent,
    ).toMatchObject({
      credit: {
        spentUsd: 0,
        state: "refused",
        until: "2099-11-01T00:00:00.000Z",
        reason: CONSOLE_LIMIT,
        availability: { usable: false, blocker: "provider_refused" },
      },
      openaiCredit: {
        spentUsd: 0,
        state: "refused",
        reason: OPENAI_EMPTY,
        availability: { usable: false, blocker: "provider_refused" },
      },
      plan: {
        spentUsd: 0,
        state: "disconnected",
        until: null,
        availability: { usable: false, blocker: "disconnected" },
      },
    });
    expect(
      (await call("purchase_import_read", { action: "mail_import" }))
        .structuredContent,
    ).not.toHaveProperty("budget");
    const reset = await call("ai_funding", {
      action: "reset_funding_refusal",
      input: { source: "credit" },
    });
    expect(reset.isError).not.toBe(true);
    expect(reset.structuredContent).toMatchObject({
      credit: {
        state: "available",
        until: null,
        reason: null,
        availability: { usable: true, blocker: null },
      },
      openaiCredit: { state: "refused" },
    });
    expect((await call("purchase_import", enable())).isError).not.toBe(true);
    const discovered = await call("purchase_import", {
      action: "discover_mail",
      input: { mailboxId },
    });
    expect(discovered.isError).not.toBe(true);
    expect(discovered.structuredContent).toEqual({ started: 1, running: 0 });
  });

  it("refuses a caller without a member link and a mailbox the member does not own", async () => {
    await connect(mailboxId);
    expect((await call("purchase_import", enable())).isError).toBe(true);
    expect(
      (
        await call("purchase_import", {
          action: "discover_mail",
          input: { mailboxId },
        })
      ).isError,
    ).toBe(true);
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic MCP approval member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    expect(
      (await call("purchase_import", enable("synthetic-unowned-mailbox")))
        .isError,
    ).toBe(true);
    expect(
      (
        await call("purchase_import", {
          action: "discover_mail",
          input: { mailboxId: "synthetic-unowned-mailbox" },
        })
      ).isError,
    ).toBe(true);
    expect(await getDb(ctx.db).select().from(runTable)).toEqual([]);
  });

  const agentRun = async (purpose?: "mail_import") => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic MCP approval member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    return insertWithShortcode(ctx.db, "run", {
      ...(purpose && {
        purpose,
        status: "running",
        coordinatorModel: coordinatorModelFor(purpose),
      }),
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: party.name,
      actorEmail: "approval@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      trigger: "manual",
      agentSessionId: "synthetic-mcp-approval-session",
      // An approval wakes the agent at its admitted dispatch generation.
      dispatchEventId: crypto.randomUUID(),
    });
  };

  it("refuses a Run-delegated agent turning on Mail import", async () => {
    const run = await agentRun("mail_import");
    await connect(mailboxId);
    const refused = await call("purchase_import", enable(), run.id);
    expect(refused.isError).toBe(true);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic delegated control Vendor",
    });
    expect(
      (
        await call(
          "purchase_import",
          {
            action: "controlled_mail_import",
            input: { mailboxId, vendorId: vendor.shortcode },
          },
          run.id,
        )
      ).isError,
    ).toBe(true);
    expect(await getDb(ctx.db).select().from(appSettings)).toEqual([]);
  });
});
