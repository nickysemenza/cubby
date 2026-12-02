/** Plausible failures: baseline capture follows listing; pages checkpoint before
 * source/Mail import dispatch; interrupted pages duplicate sources; retries replay a
 * changed manifest; revoked auth becomes negative; stale attempts move coverage;
 * bounded passes wait a day instead of scheduling the next durable pass;
 * targeted search falls through to whole-mailbox history or searches a Vendor
 * name; completed coverage keeps chaining passes; one mailbox starves another. */
import {
  runEntityId,
  runShortcode,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import {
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
import { getDb } from "~/server/db/helpers/core";
import { ask as askTable, kernelPass } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  mailboxCursor,
  email as emailTable,
  orderMail,
  orderMailAttachment,
  run,
  runOperation,
  vendor,
} from "~/server/db/schema";
import { readRetainedMail } from "~/server/domains/mail/repo/retained-mail";
import { setMailImport } from "~/server/domains/purchase-import/repo/mail-import-settings";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  authorizeMailClassificationBatch,
  consumeMailClassificationTicket,
} from "~/server/domains/run/repo/paid-send";
import { readRunPass } from "~/server/domains/run/repo/run-execution";
import { machineryHandlers } from "~/server/domains/work/operations/machinery.server";
import { systemPrincipal } from "~/server/http/authenticate";
import { createKernel, defineModule } from "~/server/kernel/api";
import { controlWorkflowRun } from "~/server/workflows/runs/control";
import { launchWorkflowRun } from "~/server/workflows/runs/lifecycle";
import { withRunPassFixture } from "~/server/workflows/runs/pass.fixtures";

import { GmailAuthorizationError } from "../../repo/gmail/tokens";
import type { GmailProvider } from "../../repo/gmail/types";
import { startMailImport } from "../../repo/mail-import-run";
import {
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
    const policy = {
      automaticLimitCents: 100,
      window: new Date().toISOString(),
      fence: async () => undefined,
      hasFunding: async () => true,
      checkFunding: vi.fn(async () => undefined),
    };
    const cheap = { model: "gpt-test", maxCostUsd: 0.4 };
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
          hasFunding: async (_tx, total) => total <= 0.99,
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
    ).toBe(true);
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
    ).toBe(true);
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
    ).resolves.toBe(true);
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
    ).toBe(true);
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
        ).toEqual(mixed ? [9] : [8, 1]);
      } finally {
        bind.mockRestore();
      }
    },
  );

  it("previews one union of Gmail matches without importing or changing the mailbox queue", async () => {
    await seed();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Preview Vendor",
      website: "https://preview.example.test",
      orderEmailSenders: ["orders@preview.example.test"],
    });
    const { previewControlledMailMatches } =
      await import("./controlled-import");
    const providers =
      await import("~/server/domains/purchase-import/repo/gmail/provider");
    const listMessages = vi
      .fn<GmailProvider["listMessages"]>()
      .mockResolvedValueOnce({ messages: [{ id: "one" }, { id: "two" }] })
      .mockResolvedValueOnce({
        messages: [{ id: "one" }],
        nextPageToken: "more",
        resultSizeEstimate: 105,
      })
      .mockResolvedValueOnce({
        messages: [{ id: "one" }, { id: "two" }],
        nextPageToken: "more",
        resultSizeEstimate: 1,
      })
      .mockResolvedValueOnce({ nextPageToken: "more" })
      .mockResolvedValueOnce({});
    const provider = vi
      .spyOn(providers, "gmailProviderForUser")
      .mockResolvedValue(gmail({ listMessages }));
    const input = {
      mailboxId: "synthetic-google-subject",
      vendorId: vendorShortcode.parse(seller.shortcode),
      from: "2026-03-08",
      to: "2026-03-08",
    };
    const preview = await previewControlledMailMatches(
      ctx.db,
      ctx.actor,
      input,
    );
    expect(preview).toMatchObject({ matchedMessages: 2, approximate: false });
    expect(listMessages).toHaveBeenCalledWith({
      query: `((("example.test") OR (from:orders@preview.example.test)) after:${Date.parse("2026-03-08T08:00:00Z") / 1000 - 1} before:${Date.parse("2026-03-09T07:00:00Z") / 1000}) -in:spam -in:trash`,
      maxResults: 100,
    });
    expect(
      await previewControlledMailMatches(ctx.db, ctx.actor, input),
    ).toMatchObject({ matchedMessages: 105, approximate: true });
    expect(
      await previewControlledMailMatches(ctx.db, ctx.actor, input),
    ).toMatchObject({ matchedMessages: 2, approximate: true });
    expect(
      await previewControlledMailMatches(ctx.db, ctx.actor, input),
    ).toMatchObject({ matchedMessages: null, approximate: true });
    expect(
      await previewControlledMailMatches(ctx.db, ctx.actor, input),
    ).toMatchObject({ matchedMessages: 0, approximate: false });
    await expect(
      previewControlledMailMatches(ctx.db, ctx.actor, {
        ...input,
        mailboxId: "another-member-mailbox",
      }),
    ).rejects.toThrow("not connected to this member");
    expect(provider).toHaveBeenCalledTimes(5);
    expect(await created()).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(emailTable)).toEqual([]);
    provider.mockRestore();
  });
  it("finishes active discovery before the selected Vendor, keeps other cursors, and never lists mailbox history for the control", async () => {
    const state = await seed();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Selected Vendor",
      orderEmailSenders: ["orders@selected.example.test"],
    });
    const { startControlledMailImport } = await import("./controlled-import");
    const control = await startControlledMailImport(ctx.db, ctx.actor, {
      mailboxId: "synthetic-google-subject",
      vendorId: vendorShortcode.parse(seller.shortcode),
    });
    expect(control.state).toBe("queued");
    expect((await readRun(state.params.runId)).status).toBe("running");
    expect(await created()).toHaveLength(1);
    // The active Run retains and commits its current work before the control starts.
    const original = ports(
      gmail({ listHistory: async () => ({ historyId: "110" }) }),
    );
    await listMailDiscovery(ctx.db, state.params, original);
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, original);
    await finishMailDiscovery(ctx.db, state.params);
    await continueMailDiscovery(ctx.db, state.params);
    const selected = (await created())[1];
    if (!selected) throw new Error("Controlled discovery was not launched");
    const listMessages = vi
      .fn<GmailProvider["listMessages"]>()
      .mockResolvedValueOnce({
        messages: [],
        nextPageToken: "selected-page-two",
      })
      .mockResolvedValueOnce({ messages: [] });
    const listHistory = vi.fn<GmailProvider["listHistory"]>();
    const seam = ports(gmail({ listMessages, listHistory }));
    expect(await listMailDiscovery(ctx.db, selected, seam)).toEqual({
      kind: "listed",
      more: true,
    });
    await saveMailDiscoveryBatch(ctx.db, selected, 0, seam);
    expect(await listMailDiscovery(ctx.db, selected, seam)).toEqual({
      kind: "listed",
      more: false,
    });
    await saveMailDiscoveryBatch(ctx.db, selected, 1, seam);
    await finishMailDiscovery(ctx.db, selected);
    await continueMailDiscovery(ctx.db, selected);
    expect(listHistory).not.toHaveBeenCalled();
    expect(listMessages.mock.calls.map(([request]) => request)).toEqual([
      {
        query: "(from:orders@selected.example.test) -in:spam -in:trash",
        maxResults: 25,
      },
      {
        query: "(from:orders@selected.example.test) -in:spam -in:trash",
        maxResults: 25,
        pageToken: "selected-page-two",
      },
    ]);
    const { loadGmailCursor } = await import("../../repo/gmail/persistence");
    const cursor = await loadGmailCursor(ctx.db, {
      ledgerPartyId: state.party.id,
      mailboxId: "synthetic-google-subject",
    });
    expect(cursor.coverage?.history.historyId).toBe("100");
    expect(cursor.coverage?.scoped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          query: "from:orders@seed.example.test",
          completed: false,
        }),
        expect.objectContaining({
          query: "from:orders@selected.example.test",
          completed: true,
          messageCount: 0,
        }),
      ]),
    );
    expect(await created()).toHaveLength(2);
    const { mailImportEnabled } =
      await import("../../repo/mail-import-settings");
    expect(await mailImportEnabled(ctx.db, "synthetic-google-subject")).toBe(
      false,
    );
  });
  it("finds new selected mail after canonical search completion without rewinding mailbox coverage", async () => {
    const state = await seed();
    const initial = ports(
      gmail({ listMessages: async () => ({ messages: [] }) }),
    );
    await listMailDiscovery(ctx.db, state.params, initial);
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, initial);
    await finishMailDiscovery(ctx.db, state.params);
    const [before] = await getDb(ctx.db).select().from(mailboxCursor);
    const canonical = before?.coverage?.scoped[0];
    if (!before?.coverage || !canonical)
      throw new Error("Synthetic canonical search has no coverage");
    expect(canonical.completed).toBe(true);
    const [initialRun] = await getDb(ctx.db)
      .select({ shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, state.params.runId));
    expect(canonical.runId).toBe(initialRun?.shortcode);
    const unrelated = {
      key: "merchant:synthetic-unrelated",
      query: '"SYNTHETIC UNRELATED"',
      pageToken: "unrelated-query-page",
      completed: false,
      messageCount: 3,
    };
    // Retain historical positions from other lanes while this member requests
    // a new scan of just one already-completed Vendor search.
    const baseline = {
      ...before.coverage,
      broad: { pageToken: "unrelated-broad-page", completed: false },
      history: {
        historyId: "100",
        pageToken: "unrelated-history-page",
        targetHistoryId: "140",
      },
      scoped: [...before.coverage.scoped, unrelated],
    };
    await getDb(ctx.db)
      .update(mailboxCursor)
      .set({ coverage: baseline })
      .where(eq(mailboxCursor.id, before.id));
    const [seller] = await getDb(ctx.db)
      .select()
      .from(vendor)
      .where(eq(vendor.name, "Synthetic Seed Vendor"));
    if (!seller) throw new Error("Synthetic canonical Vendor missing");
    const { startControlledMailImport } = await import("./controlled-import");
    const request = await startControlledMailImport(ctx.db, ctx.actor, {
      mailboxId: "synthetic-google-subject",
      vendorId: vendorShortcode.parse(seller.shortcode),
    });
    const selected = (await created())[1];
    if (!selected) throw new Error("Synthetic fresh controlled scan missing");
    const listMessages = vi
      .fn<GmailProvider["listMessages"]>()
      .mockResolvedValue({
        messages: [{ id: "synthetic-new-selected-original" }],
      });
    const listHistory = vi.fn<GmailProvider["listHistory"]>();
    const provider = gmail({
      listMessages,
      listHistory,
      getMessage: async (id) => ({
        id,
        internalDate: "1788220800000",
        payload: {
          mimeType: "text/plain",
          headers: [{ name: "From", value: "orders@seed.example.test" }],
          body: {
            data: Buffer.from(
              "Your order receipt: synthetic item $24",
            ).toString("base64url"),
          },
        },
      }),
    });
    const seam = { ...ports(provider), research: startMailImport };
    expect(await listMailDiscovery(ctx.db, selected, seam)).toEqual({
      kind: "listed",
      more: false,
    });
    const frozen = mailboxDiscoveryProgress.parse(
      (await readRun(selected.runId)).progress,
    ).page;
    if (!frozen?.scopedKey)
      throw new Error("Synthetic controlled page missing");
    // A frozen page keeps only its own query: advance the cursor's full
    // coverage so the other selected queries must survive the rebase.
    const [cursor] = await getDb(ctx.db)
      .select()
      .from(mailboxCursor)
      .where(eq(mailboxCursor.id, before.id));
    if (!cursor?.coverage) throw new Error("Synthetic mailbox cursor missing");
    const selectedAdvanced = {
      ...cursor.coverage,
      scoped: cursor.coverage.scoped.map((query) =>
        query.key === frozen.scopedKey
          ? { ...query, pageToken: "newer-selected-page" }
          : query,
      ),
    };
    await getDb(ctx.db)
      .update(mailboxCursor)
      .set({ coverage: selectedAdvanced })
      .where(eq(mailboxCursor.id, before.id));
    await expect(
      saveMailDiscoveryBatch(ctx.db, selected, 0, seam),
    ).rejects.toThrow("Mailbox page coverage changed before checkpoint");
    expect(
      (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage,
    ).toEqual(selectedAdvanced);
    // Another pass can prune this failed control's unfinished query and move
    // unrelated coverage before its frozen page is retried.
    const advanced = {
      ...baseline,
      history: { historyId: "160", pageToken: null, targetHistoryId: null },
      scoped: baseline.scoped.map((query) =>
        query.key === unrelated.key
          ? { ...query, pageToken: "newer-unrelated-page", messageCount: 7 }
          : query,
      ),
    };
    await getDb(ctx.db)
      .update(mailboxCursor)
      .set({ coverage: advanced })
      .where(eq(mailboxCursor.id, before.id));
    await saveMailDiscoveryBatch(ctx.db, selected, 0, seam);
    await saveMailDiscoveryBatch(ctx.db, selected, 0, seam);
    await finishMailDiscovery(ctx.db, selected);
    await continueMailDiscovery(ctx.db, selected);
    expect(listMessages).toHaveBeenCalledExactlyOnceWith({
      query: "(from:orders@seed.example.test) -in:spam -in:trash",
      maxResults: 25,
    });
    expect(listHistory).not.toHaveBeenCalled();
    const [after] = await getDb(ctx.db).select().from(mailboxCursor);
    expect(after?.coverage?.broad).toEqual(baseline.broad);
    expect(after?.coverage?.history).toEqual(advanced.history);
    expect(
      after?.coverage?.scoped.find((query) => query.key === canonical.key),
    ).toEqual(canonical);
    expect(
      after?.coverage?.scoped.find((query) => query.key === unrelated.key),
    ).toEqual(advanced.scoped.find((query) => query.key === unrelated.key));
    const refreshed = after?.coverage?.scoped.find((query) =>
      query.key.startsWith(`${canonical.key}:controlled:`),
    );
    expect(refreshed).toMatchObject({
      query: canonical.query,
      completed: true,
      messageCount: 1,
      emailCount: 1,
    });
    const [child] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.parentRunId, selected.runId));
    expect(child).toMatchObject({
      purpose: "mail_import",
      vendorId: seller.id,
      status: "running",
    });
    const { readMailCoverage } =
      await import("~/server/domains/purchase-import/repo/gmail/mail-coverage");
    const { resolveVendorNames } =
      await import("~/server/domains/vendor/repo/vendor");
    const currentCoverage = await readMailCoverage(
      ctx.db,
      ctx.actor.userId,
      resolveVendorNames,
    );
    expect(
      currentCoverage.rows.find((row) => row.vendorId === seller.shortcode),
    ).toMatchObject({
      state: "matches_found",
      scanned: 1,
      retained: 1,
      controlledRun: {
        status: "completed",
        imports: { running: 1, completed: 0 },
      },
      queue: { state: "running" },
    });
    // Normal discovery can prune request-only cursor entries; the completed
    // all-history Run still proves coverage, but never invents a zero total.
    await getDb(ctx.db)
      .update(mailboxCursor)
      .set({ coverage: baseline })
      .where(eq(mailboxCursor.id, before.id));
    const prunedCoverage = await readMailCoverage(
      ctx.db,
      ctx.actor.userId,
      resolveVendorNames,
    );
    const prunedRow = prunedCoverage.rows.find(
      (row) => row.vendorId === seller.shortcode,
    );
    expect(prunedRow?.state).toBe("complete");
    expect(prunedRow?.searches[0]?.runId).toBe(prunedRow?.controlledRun?.id);
    const { vendorScaffold } =
      await import("~/server/domains/vendor/repo/vendor");
    const vendors = await vendorScaffold.read(ctx.db, {
      filters: {},
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 50 },
    });
    expect(
      vendors.data.find((row) => row.id === seller.shortcode)?.mailSearch,
    ).toBe("done");
    const [message] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.messageId, "synthetic-new-selected-original"));
    expect(message).toMatchObject({
      classification: "related",
      runId: child?.id,
      status: "researching",
    });
    expect((await readRun(selected.runId)).shortcode).toBe(request.run);
    expect(
      await getDb(ctx.db)
        .select()
        .from(kernelPass)
        .where(
          sql`${kernelPass.name} = ${"run.execute"} AND ${kernelPass.cursor} ? ${"coordinator"}`,
        ),
    ).toHaveLength(1);
  });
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
      await continueMailDiscovery(ctx.db, state.params);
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
          const work = await machineryHandlers.operations.needsYou({
            data: {},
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

  it.each([
    { requester: "the schedule", member: false },
    { requester: "a member", member: true },
  ])(
    "checks new mail for $requester before a Vendor search and pages that search to its end in one Run",
    async ({ member }) => {
      const state = await seed({ targeted: false });
      const baseline = ports(gmail());
      await listMailDiscovery(ctx.db, state.params, baseline);
      await saveMailDiscoveryBatch(ctx.db, state.params, 0, baseline);
      await finishMailDiscovery(ctx.db, state.params);
      await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Priority Vendor",
        orderEmailSenders: ["orders@priority.example.test"],
      });
      const searchPages: (string | undefined)[] = [];
      const historyStarts: string[] = [];
      const provider = gmail({
        listMessages: async ({ pageToken }) => {
          searchPages.push(pageToken);
          return pageToken
            ? { messages: [{ id: "synthetic-targeted-second" }] }
            : {
                messages: [{ id: "synthetic-targeted-original" }],
                nextPageToken: "synthetic-page-two",
              };
        },
        listHistory: async ({ startHistoryId }) => {
          historyStarts.push(startHistoryId);
          return {
            historyId: "130",
            history: [
              {
                id: "120",
                messagesAdded: [
                  { message: { id: "synthetic-incremental-original" } },
                ],
              },
            ],
          };
        },
      });
      const research = vi.fn<NonNullable<DiscoveryPorts["research"]>>(
        async () => [],
      );
      const seam: DiscoveryPorts = { ...ports(provider), research };
      await startMailDiscovery(
        ctx.db,
        member ? { requestedBy: ctx.actor } : {},
      );
      const newMail = (await created())[1];
      if (!newMail) throw new Error("Synthetic new-mail Run not launched");
      await listMailDiscovery(ctx.db, newMail, seam);
      expect(searchPages).toEqual([]);
      await saveMailDiscoveryBatch(ctx.db, newMail, 0, seam);
      await finishMailDiscovery(ctx.db, newMail);
      await continueMailDiscovery(ctx.db, newMail);
      const search = (await created())[2];
      if (!search) throw new Error("Synthetic search Run not launched");
      // The search keeps its scheduled origin and inherits a member's request,
      // as does each import it starts.
      expect(await readRun(search.runId)).toMatchObject({
        trigger: "scheduled",
      });
      expect(
        (
          await repositoryQueries(ctx.db).execute<{ promoted: boolean }>(
            sql`SELECT cursor ? 'memberRequestedAt' AS promoted FROM "Pass" WHERE name = 'run.execute' AND key = ${search.runId}`,
          )
        ).rows,
      ).toEqual([{ promoted: member }]);
      expect(await listMailDiscovery(ctx.db, search, seam)).toEqual({
        kind: "listed",
        more: true,
      });
      await saveMailDiscoveryBatch(ctx.db, search, 0, seam);
      expect(await listMailDiscovery(ctx.db, search, seam)).toEqual({
        kind: "listed",
        more: false,
      });
      await saveMailDiscoveryBatch(ctx.db, search, 1, seam);
      await finishMailDiscovery(ctx.db, search);
      // Completed coverage never chains another pass.
      await continueMailDiscovery(ctx.db, search);
      expect(await created()).toHaveLength(3);
      expect(await readRun(search.runId)).toMatchObject({
        status: "completed",
        progress: { pagesDone: 2, discoveryScope: { kind: "query" } },
      });
      expect(searchPages).toEqual([undefined, "synthetic-page-two"]);
      expect(historyStarts).toEqual(["110"]);
      expect(research).toHaveBeenCalledTimes(3);
      expect(
        research.mock.calls.map(([, input]) => input.memberRequested),
      ).toEqual([member, member, member]);
      const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
      expect(cursor?.coverage).toMatchObject({
        broad: { pageToken: null, completed: false },
        history: { historyId: "130", pageToken: null },
        scoped: [
          {
            completed: true,
            pageToken: null,
            completedAt: expect.any(String),
            emailCount: expect.any(Number),
          },
        ],
      });
    },
  );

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

  it("establishes new-mail coverage without scanning history when nothing is targeted", async () => {
    const state = await seed({ targeted: false });
    const provider = gmail();
    const listMessages = vi.spyOn(provider, "listMessages");
    const listHistory = vi.spyOn(provider, "listHistory");
    const seam = ports(provider);
    await listMailDiscovery(ctx.db, state.params, seam);
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
    expect(listMessages).not.toHaveBeenCalled();
    expect(listHistory).toHaveBeenCalledTimes(1);
    const [cursor] = await getDb(ctx.db).select().from(mailboxCursor);
    expect(cursor?.coverage?.broad).toEqual({
      pageToken: null,
      completed: false,
    });
    expect(cursor?.coverage?.history.historyId).toBe("110");
    expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(0);
    expect(await getDb(ctx.db).select().from(emailTable)).toHaveLength(0);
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
  it("credits a retried page with Emails whose import completed between attempts", async () => {
    const state = await seed();
    const seam = ports(
      gmail({
        listMessages: async () => ({ messages: [{ id: "source-one" }] }),
      }),
    );
    // Dispatch reaches the child, which finishes its import before the page
    // checkpoints; the attempt then fails and the page is retried.
    seam.research = vi.fn(async () => {
      await getDb(ctx.db)
        .update(emailTable)
        .set({ status: "completed" })
        .where(eq(emailTable.messageId, "source-one"));
      throw new Error("Synthetic failure after research dispatch");
    });
    await listMailDiscovery(ctx.db, state.params, seam);
    await expect(
      saveMailDiscoveryBatch(ctx.db, state.params, 0, seam),
    ).rejects.toThrow("Synthetic failure after research dispatch");
    await saveMailDiscoveryBatch(ctx.db, state.params, 0, seam);
    expect(seam.research).toHaveBeenCalledOnce();
    expect(
      (await getDb(ctx.db).select().from(mailboxCursor))[0]?.coverage
        ?.scoped[0],
    ).toMatchObject({
      completed: true,
      emailCount: 1,
      completedAt: expect.any(String),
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
  it("records no history and leaves the cursor alone once a pass is cancelled", async () => {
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
  it.each([true, false])(
    "only continues unfinished approved scans and recovers each durable continuation once (scan pending: %s)",
    async (scanPending) => {
      const state = await seed();
      const provider = gmail({
        listMessages: async () =>
          scanPending
            ? { messages: [{ id: "source-one" }], nextPageToken: "page-two" }
            : { messages: [{ id: "source-one" }] },
      });
      await listMailDiscovery(ctx.db, state.params, ports(provider));
      const frozenProgress = mailboxDiscoveryProgress.parse(
        (await readRun(state.params.runId)).progress,
      );
      await saveMailDiscoveryBatch(ctx.db, state.params, 0, ports(provider));
      await finishMailDiscovery(ctx.db, state.params);
      const completed = await readRun(state.params.runId);
      const waitingRun = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_discovery",
        trigger: "scheduled",
        status: "completed",
        input: mailboxDiscoveryInput.parse(completed.input),
        execution: false,
      });
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "paused_auth",
          failureCode: "execution_limit",
          progress: { ...frozenProgress, phase: "paused" },
        })
        .where(eq(run.id, waitingRun));
      const until = new Date(Date.now() + 3_600_000);
      const { startRunPass } = await import("~/server/workflows/runs/run-pass");
      await startRunPass(ctx.db, {
        runId: waitingRun,
        purpose: "mail_discovery",
        generation: 1,
        restart: false,
      });
      await repositoryQueries(ctx.db).execute(
        sql`UPDATE "Pass" SET "availableAt" = ${until.toISOString()}::timestamp, "waitCause" = ${kernelWaitCause.enum.funding} WHERE name = 'run.execute' AND key = ${waitingRun}`,
      );
      const retainedRun = await readRun(waitingRun);
      const retainedPass = await readRunPass(ctx.db, waitingRun);
      await continueMailDiscovery(ctx.db, state.params);
      await continueMailDiscovery(ctx.db, state.params);
      expect(
        await getDb(ctx.db)
          .select({ id: run.id })
          .from(run)
          .where(
            eq(run.clientKey, `mailbox-continuation:${state.params.runId}`),
          ),
      ).toEqual([]);
      expect(await readRun(waitingRun)).toEqual(retainedRun);
      expect(await readRunPass(ctx.db, waitingRun)).toEqual(retainedPass);
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "completed",
          failureCode: null,
          progress: completed.progress,
        })
        .where(eq(run.id, waitingRun));
      await repositoryQueries(ctx.db).execute(
        sql`UPDATE "Pass" SET "doneAt" = now(), "waitCause" = NULL WHERE name = 'run.execute' AND key = ${waitingRun}`,
      );
      await continueMailDiscovery(ctx.db, state.params);
      await continueMailDiscovery(ctx.db, state.params);
      const admitted = (await created()).filter(
        (params) => params.runId !== waitingRun,
      );
      expect(admitted).toHaveLength(scanPending ? 2 : 1);
      expect(
        await Promise.all(
          admitted
            .slice(1)
            .map(async (params) => (await readRun(params.runId)).input),
        ),
      ).toEqual(scanPending ? [completed.input] : []);
    },
  );
});
