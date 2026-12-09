/** Plausible failures: baseline capture follows listing; pages checkpoint before
 * source/Mail import dispatch; interrupted pages duplicate sources; retries replay a
 * changed manifest; revoked auth becomes negative; stale attempts move coverage;
 * bounded passes wait a day instead of scheduling the next durable pass;
 * targeted search falls through to whole-mailbox history or searches a Vendor
 * name; completed coverage keeps chaining passes; one mailbox starves another. */
import { runEntityId, runShortcode } from "@cubby/schemas/identifiers";
import {
  BROAD_MAIL_DEFERRED_REASON,
  MAIL_DISCOVERY_ADMISSION_WAIT,
  MAILBOX_RESEARCH_VERSION,
  MAIL_CLASSIFIER_UNAVAILABLE_REASON,
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  retainedMailClassificationWait,
} from "@cubby/schemas/mailbox-research";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { setCfEnv } from "~/server/cf-env";
import { account } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { ask as askTable } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  mailboxCursor,
  aiUsage,
  email as emailTable,
  orderMail,
  orderMailAttachment,
  run,
  shipmentSourceCapture,
} from "~/server/db/schema";
import { readRetainedMail } from "~/server/domains/mail/repo/retained-mail";
import {
  setHistoricalMailImport,
  setMailImport,
} from "~/server/domains/purchase-import/repo/mail-import-settings";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { machineryHandlers } from "~/server/domains/work/operations/machinery.server";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { systemPrincipal } from "~/server/http/authenticate";
import { readAskAnswer } from "~/server/kernel/api";
import { queueAsk, runQueuedAsks } from "~/server/kernel/ask";
import { withExplicitDrain } from "~/server/kernel/context";
import { defineModule } from "~/server/kernel/declare";
import { createKernel } from "~/server/kernel/kernel";
import { PASS_MEMBER_KEY } from "~/server/kernel/pass-timing";
import type { RunActorHost } from "~/server/machinery/run/host";
import { executeMailDiscoveryTurn } from "~/server/machinery/run/mail-discovery-runner";
import { withTestRunExecution } from "~/server/testing/background-queue";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";
import {
  controlWorkflowRun,
  promoteMailDiscovery,
} from "~/server/workflows/runs/control";
import {
  launchWorkflowRun,
  MailDiscoveryBackpressureError,
} from "~/server/workflows/runs/lifecycle";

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
  withTestRunExecution(
    args[0],
    args[1].runId,
    () => listMailDiscoveryImplementation(...args),
    { generation: args[1].attempt },
  );
const saveMailDiscoveryBatch = (
  ...args: Parameters<typeof saveMailDiscoveryBatchImplementation>
) =>
  withTestRunExecution(
    args[0],
    args[1].runId,
    () => saveMailDiscoveryBatchImplementation(...args),
    { generation: args[1].attempt },
  );
const finishMailDiscovery = (
  ...args: Parameters<typeof finishMailDiscoveryImplementation>
) =>
  withTestRunExecution(
    args[0],
    args[1].runId,
    () => finishMailDiscoveryImplementation(...args),
    { generation: args[1].attempt },
  );
const continueMailDiscovery = (
  ...args: Parameters<typeof continueMailDiscoveryImplementation>
) =>
  withTestRunExecution(
    args[0],
    args[1].runId,
    () => continueMailDiscoveryImplementation(...args),
    { generation: args[1].attempt },
  );
describe("scheduled Gmail discovery", () => {
  const ctx = withTestDb();
  let machinery: HouseholdMachineryFake;
  let runActions: Array<{ runId: string; action: string; reason?: string }>;
  let runCursors: Map<string, Map<string, unknown>>;
  let runGenerations: Map<string, number>;

  beforeEach(() => {
    machinery = new HouseholdMachineryFake();
    runActions = [];
    runCursors = new Map();
    runGenerations = new Map();
    setCfEnv(
      fromPartial<Env>({
        HOUSEHOLD_MACHINERY: machinery.namespace,
        RUN: {
          idFromName: (name: string) =>
            name as unknown as ReturnType<Env["RUN"]["idFromName"]>,
          get: (id: ReturnType<Env["RUN"]["idFromName"]>) => {
            const targetId = String(id);
            const stateSnapshot = {
              runId: targetId,
              purpose: "mail_discovery" as const,
              status: "running" as const,
              generation: 1,
              attempts: 0,
              commitSeq: 0,
              waitingCause: null,
              retryAt: null,
              gateKey: null,
              detail: null,
              lastError: null,
              memberRequested: false,
              yieldedToDaylight: false,
              startedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              finishedAt: null,
            };
            return {
              start: async () => {
                runActions.push({ runId: targetId, action: "start" });
                return stateSnapshot;
              },
              resume: async () => {
                runActions.push({ runId: targetId, action: "resume" });
                return stateSnapshot;
              },
              wake: async (reason?: string) => {
                runActions.push({ runId: targetId, action: "wake", reason });
                return stateSnapshot;
              },
              promote: async () => {
                runActions.push({ runId: targetId, action: "promote" });
                return stateSnapshot;
              },
              pause: async (reason?: string) => {
                runActions.push({ runId: targetId, action: "pause", reason });
                return stateSnapshot;
              },
              cancel: async (reason?: string) => {
                runActions.push({ runId: targetId, action: "cancel", reason });
                return stateSnapshot;
              },
              state: async () => stateSnapshot,
            };
          },
        },
      }),
    );
  });
  afterEach(() => setCfEnv(undefined));

  const runDiscoveryTurn = async (
    id: string,
    options: { memberRequested?: boolean } = {},
  ) => {
    const parsedId = runEntityId.parse(id);
    const owner = await readRun(parsedId);
    const parsedProgress = mailboxDiscoveryProgress.safeParse(
      owner.progress,
    ).data;
    const existingGen = runGenerations.get(parsedId);
    const generation = existingGen ?? parsedProgress?.attempt ?? 1;
    const cursors =
      runCursors.get(parsedId) ??
      (() => {
        const map = new Map<string, unknown>();
        runCursors.set(parsedId, map);
        return map;
      })();
    const memberRequested =
      options.memberRequested ??
      (owner.trigger === "manual" ||
        owner.trigger === "foreground" ||
        owner.cause === "member_request" ||
        (owner.progress !== null &&
          typeof owner.progress === "object" &&
          PASS_MEMBER_KEY in owner.progress));
    const nowMs = Date.now();
    const host: RunActorHost = fromPartial<RunActorHost>({
      meta: {
        runId: parsedId,
        purpose: "mail_discovery",
        generation,
        trigger: owner.trigger,
        memberRequested,
        status: "running",
        waitCause: null,
        gateKey: null,
        retryAtMs: null,
        attempts: 0,
        lastError: null,
        commitSeqLanded: owner.commitSeq ?? 0,
        commitSeqNext: (owner.commitSeq ?? 0) + 1,
        cancelRequestedAtMs: null,
        confirmDeadlineMs: null,
        input: {
          actorUserId: owner.actorUserId,
          ledgerPartyId: owner.ledgerPartyId ?? undefined,
          channel: owner.channel,
        },
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      env: fromPartial<Env>({
        HOUSEHOLD_MACHINERY: machinery.namespace,
      }),
      readCursor: <T = unknown>(key: string): T | null =>
        (cursors.get(key) as T | undefined) ?? null,
      writeCursor: (key: string, value: unknown) => {
        cursors.set(key, value);
      },
      isCancelled: () => false,
      adoptGeneration: (nextGeneration: number) => {
        runGenerations.set(parsedId, nextGeneration);
      },
      withDatabase: async <T>(fn: (db: typeof ctx.db) => Promise<T>) =>
        fn(ctx.db),
    });
    return executeMailDiscoveryTurn(host);
  };

  const created = async () => {
    return (
      await repositoryQueries(ctx.db).execute<{
        runId: string;
        attempt: number;
      }>(sql`
      SELECT id AS "runId", coalesce((progress->>'attempt')::int, 1) AS attempt
      FROM "Run"
      WHERE purpose = 'mail_discovery'
      ORDER BY "createdAt", id`)
    ).rows.map((row) => ({ ...row, runId: runEntityId.parse(row.runId) }));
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
        withTestRunExecution(
          ctx.db,
          state.params.runId,
          () => advanceMailDiscoveryPage(ctx.db, state.params, null, seam),
          { generation: state.params.attempt },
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
      const previousAttempt = mailboxDiscoveryProgress.parse(
        frozenRun.progress,
      ).attempt;
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "failed",
          failureCode: "job_failed",
          endedAt: new Date(),
        })
        .where(eq(run.id, runEntityId.parse(successor.runId)));
      runActions.length = 0;
      await controlWorkflowRun(
        ctx.db,
        ctx.actor,
        { runPublicId: frozenRun.shortcode, action: "retry" },
        "mail_discovery",
      );
      const nextAttempt = previousAttempt + 1;
      expect(await readRun(successor.runId)).toMatchObject({
        status: "running",
        input: frozenRun.input,
        progress: { page: frozen, attempt: nextAttempt },
      });
      expect(
        runActions.some(
          (entry) =>
            entry.runId === successor.runId &&
            (entry.action === "resume" || entry.action === "start"),
        ),
      ).toBe(true);
      const retry = { ...successor, attempt: nextAttempt };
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
  it("retains a provider page and its funding deadline as a Run wait", async () => {
    const state = await seed();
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
        plan: { spentUsd: 1 },
        paid: { spentUsd: 1 },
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
      expect(await runDiscoveryTurn(state.params.runId)).toMatchObject({
        kind: "continue",
      });
      const frozen = await readRun(state.params.runId);
      expect(await runDiscoveryTurn(state.params.runId)).toMatchObject({
        kind: "wait",
        cause: "funding",
        retryAtMs: budget.until.getTime(),
      });
      expect(await readRun(state.params.runId)).toMatchObject({
        status: "paused_auth",
        failureCode: "execution_limit",
        input: frozen.input,
        progress: expect.objectContaining({
          ...(frozen.progress as Record<string, unknown>),
          fundingWaitUntil: budget.until.toISOString(),
        }),
      });
      const calls = relevance.mock.calls.length;
      expect(await runDiscoveryTurn(state.params.runId)).toMatchObject({
        kind: "wait",
        cause: "funding",
        retryAtMs: budget.until.getTime(),
      });
      expect(relevance).toHaveBeenCalledTimes(calls);
      runActions.length = 0;
      expect(
        await releaseFundingPausedDiscovery(ctx.db, new Date(Date.now() + 1)),
      ).toBe(1);
      expect(runActions).toContainEqual({
        runId: state.params.runId,
        action: "wake",
        reason: "funding_ready",
      });
      relevance.mockResolvedValue({ classification: "related" });
      await runDiscoveryTurn(state.params.runId);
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
      if (memberRequested) {
        await getDb(ctx.db)
          .update(run)
          .set({
            progress: sql`coalesce(${run.progress}, '{}'::jsonb) || ${JSON.stringify({ [PASS_MEMBER_KEY]: new Date().toISOString() })}::jsonb`,
          })
          .where(eq(run.id, params.runId));
      }
      const runPage = () =>
        withExplicitDrain(() =>
          runDiscoveryTurn(params.runId, { memberRequested }),
        );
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
      try {
        expect(await runPage()).toMatchObject({ kind: "continue" });
        const frozen = mailboxDiscoveryProgress.parse(
          (await readRun(params.runId)).progress,
        );
        const history = [];
        for (
          let failures = 1;
          failures <= (memberRequested ? 2 : 6);
          failures++
        ) {
          const outcome = await runPage();
          const owner = await readRun(params.runId);
          const progress = mailboxDiscoveryProgress.parse(owner.progress);
          expect(progress.page).toEqual(frozen.page);
          expect(progress.pagesDone).toBe(frozen.pagesDone);
          const retry = progress.databaseRetry;
          const retryAtMs = outcome.kind === "wait" ? outcome.retryAtMs : null;
          history.push({
            status: owner.status,
            failureCode: owner.failureCode,
            phase: progress.phase,
            outcomeKind: outcome.kind,
            waitCause: outcome.kind === "wait" ? outcome.cause : null,
            recheckKind: null as string | null,
            promoted:
              owner.progress !== null &&
              typeof owner.progress === "object" &&
              PASS_MEMBER_KEY in owner.progress,
            failures: retry?.failures,
            deadlineMatches:
              retryAtMs !== null &&
              new Date(retryAtMs).toISOString() === retry?.until,
            delay: (retryAtMs ?? 0) - Date.now(),
          });
          let recheckKind: string | null = null;
          if (retry && owner.status === "paused") {
            recheckKind = (await runPage()).kind;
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
          history[history.length - 1]!.recheckKind = recheckKind;
        }
        const deadlineWait = {
          status: "paused",
          failureCode: "mail_discovery_queued",
          outcomeKind: "wait",
          waitCause: "provider_capacity",
          recheckKind: "wait",
          promoted: false,
          deadlineMatches: true,
        };
        const promotedWait = {
          status: "running",
          outcomeKind: "wait",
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
                  outcomeKind: "terminal",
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
    const runPage = () =>
      withExplicitDrain(() => runDiscoveryTurn(params.runId));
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
      expect(await runPage()).toMatchObject({ kind: "continue" });
      const before = Date.now();
      const yielded = await runPage();
      expect(yielded).toMatchObject({
        kind: "wait",
        cause: "provider_capacity",
      });
      expect(yielded.kind === "wait" ? yielded.retryAtMs : 0).toBeGreaterThan(
        before,
      );
      expect(await readRun(params.runId)).toMatchObject({
        status: "paused",
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      });
      const retried = await runPage();
      expect(retried).toMatchObject({
        kind: "wait",
        cause: "provider_capacity",
      });
    } finally {
      page.mockRestore();
    }
  });

  it.each(["triage", "relevance"] as const)(
    "parks discovery until a member abandons the unknown %s Ask",
    async (classifier) => {
      const state = await seed();
      const runId = state.params.runId;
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
        expect(await runDiscoveryTurn(runId)).toMatchObject({
          kind: "continue",
        });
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
        expect(await runDiscoveryTurn(waitingRun)).toMatchObject({
          kind: "wait",
          detail: "mail_admission",
        });

        runActions.length = 0;
        expect(await runDiscoveryTurn(runId)).toMatchObject({
          kind: "paused",
          detail: "ask_outcome",
        });
        expect(await readRun(runId)).toMatchObject({
          status: "paused",
          failureCode: "ask_outcome",
          progress: frozen.progress,
        });
        expect(runActions).toContainEqual({
          runId: waitingRun,
          action: "wake",
          reason: "mail_admission",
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
          "retry",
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
        const target = failedRecord;
        const basis = recordBasis;
        const action = basis.actions.find(
          (action) => action.value === "abandoned",
        );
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
        runActions.length = 0;
        expect(
          await machineryHandlers.operations.decide({
            data: { ...target, decisions: [decision], basis },
            request,
          }),
        ).toMatchObject({ ok: true });
        expect(runActions.some((entry) => entry.runId === failedRunId)).toBe(
          false,
        );
        expect(runActions).toContainEqual(
          expect.objectContaining({ runId, action: "wake" }),
        );
        expect(await runDiscoveryTurn(runId)).toMatchObject({
          kind: "terminal",
          status: "completed",
        });
        expect(produce).not.toHaveBeenCalled();
        expect(await queryCoverage()).toMatchObject({
          completed: true,
          pageToken: null,
          emailCount: 1,
        });
        const [message] = await getDb(ctx.db).select().from(emailTable);
        expect(message).toMatchObject({
          classification: "uncertain",
          classificationStage: classifier === "triage" ? "model" : "decision",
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
        .select({ id: run.id })
        .from(run)
        .where(
          and(
            eq(run.purpose, "mail_import"),
            eq(run.status, "running"),
            isNotNull(run.commitSeq),
            isNotNull(run.dispatchEventId),
          ),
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
        .select({ id: run.id })
        .from(run)
        .where(
          and(
            eq(run.purpose, "mail_import"),
            eq(run.status, "running"),
            isNotNull(run.commitSeq),
            isNotNull(run.dispatchEventId),
          ),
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
            .update(run)
            .set({ commitSeq: null })
            .where(eq(run.id, broad.runId));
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
        const firstOutcome = await runDiscoveryTurn(broad.runId);
        expect(firstOutcome).toMatchObject({
          kind: "wait",
          cause: "provider_capacity",
        });
        const retryAtIso =
          firstOutcome.kind === "wait" && firstOutcome.retryAtMs !== null
            ? new Date(firstOutcome.retryAtMs).toISOString()
            : null;
        const waiting = await readRun(broad.runId);
        expect(waiting).toMatchObject({
          status: "paused",
          failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
          dispatchError: expect.stringContaining("retry a database connection"),
          progress: {
            databaseRetry: {
              failures: 1,
              until: retryAtIso,
            },
          },
        });
        await machinery.upsertRun({
          runId: broad.runId,
          shortcode: shortCode,
          purpose: "mail_discovery",
          status: "waiting",
          waitingCause: "provider_capacity",
          waitingGateKey: null,
          waitingDetail: null,
          retryAt: retryAtIso,
          yieldedToDaylight: false,
          updatedAt: new Date().toISOString(),
          finishedAt: null,
        });
        const work = await readBackgroundWork(ctx.db, ctx.actor, {});
        expect(work.groups).toContainEqual(
          expect.objectContaining({
            kind: "run",
            samples: expect.arrayContaining([
              expect.objectContaining({
                run: { entity: "run", id: shortCode },
              }),
            ]),
            reason: "Waiting to retry a database connection",
            nextEligibleAt: retryAtIso,
          }),
        );
        runActions.length = 0;
        await expect(
          promoteMailDiscovery(ctx.db, ctx.actor, {
            runPublicId: shortCode,
            ledgerPartyId: target.ledgerPartyId,
          }),
        ).resolves.toMatchObject({ status: "running", failureCode: null });
        expect(
          runActions.some(
            (entry) =>
              entry.runId === broad.runId &&
              (entry.action === "promote" || entry.action === "wake"),
          ),
        ).toBe(true);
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
        await runDiscoveryTurn(broad.runId);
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
    expect(
      await withExplicitDrain(() => runDiscoveryTurn(state.params.runId)),
    ).toMatchObject({
      kind: "paused",
      detail: "mail_admission_vacancy",
    });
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
      // Cancelling the broad crawl during quiet hours releases the vacancy and wakes the waiter.
      vi.stubGlobal(
        Symbol.for("cubby.test.admission-clock-offset"),
        Date.parse("2026-01-15T09:00:00Z") - Date.now(),
      );
      try {
        runActions.length = 0;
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
        expect(runActions).toContainEqual({
          runId: state.params.runId,
          action: "wake",
          reason: "mail_admission",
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
      ...ports(
        gmail({
          listMessages: async () => ({
            messages: [
              { id: "source-one" },
              { id: "source-two" },
              { id: "stopped-source" },
              { id: "stopped-unsent" },
              { id: "sent-source" },
            ],
          }),
        }),
      ),
      triage: async () => "uncertain" as const,
      relevance: async () => ({ classification: "uncertain" as const }),
    };
    await listMailDiscovery(ctx.db, params, seam);
    await saveMailDiscoveryBatch(ctx.db, params, 0, seam);
    const retained = await getDb(ctx.db).select().from(emailTable);
    const source = retained.find((mail) => mail.messageId === "source-one");
    const retry = retained.find((mail) => mail.messageId === "source-two");
    const stopped = retained.find(
      (mail) => mail.messageId === "stopped-source",
    );
    const stoppedUnsent = retained.find(
      (mail) => mail.messageId === "stopped-unsent",
    );
    const sent = retained.find((mail) => mail.messageId === "sent-source");
    if (
      !source?.orderMailId ||
      !retry?.orderMailId ||
      !stopped?.orderMailId ||
      !stoppedUnsent?.orderMailId ||
      !sent?.orderMailId
    )
      throw new Error("Synthetic retained original missing");
    const { normalizeMessage } = await import("../../repo/gmail/normalize");
    const { originalChecksum } = await import("../../repo/gmail/checksum");
    const {
      classifyUncertainMailFor,
      uncertainMailAsk,
      uncertainMailEvidence,
    } = await import("../../service/gmail/uncertain-mail");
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

      // A completed discovery may have retained the Email before its Ask answered.
      const {
        recordEmailClassificationObservation,
        recordEmailClassificationApplication,
      } = await import("../../repo/gmail/observations");
      const { admitRetainedMailClassification } =
        await import("../../service/gmail/retained-classification-admission");
      const { advanceReclassificationRun } =
        await import("../../service/gmail/reclassification-run");
      for (const mail of [source, retry, stopped, stoppedUnsent, sent]) {
        const observation = await recordEmailClassificationObservation(ctx.db, {
          emailId: mail.id,
          checksum: mail.checksum,
          classification: "uncertain",
          stage: "model",
          classificationVersion: MAILBOX_RESEARCH_VERSION,
          reason:
            mail === stopped
              ? BROAD_MAIL_DEFERRED_REASON
              : MAIL_CLASSIFIER_UNAVAILABLE_REASON,
        });
        await recordEmailClassificationApplication(ctx.db, observation.id);
      }
      model.mockResolvedValueOnce({
        relevance: "related",
        kind: "subscription",
        evidence: [
          { kind: "confirmation", quote: "Your service subscription renewed" },
        ],
      });
      await classify({ ledgerPartyId: party.id, mailboxId: source.mailboxId }, [
        { messageId: source.messageId, checksum: source.checksum! },
      ]);
      // The exclusive broad fixture needs a vacant mailbox.
      await getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.purpose, "mail_discovery"));
      const stoppedRun = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_discovery",
        trigger: "manual",
        status: "running",
        execution: false,
        input: {
          mailboxId: stopped.mailboxId,
          scopedQueries: [],
          executionPolicy: "classification_only",
        },
        progress: {
          ...mailboxDiscoveryProgress.parse(
            (await readRun(params.runId)).progress,
          ),
          discoveryScope: { kind: "mailbox", mode: "broad" },
        },
      });
      model.mockResolvedValueOnce({
        relevance: "unrelated",
        kind: "other",
        evidence: [],
      });
      await classifyUncertainMailFor(ctx.db, { runId: stoppedRun })(
        { ledgerPartyId: party.id, mailboxId: stopped.mailboxId },
        [{ messageId: stopped.messageId, checksum: stopped.checksum }],
      );
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "failed",
          failureCode: "user_cancelled",
          endedAt: new Date(),
        })
        .where(eq(run.id, stoppedRun));
      for (const mail of [stopped, stoppedUnsent])
        await getDb(ctx.db)
          .update(emailTable)
          .set({ runId: stoppedRun })
          .where(eq(emailTable.id, mail.id));
      await setHistoricalMailImport(ctx.db, false);
      const { terminalAskError } =
        await import("~/server/kernel/ask-rejection");
      const retryId = await queueAsk(
        ctx.db,
        uncertainMailAsk,
        {
          owner: { ledgerPartyId: party.id, mailboxId: retry.mailboxId },
          message: { messageId: retry.messageId, checksum: retry.checksum },
        },
        { runId },
      );
      await getDb(ctx.db)
        .update(askTable)
        .set({
          lastError: terminalAskError("Synthetic failure before a send"),
          availableAt: sql`'infinity'`,
        })
        .where(eq(askTable.id, retryId));
      const sentId = await queueAsk(
        ctx.db,
        uncertainMailAsk,
        {
          owner: { ledgerPartyId: party.id, mailboxId: sent.mailboxId },
          message: { messageId: sent.messageId, checksum: sent.checksum },
        },
        { runId },
      );
      await getDb(ctx.db)
        .update(askTable)
        .set({
          sentAt: new Date(),
          lastError: terminalAskError("Synthetic missing answer after a send"),
          availableAt: sql`'infinity'`,
        })
        .where(eq(askTable.id, sentId));
      model.mockClear();
      await getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.id, runId));
      const gmailClient = vi.spyOn(
        await import("../../repo/gmail/provider"),
        "gmailProviderForUser",
      );
      vi.stubGlobal(
        Symbol.for("cubby.test.admission-clock-offset"),
        Date.parse("2026-01-15T18:00:00Z") - Date.now(),
      );
      try {
        const admit = () =>
          admitRetainedMailClassification(ctx.db, (work) =>
            withTransactionDatabase(ctx.db, work),
          );
        await admit();
        await admit();
        const rosters = await getDb(ctx.db)
          .select()
          .from(run)
          .where(
            sql`starts_with(${run.clientKey}, 'retained-mail-classification:')`,
          );
        expect(rosters).toHaveLength(1);
        const [roster] = rosters;
        if (!roster) throw new Error("Missing retained classification Run");
        expect(roster.input).toMatchObject({
          retained: true,
          emails: [
            { emailId: source.id, answerOnly: true },
            { emailId: stopped.id, answerOnly: true },
            { emailId: sent.id, answerOnly: true },
            { emailId: retry.id },
          ],
        });
        await withTestRunExecution(ctx.db, roster.id, () =>
          advanceReclassificationRun(ctx.db, { runId: roster.id, attempt: 1 }),
        );
        const [classified] = await getDb(ctx.db)
          .select()
          .from(emailTable)
          .where(eq(emailTable.id, source.id));
        expect(classified).toMatchObject({
          classification: "related",
          orderMailId: source.orderMailId,
        });
        expect(gmailClient).not.toHaveBeenCalled();
        expect(model).not.toHaveBeenCalled();
        await withTestRunExecution(ctx.db, roster.id, () =>
          advanceReclassificationRun(ctx.db, { runId: roster.id, attempt: 1 }),
        );
        await withTestRunExecution(ctx.db, roster.id, () =>
          advanceReclassificationRun(ctx.db, { runId: roster.id, attempt: 1 }),
        );
        expect(model).not.toHaveBeenCalled();
        model.mockResolvedValueOnce({
          relevance: "unrelated",
          kind: "other",
          evidence: [],
        });
        await withTestRunExecution(ctx.db, roster.id, () =>
          advanceReclassificationRun(ctx.db, { runId: roster.id, attempt: 1 }),
        );
        const [recovered] = await getDb(ctx.db)
          .select()
          .from(emailTable)
          .where(eq(emailTable.id, retry.id));
        expect(recovered).toMatchObject({
          classification: "unrelated",
          contentClearedAt: null,
          orderMailId: retry.orderMailId,
        });
        const { disposeUnrelatedOriginals } =
          await import("../../repo/gmail/persistence");
        if (!seam.storage)
          throw new Error("Missing synthetic disposal storage");
        await disposeUnrelatedOriginals(ctx.db, seam.storage);
        const afterDisposal = await getDb(ctx.db).select().from(emailTable);
        expect(
          afterDisposal.find((mail) => mail.id === retry.id),
        ).toMatchObject({ contentClearedAt: expect.any(Date) });
        expect(afterDisposal.find((mail) => mail.id === sent.id)).toMatchObject(
          {
            classificationReason: retainedMailClassificationWait.sent,
            contentClearedAt: null,
          },
        );
        expect(
          afterDisposal.find((mail) => mail.id === stopped.id),
        ).toMatchObject({
          classification: "unrelated",
          contentClearedAt: expect.any(Date),
        });
        expect(
          afterDisposal.find((mail) => mail.id === stoppedUnsent.id),
        ).toMatchObject({
          classificationReason: MAIL_CLASSIFIER_UNAVAILABLE_REASON,
          contentClearedAt: null,
        });
        expect(await readRun(stoppedRun)).toMatchObject({
          status: "failed",
          failureCode: "user_cancelled",
        });
        expect(model).toHaveBeenCalledOnce();
        expect(gmailClient).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        gmailClient.mockRestore();
      }
    } finally {
      credit.mockRestore();
      model.mockRestore();
    }
  });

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
    expect((await readRun(broad.runId)).progress).toMatchObject({
      discoveryScope: { kind: "mailbox", mode: "broad" },
    });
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
    await setHistoricalMailImport(ctx.db, false);
    // While the hosted Run is actively running (commitSeq set), reconciler defers to its turn.
    await reconcileHistoricalMailDiscovery(ctx.db, (work) => work(ctx.db));
    expect((await readRun(broad.runId)).status).toBe("running");
    expect(
      await withExplicitDrain(() => runDiscoveryTurn(broad.runId)),
    ).toMatchObject({
      kind: "paused",
      detail: "historical_mail_import_off",
    });
    expect(
      await machinery.getScheduledPass("purchase.mailbox-discovery"),
    ).toBeDefined();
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
    await withTestRunExecution(
      ctx.db,
      broad.runId,
      () =>
        resumeClaimedWorkflowRun(
          ctx.db,
          { ...broad, purpose: "mail_discovery" },
          "mail_admission",
        ),
      { generation: broad.attempt },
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
        query: "-in:spam -in:trash -in:sent -in:drafts",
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
    const rawBroadEmails = await getDb(ctx.db).select().from(emailTable);
    expect(rawBroadEmails).toMatchObject([
      { classification: null, orderMailId: null },
    ]);
    // Broad historyAcquisition leaves emailState dirty for async batched reconciliation.
    await (
      await import("~/server/kernel/api")
    ).reconcileNow(
      ctx.db,
      rawBroadEmails.map((row) => ({ kind: "emailState", key: row.id })),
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
    const session = await startMemberSession(ctx.db, ctx.actor, [candidate.id]);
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
