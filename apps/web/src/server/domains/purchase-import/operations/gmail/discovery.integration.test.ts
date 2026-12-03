/** Plausible failures: baseline capture follows listing; pages checkpoint before
 * source/Mail import dispatch; interrupted pages duplicate sources; retries replay a
 * changed manifest; revoked auth becomes negative; stale attempts move coverage;
 * bounded passes wait a day instead of scheduling the next durable pass;
 * targeted search falls through to whole-mailbox history or searches a Vendor
 * name; completed coverage keeps chaining passes; one mailbox starves another. */
import { runEntityId, runShortcode } from "@cubby/schemas/identifiers";
import {
  MAIL_DISCOVERY_ADMISSION_WAIT,
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { eq, sql } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  modelAskFor,
  structuredModelInput,
  type ModelInput,
} from "~/server/ai/model-asks";
import {
  MAILBOX_RELEVANCE_FEATURE,
  MAILBOX_TRIAGE_FEATURE,
} from "~/server/ai/policy/features";
import { account } from "~/server/db/auth.schema";
import {
  getDb,
  isTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  ask as askTable,
  askScope,
  kernelPass,
} from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  mailboxCursor,
  aiUsage,
  email as emailTable,
  orderMail,
  orderMailAttachment,
  run,
  runOperation,
  shipmentSourceCapture,
} from "~/server/db/schema";
import { readRetainedMail } from "~/server/domains/mail/repo/retained-mail";
import { lockMailDiscoveryAdmission } from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import { releaseMailDiscoveryAdmission } from "~/server/domains/purchase-import/repo/gmail/mail-admission-release";
import {
  setHistoricalMailImport,
  setMailImport,
} from "~/server/domains/purchase-import/repo/mail-import-settings";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  authorizeMailClassificationBatch,
  completeFinishedMailOffers,
  consumeMailClassificationTicket,
} from "~/server/domains/run/repo/paid-send";
import { readRunPass } from "~/server/domains/run/repo/run-execution";
import { machineryHandlers } from "~/server/domains/work/operations/machinery.server";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { systemPrincipal } from "~/server/http/authenticate";
import { createKernel, defineModule, readAskAnswer } from "~/server/kernel/api";
import { queueAsk, runQueuedAsks } from "~/server/kernel/ask";
import { claimPass, releaseClaim } from "~/server/kernel/claim";
import { withExplicitDrain } from "~/server/kernel/context";
import { PASS_MEMBER_KEY } from "~/server/kernel/pass-timing";
import {
  controlWorkflowRun,
  promoteMailDiscovery,
} from "~/server/workflows/runs/control";
import {
  launchWorkflowRun,
  MailDiscoveryBackpressureError,
  resumeClaimedWorkflowRun,
} from "~/server/workflows/runs/lifecycle";
import {
  advanceRunPass,
  runPassFixture,
  withRunPassFixture,
} from "~/server/workflows/runs/pass.fixtures";
import {
  cancelRunPass,
  runExecutePass,
  startRunPass,
} from "~/server/workflows/runs/run-pass";

import { GmailAuthorizationError } from "../../repo/gmail/tokens";
import type { GmailProvider } from "../../repo/gmail/types";
import { startMailImport } from "../../repo/mail-import-run";
import {
  advanceMailDiscoveryPage,
  startMailDiscovery,
  listMailDiscovery as listMailDiscoveryImplementation,
  saveMailDiscoveryBatch as saveMailDiscoveryBatchImplementation,
  finishMailDiscovery as finishMailDiscoveryImplementation,
  continueMailDiscovery as continueMailDiscoveryImplementation,
  type DiscoveryPorts,
} from "./discovery";

const gmail = (overrides: Partial<GmailProvider> = {}): GmailProvider => ({
  getProfile: async () => ({ historyId: "100" }),
  listMessages: async () => ({
    messages: [{ id: "source-one" }],
    nextPageToken: "page-two",
  }),
  getMessage: async (id) => ({
    id,
    internalDate: "1788220800000",
    payload: {
      mimeType: "text/plain",
      headers: [{ name: "From", value: "shared@example.test" }],
      body: {
        data: Buffer.from("Your service subscription renewed").toString(
          "base64url",
        ),
      },
    },
  }),
  listHistory: async () => ({ historyId: "110" }),
  getAttachment: async () => ({}),
  ...overrides,
});
const listMailDiscovery = (
  ...args: Parameters<typeof listMailDiscoveryImplementation>
) =>
  withRunPassFixture(args[0], args[1].runId, () =>
    listMailDiscoveryImplementation(...args),
  );
const saveMailDiscoveryBatch = (
  ...args: Parameters<typeof saveMailDiscoveryBatchImplementation>
) =>
  withRunPassFixture(args[0], args[1].runId, () =>
    saveMailDiscoveryBatchImplementation(...args),
  );
const finishMailDiscovery = (
  ...args: Parameters<typeof finishMailDiscoveryImplementation>
) =>
  withRunPassFixture(args[0], args[1].runId, () =>
    finishMailDiscoveryImplementation(...args),
  );
const continueMailDiscovery = (
  ...args: Parameters<typeof continueMailDiscoveryImplementation>
) =>
  withRunPassFixture(args[0], args[1].runId, () =>
    continueMailDiscoveryImplementation(...args),
  );
describe("scheduled Gmail discovery", () => {
  const ctx = withTestDb();
  const created = async () => {
    const discovery = new Set(
      (
        await getDb(ctx.db)
          .select({ id: run.id })
          .from(run)
          .where(eq(run.purpose, "mail_discovery"))
      ).map((row) => row.id),
    );
    return (
      await repositoryQueries(ctx.db).execute<{
        runId: string;
        attempt: number;
      }>(sql`
      SELECT p.key AS "runId", (p.cursor->>'generation')::int AS attempt FROM "Pass" p
      WHERE p.name = 'run.execute' ORDER BY p."createdAt", p.key`)
    ).rows
      .filter((row) => discovery.has(runEntityId.parse(row.runId)))
      .map((row) => ({ ...row, runId: runEntityId.parse(row.runId) }));
  };
  const seed = async ({ targeted = true } = {}) => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic discovery member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: "synthetic-google-subject",
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setHistoricalMailImport(ctx.db, true);
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-google-subject",
      enabled: true,
    });
    // A verified Vendor gives the pass a targeted history query to page.
    if (targeted)
      await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Seed Vendor",
        orderEmailSenders: ["orders@seed.example.test"],
      });
    await startMailDiscovery(ctx.db);
    const params = (await created())[0];
    if (!params) throw new Error("Synthetic discovery not launched");
    return { party, params };
  };
  const readRun = async (id: string) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, runEntityId.parse(id)));
    if (!row) throw new Error("Synthetic run missing");
    return row;
  };
  const ports = (provider: GmailProvider): DiscoveryPorts => ({
    providerForUser: async () => provider,
    triage: async () => "related",
    relevance: async () => ({ classification: "related" }),
    storage: {
      put: async () => undefined,
      get: async () => new Uint8Array(),
      delete: async () => undefined,
    },
    research: async () => [],
  });
  it("receipts one first-send quote for the mailbox batch and spends each ticket at most once", async () => {
    const { params } = await seed();
    const { id, shortcode } = await readRun(params.runId);
    const fixedWindow = new Date();
    const policy = {
      automaticLimitCents: 100,
      window: () => fixedWindow.toISOString(),
      fence: async () => undefined,
      hasFunding: async () => true,
      checkFunding: vi.fn(async () => undefined),
    };
    const cheap = { model: "gpt-test", maxCostUsd: 0.12 };
    const hashes = ["synthetic-one", "synthetic-two"];
    expect(
      await authorizeMailClassificationBatch(ctx.db, id, hashes, cheap, policy),
    ).toBeNull();
    expect(
      await authorizeMailClassificationBatch(
        ctx.db,
        id,
        [hashes[1]!],
        cheap,
        policy,
      ),
    ).toBeNull();
    await expect(
      authorizeMailClassificationBatch(
        ctx.db,
        id,
        ["synthetic-unfunded"],
        cheap,
        {
          ...policy,
          hasFunding: async (_tx, total) => total < 0.35,
        },
      ),
    ).resolves.toContain("Waiting for funding");
    expect(
      await consumeMailClassificationTicket(
        ctx.db,
        id,
        hashes[0]!,
        cheap,
        policy,
      ),
    ).toEqual(expect.any(String));
    expect(
      await consumeMailClassificationTicket(
        ctx.db,
        id,
        hashes[0]!,
        cheap,
        policy,
      ),
    ).toBe(false);
    expect(
      await consumeMailClassificationTicket(
        ctx.db,
        id,
        hashes[1]!,
        { ...cheap, maxCostUsd: 0.41 },
        policy,
      ),
    ).toBe(false);
    expect(
      await consumeMailClassificationTicket(
        ctx.db,
        id,
        hashes[1]!,
        cheap,
        policy,
      ),
    ).toEqual(expect.any(String));
    expect(
      await authorizeMailClassificationBatch(ctx.db, id, hashes, cheap, policy),
    ).toBeNull();
    const retryHash = hashes[0]!;
    await getDb(ctx.db).insert(askTable).values({
      inputHash: retryHash,
      input: {},
      feature: "uncertain-mail",
      promptVersion: "synthetic",
      producer: "model",
      state: "unknown",
    });
    const retry = { ...policy, retryOnly: true };
    await authorizeMailClassificationBatch(
      ctx.db,
      id,
      [retryHash],
      cheap,
      retry,
    );
    await expect(
      consumeMailClassificationTicket(ctx.db, id, retryHash, cheap, policy),
    ).resolves.toBe(false);
    // The kernel has already admitted the retry before the transport asks for a ticket.
    await getDb(ctx.db)
      .update(askTable)
      .set({ state: "queued" })
      .where(eq(askTable.inputHash, retryHash));
    await authorizeMailClassificationBatch(
      ctx.db,
      id,
      [retryHash],
      cheap,
      retry,
    );
    await expect(
      consumeMailClassificationTicket(ctx.db, id, retryHash, cheap, policy),
    ).resolves.toEqual(expect.any(String));
    await authorizeMailClassificationBatch(
      ctx.db,
      id,
      [retryHash],
      cheap,
      retry,
    );
    await expect(
      consumeMailClassificationTicket(ctx.db, id, retryHash, cheap, policy),
    ).resolves.toBe(false);
    for (const hash of ["synthetic-third", "synthetic-fourth"])
      await expect(
        authorizeMailClassificationBatch(ctx.db, id, [hash], cheap, policy),
      ).resolves.toBeNull();
    await expect(
      authorizeMailClassificationBatch(
        ctx.db,
        id,
        ["synthetic-fifth"],
        cheap,
        policy,
      ),
    ).resolves.toBeNull();
    const quote = { model: "gpt-test", maxCostUsd: 1.2 };
    const ask = "synthetic-priced";
    const offer = await authorizeMailClassificationBatch(
      ctx.db,
      id,
      [ask],
      quote,
      policy,
    );
    expect(offer).toContain("$1.20");
    if (!offer) throw new Error("Expected a synthetic paid offer");
    const approve = (expectedPaidOffer?: string) =>
      controlWorkflowRun(
        ctx.db,
        ctx.actor,
        {
          runPublicId: shortcode,
          action: "run_now_paid",
          expectedPaidOffer,
        },
        "mail_discovery",
      );
    await expect(approve()).rejects.toThrow("confirm its quoted price");
    await approve(offer);
    expect(
      await consumeMailClassificationTicket(ctx.db, id, ask, quote, policy),
    ).toEqual(expect.any(String));
    expect(
      await consumeMailClassificationTicket(ctx.db, id, ask, quote, policy),
    ).toBe(false);
    expect(
      await getDb(ctx.db)
        .select()
        .from(runOperation)
        .where(eq(runOperation.runId, id)),
    ).toHaveLength(6);
    expect(policy.checkFunding).toHaveBeenCalledTimes(4);
    const [unused] = await getDb(ctx.db)
      .insert(askTable)
      .values({
        inputHash: "synthetic-third",
        input: {},
        feature: "uncertain-mail",
        promptVersion: "synthetic",
        producer: "model",
      })
      .returning({ id: askTable.id });
    await getDb(ctx.db).insert(askScope).values({
      askId: unused!.id,
      runId: id,
      scopeKind: "run",
      scopeKey: id,
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, id));
    await completeFinishedMailOffers(ctx.db, [unused!.id]);
    const next = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_reclassify",
    });
    const hasFunding = vi.fn(
      async (_db: typeof ctx.db, total: number) => total <= 1.61,
    );
    await expect(
      authorizeMailClassificationBatch(
        ctx.db,
        next,
        ["synthetic-fresh"],
        cheap,
        {
          ...policy,
          hasFunding,
        },
      ),
    ).resolves.toBeNull();
    expect(hasFunding).toHaveBeenCalledTimes(1);
    expect(hasFunding.mock.calls[0]?.[1]).toBeCloseTo(0.12);

    const fallback = () =>
      ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_reclassify",
        trigger: "manual",
        execution: false,
        input: {
          kind: "mail_reclassify",
          mode: "relevance",
          fallback: true,
          mailboxId: "synthetic-google-subject",
          emails: [],
        },
      });
    const first = await fallback();
    const fallbackPolicy = {
      ...policy,
      window: () => new Date(fixedWindow.getTime() + 21_600_000).toISOString(),
    };
    const sixtyCents = { ...cheap, maxCostUsd: 0.6 };
    await expect(
      authorizeMailClassificationBatch(
        ctx.db,
        first,
        ["synthetic-fallback-first"],
        sixtyCents,
        fallbackPolicy,
      ),
    ).resolves.toBeNull();
    expect(
      await consumeMailClassificationTicket(
        ctx.db,
        first,
        "synthetic-fallback-first",
        sixtyCents,
        fallbackPolicy,
      ),
    ).toEqual(expect.any(String));
    const second = await fallback();
    const rest = ["synthetic-fallback-second", "synthetic-fallback-third"];
    const twentyCents = { ...cheap, maxCostUsd: 0.2 };
    const offerForRest = await authorizeMailClassificationBatch(
      ctx.db,
      second,
      rest,
      twentyCents,
      fallbackPolicy,
    );
    expect(offerForRest).toContain("for 2 mail classifications");
    expect(offerForRest).toContain("$0.40");
    expect(
      await getDb(ctx.db)
        .select()
        .from(runOperation)
        .where(eq(runOperation.runId, second)),
    ).toHaveLength(1);
  });

  it.each([false, true])(
    "preserves mailbox batches with classifier exceptions (mixed: %s)",
    async (mixed) => {
      const state = await seed();
      const sources = Array.from({ length: 9 }, (_, index) => ({
        id: `source-${index}`,
      }));
      const provider = gmail({
        listMessages: async () => ({ messages: sources }),
      });
      const classifier =
        await import("~/server/domains/purchase-import/service/gmail/uncertain-mail");
      const classify = vi.fn<
        ReturnType<typeof classifier.classifyUncertainMailFor>
      >(async (_owner, refs) =>
        refs.map((ref) => ({
          ...ref,
          decision:
            mixed && ref.messageId !== "source-0"
              ? {
                  disposition: "classified",
                  relevance: "related",
                  kind: "order",
                  evidence: [],
                }
              : { disposition: "exception", reason: "classifier_unavailable" },
        })),
      );
      const bind = vi
        .spyOn(classifier, "classifyUncertainMailFor")
        .mockReturnValue(classify);
      const research = vi.fn<NonNullable<DiscoveryPorts["research"]>>(
        async () => [],
      );
      const seam: DiscoveryPorts = {
        ...ports(provider),
        triage: undefined,
        relevance: undefined,
        research,
      };
      try {
        await listMailDiscovery(ctx.db, state.params, seam);
        await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
        await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
        expect(classify.mock.calls.map(([, refs]) => refs.length)).toEqual([
          5, 4,
        ]);
        expect(
          research.mock.calls.map(([, request]) => request.messageIds.length),
        ).toEqual(mixed ? [8] : []);
        const originals = await getDb(ctx.db).select().from(emailTable);
        expect(originals).toHaveLength(9);
        expect(
          originals.filter(
            ({ classification }) => classification === "related",
          ),
        ).toHaveLength(mixed ? 8 : 0);
        expect(originals.every(({ orderMailId }) => orderMailId !== null)).toBe(
          true,
        );
      } finally {
        bind.mockRestore();
      }
    },
  );

  it.each(["advanced", "pruned"])(
    "admits retained originals once through page replay and continuation with a %s search",
    async (search) => {
      const state = await seed();
      const relevance = vi.fn(async () => ({
        classification: "related" as const,
      }));
      // Existing source ownership is admission even when that child has failed.
      const research = vi.fn(async () => [
        {
          runId: runEntityId.parse(state.params.runId),
          status: "dispatch_failed" as const,
        },
      ]);
      const seam = {
        ...ports(gmail()),
        triage: async () => "uncertain" as const,
        relevance,
        research,
      };
      await listMailDiscovery(ctx.db, state.params, seam);
      await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
      await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
      expect(research).toHaveBeenCalledOnce();
      await finishMailDiscovery(ctx.db, state.params);
      const [mailbox] = await getDb(ctx.db).select().from(mailboxCursor);
      if (!mailbox?.coverage)
        throw new Error("Synthetic mailbox coverage missing");
      // A retry can arrive after completion committed and before its successor was launched.
      await expect(
        withRunPassFixture(ctx.db, state.params.runId, () =>
          advanceMailDiscoveryPage(ctx.db, state.params, null, seam),
        ),
      ).resolves.toMatchObject({ done: true });
      const successor = (await created())[1];
      if (!successor) throw new Error("Synthetic continuation missing");
      expect((await readRun(successor.runId)).input).toMatchObject({
        executionPolicy: "import",
      });
      // Freeze another targeted page; a separate pass can move its opaque cursor
      // while this retained page waits for funding or admission.
      await listMailDiscovery(ctx.db, successor, seam);
      const frozenRun = await readRun(successor.runId);
      const frozen = mailboxDiscoveryProgress.parse(frozenRun.progress).page;
      if (!frozen?.scopedKey)
        throw new Error("Synthetic targeted page missing");
      const finishedExecution = await readRunPass(ctx.db, successor.runId);
      if (!finishedExecution)
        throw new Error("Synthetic retained execution missing");
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "failed",
          failureCode: "job_failed",
          endedAt: new Date(),
        })
        .where(eq(run.id, runEntityId.parse(successor.runId)));
      // A terminal transport receipt does not settle the Run's frozen page.
      await repositoryQueries(ctx.db).execute(
        sql`UPDATE "Pass" SET "doneAt" = now(), "claimToken" = NULL, "claimDeadline" = NULL WHERE name = 'run.execute' AND key = ${successor.runId}`,
      );
      await controlWorkflowRun(
        ctx.db,
        ctx.actor,
        { runPublicId: frozenRun.shortcode, action: "retry" },
        "mail_discovery",
      );
      const retriedExecution = await readRunPass(ctx.db, successor.runId);
      expect(retriedExecution).toMatchObject({
        runId: successor.runId,
        state: "due",
        generation: (finishedExecution.generation ?? 0) + 1,
      });
      if (!retriedExecution)
        throw new Error("Synthetic retried execution missing");
      expect(await readRun(successor.runId)).toMatchObject({
        status: "running",
        input: frozenRun.input,
        progress: { page: frozen, attempt: retriedExecution.generation ?? 1 },
      });
      const retry = { ...successor, attempt: retriedExecution.generation ?? 1 };
      const [cursor] = await getDb(ctx.db)
        .select()
        .from(mailboxCursor)
        .where(eq(mailboxCursor.id, mailbox.id));
      if (!cursor?.coverage)
        throw new Error("Synthetic mailbox cursor missing");
      const intervening = {
        ...cursor.coverage,
        history: { historyId: "160", pageToken: null, targetHistoryId: null },
        scoped: cursor.coverage.scoped
          .filter(
            (query) => search !== "pruned" || query.key !== frozen.scopedKey,
          )
          .map((query) =>
            query.key === frozen.scopedKey
              ? {
                  ...query,
                  pageToken: "intervening-partial-page",
                  emailCount: 40,
                }
              : query,
          ),
      };
      await getDb(ctx.db)
        .update(mailboxCursor)
        .set({ coverage: intervening })
        .where(eq(mailboxCursor.id, mailbox.id));
      await saveMailDiscoveryBatch(ctx.db, retry, 0, seam);
      await saveMailDiscoveryBatch(ctx.db, retry, 0, seam);
      expect(
        (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage,
      ).toEqual(intervening);
      await finishMailDiscovery(ctx.db, retry);
      const completed = await readRun(successor.runId);
      expect(completed).toMatchObject({
        status: "completed",
        progress: { pagesDone: 1 },
      });
      expect(await readRunPass(ctx.db, successor.runId)).toMatchObject({
        targetedSearchesCompleted: 1,
      });
      expect(completed.input).toEqual(frozenRun.input);
      expect(completed.progressHistory).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ phase: "page_saved" }),
        ]),
      );
      await continueMailDiscovery(ctx.db, retry);
      expect(await created()).toHaveLength(search === "pruned" ? 2 : 3);
      expect(
        (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage,
      ).toEqual(intervening);
      expect(relevance).toHaveBeenCalledOnce();
      // Each distinct targeted page checks durable child admission; page replay
      // and reused classification create no extra source or prediction.
      expect(research).toHaveBeenCalledTimes(2);
      expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(1);
      expect((await getDb(ctx.db).select().from(emailTable))[0]).toMatchObject({
        classification: "related",
        executionPolicy: "import",
      });
    },
  );
  it("retains a provider page and its funding deadline as a Pass wait", async () => {
    const state = await seed();
    const { advanceRunPass } =
      await import("~/server/workflows/runs/pass.fixtures");
    const { AiBudgetExhaustedError } = await import("~/server/ai/budget");
    const { pauseForFunding, releaseFundingPausedDiscovery } =
      await import("~/server/domains/run/repo/execution-context");
    const discovery = await import("./discovery");
    const windowEnd = new Date(Date.now() + 3_600_000).toISOString();
    const budget = new AiBudgetExhaustedError(
      {
        windowStart: new Date().toISOString(),
        windowEnd,
        credit: { spentUsd: 1 },
        openaiCredit: { spentUsd: 1 },
        plan: { limitUsd: 1, spentUsd: 1 },
        paid: { limitUsd: 1, spentUsd: 1 },
      },
      "Synthetic funding refusal",
    );
    const relevance = vi.fn<NonNullable<DiscoveryPorts["relevance"]>>(
      async () => {
        await pauseForFunding(
          ctx.db,
          runEntityId.parse(state.params.runId),
          budget,
        );
        throw budget;
      },
    );
    const seam: DiscoveryPorts = {
      ...ports(gmail()),
      triage: async () => "uncertain",
      relevance,
    };
    const real = discovery.advanceMailDiscoveryPage;
    const page = vi
      .spyOn(discovery, "advanceMailDiscoveryPage")
      .mockImplementation((db, params, cursor) =>
        real(db, params, cursor, seam),
      );
    try {
      await advanceRunPass(ctx.db);
      const frozen = await readRun(state.params.runId);
      await advanceRunPass(ctx.db);
      expect(await readRun(state.params.runId)).toMatchObject({
        status: "paused_auth",
        failureCode: "execution_limit",
        input: frozen.input,
        progress: frozen.progress,
      });
      expect(await readRunPass(ctx.db, state.params.runId)).toMatchObject({
        state: "waiting",
        waitCause: "funding",
        attempts: 0,
        availableAt: budget.until,
      });
      const calls = relevance.mock.calls.length;
      const { startPass } = await import("~/server/kernel/api");
      const { runExecutePass } =
        await import("~/server/workflows/runs/run-pass");
      await startPass(ctx.db, runExecutePass, { key: state.params.runId });
      await advanceRunPass(ctx.db);
      expect(relevance).toHaveBeenCalledTimes(calls);
      expect(await readRunPass(ctx.db, state.params.runId)).toMatchObject({
        waitCause: "funding",
        availableAt: budget.until,
        attempts: 0,
      });
      expect(
        await releaseFundingPausedDiscovery(ctx.db, new Date(Date.now() + 1)),
      ).toBe(1);
      expect(await readRunPass(ctx.db, state.params.runId)).toMatchObject({
        state: "due",
        waitCause: null,
        attempts: 0,
      });
      relevance.mockResolvedValue({ classification: "related" });
      await advanceRunPass(ctx.db);
      expect(relevance).toHaveBeenCalledTimes(calls + 1);
      expect((await readRun(state.params.runId)).status).not.toBe(
        "paused_auth",
      );
    } finally {
      page.mockRestore();
    }
  });

  it.each(["routine", "member-promoted"] as const)(
    "backs off a %s discovery checkpoint on a database connection failure",
    async (workClass) => {
      const { params } = await seed();
      const memberRequested = workClass === "member-promoted";
      if (memberRequested)
        await startRunPass(ctx.db, {
          runId: params.runId,
          purpose: "mail_discovery",
          generation: params.attempt,
          restart: false,
          memberRequested,
        });
      const { advanceRunPass } =
        await import("~/server/workflows/runs/pass.fixtures");
      const runPage = () => withExplicitDrain(() => advanceRunPass(ctx.db));
      const discovery = await import("./discovery");
      const original = discovery.advanceMailDiscoveryPage;
      const socketFailure = Object.assign(
        new Error("Synthetic database disconnect"),
        {
          code: "08006",
        },
      );
      const runDiscoveryPage = vi
        .spyOn(discovery, "advanceMailDiscoveryPage")
        .mockImplementation((db, args, cursor) => {
          if (cursor) throw socketFailure;
          return original(db, args, cursor, ports(gmail()));
        });
      const wakePass = () =>
        getDb(ctx.db)
          .update(kernelPass)
          .set({ availableAt: new Date(0) })
          .where(eq(kernelPass.key, params.runId));
      try {
        expect(await runPage()).toBe(true);
        const frozen = mailboxDiscoveryProgress.parse(
          (await readRun(params.runId)).progress,
        );
        const history = [];
        for (
          let failures = 1;
          failures <= (memberRequested ? 2 : 6);
          failures++
        ) {
          expect(await runPage()).toBe(true);
          const owner = await readRun(params.runId);
          const progress = mailboxDiscoveryProgress.parse(owner.progress);
          expect(progress.page).toEqual(frozen.page);
          expect(progress.pagesDone).toBe(frozen.pagesDone);
          const pass = await readRunPass(ctx.db, params.runId);
          const [stored] = await getDb(ctx.db)
            .select({ cursor: kernelPass.cursor })
            .from(kernelPass)
            .where(eq(kernelPass.key, params.runId));
          const retry = progress.databaseRetry;
          history.push({
            status: owner.status,
            failureCode: owner.failureCode,
            phase: progress.phase,
            passState: pass?.state,
            waitCause: pass?.waitCause,
            promoted:
              !!stored?.cursor &&
              typeof stored.cursor === "object" &&
              PASS_MEMBER_KEY in stored.cursor,
            failures: retry?.failures,
            deadlineMatches: pass?.availableAt?.toISOString() === retry?.until,
            delay: (pass?.availableAt?.getTime() ?? 0) - Date.now(),
          });
          if (retry && owner.status === "paused") {
            await wakePass();
            await runPage();
            await getDb(ctx.db)
              .update(run)
              .set({
                progress: {
                  ...progress,
                  databaseRetry: { failures, until: new Date(0).toISOString() },
                },
              })
              .where(eq(run.id, params.runId));
          }
          await wakePass();
        }
        const deadlineWait = {
          status: "paused",
          failureCode: "mail_discovery_queued",
          passState: "waiting",
          waitCause: null,
          promoted: false,
          deadlineMatches: true,
        };
        const promotedWait = {
          status: "running",
          passState: "waiting",
          waitCause: "provider_capacity",
          promoted: true,
        };
        expect(history).toMatchObject(
          memberRequested
            ? [promotedWait, promotedWait]
            : [
                ...[1, 2, 3, 4, 5].map((failures) => ({
                  ...deadlineWait,
                  failures,
                })),
                {
                  status: "failed",
                  failureCode: "mail_discovery_connection_failed",
                  phase: "failed",
                  passState: "done",
                },
              ],
        );
        const delays = history
          .filter((entry) => entry.status === "paused")
          .map((entry) => entry.delay);
        expect(delays).toEqual([...delays].sort((a, b) => a - b));
        expect(runDiscoveryPage).toHaveBeenCalledTimes(1 + history.length);
      } finally {
        runDiscoveryPage.mockRestore();
      }
    },
  );

  it("backs off a yielded routine discovery after a database lock timeout", async () => {
    const { params } = await seed();
    const { advanceRunPass } =
      await import("~/server/workflows/runs/pass.fixtures");
    const runPage = () => withExplicitDrain(() => advanceRunPass(ctx.db));
    const discovery = await import("./discovery");
    const original = discovery.advanceMailDiscoveryPage;
    const lockTimeout = Object.assign(
      new Error("Synthetic database lock timeout"),
      {
        code: "55P03",
      },
    );
    const page = vi
      .spyOn(discovery, "advanceMailDiscoveryPage")
      .mockImplementation((db, args, cursor) => {
        if (cursor) throw lockTimeout;
        return original(db, args, cursor, ports(gmail()));
      });
    try {
      expect(await runPage()).toBe(true);
      expect(await runPage()).toBe(true);
      expect(await readRun(params.runId)).toMatchObject({
        status: "paused",
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      });
      expect(await readRunPass(ctx.db, params.runId)).toMatchObject({
        state: "waiting",
        waitCause: "provider_capacity",
        attempts: 0,
      });
      // Make a 30-second previous wait due without discarding its delay.
      const due = new Date(Date.now() - 1_000);
      await getDb(ctx.db)
        .update(kernelPass)
        .set({ availableAt: due, updatedAt: new Date(due.getTime() - 30_000) })
        .where(eq(kernelPass.key, params.runId));
      const before = Date.now();
      expect(await runPage()).toBe(true);
      const wait = await readRunPass(ctx.db, params.runId);
      expect(wait?.waitCause).toBe("provider_capacity");
      expect(wait?.availableAt?.getTime()).toBeGreaterThan(before + 45_000);
    } finally {
      page.mockRestore();
    }
  });

  it.each([
    { classifier: "triage", outcome: "retry" },
    { classifier: "triage", outcome: "abandoned" },
    { classifier: "relevance", outcome: "abandoned" },
  ] as const)(
    "parks discovery until a member settles the unknown $classifier Ask with $outcome",
    async ({ classifier, outcome }) => {
      const state = await seed();
      const runId = state.params.runId;
      const { advanceRunPass } =
        await import("~/server/workflows/runs/pass.fixtures");
      const discovery = await import("./discovery");
      const produce = vi.fn(async () => ({
        output: { value: "related", model: null },
      }));
      const feature =
        classifier === "triage"
          ? MAILBOX_TRIAGE_FEATURE
          : MAILBOX_RELEVANCE_FEATURE;
      const ask = {
        ...modelAskFor(feature),
        admit: undefined,
        produce,
      };
      const input: ModelInput =
        classifier === "triage"
          ? {
              kind: "choice",
              model: MAILBOX_TRIAGE_FEATURE.model,
              subject: "Synthetic email",
              rules: "Classify the synthetic email.",
              choices: ["related"],
              allowNone: false,
            }
          : structuredModelInput(MAILBOX_RELEVANCE_FEATURE, {
              systemPrompts: [],
              messages: [],
            });
      const kernel = createKernel([
        defineModule({
          name: "synthetic.discovery-classification",
          asks: [ask],
        }),
      ]);
      const classify = vi.fn(async () => {
        const answer = await kernel.withAsk(ctx.db, ask, input, {
          runId,
          initialOutcome: "unknown",
        });
        return z.literal("related").parse(answer.value);
      });
      const real = discovery.advanceMailDiscoveryPage;
      const page = vi
        .spyOn(discovery, "advanceMailDiscoveryPage")
        .mockImplementation((db, params, cursor) =>
          real(db, params, cursor, {
            ...ports(
              gmail({
                listMessages: async () => ({
                  messages: [{ id: "source-one" }],
                }),
              }),
            ),
            triage:
              classifier === "triage" ? classify : async () => "uncertain",
            relevance:
              classifier === "relevance"
                ? async () => ({ classification: await classify() })
                : async () => ({ classification: "uncertain" }),
          }),
        );
      try {
        expect(await advanceRunPass(ctx.db)).toBe(true);
        const frozen = await readRun(runId);
        const frozenPage = mailboxDiscoveryProgress.parse(frozen.progress).page;
        const queryKey = frozenPage?.scopedKey;
        if (!queryKey)
          throw new Error("Synthetic discovery did not freeze a query");
        const queryCoverage = async () =>
          (
            await getDb(ctx.db).select().from(mailboxCursor)
          )[0]?.coverage?.scoped.find((query) => query.key === queryKey);
        const waitingRun = await ensureRun(ctx.db, ctx.actor, {
          purpose: "mail_discovery",
          trigger: "manual",
          status: "completed",
          input: mailboxDiscoveryInput.parse(frozen.input),
          progress: {
            ...mailboxDiscoveryProgress.parse(frozen.progress),
            page: undefined,
          },
          execution: false,
        });
        await getDb(ctx.db)
          .update(run)
          .set({ status: "paused" })
          .where(eq(run.id, waitingRun));
        await launchWorkflowRun(ctx.db, {
          runId: waitingRun,
          purpose: "mail_discovery",
        });
        expect(await advanceRunPass(ctx.db)).toBe(true);
        expect(await readRunPass(ctx.db, waitingRun)).toMatchObject({
          state: "waiting",
        });

        await getDb(ctx.db)
          .update(kernelPass)
          .set({ attempts: 1 })
          .where(eq(kernelPass.key, runId));
        expect(await advanceRunPass(ctx.db)).toBe(true);
        expect(await readRun(runId)).toMatchObject({
          status: "paused",
          failureCode: "ask_outcome",
          progress: frozen.progress,
        });
        expect(await readRunPass(ctx.db, runId)).toMatchObject({
          state: "waiting",
          attempts: 1,
          availableAt: null,
        });
        expect(await readRunPass(ctx.db, waitingRun)).toMatchObject({
          state: "due",
        });
        await controlWorkflowRun(
          ctx.db,
          ctx.actor,
          {
            runPublicId: (await readRun(waitingRun)).shortcode,
            action: "cancel",
          },
          "mail_discovery",
        );
        expect(await queryCoverage()).toMatchObject({ completed: false });
        // Planning checks new mail beside the parked search, never the search.
        expect(await startMailDiscovery(ctx.db)).toMatchObject({ started: 1 });
        const newMail = (await created()).find(
          (pass) => pass.runId !== runId && pass.runId !== waitingRun,
        );
        if (!newMail) throw new Error("Synthetic new-mail Run not launched");
        const newMailRun = await readRun(newMail.runId);
        expect(newMailRun.progress).toMatchObject({
          discoveryScope: { kind: "mailbox", mode: "new_mail" },
        });
        await controlWorkflowRun(
          ctx.db,
          ctx.actor,
          { runPublicId: newMailRun.shortcode, action: "cancel" },
          "mail_discovery",
        );
        expect(await created()).toHaveLength(3);

        const { startRunPass } =
          await import("~/server/workflows/runs/run-pass");
        await startRunPass(ctx.db, {
          runId,
          generation: state.params.attempt,
          purpose: "mail_discovery",
          restart: false,
        });
        expect(await advanceRunPass(ctx.db)).toBe(false);
        expect(classify).toHaveBeenCalledOnce();
        expect(produce).not.toHaveBeenCalled();

        const request = {
          principal: systemPrincipal({
            ...buildKernelContext(ctx.db, ctx.actor.userId),
            actorContext: ctx.actor,
          }),
          headers: new Headers(),
          signal: new AbortController().signal,
        };
        const record = { entity: "run", id: frozen.shortcode } as const;
        const read = await machineryHandlers.operations.read({
          data: record,
          request,
        });
        if (!read.ok) throw new Error(read.error.message);
        const unknownGaps = read.data.machinery?.gaps.items.filter(
          (item) => item.askState === "unknown",
        );
        expect(unknownGaps).toHaveLength(1);
        const gap = unknownGaps?.[0];
        expect(gap?.input).toContain(
          "the request was sent and its outcome is unknown",
        );
        expect(gap?.actions.map((action) => action.value)).toEqual([
          "abandoned",
        ]);
        const failedRunId = await ensureRun(ctx.db, ctx.actor, {
          purpose: "mail_discovery",
          trigger: "manual",
          status: "completed",
          execution: false,
          input: mailboxDiscoveryInput.parse(frozen.input),
          progress: mailboxDiscoveryProgress.parse(frozen.progress),
        });
        await getDb(ctx.db)
          .update(run)
          .set({ status: "failed", failureCode: "job_failed" })
          .where(eq(run.id, failedRunId));
        await expect(
          kernel.withAsk(ctx.db, ask, input, {
            runId: failedRunId,
          }),
        ).rejects.toMatchObject({ name: "AskUnknownError" });
        const failedRecord = {
          entity: "run",
          id: (await readRun(failedRunId)).shortcode,
        } as const;
        const failedRead = await machineryHandlers.operations.read({
          data: failedRecord,
          request,
        });
        if (!failedRead.ok) throw new Error(failedRead.error.message);
        const failedGap = failedRead.data.machinery?.gaps.items.find(
          (item) => item.askState === "unknown",
        );
        expect(failedGap?.actions).toEqual(gap?.actions);
        if (!failedGap) throw new Error("Unknown Ask gap was not found");
        const recordBasis = {
          input: failedGap.input,
          since: failedGap.since,
          actions: failedGap.actions,
        };
        const pricedOffer = async () => {
          await repositoryQueries(ctx.db).execute(sql`
            INSERT INTO "AiUsage" (feature, provider, model, operation, "standardCost", "durationMs")
            VALUES (${feature.feature}, 'fixture', 'synthetic', 'test', 1.00, 1)
          `);
          const { publishOwedAskRetries } =
            await import("~/server/kernel/ask-retry-publication");
          await publishOwedAskRetries(ctx.db, kernel.registry);
          const summary = await machineryHandlers.operations.needsYou({
            data: { summary: true },
            request,
          });
          if (!summary.ok) throw new Error(summary.error.message);
          const [group] = summary.data.paidRetryGroups ?? [];
          if (!group) throw new Error("No priced retry group was offered");
          const work = await machineryHandlers.operations.needsYou({
            data: { cluster: group.key },
            request,
          });
          if (!work.ok) throw new Error(work.error.message);
          const batch = work.data.items.find(
            (item) =>
              item.holdKind === "paid_spend" &&
              item.actions.some(
                (action) => action.label === "Retry batch (estimated $1.00)",
              ),
          );
          if (!batch)
            throw new Error("The priced discovery retry was not offered");
          return {
            target: {
              entity: "run" as const,
              id: runShortcode.parse(batch.shortcode),
            },
            basis: {
              input: batch.firstGap,
              since: batch.since,
              actions: batch.actions,
            },
          };
        };
        const { target, basis } =
          outcome === "retry"
            ? await pricedOffer()
            : { target: failedRecord, basis: recordBasis };
        const action = basis.actions.find((action) => action.value === outcome);
        if (!action) throw new Error("Unknown Ask decision was not offered");
        const { label: _label, ...decision } = action;
        expect(
          await machineryHandlers.operations.decide({
            data: {
              ...target,
              decisions: [decision],
              basis: { ...basis, input: "Changed question" },
            },
            request,
          }),
        ).toMatchObject({ ok: false });
        expect(
          await machineryHandlers.operations.decide({
            data: { ...target, decisions: [decision], basis },
            request,
          }),
        ).toMatchObject({ ok: true });
        expect(await readRunPass(ctx.db, failedRunId)).toBeNull();
        expect(await readRunPass(ctx.db, runId)).toMatchObject({
          state: "due",
        });
        expect(await advanceRunPass(ctx.db)).toBe(true);
        expect(produce).toHaveBeenCalledTimes(outcome === "retry" ? 1 : 0);
        expect(await queryCoverage()).toMatchObject({
          completed: true,
          pageToken: null,
          emailCount: 1,
        });
        const [message] = await getDb(ctx.db).select().from(emailTable);
        expect(message).toMatchObject({
          classification: outcome === "retry" ? "related" : "uncertain",
          classificationStage:
            classifier === "triage" && outcome === "abandoned"
              ? "model"
              : "decision",
          status: "pending",
          orderMailId: expect.any(String),
        });
        expect(await readRun(runId)).toMatchObject({
          status: "completed",
          progress: { pagesDone: 1 },
        });
      } finally {
        page.mockRestore();
      }
    },
  );

  it("admits a targeted query while the mailbox history cursor waits on an Ask", async () => {
    const state = await seed();
    const baseline = ports(
      gmail({
        listMessages: async () => ({ messages: [] }),
      }),
    );
    await listMailDiscovery(ctx.db, state.params, baseline);
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, baseline);
    await finishMailDiscovery(ctx.db, state.params);
    expect(await startMailDiscovery(ctx.db)).toMatchObject({ started: 1 });
    const history = (await created())[1]!;
    const provider = gmail({
      listHistory: async () => ({
        historyId: "110",
        history: [
          { id: "110", messagesAdded: [{ message: { id: "history-source" } }] },
        ],
      }),
    });
    await listMailDiscovery(ctx.db, history, ports(provider));
    expect(
      mailboxDiscoveryProgress.parse((await readRun(history.runId)).progress)
        .page,
    ).toMatchObject({ messageIds: ["history-source"] });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "paused", failureCode: "ask_outcome" })
      .where(eq(run.id, history.runId));

    expect(await startMailDiscovery(ctx.db)).toMatchObject({ started: 0 });
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Independent Vendor",
      orderEmailSenders: ["orders@independent.example.test"],
    });
    expect(await startMailDiscovery(ctx.db)).toMatchObject({ started: 1 });
    const query = (await created())[2]!;
    expect(await readRun(query.runId)).toMatchObject({
      status: "running",
      progress: { discoveryScope: { kind: "query" } },
    });
    expect(await startMailDiscovery(ctx.db)).toMatchObject({ started: 0 });
    expect(await created()).toHaveLength(3);
  });

  // A classifier's uncertainty must remain actionable after the page checkpoint;
  // otherwise an unfamiliar acquisition is lost without a Mail import owner.
  it("retains uncertain discovery mail and its attachment and admits it once across replay", async () => {
    const state = await seed();
    const provider = gmail({
      getMessage: async (id) => ({
        id,
        internalDate: "1788220800000",
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "From", value: "shared@platform.example.test" },
            { name: "Subject", value: "Synthetic unfamiliar notice" },
          ],
          body: {
            data: Buffer.from(
              "Synthetic uncertain merchant reports order SYNTHETIC-UNCERTAIN-ORDER. Itemization and purchase date are absent.",
            ).toString("base64url"),
          },
          parts: [
            {
              partId: "original",
              filename: "notice.pdf",
              mimeType: "application/pdf",
              body: { attachmentId: "synthetic-attachment", size: 3 },
            },
          ],
        },
      }),
      getAttachment: async () => ({
        data: Buffer.from("pdf").toString("base64url"),
      }),
    });
    const attachmentBytes = new Map<string, Uint8Array>();
    const seam: DiscoveryPorts = {
      ...ports(provider),
      storage: {
        put: async (key, bytes) => {
          attachmentBytes.set(key, bytes);
        },
        get: async (key) => {
          const bytes = attachmentBytes.get(key);
          if (!bytes) throw new Error("Synthetic attachment bytes missing");
          return bytes;
        },
        delete: async (key) => {
          attachmentBytes.delete(key);
        },
      },
      triage: async () => "uncertain",
      relevance: async () => ({ classification: "uncertain" }),
      research: (db, input) => startMailImport(db, input),
    };
    await listMailDiscovery(ctx.db, state.params, seam);
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
    const [original] = await readRetainedMail(ctx.db, {
      ledgerPartyIds: [state.party.id],
      mailboxId: "synthetic-google-subject",
      messageId: "source-one",
    });
    expect(original).toMatchObject({
      ledgerPartyId: state.party.id,
      mailboxId: "synthetic-google-subject",
      messageId: "source-one",
    });
    if (!original) throw new Error("Uncertain original was not retained");
    expect(await getDb(ctx.db).select().from(orderMailAttachment)).toHaveLength(
      1,
    );
    expect(attachmentBytes.size).toBe(1);
    const [message] = await getDb(ctx.db).select().from(emailTable);
    expect(message).toMatchObject({
      classification: "uncertain",
      orderMailId: original.id,
      executionPolicy: "import",
    });
    expect(message?.runId).not.toBeNull();
    expect(
      await getDb(ctx.db)
        .select()
        .from(kernelPass)
        .where(
          sql`${kernelPass.name} = ${"run.execute"} AND ${kernelPass.cursor} ? ${"coordinator"}`,
        ),
    ).toHaveLength(1);
    const search = async () =>
      (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage
        ?.scoped[0];
    // The page credits its retained Email to the search it advanced; an
    // unfinished search has no finish time yet.
    expect(await search()).toMatchObject({
      pageToken: "page-two",
      emailCount: 1,
    });
    expect(await search()).not.toHaveProperty("completedAt");
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
    expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(1);
    expect(
      await getDb(ctx.db)
        .select()
        .from(kernelPass)
        .where(
          sql`${kernelPass.name} = ${"run.execute"} AND ${kernelPass.cursor} ? ${"coordinator"}`,
        ),
    ).toHaveLength(1);
    expect((await search())?.emailCount).toBe(1);
  });

  it("does not starve a second connected mailbox belonging to the same member", async () => {
    await seed();
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: "synthetic-second-google-subject",
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-second-google-subject",
      enabled: true,
    });
    expect(await startMailDiscovery(ctx.db)).toEqual({
      started: 1,
      running: 1,
    });
    expect(await created()).toHaveLength(2);
    expect((await readRun((await created())[1]!.runId)).input).toMatchObject({
      mailboxId: "synthetic-second-google-subject",
    });
  });

  it("persists baseline before freezing one page and checkpoints after admitting retained content", async () => {
    const state = await seed();
    let listed = 0;
    const provider = gmail({
      listMessages: async () => {
        listed += 1;
        const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
        expect(cursor?.coverage?.baselineHistoryId).toBe("100");
        return { messages: [{ id: "source-one" }], nextPageToken: "page-two" };
      },
    });
    const seam = ports(provider);
    const research = vi.fn(async () => {
      const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
      expect(cursor?.coverage?.scoped[0]?.pageToken).toBeNull();
      return [];
    });
    seam.research = research;
    await listMailDiscovery(ctx.db, state.params, seam);
    expect(listed).toBe(1);
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
    expect(research).toHaveBeenCalledOnce();
    expect(
      (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage?.scoped[0]
        ?.pageToken,
    ).toBe("page-two");
    expect((await readRun(state.params.runId)).progress).not.toHaveProperty(
      "page",
    );
  });
  it("resumes a retried pass from its frozen page without listing again or duplicating original content", async () => {
    const state = await seed();
    const provider = gmail({
      getMessage: async (id) => ({
        ...(await gmail().getMessage(id)),
        payload: {
          ...(await gmail().getMessage(id)).payload,
          parts: [
            {
              partId: "pdf",
              filename: "receipt.pdf",
              mimeType: "application/pdf",
              body: { attachmentId: "pdf" },
            },
          ],
        },
      }),
      getAttachment: async () => ({ data: "cGRm" }),
    });
    let unavailable = true;
    const seam = ports(provider);
    seam.storage = {
      ...seam.storage!,
      put: async () => {
        if (unavailable)
          throw new Error("Synthetic attachment upload unavailable");
      },
    };
    const listMessages = vi.spyOn(provider, "listMessages");
    await listMailDiscovery(ctx.db, state.params, seam);
    await expect(
      saveMailDiscoveryBatch(ctx.db, state.params, 0, seam),
    ).rejects.toThrow("Synthetic attachment upload unavailable");
    expect(
      (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage?.scoped[0]
        ?.pageToken,
    ).toBeNull();
    unavailable = false;
    await listMailDiscovery(ctx.db, state.params, seam);
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
    expect(listMessages).toHaveBeenCalledTimes(1);
    expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(1);
  });
  it("dispatches expanded history records in bounded import batches and checkpoints after acquisition", async () => {
    const state = await seed({ targeted: false });
    const messages = Array.from({ length: 11 }, (_, index) => ({
      message: { id: `synthetic-history-${index}` },
    }));
    const provider = gmail({
      listMessages: async () => ({}),
      listHistory: async () => ({
        historyId: "120",
        history: [{ id: "119", messagesAdded: messages }],
      }),
    });
    const seam = ports(provider);
    const sizes: number[] = [];
    let expectedHistoryId = "100";
    seam.research = async (_db, input) => {
      sizes.push(input.messageIds.length);
      if (input.messageIds.length > 50)
        throw new Error("Synthetic source set exceeds import batch bound");
      expect(
        (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage?.history
          .historyId,
      ).toBe(expectedHistoryId);
      return [];
    };
    await listMailDiscovery(ctx.db, state.params, seam);
    expect(await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam)).toEqual(
      { kind: "more" },
    );
    expect((await readRun(state.params.runId)).progress).toMatchObject({
      pagesDone: 0,
      page: { messageOffset: 5 },
    });
    expect(
      (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage?.history
        .historyId,
    ).toBe("100");
    expect(await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam)).toEqual(
      { kind: "more" },
    );
    const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
    if (!cursor?.coverage) throw new Error("Synthetic history cursor missing");
    const advanced = {
      ...cursor.coverage,
      history: { historyId: "160", pageToken: null, targetHistoryId: null },
    };
    await getDb(ctx.db)
      .update(mailboxCursor)
      .set({ coverage: advanced })
      .where(eq(mailboxCursor.id, cursor.id));
    expectedHistoryId = "160";
    expect(await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam)).toEqual(
      { kind: "done" },
    );
    expect(sizes).toEqual([11]);
    expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(11);
    expect(
      (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage,
    ).toEqual(advanced);
    expect((await readRun(state.params.runId)).progress).toMatchObject({
      pagesDone: 1,
      saved: 11,
    });
  });
  it("pauses revoked authentication without moving the page or negatively classifying it, then reconnects", async () => {
    const state = await seed();
    const initial = await readRun(state.params.runId);
    expect(
      await listMailDiscovery(
        ctx.db,
        state.params,
        ports(
          gmail({
            getProfile: async () => {
              throw new GmailAuthorizationError(
                "Synthetic authorization expired before initialization",
              );
            },
          }),
        ),
      ),
    ).toEqual({ kind: "stopped" });
    expect(await readRun(state.params.runId)).toMatchObject({
      status: "paused_auth",
      failureCode: "gmail_reconnect_required",
      input: initial.input,
      progress: { phase: "paused", discoveryScope: { kind: "mailbox" } },
    });
    expect(
      mailboxDiscoveryProgress.parse(
        (await readRun(state.params.runId)).progress,
      ).page,
    ).toBeUndefined();
    const reconnected = await launchWorkflowRun(ctx.db, {
      runId: runEntityId.parse(state.params.runId),
      purpose: "mail_discovery",
    });
    state.params.attempt = reconnected.attempt;
    expect(
      mailboxDiscoveryProgress.parse(
        (await readRun(state.params.runId)).progress,
      ).discoveryScope,
    ).toEqual({ kind: "mailbox" });
    const provider = gmail({
      getMessage: async () => {
        throw new GmailAuthorizationError("Synthetic revoked authorization");
      },
    });
    await listMailDiscovery(ctx.db, state.params, ports(provider));
    expect(
      mailboxDiscoveryProgress.parse(
        (await readRun(state.params.runId)).progress,
      ).page?.scopedKey,
    ).toBeDefined();
    expect(
      await saveMailDiscoveryBatch(ctx.db, state.params, 0, ports(provider)),
    ).toEqual({ kind: "stopped" });
    expect((await readRun(state.params.runId)).status).toBe("paused_auth");
    expect(await getDb(ctx.db).select().from(emailTable)).toEqual([]);
    const next = await launchWorkflowRun(ctx.db, {
      runId: runEntityId.parse(state.params.runId),
      purpose: "mail_discovery",
    });
    const params = { ...state.params, attempt: next.attempt };
    await listMailDiscovery(ctx.db, params, ports(gmail()));
    await saveMailDiscoveryBatch(ctx.db, params, 0, ports(gmail()));
    expect(
      (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage?.scoped[0]
        ?.pageToken,
    ).toBe("page-two");
  });
  it.each(["terminal", "cancelled", "exhausted"] as const)(
    "resumes automatic targeted planning when the broad crawl is %s",
    async (settlement) => {
      const state = await seed();
      const seam = ports(
        gmail({
          listMessages: async () => ({
            nextPageToken: "synthetic-search-next",
          }),
        }),
      );
      await listMailDiscovery(ctx.db, state.params, seam);
      await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
      await finishMailDiscovery(ctx.db, state.params);
      const target = {
        ledgerPartyId: state.party.id,
        userId: ctx.actor.userId,
        mailboxId: "synthetic-google-subject",
      };
      await startMailDiscovery(ctx.db, {
        target,
        requestedBy: ctx.actor,
        broad: true,
      });
      const broad = (await created()).find(
        ({ runId }) => runId !== state.params.runId,
      );
      if (!broad) throw new Error("Synthetic broad Run missing");
      const original = await readRun(broad.runId);
      if (settlement === "cancelled")
        await controlWorkflowRun(
          ctx.db,
          ctx.actor,
          { runPublicId: original.shortcode, action: "cancel" },
          "mail_discovery",
        );
      else {
        await getDb(ctx.db)
          .update(run)
          .set(
            settlement === "terminal"
              ? {
                  status: "failed",
                  failureCode: "mail_discovery_connection_failed",
                }
              : {
                  status: "paused",
                  failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
                },
          )
          .where(eq(run.id, broad.runId));
        if (settlement === "exhausted")
          await getDb(ctx.db)
            .update(kernelPass)
            .set({ attempts: sql`${kernelPass.maxAttempts}` })
            .where(eq(kernelPass.key, broad.runId));
      }
      // A routine continuation has a covered new-mail checkpoint and a pending search.
      await continueMailDiscovery(ctx.db, state.params);
      const successor = (await created()).find(
        ({ runId }) => runId !== state.params.runId && runId !== broad.runId,
      );
      if (!successor) throw new Error("Synthetic search was not planned");
      expect((await readRun(successor.runId)).progress).toMatchObject({
        discoveryScope: { kind: "query" },
      });
    },
  );

  it("schedules broad connection retries and lets member cancellation win at the limit", async () => {
    const state = await seed({ targeted: false });
    await controlWorkflowRun(
      ctx.db,
      ctx.actor,
      {
        runPublicId: (await readRun(state.params.runId)).shortcode,
        action: "cancel",
      },
      "mail_discovery",
    );
    const target = {
      ledgerPartyId: state.party.id,
      userId: ctx.actor.userId,
      mailboxId: "synthetic-google-subject",
    };
    const discovery = await import("./discovery");
    const connectionLost = new MailDiscoveryBackpressureError(
      true,
      new Error("Synthetic database connection lost"),
    );
    const page = vi.spyOn(discovery, "advanceMailDiscoveryPage");
    try {
      for (const cancel of [false, true]) {
        const knownRuns = new Set((await created()).map(({ runId }) => runId));
        await startMailDiscovery(ctx.db, {
          target,
          requestedBy: ctx.actor,
          broad: true,
        });
        const broad = (await created()).find(
          ({ runId }) => !knownRuns.has(runId),
        );
        if (!broad) throw new Error("Synthetic broad Run missing");
        const shortCode = (await readRun(broad.runId)).shortcode;
        page.mockRejectedValueOnce(connectionLost);
        await advanceRunPass(ctx.db);
        const pass = await readRunPass(ctx.db, broad.runId);
        expect(pass).toMatchObject({
          state: "waiting",
          waitCause: null,
          attempts: 0,
        });
        const waiting = await readRun(broad.runId);
        expect(waiting).toMatchObject({
          status: "paused",
          failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
          dispatchError: expect.stringContaining("retry a database connection"),
          progress: {
            databaseRetry: {
              failures: 1,
              until: pass?.availableAt?.toISOString(),
            },
          },
        });
        const work = await readBackgroundWork(ctx.db, ctx.actor, {});
        expect(work.groups).toContainEqual(
          expect.objectContaining({
            kind: "pass",
            samples: expect.arrayContaining([
              expect.objectContaining({
                run: { entity: "run", id: shortCode },
              }),
            ]),
            reason: "Waiting to retry a database connection",
            nextEligibleAt: pass?.availableAt?.toISOString(),
          }),
        );
        await expect(
          promoteMailDiscovery(ctx.db, ctx.actor, {
            runPublicId: shortCode,
            ledgerPartyId: target.ledgerPartyId,
          }),
        ).resolves.toMatchObject({ status: "running", failureCode: null });
        expect((await readRunPass(ctx.db, broad.runId))?.state).toBe("due");
        const progress = mailboxDiscoveryProgress.parse(waiting.progress);
        await getDb(ctx.db)
          .update(run)
          .set({
            progress: {
              ...progress,
              databaseRetry: { failures: 5, until: new Date(0).toISOString() },
            },
          })
          .where(eq(run.id, broad.runId));
        await getDb(ctx.db)
          .update(kernelPass)
          .set({ availableAt: new Date(0) })
          .where(eq(kernelPass.key, broad.runId));
        page.mockImplementationOnce(async () => {
          if (cancel)
            await controlWorkflowRun(
              ctx.db,
              ctx.actor,
              { runPublicId: shortCode, action: "cancel" },
              "mail_discovery",
            );
          throw connectionLost;
        });
        await advanceRunPass(ctx.db);
        expect(await readRun(broad.runId)).toMatchObject({
          status: "failed",
          failureCode: cancel
            ? "user_cancelled"
            : "mail_discovery_connection_failed",
          progress: { pagesDone: 0, phase: "failed" },
        });
      }
    } finally {
      page.mockRestore();
    }
  });

  it("answers a retained original while its discovery waits for the broad slot", async () => {
    const state = await seed();
    const seam = {
      ...ports(gmail()),
      triage: async () => "uncertain" as const,
      relevance: async () => ({ classification: "uncertain" as const }),
    };
    await listMailDiscovery(ctx.db, state.params, seam);
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
    const [source] = await getDb(ctx.db).select().from(emailTable);
    if (!source?.checksum || !source.orderMailId)
      throw new Error("Synthetic retained original missing");
    const { readEmailOriginalTransient } =
      await import("../../repo/gmail/real-time");
    const gmailClient = vi
      .spyOn(await import("../../repo/gmail/provider"), "gmailProviderForUser")
      .mockResolvedValue(gmail());
    const original = await readEmailOriginalTransient(
      ctx.db,
      source,
      ctx.actor,
    );
    gmailClient.mockClear();
    const [retained] = await readRetainedMail(ctx.db, {
      ledgerPartyIds: [source.ledgerPartyId],
      orderMailIds: [source.orderMailId],
    });
    expect(retained?.rawChecksum).toBe(original.checksum);
    const { uncertainMailAsk } =
      await import("../../service/gmail/uncertain-mail");
    const question = await queueAsk(
      ctx.db,
      uncertainMailAsk,
      {
        owner: {
          ledgerPartyId: source.ledgerPartyId,
          mailboxId: source.mailboxId,
        },
        message: { messageId: source.messageId, checksum: original.checksum },
      },
      { runId: state.params.runId },
    );
    await getDb(ctx.db)
      .update(run)
      .set({ status: "paused", failureCode: MAIL_DISCOVERY_ADMISSION_WAIT })
      .where(eq(run.id, state.params.runId));
    const targeted = await readRun(state.params.runId);
    await getDb(ctx.db)
      .update(run)
      .set({
        progress: {
          ...mailboxDiscoveryProgress.parse(targeted.progress),
          discoveryScope: { kind: "query", key: "synthetic-retained-search" },
        },
      })
      .where(eq(run.id, state.params.runId));
    await startMailDiscovery(ctx.db, {
      target: {
        ledgerPartyId: state.party.id,
        userId: ctx.actor.userId,
        mailboxId: source.mailboxId,
      },
      requestedBy: ctx.actor,
      broad: true,
    });
    const broad = (await created()).find(
      ({ runId }) => runId !== state.params.runId,
    );
    if (!broad) throw new Error("Synthetic broad Run missing");
    expect((await readRun(broad.runId)).status).toBe("running");
    await getDb(ctx.db)
      .update(kernelPass)
      .set({ availableAt: new Date(0), admittedAt: new Date(0) })
      .where(eq(kernelPass.key, state.params.runId));
    await getDb(ctx.db)
      .update(kernelPass)
      .set({ availableAt: sql`now() + interval '1 hour'` })
      .where(eq(kernelPass.key, broad.runId));
    expect(await withExplicitDrain(() => advanceRunPass(ctx.db))).toBe(true);
    expect(
      (await readRunPass(ctx.db, state.params.runId))?.availableAt,
    ).toBeNull();
    expect((await readRun(state.params.runId)).progress).toMatchObject({
      admissionRecovery: { reason: "broad_busy" },
    });
    const worker = createKernel([
      defineModule({
        name: "synthetic.retained-mail",
        asks: [uncertainMailAsk],
      }),
    ]);
    const model = vi
      .spyOn(await import("~/server/ai/run-feature"), "runStructuredFeature")
      .mockResolvedValue({
        relevance: "uncertain",
        kind: "other",
        evidence: [],
      });
    const credit = vi
      .spyOn(await import("~/server/ai/funding"), "readOpenAiCreditRefusal")
      .mockResolvedValue(null);
    try {
      // A member pause has no admission reason. Even a due Ask cannot take a
      // classification claim or inspect funding while this is its only owner.
      await getDb(ctx.db)
        .update(run)
        .set({ failureCode: null })
        .where(eq(run.id, state.params.runId));
      await expect(
        withExplicitDrain(() => runQueuedAsks(ctx.db, worker.registry, 1)),
      ).resolves.toBe(0);
      expect(credit).not.toHaveBeenCalled();
      expect(model).not.toHaveBeenCalled();
      await getDb(ctx.db)
        .update(run)
        .set({ failureCode: MAIL_DISCOVERY_ADMISSION_WAIT })
        .where(eq(run.id, state.params.runId));

      await expect(
        authorizeMailClassificationBatch(
          ctx.db,
          state.params.runId,
          ["synthetic-expensive-batch"],
          { model: "synthetic-model", maxCostUsd: 1.01 },
          {
            automaticLimitCents: 100,
            window: () => new Date(0).toISOString(),
            fence: async () => undefined,
            hasFunding: async () => true,
          },
        ),
      ).resolves.toContain("automatic mail classification funding window");
      expect(await readRun(state.params.runId)).toMatchObject({
        status: "paused",
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      });
      expect(
        await getDb(ctx.db)
          .select()
          .from(runOperation)
          .where(eq(runOperation.runId, state.params.runId))
          .then((rows) => rows.some((row) => row.kind === "paid_send_offer")),
      ).toBe(false);

      // A known identity can precede publication of its original. Only the
      // retention writer releases that wait.
      await getDb(ctx.db)
        .update(emailTable)
        .set({ orderMailId: null })
        .where(eq(emailTable.id, source.id));
      const runAsk = () =>
        withExplicitDrain(() => runQueuedAsks(ctx.db, worker.registry, 1));
      expect(await runAsk()).toBe(1);
      expect(await runAsk()).toBe(0);
      expect(model).not.toHaveBeenCalled();
      const { normalizeMessage } = await import("../../repo/gmail/normalize");
      const { upsertOrderMail } = await import("../../repo/gmail/persistence");
      const normalized = normalizeMessage(
        source.mailboxId,
        await gmail().getMessage(source.messageId),
      );
      await upsertOrderMail(
        ctx.db,
        source.ledgerPartyId,
        normalized.mail,
        original.checksum,
      );
      expect(await runAsk()).toBe(1);
      expect(model).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ funding: "openai_credit" }),
      );
      expect(gmailClient).not.toHaveBeenCalled();
      expect(
        (
          await getDb(ctx.db)
            .select()
            .from(askTable)
            .where(eq(askTable.id, question))
        )[0]?.state,
      ).toBe("answered");
      expect((await readRun(state.params.runId)).status).toBe("paused");
      model.mockClear();
      const { originalChecksum } = await import("../../repo/gmail/checksum");
      const refreshed = {
        ...normalized,
        mail: { ...normalized.mail, bodyText: "Synthetic refreshed original" },
      };
      const changed = await originalChecksum(refreshed);
      const changedQuestion = {
        owner: {
          ledgerPartyId: source.ledgerPartyId,
          mailboxId: source.mailboxId,
        },
        message: { messageId: source.messageId, checksum: changed },
      };
      await queueAsk(ctx.db, uncertainMailAsk, changedQuestion, {
        runId: state.params.runId,
      });
      expect(await runAsk()).toBe(1);
      expect(await runAsk()).toBe(0);
      expect(
        await readAskAnswer(ctx.db, uncertainMailAsk, changedQuestion),
      ).toBeUndefined();
      expect(model).not.toHaveBeenCalled();
      const superseded = {
        ...changedQuestion,
        message: { ...changedQuestion.message, checksum: "a".repeat(64) },
      };
      const supersededId = await queueAsk(
        ctx.db,
        uncertainMailAsk,
        superseded,
        {
          runId: state.params.runId,
        },
      );
      await getDb(ctx.db)
        .update(askTable)
        .set({ createdAt: new Date(0) })
        .where(eq(askTable.id, supersededId));
      await upsertOrderMail(
        ctx.db,
        source.ledgerPartyId,
        refreshed.mail,
        changed,
      );
      expect(
        await withExplicitDrain(() =>
          runQueuedAsks(ctx.db, worker.registry, 2),
        ),
      ).toBe(2);
      expect(
        await readAskAnswer(ctx.db, uncertainMailAsk, changedQuestion),
      ).toEqual({ disposition: "exception", reason: "ambiguous" });
      expect(await readAskAnswer(ctx.db, uncertainMailAsk, superseded)).toEqual(
        { disposition: "exception", reason: "original_changed" },
      );
      expect(model).toHaveBeenCalledTimes(1);
      // An overnight drain can park a first start without promoting it.
      await getDb(ctx.db)
        .update(kernelPass)
        .set({ admittedAt: null })
        .where(eq(kernelPass.key, state.params.runId));
      vi.stubGlobal(
        Symbol.for("cubby.test.admission-clock-offset"),
        Date.parse("2026-01-15T09:00:00Z") - Date.now(),
      );
      try {
        await controlWorkflowRun(
          ctx.db,
          ctx.actor,
          {
            action: "cancel",
            runPublicId: runShortcode.parse(
              (await readRun(broad.runId)).shortcode,
            ),
          },
          "mail_discovery",
        );
        expect(await readRunPass(ctx.db, state.params.runId)).toMatchObject({
          availableAt: expect.any(Date),
          waitCause: "quiet_hours",
        });
      } finally {
        vi.unstubAllGlobals();
      }
      await queueAsk(
        ctx.db,
        uncertainMailAsk,
        {
          ...changedQuestion,
          message: { ...changedQuestion.message, checksum: "b".repeat(64) },
        },
        { runId: state.params.runId },
      );
      credit.mockClear();
      await controlWorkflowRun(
        ctx.db,
        ctx.actor,
        {
          action: "cancel",
          runPublicId: runShortcode.parse(targeted.shortcode),
        },
        "mail_discovery",
      );
      expect(await runAsk()).toBe(0);
      expect(credit).not.toHaveBeenCalled();
    } finally {
      gmailClient.mockRestore();
      model.mockRestore();
      credit.mockRestore();
    }
  });

  it("uses the refetched Reclassify evidence while the older original is retained", async () => {
    const { params, party } = await seed();
    const seam = {
      ...ports(gmail()),
      triage: async () => "uncertain" as const,
      relevance: async () => ({ classification: "uncertain" as const }),
    };
    await listMailDiscovery(ctx.db, params, seam);
    await saveMailDiscoveryBatch(ctx.db, params, 0, seam);
    const [source] = await getDb(ctx.db).select().from(emailTable);
    if (!source?.orderMailId)
      throw new Error("Synthetic retained original missing");
    const { normalizeMessage } = await import("../../repo/gmail/normalize");
    const { originalChecksum } = await import("../../repo/gmail/checksum");
    const { classifyUncertainMailFor, uncertainMailEvidence } =
      await import("../../service/gmail/uncertain-mail");
    const raw = await gmail().getMessage(source.messageId);
    if (!raw.payload) throw new Error("Synthetic Gmail payload missing");
    raw.payload.body = {
      data: Buffer.from("Synthetic refetched evidence").toString("base64url"),
    };
    const normalized = normalizeMessage(source.mailboxId, raw);
    const checksum = await originalChecksum(normalized);
    const evidence = uncertainMailEvidence(raw, normalized);
    expect(checksum).not.toBe(source.checksum);
    if (!evidence) throw new Error("Synthetic refetched original missing");
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_reclassify",
      status: "running",
      trigger: "manual",
      execution: false,
      input: {
        kind: "mail_reclassify",
        mode: "relevance",
        mailboxId: source.mailboxId,
        emails: [{ emailId: source.id, checksum }],
      },
    });
    const credit = vi
      .spyOn(await import("~/server/ai/funding"), "readOpenAiCreditRefusal")
      .mockResolvedValue(null);
    const model = vi
      .spyOn(await import("~/server/ai/run-feature"), "runStructuredFeature")
      .mockResolvedValue({
        relevance: "uncertain",
        kind: "other",
        evidence: [],
      });
    try {
      const classify = classifyUncertainMailFor(ctx.db, { runId });
      const [answer] = await classify(
        { ledgerPartyId: party.id, mailboxId: source.mailboxId },
        [{ messageId: source.messageId, checksum, evidence }],
      );
      expect(answer?.decision).toEqual({
        disposition: "exception",
        reason: "ambiguous",
      });
      expect(model).toHaveBeenCalledOnce();
    } finally {
      credit.mockRestore();
      model.mockRestore();
    }
  });

  it.each(["quiet hours", "classification Ask"] as const)(
    "gives the broad crawl a slot held during %s and resumes the frozen search",
    async (wait) => {
      const state = await seed();
      const list = vi.fn(gmail().listMessages);
      const seam = ports(gmail({ listMessages: list }));
      await listMailDiscovery(ctx.db, state.params, seam);
      const frozen = mailboxDiscoveryProgress.parse(
        (await readRun(state.params.runId)).progress,
      );
      if (!frozen.page?.scopedKey)
        throw new Error("Synthetic targeted page missing");
      await getDb(ctx.db)
        .update(run)
        .set({
          progress: {
            ...frozen,
            discoveryScope: { kind: "query", key: frozen.page.scopedKey },
          },
        })
        .where(eq(run.id, state.params.runId));
      const clock = Symbol.for("cubby.test.admission-clock-offset");
      const setHour = (hour: string) =>
        vi.stubGlobal(
          clock,
          Date.parse(`2026-01-15T${hour}:00:00Z`) - Date.now(),
        );
      try {
        setHour(wait === "quiet hours" ? "09" : "20");
        if (wait === "classification Ask") {
          const [question] = await getDb(ctx.db)
            .insert(askTable)
            .values({
              feature: MAILBOX_RELEVANCE_FEATURE.feature,
              promptVersion: MAILBOX_RELEVANCE_FEATURE.promptVersion,
              producer: "model",
              state: "queued",
              inputHash: "synthetic-mail-admission-deferred-ask",
              input: {},
              availableAt: new Date(Date.now() + 20 * 60_000),
            })
            .returning({ id: askTable.id });
          if (!question)
            throw new Error("Synthetic classification Ask missing");
          await getDb(ctx.db).insert(askScope).values({
            askId: question.id,
            runId: state.params.runId,
            scopeKind: "run",
            scopeKey: state.params.runId,
          });
          await getDb(ctx.db)
            .update(kernelPass)
            .set({
              waitCause: "provider_capacity",
              availableAt: new Date(Date.now() + 15_000),
            })
            .where(eq(kernelPass.key, state.params.runId));
        }
        const mailbox = {
          ledgerPartyId: state.party.id,
          mailboxId: "synthetic-google-subject",
        };
        await withTransactionDatabase(ctx.db, async (tx) => {
          await lockMailDiscoveryAdmission(tx, mailbox);
          await releaseMailDiscoveryAdmission(tx, mailbox);
        });
        expect((await readRun(state.params.runId)).status).toBe("running");
        const claim = await runPassFixture(ctx.db, state.params.runId);
        try {
          await startMailDiscovery(ctx.db, {
            target: { ...mailbox, userId: ctx.actor.userId },
            requestedBy: ctx.actor,
            broad: true,
          });
        } finally {
          await claim.release();
        }
        const broad = (await created()).find(
          ({ runId }) => runId !== state.params.runId,
        );
        if (!broad) throw new Error("Synthetic broad Run missing");
        const waitingBroad = await readRun(broad.runId);
        expect(waitingBroad.status).toBe("paused");
        const tryBroad = () =>
          withRunPassFixture(ctx.db, broad.runId, () =>
            resumeClaimedWorkflowRun(
              ctx.db,
              { ...broad, purpose: "mail_discovery" },
              "mail_admission",
            ),
          );
        await getDb(ctx.db)
          .update(run)
          .set({ trigger: "manual" })
          .where(eq(run.id, state.params.runId));
        await tryBroad();
        expect((await readRun(state.params.runId)).status).toBe("running");
        await getDb(ctx.db)
          .update(run)
          .set({ trigger: "scheduled" })
          .where(eq(run.id, state.params.runId));
        const first = await ensureRun(ctx.db, ctx.actor, {
          purpose: "mail_discovery",
          trigger: "manual",
          status: "completed",
          execution: false,
          input: mailboxDiscoveryInput.parse({
            mailboxId: mailbox.mailboxId,
            scopedQueries: [],
          }),
        });
        await getDb(ctx.db)
          .update(run)
          .set({
            status: "paused",
            failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
            progress: mailboxDiscoveryProgress.parse({
              attempt: 1,
              phase: "paused",
              admissionClass: "automatic",
              discoveryScope: { kind: "mailbox", mode: "new_mail" },
            }),
          })
          .where(eq(run.id, first));
        await startRunPass(ctx.db, {
          runId: first,
          purpose: "mail_discovery",
          generation: 1,
          restart: false,
        });
        await tryBroad();
        expect((await readRun(state.params.runId)).status).toBe("running");
        expect((await readRun(broad.runId)).status).toBe("paused");
        await controlWorkflowRun(
          ctx.db,
          ctx.actor,
          {
            runPublicId: (await readRun(first)).shortcode,
            action: "cancel",
          },
          "mail_discovery",
        );
        await withTransactionDatabase(ctx.db, async (tx) => {
          await lockMailDiscoveryAdmission(tx, mailbox);
          await releaseMailDiscoveryAdmission(tx, mailbox);
        });
        await tryBroad();
        expect(await readRun(broad.runId)).toMatchObject({ status: "running" });
        expect(await readRun(state.params.runId)).toMatchObject({
          status: "paused",
          failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
          progress: {
            page: frozen.page,
            attempt: state.params.attempt,
            slotYield:
              wait === "quiet hours" ? "quiet_hours" : "classification",
          },
          dispatchError: expect.stringContaining(
            wait === "quiet hours"
              ? "Waiting for quiet hours to end (next eligible"
              : "Waiting for mail classification answers (next eligible",
          ),
        });
        expect(await readRunPass(ctx.db, state.params.runId)).toMatchObject({
          attempts: 0,
          state: "waiting",
        });
        await controlWorkflowRun(
          ctx.db,
          ctx.actor,
          {
            runPublicId: (await readRun(broad.runId)).shortcode,
            action: "cancel",
          },
          "mail_discovery",
        );
        expect(await readRunPass(ctx.db, state.params.runId)).toMatchObject({
          attempts: 0,
          state: "waiting",
        });
        setHour("20");
        await getDb(ctx.db)
          .update(kernelPass)
          .set({
            availableAt: new Date(0),
            waitCause: null,
          })
          .where(eq(kernelPass.key, state.params.runId));
        await withRunPassFixture(ctx.db, state.params.runId, () =>
          resumeClaimedWorkflowRun(
            ctx.db,
            { ...state.params, purpose: "mail_discovery" },
            "mail_admission",
          ),
        );
        await listMailDiscovery(ctx.db, state.params, seam);
        await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
        expect(list).toHaveBeenCalledOnce();
        expect(
          await getDb(ctx.db).select({ id: emailTable.id }).from(emailTable),
        ).toHaveLength(1);
        expect((await readRun(state.params.runId)).progress).toMatchObject({
          pagesDone: 1,
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("leaves a stopped Run alone and relists a stale broad crawl page", async () => {
    const state = await seed();
    await listMailDiscovery(ctx.db, state.params, ports(gmail()));
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", failureCode: "run_cancelled" })
      .where(eq(run.id, runEntityId.parse(state.params.runId)));
    expect(
      await saveMailDiscoveryBatch(ctx.db, state.params, 0, ports(gmail())),
    ).toEqual({ kind: "stopped" });
    expect(
      (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage?.broad
        .pageToken,
    ).toBeNull();
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);
    const target = {
      ledgerPartyId: state.party.id,
      userId: ctx.actor.userId,
      mailboxId: "synthetic-google-subject",
    };
    await expect(
      startMailDiscovery(ctx.db, {
        target,
        requestedBy: ctx.actor,
        broad: true,
      }),
    ).resolves.toMatchObject({ started: 1 });
    const firstBroad = (await created()).find(
      ({ runId }) => runId !== state.params.runId,
    );
    if (!firstBroad) throw new Error("Synthetic broad Run missing");
    await controlWorkflowRun(
      ctx.db,
      ctx.actor,
      {
        runPublicId: (await readRun(firstBroad.runId)).shortcode,
        action: "cancel",
      },
      "mail_discovery",
    );
    await expect(
      startMailDiscovery(ctx.db, {
        target,
        broad: true,
        requestedBy: { ...ctx.actor, agentId: "pi:synthetic" },
      }),
    ).rejects.toThrow("The member stopped this mailbox crawl");
    await expect(
      startMailDiscovery(ctx.db, {
        target,
        broad: true,
        requestedBy: ctx.actor,
      }),
    ).resolves.toMatchObject({ started: 1 });
    const broad = (await created()).find(
      ({ runId }) => ![state.params.runId, firstBroad.runId].includes(runId),
    );
    if (!broad) throw new Error("Synthetic broad Run missing");
    expect(
      (
        await getDb(ctx.db)
          .select({ cursor: kernelPass.cursor })
          .from(kernelPass)
          .where(eq(kernelPass.key, broad.runId))
      )[0]?.cursor,
    ).toMatchObject({ broadMail: true });
    await cancelRunPass(ctx.db, state.params.runId);
    const claimed = await withExplicitDrain(() =>
      claimPass(ctx.db, [runExecutePass]),
    );
    expect(claimed?.key).toBe(broad.runId);
    await releaseClaim(
      repositoryQueries(ctx.db),
      { table: "Pass", name: runExecutePass.name, key: broad.runId },
      claimed!.token,
    );
    const search = vi.fn(async () => ({
      messages: [{ id: "source-one" }],
      resultSizeEstimate: 100,
    }));
    const seam = {
      ...ports(gmail({ listMessages: search })),
      triage: undefined,
      relevance: undefined,
    };
    await listMailDiscovery(ctx.db, broad, seam);
    const { reconcileHistoricalMailDiscovery } = await import("./discovery");
    const frozen = mailboxDiscoveryProgress.parse(
      (await readRun(broad.runId)).progress,
    ).page;
    const inFlight = await runPassFixture(ctx.db, broad.runId);
    try {
      await setHistoricalMailImport(ctx.db, false);
      await reconcileHistoricalMailDiscovery(ctx.db, (work) => work(ctx.db));
      expect((await readRun(broad.runId)).status).toBe("running");
    } finally {
      await inFlight.release();
    }
    expect(await withExplicitDrain(() => advanceRunPass(ctx.db))).toBe(true);
    expect(
      await getDb(ctx.db)
        .select({ name: kernelPass.name })
        .from(kernelPass)
        .where(eq(kernelPass.name, "purchase.mailbox-discovery")),
    ).toEqual([{ name: "purchase.mailbox-discovery" }]);
    expect(await readRun(broad.runId)).toMatchObject({
      status: "paused",
      failureCode: "historical_mail_import_off",
      progress: { page: frozen },
    });
    const { runNeedsAttentionSql, runStalledSql } =
      await import("~/server/domains/run/repo/run-rollup");
    const [parkedIndicators] = await getDb(ctx.db)
      .select({
        attention: runNeedsAttentionSql(),
        stalled: runStalledSql(),
        shortcode: run.shortcode,
      })
      .from(run)
      .where(eq(run.id, broad.runId));
    expect(parkedIndicators).toMatchObject({
      attention: false,
      stalled: false,
    });
    const { readWorkQueueFixture } =
      await import("~/server/testing/work-queue.fixtures");
    const [backlog, workQueue] = await Promise.all([
      readBackgroundWork(ctx.db, ctx.actor, { limit: 100 }),
      readWorkQueueFixture(ctx.db, {
        input: { entity: "run" },
        memberPartyId: state.party.id,
        memberOnly: false,
      }),
    ]);
    expect(
      backlog.items.some(
        (item) => item.run?.id === parkedIndicators?.shortcode,
      ),
    ).toBe(false);
    expect(
      workQueue.items.some((item) => item.id === parkedIndicators?.shortcode),
    ).toBe(false);
    await expect(
      startMailDiscovery(ctx.db, { target, broad: true }),
    ).rejects.toThrow("Historical mailbox import is off");
    await setHistoricalMailImport(ctx.db, true);
    await reconcileHistoricalMailDiscovery(ctx.db, (work) => work(ctx.db));
    const resumed = await readRun(broad.runId);
    expect(resumed).toMatchObject({
      status: "running",
      progress: { page: frozen },
    });
    const existingRuns = (await created()).map(({ runId }) => runId).sort();
    const fundingReason = "Synthetic history funding pause";
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused_auth",
        failureCode: "execution_limit",
        dispatchError: fundingReason,
      })
      .where(eq(run.id, broad.runId));
    await setHistoricalMailImport(ctx.db, false);
    await reconcileHistoricalMailDiscovery(ctx.db, (work) => work(ctx.db));
    expect(await readRun(broad.runId)).toMatchObject({
      status: "paused",
      failureCode: "historical_mail_import_off",
      progress: { page: frozen },
    });
    await setHistoricalMailImport(ctx.db, true);
    await reconcileHistoricalMailDiscovery(ctx.db, (work) => work(ctx.db));
    const fundingPaused = await readRun(broad.runId);
    expect(fundingPaused).toMatchObject({
      status: "paused_auth",
      failureCode: "execution_limit",
      dispatchError: fundingReason,
      progress: { page: frozen },
    });
    expect((await created()).map(({ runId }) => runId).sort()).toEqual(
      existingRuns,
    );
    broad.attempt = mailboxDiscoveryProgress.parse(
      fundingPaused.progress,
    ).attempt;
    const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
    if (!cursor?.coverage) throw new Error("Synthetic mailbox cursor missing");
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused",
        failureCode: "mail_discovery_queued",
      })
      .where(eq(run.id, broad.runId));
    await getDb(ctx.db)
      .update(mailboxCursor)
      .set({
        coverage: {
          ...cursor.coverage,
          broad: { pageToken: "advanced-page", completed: false },
        },
      })
      .where(eq(mailboxCursor.id, cursor.id));
    const { resumeClaimedWorkflowRun } =
      await import("~/server/workflows/runs/lifecycle");
    await withRunPassFixture(ctx.db, broad.runId, () =>
      resumeClaimedWorkflowRun(
        ctx.db,
        { ...broad, purpose: "mail_discovery" },
        "mail_admission",
      ),
    );
    expect(await saveMailDiscoveryBatch(ctx.db, broad, 0, seam)).toEqual({
      kind: "relist",
    });
    const beforeCheck = new Set((await created()).map(({ runId }) => runId));
    await expect(startMailDiscovery(ctx.db)).resolves.toMatchObject({
      started: 1,
    });
    const newMail = (await created()).find(
      ({ runId }) => !beforeCheck.has(runId),
    );
    if (!newMail) throw new Error("Synthetic new-mail check missing");
    const { mailDiscoveryShouldYield } =
      await import("../../repo/gmail/discovery-admission");
    await expect(
      mailDiscoveryShouldYield(ctx.db, {
        ...target,
        runId: broad.runId,
        controlled: false,
        progress: mailboxDiscoveryProgress.parse(
          (await readRun(broad.runId)).progress,
        ),
      }),
    ).resolves.toBe(true);
    await controlWorkflowRun(
      ctx.db,
      ctx.actor,
      {
        runPublicId: (await readRun(newMail.runId)).shortcode,
        action: "cancel",
      },
      "mail_discovery",
    );
    expect(await listMailDiscovery(ctx.db, broad, seam)).toMatchObject({
      more: false,
    });
    expect(search).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pageToken: "advanced-page",
        query: "-in:spam -in:trash",
      }),
    );
    expect(await saveMailDiscoveryBatch(ctx.db, broad, 0, seam)).toEqual({
      kind: "done",
    });
    expect(
      (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage?.broad,
    ).toEqual({ pageToken: null, completed: true });
    expect((await readRun(broad.runId)).progressHistory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: "page_saved",
          detail: expect.stringContaining(
            "1 already known, 0 selected for fetch; Gmail estimated results: 100",
          ),
        }),
      ]),
    );
    expect(await getDb(ctx.db).select().from(emailTable)).toMatchObject([
      { classification: "uncertain", orderMailId: null },
    ]);
    expect(
      await getDb(ctx.db).select({ id: askTable.id }).from(askTable),
    ).toEqual([]);
    expect(
      await getDb(ctx.db).select({ id: aiUsage.id }).from(aiUsage),
    ).toEqual([]);
    expect((await readRun(state.params.runId)).failureCode).toBe(
      "run_cancelled",
    );
    const { classifySessionMail } = await import("./session-classification");
    const { mailClassificationQueue, hasMailClassificationWork } =
      await import("~/server/domains/purchase-import/repo/gmail/session-classification-read");
    const [protectedEmail] = await getDb(ctx.db).select().from(emailTable);
    const { entityListHandlers } =
      await import("~/server/operation-runtime/entity-list-runtime.server");
    const listInput = {
      entity: "email" as const,
      filters: { pendingRelevance: true },
      sort: [{ orderBy: "shortcode", direction: "asc" as const }],
      pagination: { pageIndex: 0, pageSize: 1 },
      includeCount: false,
    };
    const listRequest = {
      headers: new Headers(),
      signal: new AbortController().signal,
      principal: systemPrincipal(buildKernelContext(ctx.db, ctx.actor.userId), {
        channel: "mcp",
      }),
    };
    expect(
      await entityListHandlers.operations.list({
        request: listRequest,
        data: listInput,
      }),
    ).toMatchObject({
      ok: true,
      data: { items: [{ id: protectedEmail!.shortcode }] },
    });
    expect(
      await entityListHandlers.operations.list({
        request: listRequest,
        data: {
          ...listInput,
          filters: {
            ...listInput.filters,
            relevanceAfter: protectedEmail!.shortcode,
          },
        },
      }),
    ).toMatchObject({ ok: true, data: { items: [] } });
    for (const changes of [
      { filters: { classification: ["unclassified"] } },
      { sort: [{ orderBy: "shortcode", direction: "desc" }] },
      { includeCount: true },
      { filters: { relevanceAfter: protectedEmail!.shortcode } },
    ]) {
      expect(
        await entityListHandlers.operations.list({
          request: listRequest,
          data: { ...listInput, ...changes },
        }),
      ).toMatchObject({
        ok: false,
        error: { code: "BAD_REQUEST", reason: "INVALID_LIST_INPUT" },
      });
    }
    const {
      loadPublishedQuality,
      prepareQualityPublications,
      publishQualitySnapshots,
    } = await import("~/server/generic/data-quality/repo/stored");
    const ids = [protectedEmail!.id];
    const beforeOff = await prepareQualityPublications(ctx.db, "email", ids);
    expect(beforeOff).toMatchObject([
      { checks: { email_relevance_undecided: "gap" } },
    ]);
    await publishQualitySnapshots(ctx.db, {
      kind: "email",
      ids,
      rows: beforeOff,
    });
    await setHistoricalMailImport(ctx.db, false);
    expect(
      (await mailClassificationQueue(ctx.db, ctx.actor, { pageSize: 10 }))
        .items,
    ).toEqual([]);
    expect(
      await hasMailClassificationWork(
        ctx.db,
        ctx.actor,
        protectedEmail!.shortcode,
        state.party.id,
      ),
    ).toBe(false);
    expect(
      await entityListHandlers.operations.list({
        request: listRequest,
        data: listInput,
      }),
    ).toMatchObject({ ok: true, data: { items: [] } });
    expect(
      await prepareQualityPublications(ctx.db, "email", [protectedEmail!.id]),
    ).toMatchObject([
      { checks: { email_relevance_undecided: "not_applicable" } },
    ]);
    const [heldQuality] = await loadPublishedQuality(ctx.db, "email", ids);
    expect(heldQuality?.checks.email_relevance_undecided).toBe(
      "not_applicable",
    );
    await setHistoricalMailImport(ctx.db, true);
    const [sourceCapture] = await getDb(ctx.db)
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: "synthetic-classification-protected-original",
        checksum: "synthetic-capture-checksum",
        actorUserId: ctx.actor.userId,
        emailId: protectedEmail!.id,
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/original",
          externalKey: "synthetic-original",
          capturedAt: new Date().toISOString(),
          content: "Synthetic shipment evidence",
        },
      })
      .returning({ id: shipmentSourceCapture.id });
    expect(
      await mailClassificationQueue(ctx.db, ctx.actor, {
        pageSize: 10,
      }),
    ).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(
      await hasMailClassificationWork(
        ctx.db,
        ctx.actor,
        protectedEmail!.shortcode,
        state.party.id,
      ),
    ).toBe(false);
    await getDb(ctx.db)
      .delete(shipmentSourceCapture)
      .where(eq(shipmentSourceCapture.id, sourceCapture!.id));
    const oldRun = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
      status: "completed",
      execution: false,
    });
    await getDb(ctx.db)
      .update(emailTable)
      .set({
        status: "unsettled",
        runId: oldRun,
      })
      .where(eq(emailTable.messageId, "source-one"));
    const { startMemberSession, completeMemberSessionAssignment } =
      await import("~/server/domains/run/repo/member-session");
    const queue = await mailClassificationQueue(ctx.db, ctx.actor, {
      pageSize: 10,
    });
    const candidate = queue.items[0];
    if (!candidate) throw new Error("Synthetic crawl Email was not claimable");
    const eligible = (db: typeof ctx.db, id: string) =>
      hasMailClassificationWork(db, ctx.actor, id, state.party.id);
    const session = await startMemberSession(
      ctx.db,
      ctx.actor,
      [candidate.id],
      eligible,
    );
    const [source] = await getDb(ctx.db).select().from(emailTable);
    if (!source?.checksum)
      throw new Error("Synthetic original checksum missing");
    const { uncertainMailAsk } =
      await import("../../service/gmail/uncertain-mail");
    const obsolete = await queueAsk(
      ctx.db,
      uncertainMailAsk,
      {
        owner: {
          ledgerPartyId: source.ledgerPartyId,
          mailboxId: source.mailboxId,
        },
        message: { messageId: source.messageId, checksum: source.checksum },
      },
      { runId: oldRun },
    );
    const provider = await import("../../repo/gmail/provider");
    const bound = vi
      .spyOn(provider, "gmailProviderForUser")
      .mockResolvedValue(gmail());
    try {
      await getDb(ctx.db)
        .update(run)
        .set({ status: "running", endedAt: null })
        .where(eq(run.id, oldRun));
      await expect(
        classifySessionMail(ctx.db, ctx.actor, {
          id: candidate.id,
          run: session.run,
          checksum: source.checksum,
          classification: "related",
          reason: "The original confirms a subscription renewal.",
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        reason: "MAIL_SOURCE_HELD_BY_RUN",
      });
      await getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.id, oldRun));
      await expect(
        classifySessionMail(ctx.db, ctx.actor, {
          id: candidate.id,
          run: session.run,
          checksum: "a".repeat(64),
          classification: "related",
          reason: "The original confirms a subscription renewal.",
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        reason: "MAIL_EVIDENCE_STALE",
      });
      await expect(
        classifySessionMail(ctx.db, ctx.actor, {
          id: candidate.id,
          run: session.run,
          checksum: source.checksum,
          classification: "related",
          reason: "The original confirms a subscription renewal.",
        }),
      ).resolves.toEqual({ id: candidate.id, classification: "related" });
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        candidate.id,
        eligible,
      );
    } finally {
      bound.mockRestore();
    }
    expect((await getDb(ctx.db).select().from(emailTable))[0]).toMatchObject({
      id: source.id,
      classification: "related",
      runId: null,
      orderMailId: expect.any(String),
    });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(askTable)
          .where(eq(askTable.id, obsolete))
      )[0],
    ).toMatchObject({
      cancelledAt: expect.any(Date),
      attempts: 0,
    });
    expect(
      await getDb(ctx.db).select({ id: aiUsage.id }).from(aiUsage),
    ).toEqual([]);
    expect(
      (await mailClassificationQueue(ctx.db, ctx.actor, { pageSize: 10 }))
        .items,
    ).toEqual([]);

    const { ingestGmailMessages } = await import("../../service/gmail/ingest");
    const piMessage = "synthetic-pi-classification";
    await ingestGmailMessages(ctx.db, gmail(), {
      ledgerPartyId: state.party.id,
      mailboxId: source.mailboxId,
      messageIds: [piMessage],
      triage: async () => "uncertain",
      relevance: async () => ({ classification: "uncertain" }),
    });
    const [piSource] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.messageId, piMessage));
    if (!piSource?.checksum) throw new Error("Synthetic Pi original missing");
    const { authorizePurchaseAgent } =
      await import("~/server/domains/purchase-import/repo/purchase-agent-workerd.fixtures");
    const { findActivePurchaseAgentGrant } =
      await import("~/server/domains/run/repo/agent-auth");
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const grant = await findActivePurchaseAgentGrant(ctx.db, ctx.actor.userId);
    const { emailShortcode } = await import("@cubby/schemas/identifiers");
    const id = emailShortcode.parse(piSource.shortcode);
    const opened = await startMemberSession(
      ctx.db,
      ctx.actor,
      [id],
      eligible,
      Date.now(),
      {
        cause: "Email relevance",
        workCause: "email:email///agent_work",
        basis: "synthetic-email-original",
        work: [{ record: id, action: "purchase_import.classify_mail" }],
      },
    );
    const [cohort] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.shortcode, opened.run));
    if (!grant || !cohort?.dispatchEventId)
      throw new Error("Synthetic Pi claim missing");
    const token = crypto.randomUUID();
    await getDb(ctx.db)
      .update(kernelPass)
      .set({
        claimToken: token,
        claimDeadline: new Date(Date.now() + 60_000),
      })
      .where(eq(kernelPass.key, cohort.id));
    const actor = { ...ctx.actor, runId: cohort.id, agentId: "pi:synthetic" };
    const { withPiWriteScope } = await import("~/server/db/pi-write-context");
    const { assertPiWriteScope } = await import("~/server/mcp/pi-write-scope");
    const publicationModes: Array<string | undefined> = [];
    const classify = (
      reason: string,
      classification: "related" | "unrelated" = "related",
    ) => {
      const input = {
        id,
        run: opened.run,
        checksum: piSource.checksum!,
        classification,
        reason,
      };
      return withPiWriteScope(
        async (db) => {
          if (isTransaction(getDb(db))) {
            const { rows } = await getDb(db).execute<{ mode: string }>(
              sql`SELECT current_setting('cubby.write_limits') AS mode`,
            );
            publicationModes.push(rows[0]?.mode);
          }
          return assertPiWriteScope(
            db,
            {
              runId: cohort.id,
              grantId: grant.id,
              generation: cohort.dispatchEventId!,
              passToken: token,
            },
            "purchase_import.classify_mail",
            input,
          );
        },
        () => classifySessionMail(ctx.db, actor, input),
      );
    };
    const sourceProvider = vi
      .spyOn(provider, "gmailProviderForUser")
      .mockResolvedValue(gmail());
    try {
      await expect(
        classify("Synthetic unrelated claim", "unrelated"),
      ).rejects.toThrow("as related");
      await expect(classify("Synthetic absent quote")).rejects.toThrow(
        "exact confirmation",
      );
      await expect(classify("Y")).rejects.toThrow("exact confirmation");
      await expect(
        classify("Your service subscription renewed"),
      ).resolves.toEqual({ id, classification: "related" });
      expect(publicationModes).toEqual(["queued"]);
      expect(
        await getDb(ctx.db)
          .select({ classification: emailTable.classification })
          .from(emailTable)
          .where(eq(emailTable.id, piSource.id)),
      ).toEqual([{ classification: "related" }]);
    } finally {
      sourceProvider.mockRestore();
    }
  });
  it("commits mixed-sender admission before checkpointing a cancellable continuation", async () => {
    const state = await seed({ targeted: false });
    const provider = gmail({
      listMessages: async () => ({}),
      listHistory: async () => ({
        historyId: "130",
        nextPageToken: "page-two",
        history: [
          {
            id: "120",
            messagesAdded: ["first-sender", "other-sender"].map((id) => ({
              message: { id },
            })),
          },
        ],
      }),
      getMessage: async (id) => ({
        id,
        internalDate: "1788220800000",
        payload: {
          mimeType: "text/plain",
          body: {
            data: Buffer.from("Synthetic order information").toString(
              "base64url",
            ),
          },
          headers: [{ name: "From", value: `${id}@example.test` }],
        },
      }),
    });
    const { startMailImport } =
      await import("~/server/domains/purchase-import/repo/mail-import-run");
    const seam = { ...ports(provider), research: startMailImport };
    expect(await listMailDiscovery(ctx.db, state.params, seam)).toMatchObject({
      more: true,
    });
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", failureCode: "run_cancelled" })
      .where(eq(run.id, runEntityId.parse(state.params.runId)));
    const children = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.parentRunId, runEntityId.parse(state.params.runId)));
    expect(children).toHaveLength(1);
    expect(mailResearchRunInput.parse(children[0]?.input).sources).toHaveLength(
      2,
    );
    expect((await readRun(state.params.runId)).progress).toMatchObject({
      pagesDone: 1,
    });
    expect(await listMailDiscovery(ctx.db, state.params, seam)).toEqual({
      kind: "stopped",
    });
  });
});
