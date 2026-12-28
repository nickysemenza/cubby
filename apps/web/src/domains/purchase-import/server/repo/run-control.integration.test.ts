import {
  ledgerPartyId,
  runEntityId,
  vendorAccountShortcode,
} from "@cubby/schemas/identifiers";
import { agentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import { purchaseAgentEvent } from "@cubby/schemas/purchase-import";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { deliverPurchaseDispatch } from "~/domains/purchase-agent/server/service/dispatch";
import type {
  RunServices,
  PurchaseImportRunAgentRpc,
} from "~/domains/purchase-agent/server/service/environment";
import {
  expireStaleRunsPage,
  reconcileSettledRun,
  stopRunForReview,
} from "~/domains/purchase-import/server/operations/run-review";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { executeLeasedOperation } from "~/domains/run/server/repo/operation";
import {
  controlRun,
  canDispatchRunCoordinator,
  acknowledgeRunCoordinator,
  loadRunScope,
  resumeAuthorizedRuns,
  updateAgentProgress,
} from "~/domains/run/server/repo/run-control";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { GMAIL_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { setCfEnv } from "~/server/cf-env";
import { account } from "~/server/db/auth.schema";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { run as runTable } from "~/server/db/schema";
import { runFinding } from "~/server/testing/run-finding.fixtures";

import { startControlledMailImport } from "../operations/gmail/controlled-import";
import { waitForActiveMailboxImports } from "./controlled-mail-import";
import { admitMailImport } from "./mail-import-run";
import {
  readMailImportSettings,
  resumeControlledMailImport,
  setHouseholdReceiptLookup,
  setMailImport,
} from "./mail-import-settings";
import { coordinatorRetired } from "./run-retirement";

describe("purchase import run admission", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));

  const createMember = async () => {
    const { insertWithShortcode } =
      await import("~/server/generic/shortcode/repo/shortcode-utils");
    return insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Import test member",
      kind: "member",
      userId: ctx.actor.userId,
    });
  };

  it("lets only the mailbox owner grant receipt lookup without enabling import", async () => {
    const member = await createMember();
    const owner = { userId: ctx.actor.userId, ledgerPartyId: member.id };
    const input = { mailboxId: "synthetic-receipt-lookup", enabled: true };
    const connection = {
      id: crypto.randomUUID(),
      providerId: "google",
      accountId: input.mailboxId,
      userId: owner.userId,
      scope: GMAIL_READONLY_SCOPE,
      updatedAt: new Date(),
    };
    await getDb(ctx.db).insert(account).values(connection);
    const before = await readMailImportSettings(ctx.db);
    await expect(
      setHouseholdReceiptLookup(ctx.db, input, {
        ...owner,
        ledgerPartyId: ledgerPartyId.parse(
          "00000000-0000-4000-8000-000000000001",
        ),
      }),
    ).rejects.toThrow("not connected");
    expect(await readMailImportSettings(ctx.db)).toEqual(before);

    await setHouseholdReceiptLookup(ctx.db, input, owner);
    expect(await readMailImportSettings(ctx.db)).toEqual({
      ...before,
      householdReceiptLookupConnections: [connection.id],
    });
    await setHouseholdReceiptLookup(
      ctx.db,
      { ...input, enabled: false },
      owner,
    );
    expect(await readMailImportSettings(ctx.db)).toEqual(before);
  });

  const startAgentRun = async (
    party: Awaited<ReturnType<typeof createMember>>,
    messageIds?: string[],
  ) => {
    const sources =
      messageIds ??
      (await retainMail(party, ["Coordinator lifecycle receipt"])).map(
        (source) => source.id,
      );
    const [admission] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      messageIds: sources,
    });
    if (!admission?.created || !admission.row.dispatchEventId)
      throw new Error("Expected Mail import with a dispatch generation");
    return {
      ...admission.row,
      publicId: admission.row.shortcode,
      dispatchEventId: admission.row.dispatchEventId,
    };
  };

  const retainMail = async (
    party: Awaited<ReturnType<typeof createMember>>,
    subjects: string[],
  ) => {
    const { retainedMailFixture } =
      await import("../operations/order-import.fixtures");
    const { sha256Hex } = await import("@cubby/schemas/values/sha256");
    return Promise.all(
      subjects.map(async (subject) =>
        retainedMailFixture(ctx.db, {
          ledgerPartyId: party.id,
          mailboxId: "synthetic-restart-mailbox",
          messageId: `${subject.toLowerCase()}-${crypto.randomUUID()}`,
          sender: "orders@shop.example.test",
          subject,
          receivedAt: new Date("2026-09-01T18:00:00Z"),
          checksum: await sha256Hex(`${subject}-${crypto.randomUUID()}`),
          content: { snippet: null, bodyText: subject, bodyHtml: null },
        }),
      ),
    );
  };

  it("retries the same operation after a lost submission and never resubmits a started coordinator", async () => {
    const subject = await startAgentRun(await createMember());
    const event = purchaseAgentEvent.parse({
      version: 1,
      runId: subject.id,
      purpose: "mail_import",
      eventId: subject.dispatchEventId,
      generation: subject.dispatchEventId,
      type: "start_or_resume",
    });
    const dispatch = vi
      .fn<PurchaseImportRunAgentRpc["dispatch"]>()
      .mockRejectedValueOnce(new Error("Synthetic lost RPC reply"))
      .mockResolvedValue({ accepted: true });
    const services = fromPartial<RunServices>({
      coordinatorRetired: () => coordinatorRetired(ctx.db, subject.id),
      canDispatchCoordinator: (eventId: string) =>
        canDispatchRunCoordinator(ctx.db, { runId: subject.id, eventId }),
      acknowledgeCoordinator: (eventId: string) =>
        acknowledgeRunCoordinator(ctx.db, { runId: subject.id, eventId }),
      loadScope: async () => {
        const { public: scope } = await loadRunScope(ctx.db, subject.id);
        return {
          purpose: agentImportRunPurpose.parse(scope.purpose),
          agentId: scope.agentId,
          generation: scope.dispatchEventId,
        };
      },
      updateAgentProgress: (
        progress: Parameters<RunServices["updateAgentProgress"]>[0],
      ) => updateAgentProgress(ctx.db, { ...progress, runId: subject.id }),
    });
    const env = {
      claim: {
        token: crypto.randomUUID(),
        workClass: "routine" as const,
        sendBefore: Date.now() + 60_000,
      },
      run: () => services,
      coordinator: () => fromPartial<PurchaseImportRunAgentRpc>({ dispatch }),
    };
    await expect(deliverPurchaseDispatch(event, env)).rejects.toThrow(
      "Synthetic lost RPC reply",
    );
    expect(await deliverPurchaseDispatch(event, env)).toBe("dispatched");
    expect(await deliverPurchaseDispatch(event, env)).toBe("fenced");
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls.map(([, claim]) => claim)).toEqual([
      env.claim,
      env.claim,
    ]);
    expect(dispatch.mock.calls[0]?.[0].operationId).toBe(
      dispatch.mock.calls[1]?.[0].operationId,
    );
    expect(
      await canDispatchRunCoordinator(ctx.db, {
        runId: subject.id,
        eventId: event.eventId,
      }),
    ).toBe(false);
  });
  it("retains queued automatic imports while a controlled Vendor waits for active work, until manual resume", async () => {
    const party = await createMember();
    const queued = await startAgentRun(party);
    const active = await startAgentRun(
      party,
      (await retainMail(party, ["Synthetic active receipt"])).map(
        (source) => source.id,
      ),
    );
    await getDb(ctx.db)
      .update(runTable)
      .set({ coordinatorStartedAt: new Date() })
      .where(eq(runTable.id, active.id));
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: "synthetic-restart-mailbox",
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    const { insertWithShortcode } =
      await import("~/server/generic/shortcode/repo/shortcode-utils");
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Controlled Vendor",
      orderEmailSenders: ["orders@controlled.example.test"],
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other account owner",
      kind: "member",
    });
    const foreign = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: seller.id,
      ledgerPartyId: other.id,
    });
    await expect(
      startControlledMailImport(ctx.db, ctx.actor, {
        mailboxId: "synthetic-restart-mailbox",
        vendorAccountId: vendorAccountShortcode.parse(foreign.shortcode),
      }),
    ).rejects.toThrow("owned by this mailbox member");
    const scopedAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: seller.id,
      ledgerPartyId: party.id,
    });
    const request = await startControlledMailImport(ctx.db, ctx.actor, {
      mailboxId: "synthetic-restart-mailbox",
      vendorAccountId: vendorAccountShortcode.parse(scopedAccount.shortcode),
    });
    const [control] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.shortcode, request.run));
    if (!control) throw new Error("Controlled import was not persisted");
    expect(control).toMatchObject({
      vendorId: seller.id,
      vendorAccountId: scopedAccount.id,
    });
    const wait = () =>
      waitForActiveMailboxImports(ctx.db, {
        mailboxId: "synthetic-restart-mailbox",
        memberId: party.id,
        controlRunId: control.id,
      });
    await expect(wait()).rejects.toThrow("active Mail import to finish");
    await expect(
      canDispatchRunCoordinator(ctx.db, {
        runId: queued.id,
        eventId: queued.dispatchEventId,
      }),
    ).rejects.toThrow("Automatic Mail import is paused");
    expect(
      await canDispatchRunCoordinator(ctx.db, {
        runId: active.id,
        eventId: active.dispatchEventId,
      }),
    ).toBe(false);
    // Finishing active work does not dispose the queued Run or its source ownership.
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "completed" })
      .where(eq(runTable.id, active.id));
    await expect(wait()).resolves.toBeUndefined();
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "completed" })
      .where(eq(runTable.id, control.id));
    await expect(
      canDispatchRunCoordinator(ctx.db, {
        runId: queued.id,
        eventId: queued.dispatchEventId,
      }),
    ).rejects.toThrow("Automatic Mail import is paused");
    await resumeControlledMailImport(ctx.db, "synthetic-restart-mailbox");
    expect(await readMailImportSettings(ctx.db)).toEqual({
      enabledMailboxes: [],
      historyEnabledAt: null,
      controlledPauses: [],
      householdReceiptLookupConnections: [],
    });
    expect(
      await canDispatchRunCoordinator(ctx.db, {
        runId: queued.id,
        eventId: queued.dispatchEventId,
      }),
    ).toBe(true);
    // A later ordinary switch-off only stops new admission; the completed
    // control no longer creates an implicit permanent queued-work pause.
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-restart-mailbox",
      enabled: false,
    });
    expect(
      await canDispatchRunCoordinator(ctx.db, {
        runId: queued.id,
        eventId: queued.dispatchEventId,
      }),
    ).toBe(true);
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-restart-mailbox",
      enabled: true,
    });
    await setMailImport(
      ctx.db,
      { mailboxId: "synthetic-restart-mailbox", enabled: false },
      { kind: "controlled_pause" },
    );
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-restart-mailbox",
      enabled: false,
    });
    await resumeControlledMailImport(ctx.db, "synthetic-restart-mailbox");
    expect(
      (await readMailImportSettings(ctx.db)).enabledMailboxes,
    ).not.toContain("synthetic-restart-mailbox");
  });

  const startFileRun = async () => {
    await createMember();
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "file_import",
      trigger: "manual",
      status: "running",
    });
    const [row] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.id, id));
    if (!row) throw new Error("Synthetic file Run missing");
    return row;
  };

  it("expires abandoned file imports and preserves sleeping Workflow Runs", async () => {
    const subject = await startFileRun();
    const workflowId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_refresh",
      trigger: "manual",
      status: "running",
    });
    const now = new Date(Date.now() + 3 * 60 * 60_000);
    expect(await expireStaleRunsPage(ctx.db, now)).toMatchObject({
      expired: 1,
      failures: [],
    });
    const [stored] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.id, subject.id));
    expect(stored).toMatchObject({
      status: "failed",
      failureCode: "agent_failed",
    });
    const [workflow] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.id, workflowId));
    expect(workflow?.status).toBe("running");
  });

  it.each(["status", "generation", "row", "heartbeat", "operation"] as const)(
    "rechecks %s activity after stale selection while waiting for the Run lock",
    async (changed) => {
      const subject = await startFileRun();
      const now = new Date();
      await getDb(ctx.db)
        .update(runTable)
        .set({ updatedAt: new Date(now.getTime() - 3 * 60 * 60_000) })
        .where(eq(runTable.id, subject.id));
      let pending: ReturnType<typeof expireStaleRunsPage> | undefined;
      await withTransaction(ctx.db, async (tx) => {
        await tx
          .select({ id: runTable.id })
          .from(runTable)
          .where(eq(runTable.id, subject.id))
          .for("no key update");
        pending = expireStaleRunsPage(ctx.db, now);
        pending.catch(() => undefined);
        await expect
          .poll(
            async () => {
              const waiting = await getDb(ctx.db).execute<{
                count: number;
              }>(sql`
                SELECT count(*)::int AS count FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`);
              return waiting.rows[0]?.count;
            },
            { timeout: 10_000 },
          )
          .toBe(1);
        if (changed === "operation") {
          await insertOperation(tx, {
            runId: subject.id,
            operationId: "synthetic-live-operation",
            kind: "prepare_purchase_import",
            inputFingerprint: "a".repeat(64),
          });
        } else {
          await tx
            .update(runTable)
            .set(
              changed === "status"
                ? { status: "cancelled", failureCode: "user_cancelled" }
                : changed === "generation"
                  ? { dispatchEventId: crypto.randomUUID() }
                  : changed === "row"
                    ? { updatedAt: now }
                    : { heartbeatAt: now },
            )
            .where(eq(runTable.id, subject.id));
        }
      });
      await expect(pending).resolves.toMatchObject({
        expired: 0,
        failures: [],
      });
      const [stored] = await getDb(ctx.db)
        .select()
        .from(runTable)
        .where(eq(runTable.id, subject.id));
      expect(stored?.status).toBe(
        changed === "status" ? "cancelled" : "running",
      );
      expect(stored?.failureCode).toBe(
        changed === "status" ? "user_cancelled" : null,
      );
    },
  );

  it("resumes authorization with a persisted dispatch generation", async () => {
    const party = await createMember();
    const run = await startAgentRun(party);
    const unrelatedRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_refresh",
      trigger: "manual",
      status: "running",
    });
    const { run: runTable } = await import("~/server/db/schema");
    const { eq } = await import("drizzle-orm");
    const { getDb } = await import("~/server/db/helpers/core");
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "paused_auth", coordinatorStartedAt: new Date() })
      .where(eq(runTable.id, run.id));
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "paused_auth" })
      .where(eq(runTable.id, unrelatedRunId));

    const resumedRuns = await resumeAuthorizedRuns(ctx.db, ctx.actor.userId);
    expect(resumedRuns).toHaveLength(1);
    const [resumed] = resumedRuns;
    expect(resumed?.eventId).toEqual(expect.any(String));
    expect(resumed?.eventId).not.toBe(run.dispatchEventId);
    const [stored] = await getDb(ctx.db)
      .select({
        eventId: runTable.dispatchEventId,
        coordinatorStartedAt: runTable.coordinatorStartedAt,
      })
      .from(runTable)
      .where(eq(runTable.id, run.id));
    expect(stored).toEqual({
      eventId: resumed?.eventId,
      coordinatorStartedAt: null,
    });
    const [unrelated] = await getDb(ctx.db)
      .select({ status: runTable.status })
      .from(runTable)
      .where(eq(runTable.id, unrelatedRunId));
    expect(unrelated?.status).toBe("paused_auth");
  });

  it("dispatches a manually resumed authorization pause instead of leaving it idle", async () => {
    const party = await createMember();
    const run = await startAgentRun(party);
    const { run: runTable } = await import("~/server/db/schema");
    const { eq } = await import("drizzle-orm");
    const { getDb } = await import("~/server/db/helpers/core");
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "paused_auth", coordinatorStartedAt: new Date() })
      .where(eq(runTable.id, run.id));

    const resumed = await controlRun(ctx.db, ctx.actor, {
      runPublicId: run.publicId,
      action: "resume",
    });
    expect(resumed).toMatchObject({
      status: "running",
      dispatchRunId: run.id,
      dispatchPurpose: "mail_import",
      dispatchEventId: expect.any(String),
    });
    const [stored] = await getDb(ctx.db)
      .select({
        eventId: runTable.dispatchEventId,
        coordinatorStartedAt: runTable.coordinatorStartedAt,
      })
      .from(runTable)
      .where(eq(runTable.id, run.id));
    expect(stored?.eventId).not.toBe(run.dispatchEventId);
    expect(stored?.coordinatorStartedAt).toBeNull();
  });

  it("republishes an interrupted authorization dispatch with its stable event id", async () => {
    const party = await createMember();
    const run = await startAgentRun(party);
    const { run: runTable } = await import("~/server/db/schema");
    const { eq } = await import("drizzle-orm");
    const { getDb } = await import("~/server/db/helpers/core");
    const now = new Date("2026-09-20T20:00:00.000Z");
    await getDb(ctx.db)
      .update(runTable)
      .set({ updatedAt: new Date(now.getTime() - 61_000) })
      .where(eq(runTable.id, run.id));

    const repaired = await resumeAuthorizedRuns(ctx.db, ctx.actor.userId, now);

    expect(repaired).toContainEqual(
      expect.objectContaining({ id: run.id, eventId: run.dispatchEventId }),
    );
  });

  it("returns the recorded tool result without replaying its effect", async () => {
    const party = await createMember();
    const run = await startAgentRun(party);
    let calls = 0;
    const input = {
      runId: run.id,
      operationId: "test:replay",
      kind: "test",
      payload: { value: 7 },
    };
    const first = await executeLeasedOperation(ctx.db, input, async () => {
      calls += 1;
      return { value: 7 };
    });
    const replay = await executeLeasedOperation(ctx.db, input, async () => {
      calls += 1;
      return { value: 9 };
    });

    expect(first).toEqual({ value: 7 });
    expect(replay).toEqual(first);
    expect(calls).toBe(1);
    await expect(
      executeLeasedOperation(
        ctx.db,
        { ...input, payload: { value: 8 } },
        async () => ({ value: 8 }),
      ),
    ).rejects.toThrow("different input");
  });

  it("reclaims a stale started operation after a worker crash", async () => {
    const party = await createMember();
    const run = await startAgentRun(party);
    const input = {
      runId: run.id,
      operationId: "test:stale-operation",
      kind: "test",
      payload: { value: 1 },
    };
    await expect(
      executeLeasedOperation(ctx.db, input, async () => {
        throw new Error("injected crash");
      }),
    ).rejects.toThrow("injected crash");
    const [{ eq }, { getDb }, { runOperation }] = await Promise.all([
      import("drizzle-orm"),
      import("~/server/db/helpers/core"),
      import("~/server/db/schema"),
    ]);
    await getDb(ctx.db)
      .update(runOperation)
      .set({ state: "started", updatedAt: new Date(Date.now() - 6 * 60_000) })
      .where(eq(runOperation.operationId, input.operationId));

    await expect(
      executeLeasedOperation(ctx.db, input, async () => ({ recovered: true })),
    ).resolves.toEqual({ recovered: true });
  });

  it("waits for the dispatch generation but ignores retired approval wakes", async () => {
    const party = await createMember();
    const run = await startAgentRun(party);
    const settle = (
      receivedEventIds: string[],
      failure?: { failureCode: "agent_failed" },
    ) =>
      reconcileSettledRun(ctx.db, {
        runId: run.id,
        operationId: `submission-settled:${receivedEventIds.length}`,
        generation: run.dispatchEventId,
        sequence: receivedEventIds.length + 1,
        receivedEventIds: new Set(receivedEventIds),
        failure,
      });
    const kept = { reconciled: false, status: "running" };
    const dispatch = run.dispatchEventId;
    const wake = "approval:00000000-0000-4000-8000-000000000001:rejected";

    // The current dispatch generation is still queued for the agent.
    await expect(settle([wake])).resolves.toEqual(kept);
    // An unanswered submission passes the same fence before failing the run.
    await expect(
      settle([wake], { failureCode: "agent_failed" }),
    ).resolves.toEqual(kept);
    // An old approval record no longer requires an event that may never arrive.
    await expect(settle([dispatch])).resolves.toEqual({
      reconciled: true,
      status: "needs_review",
    });
  });

  describe("a settled submission with no paid funding", () => {
    const stored = async (id: string) =>
      (
        await getDb(ctx.db)
          .select({
            status: runTable.status,
            failureCode: runTable.failureCode,
          })
          .from(runTable)
          .where(eq(runTable.id, runEntityId.parse(id)))
      )[0];
    const settle = (
      run: { id: string; dispatchEventId: string | null },
      fundingUnavailable?: boolean,
    ) =>
      reconcileSettledRun(ctx.db, {
        runId: runEntityId.parse(run.id),
        operationId: "submission-settled:1",
        generation: run.dispatchEventId!,
        sequence: 1,
        receivedEventIds: new Set([run.dispatchEventId!]),
        failure: {
          failureCode: "agent_failed",
          detail: fundingUnavailable
            ? 'Coordinator deterministic failure (error): OpenAI API error (403): {"code":"invalid_prompt","message":"Insufficient balance; add money to your gateway or use BYOK"}'
            : undefined,
        },
        fundingUnavailable,
      });
    // The pause names the gateway's own refusal.
    it("pauses when that submission's own turn found none", async () => {
      const run = await startAgentRun(await createMember());
      await settle(run, true);
      expect(await stored(run.id)).toEqual({
        status: "paused_auth",
        failureCode: "execution_limit",
      });
      const [paused] = await getDb(ctx.db)
        .select({
          dispatchError: runTable.dispatchError,
          progress: runTable.progress,
        })
        .from(runTable)
        .where(eq(runTable.id, runEntityId.parse(run.id)));
      expect(paused?.dispatchError).toMatch(
        /^Paid models unavailable: AI Gateway balance empty \(.*Insufficient balance; add money to your gateway.*\); retrying at /u,
      );
      expect(paused?.progress).toMatchObject({
        fundingWaitUntil: expect.any(String),
      });
    });

    it("cannot pause a newer generation from a stale report", async () => {
      const run = await startAgentRun(await createMember());
      const { pauseForFunding } =
        await import("~/domains/run/server/repo/execution-context");
      const { AiBudgetExhaustedError } = await import("~/server/ai/budget");
      const { aiBudgetWindow } = await import("~/server/ai/budget-window");
      await pauseForFunding(
        ctx.db,
        runEntityId.parse(run.id),
        new AiBudgetExhaustedError(aiBudgetWindow().end),
        crypto.randomUUID(),
      );
      expect(await stored(run.id)).toMatchObject({ status: "running" });
      const [current] = await getDb(ctx.db)
        .select({ progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runEntityId.parse(run.id)));
      expect(current?.progress).not.toMatchObject({
        fundingWaitUntil: expect.any(String),
      });
    });

    it("cannot overwrite fundingWaitUntil on an already paused newer generation from a stale stopForFunding report", async () => {
      const run = await startAgentRun(await createMember());
      const runId = runEntityId.parse(run.id);
      const originalWaitUntil = "2099-12-20T18:01:00.000Z";
      await getDb(ctx.db)
        .update(runTable)
        .set({
          status: "paused_auth",
          failureCode: "execution_limit",
          progress: sql`jsonb_build_object('fundingWaitUntil', ${originalWaitUntil}::text)`,
        })
        .where(eq(runTable.id, runId));
      const { stopForFunding } = await import("~/server/ai/funding-wait");
      await stopForFunding(
        ctx.db,
        runId,
        "Insufficient balance; add money to your gateway",
        crypto.randomUUID(),
      );
      expect(await stored(run.id)).toEqual({
        status: "paused_auth",
        failureCode: "execution_limit",
      });
      const [current] = await getDb(ctx.db)
        .select({ progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(current?.progress).toMatchObject({
        fundingWaitUntil: originalWaitUntil,
      });
    });
  });

  it("completes a stale Mail import whose frozen Emails are settled using its observed dispatch generation", async () => {
    const timing = vi.spyOn(
      await import("~/server/observability/isolate-activity"),
      "memoryCheckpoint",
    );
    const party = await createMember();
    const [source] = await retainMail(party, ["Settled confirmation"]);
    if (!source) throw new Error("Synthetic retained source missing");
    const [{ run: runTable, email: emailTable }, { eq }] = await Promise.all([
      import("~/server/db/schema"),
      import("drizzle-orm"),
    ]);
    const subject = await startAgentRun(party, [source.id]);
    const now = new Date("2026-09-21T12:00:00.000Z");
    await getDb(ctx.db)
      .update(runTable)
      .set({
        updatedAt: new Date(now.getTime() - 3 * 60 * 60_000),
      })
      .where(eq(runTable.id, subject.id));
    await getDb(ctx.db)
      .update(emailTable)
      .set({ runId: subject.id, status: "completed" })
      .where(eq(emailTable.orderMailId, source.id));
    expect(await expireStaleRunsPage(ctx.db, now)).toMatchObject({
      expired: 1,
      failures: [],
    });
    const sample = timing.mock.calls.find(([stage]) => stage === "mail.settle");
    timing.mockRestore();
    expect(sample?.[2]).toBe(subject.id);
    expect(sample?.[1]).toMatchObject({
      scopeMs: expect.any(Number),
      lockAndEligibilityMs: expect.any(Number),
      outcomesMs: expect.any(Number),
      completeMs: expect.any(Number),
      elapsedMs: expect.any(Number),
    });
    const [stored] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.id, subject.id));
    expect(stored).toMatchObject({
      status: "completed",
      dispatchEventId: subject.dispatchEventId,
    });
  });

  it("refuses a stale recovery generation after a Mail import resumes without changing its status or findings", async () => {
    const party = await createMember();
    const subject = await startAgentRun(party);
    const [{ run: runTable }, { eq }] = await Promise.all([
      import("~/server/db/schema"),
      import("drizzle-orm"),
    ]);
    const resumedGeneration = crypto.randomUUID();
    await getDb(ctx.db)
      .update(runTable)
      .set({ dispatchEventId: resumedGeneration })
      .where(eq(runTable.id, subject.id));
    expect(
      await reconcileSettledRun(ctx.db, {
        runId: subject.id,
        operationId: "stale-recovery-generation",
        generation: subject.dispatchEventId,
      }),
    ).toEqual({ reconciled: false, status: "running" });
    const [stored] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.id, subject.id));
    expect(stored).toMatchObject({
      status: "running",
      dispatchEventId: resumedGeneration,
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(runFinding)
        .where(eq(runFinding.runId, subject.id)),
    ).toEqual([]);
  });

  // Production finding: a funding-paused import with pending targets was
  // stopped for review, then resume answered 500 and the funding window
  // never continued it.
  it("keeps a funding-paused import waiting for AI funding, resumable, and refuses with 4xx", async () => {
    const subject = await startAgentRun(await createMember());
    const status = async () =>
      (
        await getDb(ctx.db)
          .select({
            status: runTable.status,
            failureCode: runTable.failureCode,
          })
          .from(runTable)
          .where(eq(runTable.id, subject.id))
      )[0];
    const set = (values: Partial<typeof runTable.$inferInsert>) =>
      getDb(ctx.db)
        .update(runTable)
        .set(values)
        .where(eq(runTable.id, subject.id));
    await set({ status: "paused_auth", failureCode: "execution_limit" });
    const { stopRunForReview } =
      await import("~/domains/purchase-import/server/operations/run-review");
    await stopRunForReview(ctx.db, {
      runId: subject.id,
      operationId: "synthetic-funding-stop",
      kind: "unresolved_targets",
      summary: "Synthetic unresolved targets",
    });
    expect(await status()).toEqual({
      status: "paused_auth",
      failureCode: "execution_limit",
    });

    // A Run an older coordinator already fenced resumes directly.
    await set({ status: "needs_review", failureCode: "execution_limit" });
    expect(
      await controlRun(ctx.db, ctx.actor, {
        runPublicId: subject.publicId,
        action: "resume",
      }),
    ).toMatchObject({ status: "running" });

    // ...and the funding window continues it without a member.
    await set({
      status: "needs_review",
      failureCode: "execution_limit",
      updatedAt: new Date(Date.now() - 60_000),
    });
    const { redispatchFundingPausedImports } =
      await import("~/domains/run/server/repo/run-control");
    expect(await redispatchFundingPausedImports(ctx.db)).toBe(1);
    expect((await status())?.status).toBe("running");

    // A refused control is a conflict, never a server error.
    await set({ status: "completed", failureCode: null });
    await expect(
      controlRun(ctx.db, ctx.actor, {
        runPublicId: subject.publicId,
        action: "resume",
      }),
    ).rejects.toMatchObject({
      reason: "RUN_CONTROL_REFUSED",
      code: "CONFLICT",
    });
  });

  // #4826: fences and missing import scope reach callers as typed refusals,
  // not unclassified 500s.
  it("refuses a fenced or scopeless import Run with typed refusals", async () => {
    const subject = await startAgentRun(await createMember());
    const set = (values: Partial<typeof runTable.$inferInsert>) =>
      getDb(ctx.db)
        .update(runTable)
        .set(values)
        .where(eq(runTable.id, subject.id));
    await set({ status: "completed" });
    await expect(
      stopRunForReview(ctx.db, {
        runId: subject.id,
        operationId: "synthetic-fenced-stop",
        kind: "other",
        summary: "Synthetic stop after completion",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "RUN_CONTROL_REFUSED",
      message: "Import run is fenced in status completed",
    });
    await expect(
      loadRunScope(ctx.db, runEntityId.parse(crypto.randomUUID())),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "RUN_CONTROL_UNSUPPORTED",
      message: "Import run ownership is unavailable",
    });
  });

  // Review finding: retrying a funding-stopped Run left the predecessor in
  // needs_review/execution_limit, so the funding window and direct resume
  // redispatched it beside its successor over the same targets.
  it("resumes only the retry successor of a funding-stopped Run", async () => {
    const predecessor = await startAgentRun(await createMember());
    const fundingStop = (id: string) =>
      getDb(ctx.db)
        .update(runTable)
        .set({
          status: "needs_review",
          failureCode: "execution_limit",
          updatedAt: new Date(Date.now() - 60_000),
        })
        .where(eq(runTable.id, runEntityId.parse(id)));
    const statusOf = async (id: string) =>
      (
        await getDb(ctx.db)
          .select({ status: runTable.status })
          .from(runTable)
          .where(eq(runTable.id, runEntityId.parse(id)))
      )[0]?.status;
    await fundingStop(predecessor.id);
    const retried = await controlRun(ctx.db, ctx.actor, {
      runPublicId: predecessor.publicId,
      action: "retry",
    });
    if (!("successorRunId" in retried) || !retried.successorRunId)
      throw new Error("Expected a retry successor");
    // The successor itself later stops for funding too.
    await fundingStop(retried.successorRunId);

    const { redispatchFundingPausedImports } =
      await import("~/domains/run/server/repo/run-control");
    expect(await redispatchFundingPausedImports(ctx.db)).toBe(1);
    expect(await statusOf(retried.successorRunId)).toBe("running");
    expect(await statusOf(predecessor.id)).toBe("needs_review");

    await expect(
      controlRun(ctx.db, ctx.actor, {
        runPublicId: predecessor.publicId,
        action: "resume",
      }),
    ).rejects.toMatchObject({ reason: "RUN_CONTROL_REFUSED" });
    expect(await statusOf(predecessor.id)).toBe("needs_review");
  });

  it("cancels an unstarted dispatch_failed Run with failureCode dispatch_aborted", async () => {
    const subject = await startAgentRun(await createMember());
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "dispatch_failed", coordinatorStartedAt: null })
      .where(eq(runTable.id, subject.id));

    expect(
      await controlRun(ctx.db, ctx.actor, {
        runPublicId: subject.publicId,
        action: "cancel",
      }),
    ).toEqual({ publicId: subject.publicId, status: "cancelled" });

    const [after] = await getDb(ctx.db)
      .select({ status: runTable.status, failureCode: runTable.failureCode })
      .from(runTable)
      .where(eq(runTable.id, subject.id));
    expect(after).toEqual({
      status: "cancelled",
      failureCode: "dispatch_aborted",
    });
  });
});
