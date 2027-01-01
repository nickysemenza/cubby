/** Plausible failures: overlapping Vendors search Gmail twice or an ambiguous
 * sender is imported under a guessed Vendor; two requests collide on an active
 * Run slot or overtake each other; a request blocks automatic mail; a request
 * parked by an earlier release never starts, or its running Pass waits forever. */
import {
  productShortcode,
  runEntityId,
  vendorAccountShortcode,
  vendorShortcode,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  MAIL_DISCOVERY_ADMISSION_WAIT,
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { and, eq, inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { canDispatchRunCoordinator } from "~/domains/run/server/repo/run-control";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { account, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  email,
  mailboxCursor,
  orderMail,
  purchase,
  run,
} from "~/server/db/schema";
import {
  captureBackgroundQueue,
  withTestRunExecution,
} from "~/server/testing/background-queue";
import { controlWorkflowRun } from "~/server/workflows/runs/control";
import { executeRunStepJob } from "~/server/workflows/runs/run-step-executor";

import type { GmailProvider } from "../../repo/gmail/types";
import {
  ImportSourceUnavailable,
  loadImportScope,
} from "../../repo/import-scope";
import { startMailImport } from "../../repo/mail-import-run";
import {
  setHistoricalMailImport,
  setMailImport,
} from "../../repo/mail-import-settings";
import { commitPurchaseImport, preparePurchaseImport } from "../import-orders";
import { startControlledMailImport } from "./controlled-import";
import {
  advanceMailDiscoveryPage,
  startMailDiscovery,
  type DiscoveryPorts,
} from "./discovery";

const MAILBOX = "synthetic-controlled-mailbox";
const PLATFORM = "orders@platform.example.test";

describe("controlled Mail import queue", () => {
  const ctx = withTestDb();
  afterEach(() => {
    setCfEnv(undefined);
    vi.restoreAllMocks();
  });

  const connectMailbox = async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic controlled member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: MAILBOX,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId: MAILBOX, enabled: true });
    return party;
  };
  const seller = (name: string, orderEmailSenders: string[]) =>
    insertWithShortcode(ctx.db, "vendor", { name, orderEmailSenders });
  const code = (vendor: { shortcode: string }) =>
    vendorShortcode.parse(vendor.shortcode);
  const request = async (
    input: Omit<Parameters<typeof startControlledMailImport>[2], "mailboxId">,
  ) => {
    const started = await startControlledMailImport(ctx.db, ctx.actor, {
      mailboxId: MAILBOX,
      ...input,
    });
    const [row] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.shortcode, started.run));
    if (!row) throw new Error("Synthetic controlled request missing");
    return { ...row, state: started.state };
  };
  const readRun = async (id: RunId) => {
    const [row] = await getDb(ctx.db).select().from(run).where(eq(run.id, id));
    if (!row) throw new Error("Synthetic Run missing");
    return row;
  };
  const childrenOf = (id: RunId) =>
    getDb(ctx.db).select().from(run).where(eq(run.parentRunId, id));

  /** A mailbox holding one message per sender, answering each exact sender search. */
  const gmail = (senders: Record<string, string>, recipient?: string) => {
    const searched: string[] = [];
    const provider: GmailProvider = {
      getProfile: async () => ({ historyId: "100" }),
      listMessages: async ({ query }) => {
        searched.push(query ?? "");
        return {
          messages: Object.entries(senders)
            .filter(([, sender]) => query?.includes(sender))
            .map(([id]) => ({ id })),
        };
      },
      getMessage: async (id) => ({
        id,
        internalDate: "1788220800000",
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "From", value: senders[id] ?? "" },
            ...(recipient ? [{ name: "To", value: recipient }] : []),
            { name: "Subject", value: `Synthetic receipt ${id}` },
          ],
          body: {
            data: Buffer.from(`Synthetic receipt ${id}`).toString("base64url"),
          },
        },
      }),
      listHistory: async () => ({ historyId: "110" }),
      getAttachment: async () => ({}),
    };
    return { provider, searched };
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
    research: (db, input) => startMailImport(db, input),
  });
  /** List a discovery's first page, which saves the mailbox position it reads from. */
  const listFirstPage = async (id: RunId, seam: DiscoveryPorts) => {
    const { attempt } = mailboxDiscoveryProgress.parse(
      (await readRun(id)).progress,
    );
    await withTestRunExecution(
      ctx.db,
      id,
      () =>
        advanceMailDiscoveryPage(
          ctx.db,
          { runId: id, attempt },
          { phase: "list", index: 0 },
          seam,
        ),
      { generation: attempt },
    );
  };
  /** Run one discovery to its end, as its queue steps would. */
  const finish = async (id: RunId, seam: DiscoveryPorts) => {
    const { attempt } = mailboxDiscoveryProgress.parse(
      (await readRun(id)).progress,
    );
    let cursor: Awaited<ReturnType<typeof advanceMailDiscoveryPage>>["cursor"];
    for (let page = 0; page < 20; page++) {
      const step = await withTestRunExecution(
        ctx.db,
        id,
        () =>
          advanceMailDiscoveryPage(
            ctx.db,
            { runId: id, attempt },
            cursor ?? null,
            seam,
          ),
        { generation: attempt },
      );
      cursor = step.cursor;
      if (step.done) return;
    }
    throw new Error("Synthetic discovery did not finish");
  };

  it("searches a shared sender once and imports only mail one Vendor can claim", async () => {
    await connectMailbox();
    const first = await seller("Synthetic First", [
      "orders@first.example.test",
      PLATFORM,
    ]);
    const second = await seller("Synthetic Second", [
      "orders@second.example.test",
      PLATFORM,
    ]);
    const control = await request({ vendorIds: [code(second), code(first)] });
    expect(control).toMatchObject({
      state: "running",
      vendorId: null,
      vendorAccountId: null,
    });
    const frozen = mailboxDiscoveryInput.parse(control.input);
    expect([...(frozen.controlled?.vendorIds ?? [])].sort()).toEqual(
      [first.id, second.id].sort(),
    );
    const shared = frozen.scopedQueries.filter(({ query }) =>
      query.includes(PLATFORM),
    );
    expect(new Set(frozen.scopedQueries.map(({ query }) => query)).size).toBe(
      frozen.scopedQueries.length,
    );
    expect(shared).toHaveLength(1);
    for (const vendor of [first, second])
      expect(frozen.scopedQueries).toContainEqual({
        key: expect.stringContaining(`vendor:${vendor.id}:generic-senders:`),
        query: expect.stringContaining(`{"${vendor.name}"}`),
      });
    expect(
      [
        ...(frozen.controlled?.queryVendors?.[shared[0]?.key ?? ""] ?? []),
      ].sort(),
    ).toEqual([first.id, second.id].sort());

    const mailbox = gmail({
      "from-first": "orders@first.example.test",
      "from-second": "orders@second.example.test",
      "from-platform": PLATFORM,
    });
    await finish(control.id, ports(mailbox.provider));
    expect(
      mailbox.searched.filter((query) => query.includes(PLATFORM)),
    ).toHaveLength(1);

    const children = await childrenOf(control.id);
    const imported = await Promise.all(
      children.map(async (child) => {
        const ids = mailResearchRunInput
          .parse(child.input)
          .sources.map((source) => source.orderMailId);
        const originals = await getDb(ctx.db)
          .select({ messageId: email.messageId })
          .from(email)
          .where(inArray(email.orderMailId, ids));
        return {
          vendorId: child.vendorId,
          messageIds: originals.map(({ messageId }) => messageId),
        };
      }),
    );
    expect(imported).toHaveLength(2);
    expect(imported).toEqual(
      expect.arrayContaining([
        { vendorId: first.id, messageIds: ["from-first"] },
        { vendorId: second.id, messageIds: ["from-second"] },
      ]),
    );
    // The ambiguous original is retained for review, with no import guessing.
    expect(
      await getDb(ctx.db)
        .select({ vendorId: orderMail.vendorId, runId: email.runId })
        .from(email)
        .innerJoin(orderMail, eq(orderMail.id, email.orderMailId))
        .where(eq(email.messageId, "from-platform")),
    ).toEqual([{ vendorId: null, runId: null }]);
  });

  it("queues requests for one account in order without colliding, beside automatic mail", async () => {
    const party = await connectMailbox();
    const shop = await seller("Synthetic Account Shop", [
      "orders@account.example.test",
    ]);
    const owned = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: shop.id,
      ledgerPartyId: party.id,
    });
    const select = {
      vendorAccountId: vendorAccountShortcode.parse(owned.shortcode),
    };
    const first = await request(select);
    const second = await request(select);
    const third = await request(select);
    expect([first.state, second.state, third.state]).toEqual([
      "running",
      "queued",
      "queued",
    ]);
    for (const row of [first, second, third])
      expect(row).toMatchObject({
        vendorId: shop.id,
        vendorAccountId: null,
        input: { controlled: { vendorAccountId: owned.id } },
      });
    const place = (row: { progress: unknown }) =>
      mailboxDiscoveryProgress.parse(row.progress).admissionRequestedAt ?? "";
    expect(place(second) < place(third)).toBe(true);

    const seam = ports(
      gmail({ "from-account": "orders@account.example.test" }).provider,
    );
    await listFirstPage(first.id, seam);
    // Automatic discovery joins the same line instead of being refused, and is
    // never folded into a member's request.
    const automatic = await startMailDiscovery(ctx.db);
    expect(automatic.started + automatic.running).toBe(1);
    const [check] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(
        and(eq(run.purpose, "mail_discovery"), eq(run.trigger, "scheduled")),
      );
    expect(check).toMatchObject({
      status: "paused",
      failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
    });

    // An automatic import of other mail runs while the requests are queued.
    const { retainedMailFixture } = await import("../order-import.fixtures");
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: MAILBOX,
      messageId: "synthetic-automatic",
      checksum: "a".repeat(64),
    });
    const [imported] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: MAILBOX,
      messageIds: [mail.id],
      automatic: true,
    });
    if (!imported) throw new Error("Automatic import was not admitted");
    const automaticImport = await readRun(runEntityId.parse(imported.runId));
    expect(
      await canDispatchRunCoordinator(ctx.db, {
        runId: automaticImport.id,
        eventId: automaticImport.dispatchEventId ?? "",
      }),
    ).toBe(true);

    // Each finished request starts the next one, in the order they were made.
    await finish(first.id, seam);
    expect((await readRun(first.id)).status).toBe("completed");
    expect((await readRun(second.id)).status).toBe("running");
    expect((await readRun(third.id)).status).toBe("paused");
    await finish(second.id, seam);
    expect((await readRun(third.id)).status).toBe("running");
  });

  it("starts the next request after the first in line is cancelled", async () => {
    await connectMailbox();
    const shop = await seller("Synthetic Cancelled Shop", [
      "orders@cancel.example.test",
    ]);
    const select = { vendorId: code(shop) };
    const running = await request(select);
    const queue = captureBackgroundQueue();
    const head = await request(select);
    const next = await request(select);
    const step = queue.runStep(next.id);
    for (const { shortcode } of [head, running])
      await controlWorkflowRun(
        ctx.db,
        ctx.actor,
        { runPublicId: shortcode, action: "cancel" },
        "mail_discovery",
      );
    expect((await readRun(head.id)).status).toBe("cancelled");
    const provider = await import("../../repo/gmail/provider");
    vi.spyOn(provider, "gmailProviderForUser").mockResolvedValue(
      gmail({}).provider,
    );
    await executeRunStepJob(ctx.db, {
      runId: step.runId,
      purpose: step.purpose,
    });
    expect(["running", "completed"]).toContain((await readRun(next.id)).status);
  });

  it("immediately launches the next queued controlled discovery in FIFO order when the running head is cancelled", async () => {
    await connectMailbox();
    const shop = await seller("Synthetic Immediate Promotion Shop", [
      "orders@promote-on-cancel.example.test",
    ]);
    const select = { vendorId: code(shop) };
    const first = await request(select);
    const second = await request(select);
    const third = await request(select);
    expect([first.state, second.state, third.state]).toEqual([
      "running",
      "queued",
      "queued",
    ]);

    const queue = captureBackgroundQueue();
    await controlWorkflowRun(
      ctx.db,
      ctx.actor,
      { runPublicId: first.shortcode, action: "cancel" },
      "mail_discovery",
    );
    expect(await readRun(first.id)).toMatchObject({ status: "cancelled" });
    expect(await readRun(second.id)).toMatchObject({
      status: "running",
      failureCode: null,
    });
    expect(queue.runStep(second.id)).toMatchObject({
      runId: second.id,
      purpose: "mail_discovery",
    });
    expect(await readRun(third.id)).toMatchObject({
      status: "paused",
      failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
    });

    await controlWorkflowRun(
      ctx.db,
      ctx.actor,
      { runPublicId: second.shortcode, action: "cancel" },
      "mail_discovery",
    );
    expect(await readRun(second.id)).toMatchObject({ status: "cancelled" });
    expect(await readRun(third.id)).toMatchObject({
      status: "running",
      failureCode: null,
    });
    expect(queue.runStep(third.id)).toMatchObject({
      runId: third.id,
      purpose: "mail_discovery",
    });
  });

  it("propagates selected vendorAccountId to child import scope and commits without slot collisions", async () => {
    const party = await connectMailbox();
    const [ownerUser] = await getDb(ctx.db)
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, ctx.actor.userId))
      .limit(1);
    if (!ownerUser?.email) throw new Error("Synthetic member email missing");
    await getDb(ctx.db)
      .update(user)
      .set({ emailVerified: true })
      .where(eq(user.id, ctx.actor.userId));

    const shop = await seller("Synthetic Scoped Account Shop", [
      "orders@scoped-account.example.test",
    ]);
    const selectedAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: shop.id,
      ledgerPartyId: party.id,
    });
    const select = {
      vendorAccountId: vendorAccountShortcode.parse(selectedAccount.shortcode),
    };
    const first = await request(select);
    const second = await request(select);
    expect([first.state, second.state]).toEqual(["running", "queued"]);

    const seam = ports(
      gmail(
        { "from-scoped-account": "orders@scoped-account.example.test" },
        ownerUser.email,
      ).provider,
    );
    await finish(first.id, seam);

    const [child] = await childrenOf(first.id);
    if (!child) throw new Error("Expected child mail_import Run");
    expect(child).toMatchObject({
      purpose: "mail_import",
      vendorId: shop.id,
      vendorAccountId: null,
    });
    const scope = await loadImportScope(ctx.db, child.id, ctx.actor);
    expect(scope.vendorAccountId).toBe(selectedAccount.id);

    const [mailRow] = await getDb(ctx.db)
      .select({
        messageId: email.messageId,
        checksum: email.checksum,
        mailboxId: email.mailboxId,
      })
      .from(email)
      .where(eq(email.messageId, "from-scoped-account"));
    if (!mailRow) throw new Error("Expected retained Email row");
    const good = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic scoped kettle",
    });
    const stableOrderId = "synthetic-scoped-order-1";
    const attributionPort: DecisionPort = async () => ({
      answers: {
        selection: {
          type: "choice",
          choice: "c0",
          confidence: 0.97,
          probabilities: { c0: 0.97, c1: 0.015, c2: 0.015 },
        },
      },
    });
    const prepared = await preparePurchaseImport(
      ctx.db,
      {
        _runExecution: {
          runId: child.id,
          operationId: "prepare:scoped-account",
        },
        orders: [
          {
            stableOrderId,
            itemOperationId: "item:scoped-account",
            vendorId: code(shop),
            source: {
              kind: "mail_message",
              externalKey: `gmail:${mailRow.mailboxId}:${mailRow.messageId}`,
              checksum: mailRow.checksum,
            },
            evidenceChecksum: mailRow.checksum,
            extractionRevision: "synthetic-scoped@1",
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SCOPED-1001",
                orderedAt: "2026-09-01",
                merchant: "Synthetic Scoped Account Shop",
                currency: "USD",
                printedGrandTotal: 42,
                lines: [
                  {
                    title: "Synthetic scoped kettle",
                    amount: 42,
                    quantity: 1,
                    lineKind: "principal",
                  },
                ],
                payments: [],
              },
            },
            lineIds: ["scoped-kettle"],
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ],
      },
      ctx.actor,
      attributionPort,
    );
    const imported = await commitPurchaseImport(
      ctx.db,
      {
        _runExecution: {
          runId: child.id,
          operationId: "commit:scoped-account",
        },
        prepareOperationId: prepared.operationId,
        defaultTrade: "other",
        resolutions: [
          {
            stableOrderId,
            stableLineId: "scoped-kettle",
            resolution: {
              kind: "existing",
              productId: productShortcode.parse(good.shortcode),
            },
          },
        ],
      },
      ctx.actor,
    );
    const committedPurchaseId = imported.items[0]?.purchaseId;
    expect(committedPurchaseId).toBeTruthy();
    const [committedPurchase] = await getDb(ctx.db)
      .select({ vendorAccountId: purchase.vendorAccountId })
      .from(purchase)
      .where(eq(purchase.shortcode, committedPurchaseId!));
    expect(committedPurchase?.vendorAccountId).toBe(selectedAccount.id);

    // Ownership is re-verified on the mailbox owner's ledgerPartyId.
    const otherParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });
    const foreignAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: shop.id,
      ledgerPartyId: otherParty.id,
    });
    const parentInput = mailboxDiscoveryInput.parse(first.input);
    await getDb(ctx.db)
      .update(run)
      .set({
        input: {
          ...parentInput,
          controlled: {
            ...parentInput.controlled,
            vendorAccountId: foreignAccount.id,
          },
        },
      })
      .where(eq(run.id, first.id));
    await expect(loadImportScope(ctx.db, child.id, ctx.actor)).rejects.toThrow(
      ImportSourceUnavailable,
    );
  });

  it("inherits and validates legacy parent Run.vendorAccountId when input.controlled.vendorAccountId is absent", async () => {
    const party = await connectMailbox();
    const [ownerUser] = await getDb(ctx.db)
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, ctx.actor.userId))
      .limit(1);
    if (!ownerUser?.email) throw new Error("Synthetic member email missing");
    await getDb(ctx.db)
      .update(user)
      .set({ emailVerified: true })
      .where(eq(user.id, ctx.actor.userId));

    const shop = await seller("Synthetic Legacy Account Shop", [
      "orders@legacy-account.example.test",
    ]);
    const legacyAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: shop.id,
      ledgerPartyId: party.id,
    });
    const control = await request({ vendorId: code(shop) });
    // Simulate a legacy discovery Run: Run.vendorAccountId is set on the column,
    // while input.controlled has NO vendorAccountId.
    await asEarlierRelease(control, {
      attempt: 1,
      status: "running",
      vendorAccountId: legacyAccount.id,
    });
    const parentRow = await readRun(control.id);
    expect(parentRow.vendorAccountId).toBe(legacyAccount.id);
    expect(
      mailboxDiscoveryInput.parse(parentRow.input).controlled?.vendorAccountId,
    ).toBeUndefined();

    const seam = ports(
      gmail(
        { "from-legacy-account": "orders@legacy-account.example.test" },
        ownerUser.email,
      ).provider,
    );
    await finish(control.id, seam);

    const [child] = await childrenOf(control.id);
    if (!child) throw new Error("Expected child mail_import Run");
    expect(child).toMatchObject({
      purpose: "mail_import",
      vendorId: shop.id,
      vendorAccountId: null,
    });

    const scope = await loadImportScope(ctx.db, child.id, ctx.actor);
    expect(scope.vendorAccountId).toBe(legacyAccount.id);

    const [mailRow] = await getDb(ctx.db)
      .select({
        messageId: email.messageId,
        checksum: email.checksum,
        mailboxId: email.mailboxId,
      })
      .from(email)
      .where(eq(email.messageId, "from-legacy-account"));
    if (!mailRow) throw new Error("Expected retained Email row");
    const good = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic legacy lamp",
    });
    const stableOrderId = "synthetic-legacy-order-1";
    const attributionPort: DecisionPort = async () => ({
      answers: {
        selection: {
          type: "choice",
          choice: "c0",
          confidence: 0.97,
          probabilities: { c0: 0.97, c1: 0.015, c2: 0.015 },
        },
      },
    });
    const prepared = await preparePurchaseImport(
      ctx.db,
      {
        _runExecution: {
          runId: child.id,
          operationId: "prepare:legacy-account",
        },
        orders: [
          {
            stableOrderId,
            itemOperationId: "item:legacy-account",
            vendorId: code(shop),
            source: {
              kind: "mail_message",
              externalKey: `gmail:${mailRow.mailboxId}:${mailRow.messageId}`,
              checksum: mailRow.checksum,
            },
            evidenceChecksum: mailRow.checksum,
            extractionRevision: "synthetic-legacy@1",
            extraction: {
              status: "ready",
              candidate: {
                orderId: "LEGACY-2001",
                orderedAt: "2026-09-02",
                merchant: "Synthetic Legacy Account Shop",
                currency: "USD",
                printedGrandTotal: 29,
                lines: [
                  {
                    title: "Synthetic legacy lamp",
                    amount: 29,
                    quantity: 1,
                    lineKind: "principal",
                  },
                ],
                payments: [],
              },
            },
            lineIds: ["legacy-lamp"],
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ],
      },
      ctx.actor,
      attributionPort,
    );
    const imported = await commitPurchaseImport(
      ctx.db,
      {
        _runExecution: {
          runId: child.id,
          operationId: "commit:legacy-account",
        },
        prepareOperationId: prepared.operationId,
        defaultTrade: "other",
        resolutions: [
          {
            stableOrderId,
            stableLineId: "legacy-lamp",
            resolution: {
              kind: "existing",
              productId: productShortcode.parse(good.shortcode),
            },
          },
        ],
      },
      ctx.actor,
    );
    const committedPurchaseId = imported.items[0]?.purchaseId;
    expect(committedPurchaseId).toBeTruthy();
    const [committedPurchase] = await getDb(ctx.db)
      .select({ vendorAccountId: purchase.vendorAccountId })
      .from(purchase)
      .where(eq(purchase.shortcode, committedPurchaseId!));
    expect(committedPurchase?.vendorAccountId).toBe(legacyAccount.id);

    // Ownership (ledgerPartyId) and vendorId are validated identically on legacy parent.vendorAccountId.
    const otherShop = await seller("Synthetic Other Legacy Shop", [
      "orders@other-legacy.example.test",
    ]);
    const wrongVendorAccount = await insertWithShortcode(
      ctx.db,
      "vendorAccount",
      {
        vendorId: otherShop.id,
        ledgerPartyId: party.id,
      },
    );
    await getDb(ctx.db)
      .update(run)
      .set({ vendorAccountId: wrongVendorAccount.id })
      .where(eq(run.id, control.id));
    await expect(loadImportScope(ctx.db, child.id, ctx.actor)).rejects.toThrow(
      ImportSourceUnavailable,
    );

    const otherParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic legacy foreign member",
      kind: "member",
    });
    const foreignAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: shop.id,
      ledgerPartyId: otherParty.id,
    });
    await getDb(ctx.db)
      .update(run)
      .set({ vendorAccountId: foreignAccount.id })
      .where(eq(run.id, control.id));
    await expect(loadImportScope(ctx.db, child.id, ctx.actor)).rejects.toThrow(
      ImportSourceUnavailable,
    );
  });

  /** The row an earlier release wrote: one Vendor, and only dates frozen. */
  const asEarlierRelease = async (
    row: typeof run.$inferSelect,
    patch: Partial<typeof run.$inferInsert> & { attempt: number },
  ) => {
    const input = mailboxDiscoveryInput.parse(row.input);
    const { attempt, ...columns } = patch;
    await getDb(ctx.db)
      .update(run)
      .set({
        ...columns,
        input: {
          ...input,
          controlled: { from: "2026-08-01", to: "2026-09-30" },
        },
        progress: mailboxDiscoveryProgress.parse({
          attempt,
          phase: "listing",
        }),
      })
      .where(eq(run.id, row.id));
  };

  it("adopts requests an earlier release parked, oldest first", async () => {
    await connectMailbox();
    const shop = await seller("Synthetic Parked Shop", [
      "orders@parked.example.test",
    ]);
    // The newer request has the lower id, so id order alone would run it first.
    const [newer, older] = [
      await request({ vendorId: code(shop) }),
      await request({ vendorId: code(shop) }),
    ].sort((left, right) => (left.id < right.id ? -1 : 1));
    if (!newer || !older) throw new Error("Synthetic requests missing");
    for (const [row, createdAt] of [
      [newer, new Date("2026-12-02T00:00:00Z")],
      [older, new Date("2026-12-01T00:00:00Z")],
    ] as const)
      await asEarlierRelease(row, {
        attempt: 0,
        status: "paused",
        failureCode: "controlled_mail_queued",
        createdAt,
      });

    // A new request takes its place behind them rather than overtaking.
    const latest = await request({ vendorId: code(shop) });
    expect(latest.state).toBe("queued");
    await startMailDiscovery(ctx.db);
    expect(await readRun(older.id)).toMatchObject({
      status: "running",
      failureCode: null,
      progress: { attempt: 1 },
    });
    expect(await readRun(newer.id)).toMatchObject({
      status: "paused",
      failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      progress: { attempt: 1 },
    });
    const seam = ports(gmail({}).provider);
    await finish(older.id, seam);
    expect((await readRun(newer.id)).status).toBe("running");
    expect((await readRun(latest.id)).status).toBe("paused");
  });

  it("resumes a running request from an earlier release while automatic imports are active", async () => {
    const party = await connectMailbox();
    const shop = await seller("Synthetic Resumed Shop", [
      "orders@resumed.example.test",
    ]);
    const { retainedMailFixture } = await import("../order-import.fixtures");
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: MAILBOX,
      messageId: "synthetic-active",
      checksum: "b".repeat(64),
    });
    const [active] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: MAILBOX,
      messageIds: [mail.id],
      automatic: true,
    });
    if (!active) throw new Error("Automatic import was not admitted");
    const activeId = runEntityId.parse(active.runId);
    await getDb(ctx.db)
      .update(run)
      .set({ coordinatorStartedAt: new Date() })
      .where(eq(run.id, activeId));
    const control = await request({ vendorId: code(shop) });
    await asEarlierRelease(control, { attempt: 1, status: "running" });

    await finish(
      control.id,
      ports(gmail({ "from-resumed": "orders@resumed.example.test" }).provider),
    );
    expect((await readRun(control.id)).status).toBe("completed");
    expect(await childrenOf(control.id)).toMatchObject([
      { purpose: "mail_import", vendorId: shop.id, vendorAccountId: null },
    ]);
    expect((await readRun(activeId)).status).toBe("running");
  });

  it("keeps a running request's searches when automatic discovery revises the roster", async () => {
    await connectMailbox();
    const shop = await seller("Synthetic Roster Shop", [
      "orders@roster.example.test",
    ]);
    await setHistoricalMailImport(ctx.db, true);
    const control = await request({ vendorId: code(shop) });
    const seam = ports(gmail({}).provider);
    await listFirstPage(control.id, seam);
    const keys = mailboxDiscoveryInput
      .parse(control.input)
      .scopedQueries.map(({ key }) => key);
    const savedKeys = async () =>
      (
        await getDb(ctx.db).select().from(mailboxCursor)
      )[0]?.coverage?.scoped.map(({ key }) => key);
    expect(await savedKeys()).toEqual(expect.arrayContaining(keys));
    await startMailDiscovery(ctx.db);
    expect(await savedKeys()).toEqual(expect.arrayContaining(keys));
  });
});
