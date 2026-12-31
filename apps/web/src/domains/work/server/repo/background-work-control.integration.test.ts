import { buildActorContext } from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import {
  AGENT_AUTHORIZATION_REQUIRED,
  AGENT_AUTHORIZATION_WAIT,
  coordinatorModelFor,
} from "@cubby/schemas/import-run-agent";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { householdDateTime } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run as runTable, runOperation } from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { memberSessionAgent } from "~/server/lib/member-actor";
import { executeOperation } from "~/server/operation-runtime/operation.server";
import { createTestRequestContext } from "~/server/testing/request-context";
import { parseBackgroundJobMessage } from "~/server/worker/background-jobs";

import { runBackgroundWorkNow } from "./background-work-control";
import { readBackgroundWork } from "./background-work-read";

describe("cross-member Background Work control", () => {
  const ctx = withTestDb();
  const queueSend = vi.fn(async (_message: unknown) => {});

  beforeEach(() => {
    queueSend.mockClear();
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: { send: queueSend },
      }),
    );
  });
  afterEach(() => setCfEnv(undefined));

  const setupHousehold = async () => {
    const viewerParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic viewing member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const ownerId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: ownerId,
      name: "Synthetic owning member",
      email: "owner@example.test",
    });
    const ownerParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic owning member",
      kind: "member",
      userId: ownerId,
    });
    const ownerActor = buildActorContext(ownerId, "web");
    return {
      viewerParty,
      owner: { userId: ownerId, party: ownerParty, actor: ownerActor },
    };
  };

  const insertRun = async (
    owner: Awaited<ReturnType<typeof setupHousehold>>["owner"],
    overrides: {
      purpose: "mail_import" | "purchase_repair";
      status: "running" | "paused_auth";
      routine?: boolean;
      failureCode?: string | null;
    },
  ) =>
    insertWithShortcode(ctx.db, "run", {
      ledgerPartyId: owner.party.id,
      actorUserId: owner.userId,
      actorName: "Synthetic owning member",
      actorEmail: "owner@example.test",
      actorLedgerPartyShortcode: owner.party.shortcode,
      actorLedgerPartyName: owner.party.name,
      actorLedgerPartyKind: owner.party.kind,
      trigger: "scheduled",
      purpose: overrides.purpose,
      coordinatorModel: coordinatorModelFor(overrides.purpose),
      status: overrides.status,
      routine: overrides.routine ?? false,
      failureCode: overrides.failureCode ?? null,
    });

  it("lets a direct household member trigger Run now on another member's routine Run held for quiet hours", async () => {
    const { owner } = await setupHousehold();
    const run = await insertRun(owner, {
      purpose: "mail_import",
      status: "running",
      routine: true,
    });
    const quietNow = householdDateTime("2026-12-08", 23 * 60 + 30);

    // Stub system clock so runBackgroundWorkNow's internal readBackgroundWork observes quiet hours too.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(quietNow);
    try {
      const siblingView = await readBackgroundWork(
        ctx.db,
        ctx.actor,
        {},
        quietNow,
      );
      const item = siblingView.items.find(
        (entry) => entry.run?.id === run.shortcode,
      );
      expect(item).toMatchObject({
        kind: "run",
        producer: "mail_import",
        state: "waiting",
        reason: "Waiting for quiet hours to end",
        canRunNow: true,
      });

      queueSend.mockClear();
      const result = await runBackgroundWorkNow(ctx.db, ctx.actor, item!.id);
      expect(result).toEqual({ started: true });
      expect(queueSend).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "run_step",
          runId: run.id,
          purpose: "mail_import",
          reason: "member_run_now",
        }),
        undefined,
      );

      // A direct member acting via a connected MCP agent shares the same permission (ADR 0044).
      queueSend.mockClear();
      const connectedAgent = buildActorContext(ctx.actor.userId, "mcp", {
        oauthClientId: "synthetic-client",
        agentId: memberSessionAgent("synthetic-client"),
      });
      expect(
        await runBackgroundWorkNow(ctx.db, connectedAgent, item!.id),
      ).toEqual({ started: true });
      expect(queueSend).toHaveBeenCalledTimes(1);

      // The promotion lasts on the Run, which still belongs to its owner.
      const [promoted] = await getDb(ctx.db)
        .select()
        .from(runTable)
        .where(eq(runTable.id, run.id));
      expect(promoted).toMatchObject({
        actorUserId: owner.userId,
        ledgerPartyId: owner.party.id,
        routine: true,
        progress: { memberRequestedAt: expect.any(String) },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("wakes a promoted Run only after its operation receipt commits", async () => {
    const { owner } = await setupHousehold();
    const run = await insertRun(owner, {
      purpose: "mail_import",
      status: "running",
      routine: true,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(householdDateTime("2026-12-08", 23 * 60 + 30));
    try {
      const view = await readBackgroundWork(ctx.db, ctx.actor, {});
      const item = view.items.find((entry) => entry.run?.id === run.shortcode);
      // What a consumer on another connection reads as each step arrives.
      const seen: unknown[] = [];
      queueSend.mockImplementation(async (message) => {
        if (parseBackgroundJobMessage(message)?.kind !== "run_step") return;
        const [row] = await getDb(ctx.db)
          .select({ progress: runTable.progress })
          .from(runTable)
          .where(eq(runTable.id, run.id));
        const receipts = await getDb(ctx.db)
          .select({ state: runOperation.state })
          .from(runOperation);
        seen.push({ progress: row?.progress, receipts });
      });
      const context = requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const runNow = () =>
        executeOperation({
          operation: "machinery.runNow",
          type: "mutation",
          input: { itemId: item!.id },
          inputSchema: z.object({ itemId: z.string() }),
          outputSchema: z.object({ started: z.boolean() }),
          request: {
            headers: new Headers({ "idempotency-key": "synthetic-run-now" }),
            signal: new AbortController().signal,
            principal: systemPrincipal(context, {
              channel: "browser",
              credential: "cookie",
            }),
          },
          run: (selected, input) =>
            runBackgroundWorkNow(
              selected.db,
              selected.actorContext,
              input.itemId,
            ),
        });
      expect(await runNow()).toMatchObject({
        ok: true,
        data: { started: true },
      });
      const committed = {
        progress: { memberRequestedAt: expect.any(String) },
        receipts: [{ state: "completed" }],
      };
      expect(seen).toEqual([committed]);

      // A replay answers from the receipt and sends nothing.
      expect(await runNow()).toMatchObject({
        ok: true,
        data: { started: true },
      });
      expect(seen).toHaveLength(1);
    } finally {
      queueSend.mockReset();
      vi.useRealTimers();
    }
  });

  it("sends no wake when the promotion rolls back", async () => {
    const { owner } = await setupHousehold();
    const run = await insertRun(owner, {
      purpose: "mail_import",
      status: "running",
      routine: true,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(householdDateTime("2026-12-08", 23 * 60 + 30));
    try {
      const view = await readBackgroundWork(ctx.db, ctx.actor, {});
      const item = view.items.find((entry) => entry.run?.id === run.shortcode);
      queueSend.mockClear();
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          await runBackgroundWorkNow(tx, ctx.actor, item!.id);
          throw new Error("Synthetic receipt failure");
        }),
      ).rejects.toThrow("Synthetic receipt failure");
      expect(queueSend).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the Authorize agent OAuth prompt owner-only so a sibling never sees the wrong sign-in message", async () => {
    const { owner } = await setupHousehold();
    const run = await insertRun(owner, {
      purpose: "mail_import",
      status: "paused_auth",
      failureCode: AGENT_AUTHORIZATION_REQUIRED,
    });
    const daytimeNow = householdDateTime("2026-12-08", 12 * 60);

    const ownerView = await readBackgroundWork(
      ctx.db,
      owner.actor,
      {},
      daytimeNow,
    );
    expect(
      ownerView.items.find((entry) => entry.run?.id === run.shortcode),
    ).toMatchObject({
      reason: AGENT_AUTHORIZATION_WAIT,
      canRunNow: false,
    });

    const siblingView = await readBackgroundWork(
      ctx.db,
      ctx.actor,
      {},
      daytimeNow,
    );
    expect(
      siblingView.items.find((entry) => entry.run?.id === run.shortcode),
    ).toMatchObject({
      reason: "Waiting for sign-in to be renewed",
      canRunNow: false,
    });
    expect(
      siblingView.groups.some(
        (group) => group.reason === AGENT_AUTHORIZATION_WAIT,
      ),
    ).toBe(false);
  });

  it("refuses cross-member Run now for owner-only purposes, delegated agents, and non-members", async () => {
    const { owner } = await setupHousehold();
    const mailRun = await insertRun(owner, {
      purpose: "mail_import",
      status: "running",
      routine: true,
    });
    const repairRun = await insertRun(owner, {
      purpose: "purchase_repair",
      status: "running",
      routine: true,
    });
    const quietNow = householdDateTime("2026-12-08", 23 * 60 + 30);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(quietNow);
    try {
      const ownerView = await readBackgroundWork(
        ctx.db,
        owner.actor,
        {},
        quietNow,
      );
      const mailItem = ownerView.items.find(
        (entry) => entry.run?.id === mailRun.shortcode,
      );
      const repairItem = ownerView.items.find(
        (entry) => entry.run?.id === repairRun.shortcode,
      );
      expect(mailItem?.canRunNow).toBe(true);
      expect(repairItem?.canRunNow).toBe(true);

      // Owner-only purchase_repair stays private to its owner.
      queueSend.mockClear();
      const siblingView = await readBackgroundWork(
        ctx.db,
        ctx.actor,
        {},
        quietNow,
      );
      expect(
        siblingView.items.find(
          (entry) => entry.run?.id === repairRun.shortcode,
        ),
      ).toBeUndefined();
      expect(
        await runBackgroundWorkNow(ctx.db, ctx.actor, repairItem!.id),
      ).toEqual({ started: false });

      // A Cubby agent (not a direct member) cannot trigger another member's Run now.
      const cubbyAgent = buildActorContext(ctx.actor.userId, "mcp", {
        agentId: "pi:synthetic-run:model",
      });
      expect(
        await runBackgroundWorkNow(ctx.db, cubbyAgent, mailItem!.id),
      ).toEqual({ started: false });

      // A user without a live member LedgerParty cannot trigger another member's Run now.
      const outsiderId = userId.parse(crypto.randomUUID());
      await getDb(ctx.db).insert(user).values({
        id: outsiderId,
        name: "Synthetic outsider",
        email: "outsider@example.test",
      });
      const outsider = buildActorContext(outsiderId, "web");
      expect(
        await runBackgroundWorkNow(ctx.db, outsider, mailItem!.id),
      ).toEqual({ started: false });
      expect(queueSend).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
