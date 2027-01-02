/** Plausible failures: baseline capture follows listing; pages checkpoint before
 * source/Mail import dispatch; interrupted pages duplicate sources; retries replay a
 * changed manifest; revoked auth becomes negative; stale attempts move coverage;
 * bounded passes wait a day instead of scheduling the next durable pass;
 * targeted search falls through to whole-mailbox history or searches a Vendor
 * name; completed coverage keeps chaining passes; one mailbox starves another. */
import { runEntityId } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailboxDiscoveryProgress } from "@cubby/schemas/mailbox-research";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { readDiscoveryEmailAudit } from "~/domains/email/server/repo/discovery-email-audit";
import { readRetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { withMailSearchProgress } from "~/domains/purchase-import/server/repo/gmail/search-progress";
import {
  setHistoricalMailImport,
  setMailImport,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { ingestGmailMessages } from "~/domains/purchase-import/server/service/gmail/ingest";
import * as runProgress from "~/domains/run/server/repo/run-progress";
import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { account } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  mailboxCursor,
  email as emailTable,
  orderMail,
  orderMailAttachment,
  run,
  shipmentTrackingKey,
} from "~/server/db/schema";
import { isTransientConnectionError } from "~/server/errors/db-errors";
import {
  captureBackgroundQueue,
  withTestRunExecution,
} from "~/server/testing/background-queue";
import { controlWorkflowRun } from "~/server/workflows/runs/control";
import { launchWorkflowRun } from "~/server/workflows/runs/lifecycle";
import { executeRunStepJob } from "~/server/workflows/runs/run-step-executor";

import { GmailAuthorizationError } from "../../repo/gmail/tokens";
import { GmailApiError, type GmailProvider } from "../../repo/gmail/types";
import { startMailImport } from "../../repo/mail-import-run";
import { readMailRunRoster } from "../../repo/mail-run-membership";
import {
  advanceMailBackfill,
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
  afterEach(() => {
    setCfEnv(undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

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
  const connectMailbox = async ({ targeted = true } = {}) => {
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
    return party;
  };
  const seed = async (options?: { targeted?: boolean }) => {
    const party = await connectMailbox(options);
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

  it.each([false, true])(
    "honors a mailbox switch turned off after planning (broad: %s)",
    async (broad) => {
      const party = await connectMailbox();
      const mailboxId = "synthetic-google-subject";
      let planned = false;
      await startMailDiscovery(ctx.db, {
        ...(broad && {
          broad: true,
          scheduledBroad: true,
          target: {
            ledgerPartyId: party.id,
            userId: ctx.actor.userId,
            mailboxId,
          },
        }),
        pageTransaction: async (work) => {
          const result = await work(ctx.db);
          if (
            !planned &&
            Array.isArray(result) &&
            result.length > 0 &&
            result[0]?.mailboxId === mailboxId
          ) {
            planned = true;
            await setMailImport(ctx.db, { mailboxId, enabled: false });
          }
          return result;
        },
      });
      expect(planned).toBe(true);
      expect(await created()).toEqual([]);
      expect(await getDb(ctx.db).select().from(mailboxCursor)).toEqual([]);
    },
  );

  it("finishes an admitted search after disabling the mailbox without starting the next search", async () => {
    await connectMailbox();
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Second Seed",
      orderEmailSenders: ["orders@second.example.test"],
    });
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Third Seed",
      orderEmailSenders: ["orders@third.example.test"],
    });
    await startMailDiscovery(ctx.db);
    const [catchup] = await created();
    const empty = ports(
      gmail({ listMessages: async () => ({ messages: [] }) }),
    );
    await listMailDiscovery(ctx.db, catchup!, empty);
    await saveMailDiscoveryBatch(ctx.db, catchup!, 0, empty);
    await finishMailDiscovery(ctx.db, catchup!);
    await continueMailDiscovery(ctx.db, catchup!);
    const [, first] = await created();
    const listMessages = vi
      .fn<GmailProvider["listMessages"]>()
      .mockResolvedValueOnce({ messages: [], nextPageToken: "page-two" })
      .mockResolvedValueOnce({ messages: [] });
    const provider = ports(gmail({ listMessages }));
    expect(await listMailDiscovery(ctx.db, first!, provider)).toEqual({
      kind: "listed",
      more: true,
    });
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-google-subject",
      enabled: false,
    });
    await saveMailDiscoveryBatch(ctx.db, first!, 0, provider);
    expect(await listMailDiscovery(ctx.db, first!, provider)).toEqual({
      kind: "listed",
      more: false,
    });
    await saveMailDiscoveryBatch(ctx.db, first!, 1, provider);
    await finishMailDiscovery(ctx.db, first!);
    const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
    expect(cursor?.coverage?.scoped).toContainEqual(
      expect.objectContaining({
        completed: false,
        pageToken: null,
      }),
    );
    await continueMailDiscovery(ctx.db, first!);
    expect(listMessages).toHaveBeenCalledTimes(2);
    expect((await readRun(first!.runId)).status).toBe("completed");
    expect(await created()).toHaveLength(2);
  });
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
        await import("~/domains/purchase-import/server/service/gmail/uncertain-mail");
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
  it.each([true, false])(
    "searches the card lead before the vendor, continuous history %s",
    async (history) => {
      const party = await connectMailbox();
      const card = await insertWithShortcode(ctx.db, "financialAccount", {
        name: "Synthetic card",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: party.id,
      });
      await insertWithShortcode(ctx.db, "financialTransaction", {
        accountId: card.id,
        kind: "purchase",
        merchant: "Recent Store",
        amount: 1000n,
        postedDate: householdLocalDate(),
        status: "posted",
      });
      const listMessages = vi.fn(async () => ({ messages: [] }));
      const provider = ports(gmail({ listMessages }));
      let selected: string[] = [];
      if (history) {
        await startMailDiscovery(ctx.db);
        const first = (await created())[0]!;
        await listMailDiscovery(ctx.db, first, provider);
        await saveMailDiscoveryBatch(ctx.db, first, 0, provider);
        await finishMailDiscovery(ctx.db, first);
        await continueMailDiscovery(ctx.db, first);
      } else {
        await setHistoricalMailImport(ctx.db, false);
        const result = await advanceMailBackfill(ctx.db, {
          target: {
            ledgerPartyId: party.id,
            userId: ctx.actor.userId,
            mailboxId: "synthetic-google-subject",
          },
          requestedBy: ctx.actor,
          maxQueries: 1,
        });
        selected = result.selectedQueries;
      }
      expect(selected).toEqual(history ? [] : ['"recent store"']);
      const search = (await created()).at(-1)!;
      await listMailDiscovery(ctx.db, search, provider);
      expect(listMessages).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.stringContaining('"recent store"'),
        }),
      );
      await saveMailDiscoveryBatch(ctx.db, search, 0, provider);
      await finishMailDiscovery(ctx.db, search);
      await continueMailDiscovery(ctx.db, search);
      const searches = await created();
      expect(searches.length > 1).toBe(history);
    },
  );
  it("uses the mailbox forecast to pick a boosted search and counts shared searches once", async () => {
    const party = await connectMailbox({ targeted: false });
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const charge = (merchant: string) =>
      insertWithShortcode(ctx.db, "financialTransaction", {
        accountId: card.id,
        kind: "purchase",
        merchant,
        amount: 1000n,
        postedDate: householdLocalDate(),
        status: "posted",
      });
    await charge("First Shop");
    await charge("Shared Shop");
    await charge("Shared Shop");
    const boosted = await charge("Urgent Shop");
    await mutateWorkPriority(ctx.db, ctx.actor, party.id, {
      id: boosted.shortcode,
      check: "financial_transaction_allocation",
      intent: "boost",
      reason: "Synthetic priority.",
      revision: null,
    });
    const mailboxId = "synthetic-google-subject";
    const [forecast] = await withMailSearchProgress(ctx.db, party.id, [
      { mailboxId },
    ]);
    expect(forecast?.searches.nextPending.map(({ query }) => query)).toEqual([
      '"urgent shop"',
      '"first shop"',
      '"shared shop"',
    ]);
    expect(forecast?.searches.charges).toEqual({ completed: 0, total: 3 });
    await startMailDiscovery(ctx.db);
    const [first] = await created();
    const listMessages = vi.fn(async () => ({ messages: [] }));
    await listMailDiscovery(ctx.db, first!, ports(gmail({ listMessages })));
    expect(listMessages).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        query: expect.stringContaining('"urgent shop"'),
      }),
    );
  });

  it("queues the second selected search behind an intervening new-mail pass", async () => {
    const party = await connectMailbox();
    await setHistoricalMailImport(ctx.db, false);
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Second Seed",
      orderEmailSenders: ["orders@second.example.test"],
    });
    const result = await advanceMailBackfill(ctx.db, {
      target: {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        mailboxId: "synthetic-google-subject",
      },
      requestedBy: ctx.actor,
      maxQueries: 2,
    });
    expect(result.selectedQueries).toHaveLength(2);
    const first = (await created())[0]!;
    const provider = ports(
      gmail({ listMessages: async () => ({ messages: [] }) }),
    );
    await listMailDiscovery(ctx.db, first, provider);
    await saveMailDiscoveryBatch(ctx.db, first, 0, provider);
    await finishMailDiscovery(ctx.db, first);
    await startMailDiscovery(ctx.db);
    await continueMailDiscovery(ctx.db, first);
    const runs = await created();
    expect(runs).toHaveLength(3);
    expect(await readRun(runs[2]!.runId)).toMatchObject({
      status: "paused",
      input: {
        backfillStep: true,
        scopedQueries: [{ query: result.selectedQueries[1] }],
      },
    });
  });
  describe("a new-mail check behind a full mailbox crawl", () => {
    /** The crawl runs, and the hourly check has queued behind it. */
    const waitBehindCrawl = async () => {
      const { party, params } = await seed({ targeted: false });
      const provider = ports(
        gmail({ listMessages: async () => ({ messages: [] }) }),
      );
      await listMailDiscovery(ctx.db, params, provider);
      await saveMailDiscoveryBatch(ctx.db, params, 0, provider);
      await finishMailDiscovery(ctx.db, params);
      await startMailDiscovery(ctx.db, {
        target: {
          ledgerPartyId: party.id,
          userId: ctx.actor.userId,
          mailboxId: "synthetic-google-subject",
        },
        requestedBy: ctx.actor,
        broad: true,
      });
      const [crawl] = await getDb(ctx.db)
        .select({ runId: run.id })
        .from(run)
        .where(eq(run.status, "running"));
      if (!crawl) throw new Error("Synthetic crawl missing");
      const queue = captureBackgroundQueue();
      await startMailDiscovery(ctx.db);
      const [check] = await getDb(ctx.db)
        .select({ runId: run.id })
        .from(run)
        .where(eq(run.status, "paused"));
      if (!check) throw new Error("Synthetic queued check missing");
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      const step = async () => {
        const { runId, purpose } = queue.runStep(check.runId);
        // The queue holds the message until the Run's recorded deadline.
        const { deferredUntil } = mailboxDiscoveryProgress.parse(
          (await readRun(check.runId)).progress,
        );
        if (deferredUntil) {
          expect(
            await executeRunStepJob(ctx.db, { runId, purpose }),
          ).toMatchObject({ status: "skipped", detail: "deferred" });
          vi.setSystemTime(Date.parse(deferredUntil));
        }
        queue.messages.length = 0;
        return executeRunStepJob(ctx.db, { runId, purpose });
      };
      return { crawl, check, queue, step };
    };

    it("completes by itself once the crawl ends", async () => {
      const { crawl, check, step } = await waitBehindCrawl();
      const queued = { status: "waiting", detail: "mail_admission" };
      expect(await step()).toMatchObject(queued);
      expect(await step()).toMatchObject(queued);
      await getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.id, crawl.runId));
      const gmailProvider = await import("../../repo/gmail/provider");
      vi.spyOn(gmailProvider, "gmailProviderForUser").mockResolvedValue(
        gmail(),
      );
      for (let page = 0; page < 12; page++) {
        if ((await readRun(check.runId)).status === "completed") break;
        expect((await step()).status).toMatch(/^(continued|terminal)$/u);
      }
      expect((await readRun(check.runId)).status).toBe("completed");
    });

    it("is relaunched by the hourly check only after its queue job was lost", async () => {
      const { check, queue } = await waitBehindCrawl();
      queue.messages.length = 0;
      await startMailDiscovery(ctx.db);
      expect(queue.messages).toEqual([]);
      // The harness holds the household clock at midday; only move it on.
      vi.useFakeTimers({
        toFake: ["Date"],
        now: Date.now() + 3 * 60 * 60_000,
      });
      await startMailDiscovery(ctx.db);
      expect(queue.runStep(check.runId)).toBeDefined();
      expect(await created()).toHaveLength(3);
    });
  });
  it.each([
    ["one delivery", 1],
    ["concurrent duplicate deliveries", 2],
  ] as const)(
    "drives a multi-page, multi-batch search to completion through real Run steps with %s",
    async (_label, copies) => {
      const party = await connectMailbox();
      await setHistoricalMailImport(ctx.db, false);
      await advanceMailBackfill(ctx.db, {
        target: {
          ledgerPartyId: party.id,
          userId: ctx.actor.userId,
          mailboxId: "synthetic-google-subject",
        },
        requestedBy: ctx.actor,
        maxQueries: 1,
      });
      const params = (await created())[0]!;
      const pages = [
        Array.from({ length: 7 }, (_, index) => `first-${index}`),
        Array.from({ length: 2 }, (_, index) => `second-${index}`),
      ];
      const [firstPage, secondPage] = pages;
      // The real page work, given this suite's mailbox and classifier.
      const seam = ports(
        gmail({
          listMessages: async ({ pageToken }) =>
            pageToken
              ? { messages: secondPage!.map((id) => ({ id })) }
              : {
                  messages: firstPage!.map((id) => ({ id })),
                  nextPageToken: "page-two",
                },
        }),
      );
      const hosted =
        await import("~/server/workflows/runs/hosted-mail-discovery");
      vi.spyOn(hosted, "advanceHostedMailDiscoveryPage").mockImplementation(
        (db, claim, cursor) =>
          advanceMailDiscoveryPage(db, claim, cursor, seam),
      );
      const queue = captureBackgroundQueue();
      const seen: {
        seq: number;
        pagesDone: number;
        offset: number;
        attempt: number;
      }[] = [];
      for (let step = 0; step < 20; step++) {
        queue.messages.length = 0;
        const outcomes = await Promise.all(
          Array.from({ length: copies }, () =>
            executeRunStepJob(ctx.db, {
              runId: params.runId,
              purpose: "mail_discovery",
              reason: "next_page",
            }),
          ),
        );
        const row = await readRun(params.runId);
        const wakeups = queue.runSteps(params.runId);
        const continuations = outcomes.filter(
          ({ status }) => status === "continued",
        ).length;
        expect(wakeups).toHaveLength(continuations);
        for (const wakeup of wakeups)
          expect(wakeup).toMatchObject({
            purpose: "mail_discovery",
            reason: "next_page",
          });
        if (row.status === "completed") break;
        expect(row.status).toBe("running");
        expect(continuations).toBeGreaterThan(0);
        const progress = mailboxDiscoveryProgress.parse(row.progress);
        // Every save keeps the checkpoint the next delivery starts from.
        expect(progress.discoveryStepCursor).toBeTruthy();
        const seq = progress.discoveryStepSeq ?? 0;
        // A delivery can read the next checkpoint while its twin is finishing.
        expect(seq - (seen.at(-1)?.seq ?? 0)).toBe(continuations);
        seen.push({
          seq,
          pagesDone: progress.pagesDone,
          offset: progress.page?.messageOffset ?? 0,
          attempt: progress.attempt,
        });
      }
      const completed = await readRun(params.runId);
      const expectedIds = pages.flat().sort();
      expect(completed).toMatchObject({
        status: "completed",
        progress: {
          pagesDone: pages.length,
          attempt: params.attempt,
          saved: expectedIds.length,
        },
      });
      const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
      expect(cursor?.coverage?.scoped[0]).toMatchObject({
        completed: true,
        emailCount: expectedIds.length,
      });
      expect(completed.progressEventIds).toEqual([
        ...pages.map((_, index) => `gmail:${params.attempt}:page:${index}`),
        `gmail:${params.attempt}:completed`,
      ]);
      // Two deliveries can finish both batches before we observe the first page.
      const firstBatch = seen.filter(({ seq }) => seq === 2);
      expect(firstBatch.length).toBeGreaterThanOrEqual(copies === 1 ? 1 : 0);
      for (const checkpoint of firstBatch) expect(checkpoint.offset).toBe(5);
      expect(seen.some(({ pagesDone }) => pagesDone === 1)).toBe(true);
      expect(new Set(seen.map(({ attempt }) => attempt))).toEqual(
        new Set([params.attempt]),
      );
      for (const [index, now] of seen.entries()) {
        const before = seen[index - 1];
        if (!before) continue;
        expect(now.pagesDone * 100 + now.offset).toBeGreaterThanOrEqual(
          before.pagesDone * 100 + before.offset,
        );
      }
      const saved = await getDb(ctx.db)
        .select({ messageId: emailTable.messageId })
        .from(emailTable);
      expect(saved.map(({ messageId }) => messageId).sort()).toEqual(
        expectedIds,
      );
      expect(
        await getDb(ctx.db).select({ id: orderMail.id }).from(orderMail),
      ).toHaveLength(expectedIds.length);
    },
  );

  it("credits an original published by a sibling delivery before the batch checkpoint", async () => {
    const { params } = await seed();
    const provider = gmail();
    const twinReading = Promise.withResolvers<void>();
    const originalRetained = Promise.withResolvers<void>();
    const releasePublisher = Promise.withResolvers<void>();
    await listMailDiscovery(ctx.db, params, ports(provider));

    const publisher = saveMailDiscoveryBatch(ctx.db, params, 0, {
      ...ports(
        gmail({
          getMessage: async (id) => {
            await twinReading.promise;
            return provider.getMessage(id);
          },
        }),
      ),
      research: async () => {
        originalRetained.resolve();
        await releasePublisher.promise;
        return [];
      },
    }).finally(() => originalRetained.resolve());
    const twin = saveMailDiscoveryBatch(
      ctx.db,
      params,
      0,
      ports(
        gmail({
          getMessage: async (id) => {
            twinReading.resolve();
            await originalRetained.promise;
            return provider.getMessage(id);
          },
        }),
      ),
    );

    try {
      expect(await twin).toEqual({ kind: "done" });
    } finally {
      twinReading.resolve();
      releasePublisher.resolve();
      await publisher;
    }
    const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
    expect(await readRun(params.runId)).toMatchObject({
      progress: { pagesDone: 1, saved: 1 },
    });
    expect(cursor?.coverage?.scoped[0]).toMatchObject({
      pageToken: "page-two",
      emailCount: 1,
    });
    expect(
      await getDb(ctx.db).select({ id: orderMail.id }).from(orderMail),
    ).toHaveLength(1);
  });

  it.each([
    { relevance: "related", changed: false, saved: 1, unrelated: 0 },
    { relevance: "unrelated", changed: false, saved: 0, unrelated: 1 },
    { relevance: "related", changed: true, saved: 0, unrelated: 0 },
    { relevance: "unrelated", changed: true, saved: 0, unrelated: 0 },
  ] as const)(
    "credits the sibling's $relevance decision after reconciliation (changed bytes: $changed)",
    async ({ relevance, changed, saved, unrelated }) => {
      const { party, params } = await seed();
      const provider = gmail();
      const classifier = await import("../../service/gmail/uncertain-mail");
      vi.spyOn(classifier, "classifyUncertainMailFor").mockReturnValue(
        async (_owner, refs) =>
          refs.map((ref) => ({
            ...ref,
            decision: {
              disposition: "classified",
              relevance,
              kind: "order",
              evidence: [],
            },
          })),
      );
      const seam: DiscoveryPorts = {
        ...ports(provider),
        triage: undefined,
        relevance: undefined,
      };
      await listMailDiscovery(ctx.db, params, seam);
      const { promise: published, resolve: signalPublished } =
        Promise.withResolvers<void>();
      const { promise: twinFetched, resolve: signalTwinFetched } =
        Promise.withResolvers<void>();
      const { promise: reconciled, resolve: signalReconciled } =
        Promise.withResolvers<void>();
      const { promise: release, resolve: releasePublisher } =
        Promise.withResolvers<void>();
      const reposit =
        await import("~/domains/email/server/repo/reconcile-email");
      const reconcile = reposit.reconcileEmail;
      vi.spyOn(reposit, "reconcileEmail").mockImplementationOnce(
        async (...args) => {
          signalPublished();
          await twinFetched;
          try {
            return await reconcile(...args);
          } finally {
            signalReconciled();
            await release;
          }
        },
      );
      const publisher = saveMailDiscoveryBatch(ctx.db, params, 0, seam).finally(
        signalPublished,
      );
      const research = vi.fn(startMailImport);
      try {
        await published;
        const twin = await saveMailDiscoveryBatch(ctx.db, params, 0, {
          ...seam,
          providerForUser: async () =>
            gmail({
              getMessage: async (id) => {
                signalTwinFetched();
                await reconciled;
                const original = await provider.getMessage(id);
                return changed
                  ? {
                      ...original,
                      payload: {
                        mimeType: "text/plain",
                        body: {
                          data: Buffer.from("Different original").toString(
                            "base64url",
                          ),
                        },
                      },
                    }
                  : original;
              },
            }),
          research,
        });
        expect(twin).toEqual({ kind: "done" });
      } finally {
        signalTwinFetched();
        releasePublisher();
        await publisher;
      }
      expect(await readRun(params.runId)).toMatchObject({
        progress: { pagesDone: 1, saved, unrelated },
      });
      const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
      expect(cursor?.coverage?.scoped[0]?.emailCount).toBe(saved);
      const retained = await readRetainedMail(ctx.db, {
        ledgerPartyIds: [party.id],
        mailboxId: "synthetic-google-subject",
      });
      expect(retained.map(({ content }) => content.bodyText)).toEqual(
        relevance === "related" ? ["Your service subscription renewed"] : [],
      );
      expect(
        research.mock.calls.flatMap(([, input]) => input.messageIds),
      ).toEqual(saved ? retained.map(({ id }) => id) : []);
      expect(
        await getDb(ctx.db)
          .select()
          .from(run)
          .where(eq(run.purpose, "mail_import")),
      ).toHaveLength(saved);
    },
  );

  it("settles a first-seen carrier notice and credits it when a twin checkpoints the page", async () => {
    const { params } = await seed();
    const tracking = "9400111111111111111111";
    const provider = gmail({
      listMessages: async () => ({
        messages: [{ id: "carrier" }, { id: "source-one" }],
        nextPageToken: "page-two",
      }),
      getMessage: async (id) =>
        id === "carrier"
          ? {
              id,
              internalDate: "1788220800000",
              payload: {
                mimeType: "text/plain",
                headers: [
                  { name: "From", value: "USPS <auto-reply@usps.com>" },
                  {
                    name: "Subject",
                    value: `USPS® Expected Delivery on Friday, March 27, 2026 arriving by 9:00pm ${tracking}`,
                  },
                ],
                body: {
                  data: Buffer.from(`Tracking ${tracking}`).toString(
                    "base64url",
                  ),
                },
              },
            }
          : gmail().getMessage(id),
    });
    await listMailDiscovery(ctx.db, params, ports(provider));
    const nextOriginal = Promise.withResolvers<void>();
    const releasePublisher = Promise.withResolvers<void>();
    const publisher = saveMailDiscoveryBatch(
      ctx.db,
      params,
      0,
      ports({
        ...provider,
        getMessage: async (id) => {
          if (id === "source-one") {
            nextOriginal.resolve();
            await releasePublisher.promise;
          }
          return provider.getMessage(id);
        },
      }),
    ).finally(() => nextOriginal.resolve());
    const research = vi.fn(startMailImport);
    try {
      await nextOriginal.promise;
      const [carrier] = await getDb(ctx.db).select().from(emailTable);
      expect(carrier).toMatchObject({
        messageId: "carrier",
        status: "completed",
      });
      expect(
        await getDb(ctx.db).select().from(shipmentTrackingKey),
      ).toHaveLength(1);
      expect(
        await saveMailDiscoveryBatch(ctx.db, params, 0, {
          ...ports(provider),
          research,
        }),
      ).toEqual({ kind: "done" });
    } finally {
      releasePublisher.resolve();
      await publisher;
    }
    expect(await readRun(params.runId)).toMatchObject({
      progress: { pagesDone: 1, saved: 2 },
    });
    const [merchant] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.messageId, "source-one"));
    expect(
      research.mock.calls.flatMap(([, input]) => input.messageIds),
    ).toEqual([merchant?.orderMailId]);
    const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
    expect(cursor?.coverage?.scoped[0]?.emailCount).toBe(2);
  });

  it("does not credit the same original when a different Run published it", async () => {
    const { party, params } = await seed();
    const other = await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      trigger: "manual",
      status: "running",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: party.name,
      actorEmail: "other@example.test",
      actorLedgerPartyShortcode: party.shortcode,
    });
    const provider = gmail();
    const publish = ports(provider);
    const seam = ports(
      gmail({
        getMessage: async (messageId) => {
          const outcome = await ingestGmailMessages(ctx.db, provider, {
            ledgerPartyId: party.id,
            mailboxId: "synthetic-google-subject",
            messageIds: [messageId],
            runId: other.id,
            isolatedDiscovery: true,
            triage: publish.triage,
            relevance: publish.relevance,
            storage: publish.storage,
          });
          expect(outcome.saved).toEqual([messageId]);
          return provider.getMessage(messageId);
        },
      }),
    );
    await listMailDiscovery(ctx.db, params, seam);
    expect(await saveMailDiscoveryBatch(ctx.db, params, 0, seam)).toEqual({
      kind: "done",
    });
    expect(await readRun(params.runId)).toMatchObject({
      progress: { pagesDone: 1, saved: 0 },
    });
    const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
    expect(cursor?.coverage?.scoped[0]).toMatchObject({ emailCount: 0 });
  });

  it.each(["deleted", "excluded"] as const)(
    "credits a sibling's %s message when both deliveries see the removal",
    async (removed) => {
      const { params } = await seed();
      const base = gmail({
        listMessages: async () => ({
          messages: [{ id: "removed" }, { id: "source-one" }],
        }),
      });
      const getMessage: GmailProvider["getMessage"] = async (id) => {
        if (id !== "removed") return base.getMessage(id);
        if (removed === "deleted")
          throw new GmailApiError({ status: 404, message: "Not found" });
        return { ...(await base.getMessage(id)), labelIds: ["TRASH"] };
      };
      await listMailDiscovery(ctx.db, params, ports(base));
      const twinReading = Promise.withResolvers<void>();
      const removalPublished = Promise.withResolvers<void>();
      const releasePublisher = Promise.withResolvers<void>();
      const publisher = saveMailDiscoveryBatch(
        ctx.db,
        params,
        0,
        ports({
          ...base,
          getMessage: async (id) => {
            if (id === "removed") await twinReading.promise;
            else {
              removalPublished.resolve();
              await releasePublisher.promise;
            }
            return getMessage(id);
          },
        }),
      ).finally(() => removalPublished.resolve());
      try {
        expect(
          await saveMailDiscoveryBatch(
            ctx.db,
            params,
            0,
            ports({
              ...base,
              getMessage: async (id) => {
                if (id === "removed") {
                  twinReading.resolve();
                  await removalPublished.promise;
                }
                return getMessage(id);
              },
            }),
          ),
        ).toEqual({ kind: "done" });
      } finally {
        twinReading.resolve();
        releasePublisher.resolve();
        await publisher;
      }
      expect(await readRun(params.runId)).toMatchObject({
        progress: { pagesDone: 1, [removed]: 1 },
      });
    },
  );

  it("keeps recovery metadata through batch saves and refuses a save whose offset moved", async () => {
    const { params } = await seed();
    const ids = Array.from({ length: 11 }, (_, index) => `kept-${index}`);
    const provider = ports(
      gmail({
        listMessages: async () => ({ messages: ids.map((id) => ({ id })) }),
      }),
    );
    await listMailDiscovery(ctx.db, params, provider);
    const metadata = {
      memberRequestedAt: "2026-01-15T20:00:00.000Z",
      orphanRecoveryForUpdatedAt: "2026-01-15T19:00:00.000000Z",
      orphanRecoveryGraceUntil: "2026-01-15T20:30:00.000Z",
      discoveryStepCursor: { phase: "save", index: 0, more: false },
      discoveryStepSeq: 4,
    };
    await getDb(ctx.db)
      .update(run)
      .set({
        progress: sql`${run.progress} || ${JSON.stringify(metadata)}::jsonb`,
      })
      .where(eq(run.id, runEntityId.parse(params.runId)));
    const progress = async () =>
      mailboxDiscoveryProgress.parse((await readRun(params.runId)).progress);

    expect(
      await saveMailDiscoveryBatch(ctx.db, params, 0, provider),
    ).toMatchObject({ kind: "more" });
    expect(await progress()).toMatchObject({
      ...metadata,
      page: { messageOffset: 5 },
    });

    // A twin finishes the same batch while this one is still reading Gmail.
    const slow = ports(
      gmail({
        getMessage: async (id) => {
          await getDb(ctx.db)
            .update(run)
            .set({
              progress: sql`jsonb_set(${run.progress}, '{page,messageOffset}', '10'::jsonb)`,
            })
            .where(eq(run.id, runEntityId.parse(params.runId)));
          return gmail().getMessage(id);
        },
      }),
    );
    expect(await saveMailDiscoveryBatch(ctx.db, params, 0, slow)).toMatchObject(
      { kind: "stopped" },
    );
    expect(await progress()).toMatchObject({
      ...metadata,
      page: { messageOffset: 10 },
    });

    await saveMailDiscoveryBatch(ctx.db, params, 0, provider);
    const finished = await progress();
    expect(finished).toMatchObject({ ...metadata, pagesDone: 1 });
    expect(finished.page).toBeUndefined();
  });

  it.each([
    ["other messages", "{page,messageIds}", ["relisted-one"]],
    [
      "the same messages at another position",
      "{page,nextCoverage,scoped,0,pageToken}",
      "relisted-page",
    ],
  ])(
    "never lets a stale delivery replace a page relisted with %s",
    async (_label, path, value) => {
      const { params } = await seed();
      await listMailDiscovery(ctx.db, params, ports(gmail()));
      const progress = async () => (await readRun(params.runId)).progress;
      const before = mailboxDiscoveryProgress.parse(await progress());
      const [cursorBefore] = await getDb(ctx.db).select().from(mailboxCursor);

      let relisted: unknown;
      const stale = ports(
        gmail({
          getMessage: async (id) => {
            // A twin relists the page under the same index and offset.
            await getDb(ctx.db)
              .update(run)
              .set({
                progress: sql`jsonb_set(${run.progress}, ${path}::text[], ${JSON.stringify(value)}::jsonb)`,
              })
              .where(eq(run.id, runEntityId.parse(params.runId)));
            relisted = await progress();
            return gmail().getMessage(id);
          },
        }),
      );
      expect(await saveMailDiscoveryBatch(ctx.db, params, 0, stale)).toEqual({
        kind: "stopped",
      });

      // The delivery had an original to save, which is what replaced the page.
      expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(1);
      const after = mailboxDiscoveryProgress.parse(await progress());
      expect(after.pagesDone).toBe(before.pagesDone);
      expect(after.page?.messageOffset).toBe(before.page?.messageOffset);
      expect(after.page).not.toEqual(before.page);
      expect(await progress()).toEqual(relisted);
      expect((await getDb(ctx.db).select().from(mailboxCursor))[0]).toEqual(
        cursorBefore,
      );
    },
  );

  it("checks the frozen batch before admitting originals retained by earlier batches", async () => {
    const { params } = await seed();
    const provider = gmail({
      listMessages: async () => ({
        messages: Array.from({ length: 6 }, (_, index) => ({
          id: `source-${index}`,
        })),
      }),
    });
    await listMailDiscovery(ctx.db, params, ports(provider));
    expect(
      await saveMailDiscoveryBatch(ctx.db, params, 0, ports(provider)),
    ).toEqual({
      kind: "more",
    });
    const research = vi.fn(startMailImport);
    const stale = gmail({
      getMessage: async (id) => {
        await getDb(ctx.db)
          .update(run)
          .set({
            progress: sql`${run.progress} #- '{page}'::text[]`,
          })
          .where(eq(run.id, params.runId));
        return { ...(await provider.getMessage(id)), labelIds: ["SENT"] };
      },
    });
    expect(
      await saveMailDiscoveryBatch(ctx.db, params, 0, {
        ...ports(stale),
        research,
      }),
    ).toEqual({ kind: "stopped" });
    expect(research).not.toHaveBeenCalled();
  });

  it("stops a late candidate preview after a twin completes the discovery Run", async () => {
    const { params } = await seed();
    const seam = ports(
      gmail({
        listMessages: async () => ({ messages: [{ id: "source-one" }] }),
      }),
    );
    await listMailDiscovery(ctx.db, params, seam);
    const runtime =
      await import("../../service/gmail/candidate-extraction-runtime");
    const choose = runtime.productionCandidateChoice;
    const preview = vi
      .spyOn(runtime, "productionCandidateChoice")
      .mockImplementationOnce(async (...args) => {
        expect(await saveMailDiscoveryBatch(ctx.db, params, 0, seam)).toEqual({
          kind: "done",
        });
        await finishMailDiscovery(ctx.db, params);
        return choose(...args);
      });
    expect(await saveMailDiscoveryBatch(ctx.db, params, 0, seam)).toEqual({
      kind: "stopped",
    });
    expect(preview).toHaveBeenCalled();
    expect(await readRun(params.runId)).toMatchObject({
      status: "completed",
      progress: { pagesDone: 1, saved: 1 },
    });
  });

  it("credits broad discovery's compact unrelated message through a twin checkpoint", async () => {
    const party = await connectMailbox({ targeted: false });
    await startMailDiscovery(ctx.db, {
      broad: true,
      requestedBy: ctx.actor,
      target: {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        mailboxId: "synthetic-google-subject",
      },
    });
    const [params] = await created();
    if (!params) throw new Error("Synthetic broad Run missing");
    const provider = gmail({
      getMessage: async (id) => ({
        id,
        payload: {
          mimeType: "text/plain",
          headers: [{ name: "From", value: "email@email.monarch.com" }],
          body: {
            data: Buffer.from("Synthetic account alert").toString("base64url"),
          },
        },
      }),
    });
    const seam: DiscoveryPorts = { providerForUser: async () => provider };
    await listMailDiscovery(ctx.db, params, seam);
    const acquisition = await import("../../repo/gmail/admitted-source");
    const publish = acquisition.publishHistoryAcquisitionBatch;
    const committed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(
      acquisition,
      "publishHistoryAcquisitionBatch",
    ).mockImplementationOnce(async (...args) => {
      const result = await publish(...args);
      committed.resolve();
      await release.promise;
      return result;
    });
    const publisher = saveMailDiscoveryBatch(ctx.db, params, 0, seam).finally(
      () => committed.resolve(),
    );
    try {
      await committed.promise;
      expect(await saveMailDiscoveryBatch(ctx.db, params, 0, seam)).toEqual({
        kind: "done",
      });
    } finally {
      release.resolve();
      await publisher;
    }
    expect(await readRun(params.runId)).toMatchObject({
      progress: { pagesDone: 1, saved: 0, unrelated: 1 },
    });
    expect(await getDb(ctx.db).select().from(emailTable)).toEqual([]);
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
    // Connecting Google alone leaves the mailbox unread by scheduled sweeps.
    expect(await startMailDiscovery(ctx.db)).toEqual({
      started: 0,
      running: 1,
    });
    expect(await created()).toHaveLength(1);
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

  it("checkpoints a mixed page after a changed refetch without replacing the held original", async () => {
    const { party, params } = await seed();
    const mailboxId = "synthetic-google-subject";
    let refetch = false;
    const base = gmail();
    const provider = gmail({
      listMessages: async ({ pageToken }) =>
        pageToken
          ? { messages: [{ id: "source-one" }, { id: "source-two" }] }
          : { messages: [{ id: "source-one" }], nextPageToken: "page-two" },
      getMessage: async (id) => {
        const message = await base.getMessage(id);
        if (!refetch || id !== "source-one") return message;
        return {
          ...message,
          payload: {
            ...message.payload,
            body: {
              data: Buffer.from("Changed synthetic receipt").toString(
                "base64url",
              ),
            },
          },
        };
      },
    });
    const seam = { ...ports(provider), research: startMailImport };
    await listMailDiscovery(ctx.db, params, seam);
    await saveMailDiscoveryBatch(ctx.db, params, 0, seam);
    const [held] = await getDb(ctx.db).select().from(emailTable);
    if (!held?.runId)
      throw new Error("Synthetic import did not admit the first source");
    const retained = () =>
      readRetainedMail(ctx.db, {
        ledgerPartyIds: [party.id],
        mailboxId,
        messageId: "source-one",
      });
    const originals = await retained();
    expect(originals).toHaveLength(1);

    refetch = true;
    await listMailDiscovery(ctx.db, params, seam);
    // Force a retry after evidence publication but before admission or coverage advances.
    await expect(
      saveMailDiscoveryBatch(ctx.db, params, 1, {
        ...seam,
        research: async () => {
          throw new Error("Synthetic admission interrupted");
        },
      }),
    ).rejects.toThrow("Synthetic admission interrupted");
    expect(
      mailboxDiscoveryProgress.parse((await readRun(params.runId)).progress)
        .pagesDone,
    ).toBe(1);
    expect(await saveMailDiscoveryBatch(ctx.db, params, 1, seam)).toEqual({
      kind: "done",
    });
    expect(await saveMailDiscoveryBatch(ctx.db, params, 1, seam)).toEqual({
      kind: "done",
    });
    await finishMailDiscovery(ctx.db, params);

    const completed = await readRun(params.runId);
    expect(completed).toMatchObject({
      status: "completed",
      progress: { pagesDone: 2, saved: 2 },
    });
    const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
    expect(cursor?.coverage?.scoped[0]).toMatchObject({
      completed: true,
      emailCount: 2,
    });
    const audit = await readDiscoveryEmailAudit(
      ctx.db,
      completed,
      mailboxId,
      true,
      { cursor: 0, limit: 10 },
    );
    expect(
      audit.items
        .filter(({ id }) => id === held.shortcode)
        .map(({ outcome, classification, sourceChecksum }) => ({
          outcome,
          classification,
          sourceChecksum,
        })),
    ).toEqual([
      {
        outcome: "classified",
        classification: "related",
        sourceChecksum: held.checksum,
      },
      {
        outcome: "changed",
        classification: null,
        sourceChecksum: held.checksum,
      },
    ]);
    expect(await retained()).toEqual(originals);
    expect(
      await readMailRunRoster(getDb(ctx.db), runEntityId.parse(held.runId)),
    ).toEqual([
      expect.objectContaining({
        orderMailId: held.orderMailId,
        checksum: held.checksum,
        owned: true,
        unchanged: true,
      }),
    ]);
    const [next] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.messageId, "source-two"));
    expect(next).toMatchObject({
      classification: "related",
      status: "researching",
    });
    expect(next?.runId).toEqual(expect.any(String));
    expect(next?.runId).not.toBe(held.runId);
    expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(2);
  });

  it("relists a frozen page when its cursor disappears", async () => {
    const { params } = await seed();
    const seam = ports(gmail());
    await listMailDiscovery(ctx.db, params, seam);
    await getDb(ctx.db).delete(mailboxCursor);

    expect(await saveMailDiscoveryBatch(ctx.db, params, 0, seam)).toEqual({
      kind: "relist",
    });
    expect(await getDb(ctx.db).select().from(mailboxCursor)).toEqual([]);
    const progress = mailboxDiscoveryProgress.parse(
      (await readRun(params.runId)).progress,
    );
    expect(progress).toMatchObject({ phase: "listing", pagesDone: 0 });
    expect(progress.page).toBeUndefined();
  });

  it("merges a frozen page with cursor progress committed while it waits for the lock", async () => {
    const { params } = await seed();
    const seam = ports(
      gmail({ listMessages: async () => ({ nextPageToken: "page-two" }) }),
    );
    await listMailDiscovery(ctx.db, params, seam);
    const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
    if (!cursor?.coverage) throw new Error("Synthetic cursor missing");
    const { coverage } = cursor;
    const history = {
      historyId: "160",
      pageToken: null,
      targetHistoryId: null,
    };
    const release = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<number>();
    const holder = withTransactionDatabase(ctx.db, async (tx) => {
      const [backend] = (
        await getDb(tx).execute<{ pid: number }>(
          sql`SELECT pg_backend_pid() AS pid`,
        )
      ).rows;
      if (!backend) throw new Error("Synthetic cursor writer backend missing");
      await getDb(tx)
        .update(mailboxCursor)
        .set({
          coverage: { ...coverage, history },
          historyId: history.historyId,
        })
        .where(eq(mailboxCursor.id, cursor.id));
      ready.resolve(backend.pid);
      await release.promise;
    });
    void holder.catch(ready.reject);
    const pending = ready.promise.then(() =>
      saveMailDiscoveryBatch(ctx.db, params, 0, seam),
    );
    void pending.catch(() => {});
    try {
      const pid = await ready.promise;
      await expect
        .poll(
          async () => {
            const [state] = (
              await getDb(ctx.db).execute<{ waiting: boolean }>(sql`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND ${pid} = ANY(pg_blocking_pids(pid))
            ) AS waiting`)
            ).rows;
            return state?.waiting;
          },
          { timeout: 5_000 },
        )
        .toBe(true);
    } finally {
      release.resolve();
      await Promise.allSettled([holder, pending]);
    }
    await holder;
    expect(await pending).toEqual({ kind: "done" });
    expect((await getDb(ctx.db).select().from(mailboxCursor))[0]).toMatchObject(
      {
        historyId: history.historyId,
        lastPolledAt: expect.any(Date),
        coverage: { history, scoped: [{ pageToken: "page-two" }] },
      },
    );
  });

  it.each(["rollback", "disconnect"] as const)(
    "retries a frozen page after checkpoint %s",
    async (failure) => {
      const { params } = await seed();
      const provider = gmail();
      const seam = ports(provider);
      const listMessages = vi.spyOn(provider, "listMessages");
      await listMailDiscovery(ctx.db, params, seam);
      const [cursorBefore] = await getDb(ctx.db).select().from(mailboxCursor);
      const fail = vi
        .spyOn(runProgress, "recordRunProgress")
        .mockImplementationOnce(async (tx) => {
          const [updated] = await getDb(tx).select().from(mailboxCursor);
          expect(updated?.coverage?.scoped[0]?.pageToken).toBe("page-two");
          if (failure === "disconnect")
            await getDb(tx).execute(
              sql`SELECT pg_terminate_backend(pg_backend_pid())`,
            );
          throw new Error("Synthetic checkpoint rollback");
        });
      const matchesFailure =
        failure === "disconnect"
          ? isTransientConnectionError
          : (error: unknown) =>
              error instanceof Error &&
              error.message === "Synthetic checkpoint rollback";
      await expect(
        saveMailDiscoveryBatch(ctx.db, params, 0, seam),
      ).rejects.toSatisfy(matchesFailure);
      expect(fail).toHaveBeenCalledOnce();
      expect((await getDb(ctx.db).select().from(mailboxCursor))[0]).toEqual(
        cursorBefore,
      );
      expect((await readRun(params.runId)).progress).toMatchObject({
        pagesDone: 0,
        page: { messageIds: ["source-one"] },
      });

      expect(await saveMailDiscoveryBatch(ctx.db, params, 0, seam)).toEqual({
        kind: "done",
      });
      expect(await saveMailDiscoveryBatch(ctx.db, params, 0, seam)).toEqual({
        kind: "done",
      });
      expect(listMessages).toHaveBeenCalledOnce();
      expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(1);
      const [saved] = await getDb(ctx.db).select().from(mailboxCursor);
      expect(saved?.coverage?.scoped[0]).toMatchObject({
        pageToken: "page-two",
        messageCount: 1,
        emailCount: 1,
      });
      expect((await readRun(params.runId)).progress).toMatchObject({
        pagesDone: 1,
      });
    },
  );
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
  it.each(["terminal", "cancelled"] as const)(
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
          .set({
            status: "failed",
            failureCode: "mail_discovery_connection_failed",
          })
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
      await import("~/domains/purchase-import/server/repo/mail-import-run");
    const seam = { ...ports(provider), research: startMailImport };
    expect(await listMailDiscovery(ctx.db, state.params, seam)).toMatchObject({
      more: true,
    });
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "cancelled", failureCode: "run_cancelled" })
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

  it("pauses authorization and returns stopped when the checkpoint transaction rejects with GmailAuthorizationError", async () => {
    const { params } = await seed({ targeted: false });
    const seam = ports(gmail());
    await listMailDiscovery(ctx.db, params, seam);
    vi.spyOn(runProgress, "recordRunProgress").mockRejectedValueOnce(
      new GmailAuthorizationError("Synthetic revoked auth during checkpoint"),
    );
    await expect(
      saveMailDiscoveryBatch(ctx.db, params, 0, seam),
    ).resolves.toEqual({ kind: "stopped" });
    expect((await readRun(params.runId)).status).toBe("paused_auth");
  });

  it("does not increment deleted progress when a page with message_deleted events relists", async () => {
    const { params } = await seed({ targeted: false });
    const seam = ports(
      gmail({
        listHistory: async () => ({
          historyId: "125",
          history: [
            {
              id: "120",
              messagesDeleted: [{ message: { id: "deleted-synthetic-1" } }],
            },
          ],
        }),
      }),
    );
    await listMailDiscovery(ctx.db, params, seam);
    await getDb(ctx.db).delete(mailboxCursor);

    expect(await saveMailDiscoveryBatch(ctx.db, params, 0, seam)).toEqual({
      kind: "relist",
    });
    const progress = mailboxDiscoveryProgress.parse(
      (await readRun(params.runId)).progress,
    );
    expect(progress.deleted).toBe(0);
    expect(progress.pagesDone).toBe(0);
  });

  it("skips creating a zero-work new_mail Run when jsonb-normalized coverage matches canonically", async () => {
    const { params } = await seed({ targeted: true });
    const empty = ports(
      gmail({
        listMessages: async () => ({ messages: [] }),
        listHistory: async () => ({ historyId: "110" }),
      }),
    );
    await listMailDiscovery(ctx.db, params, empty);
    await saveMailDiscoveryBatch(ctx.db, params, 0, empty);
    await finishMailDiscovery(ctx.db, params);
    // Mark all scoped queries completed so only a zero-work new_mail check remains.
    const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
    if (!cursor?.coverage) throw new Error("Synthetic cursor missing");
    await getDb(ctx.db)
      .update(mailboxCursor)
      .set({
        coverage: {
          ...cursor.coverage,
          scoped: cursor.coverage.scoped.map((query) => ({
            ...query,
            completed: true,
            pageToken: null,
          })),
        },
      })
      .where(eq(mailboxCursor.id, cursor.id));
    const beforeCount = (await created()).length;

    const launch = await startMailDiscovery(ctx.db, {
      skipZeroWorkNewMail: true,
      providerForUser: empty.providerForUser,
    });
    expect(launch.started).toBe(0);
    expect(await created()).toHaveLength(beforeCount);
  });
});
