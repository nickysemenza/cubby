import {
  browserCommandObservation,
  browserPageReference,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type RunShortcode,
  type UserId,
} from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { stageBrowserUploads } from "~/domains/image/server/repo/image-storage";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { runServicesFor } from "~/domains/purchase-import/server/operations/agent-services";
import { undoPurchaseItemization } from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  controlRun,
  markRunFailed,
  redispatchFundingPausedImports,
} from "~/domains/run/server/repo/run-control";
import {
  resumeAuthorizedRuns,
  pauseRunForAuthorization,
} from "~/domains/run/server/repo/run-control";
import { workQueueComposition } from "~/domains/work/server/service/work-queue-composition";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserOrderLocator,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { vendorAccount } from "~/server/db/schema";
import {
  expense,
  externalSource,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  image,
  purchase,
  run,
  vendor as vendorTable,
} from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { readRecordWorkQueueWith } from "~/server/generic/work-queue/repo/work-queue";
import { captureWasm } from "~/server/wasm-capture";

import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import { handleBrowserEvidence, signedInSince } from "../repo/browser-evidence";
import { resolveBrowserInstance, revokeMemberGrant } from "../repo/grants";
import * as writesSwitch from "../repo/itemization-switch";
import { reserveBrowserMedia } from "../repo/media-reservations";
import { updateMemberSettings } from "../repo/settings";
import { admitPurchaseGap } from "./admit-purchase-gap";
import { answerRepairQuestion } from "./answer-repair-question";
import {
  readBrowserCommand,
  claimNextBrowserCommand,
  enqueueBrowserCommand,
  loadActivePurchaseRepairRun,
  reportBrowserCommandResult,
} from "./browser-command-lifecycle";
import {
  saveBrowserRepairProposal,
  startPurchaseRepairRun,
} from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import { itemizePurchase } from "./itemize-purchase";
import { linkProducts } from "./link-products";
import { readMemberPage } from "./member-browser";
import type { EnterRepair } from "./repair-target";
import { saveOrderPage, undoRepairWrite } from "./save-order-page";

const HOST = "store.example";
const ORIGIN = `https://${HOST}`;
const pageOf = (orderId: string) => `${ORIGIN}/orders/${orderId}`;
const today = () => householdLocalDate(new Date());

/** Move the kernel's household clock. The harness puts it back. */
const setHouseholdClock = (iso: string) =>
  Object.assign(globalThis, {
    [Symbol.for("cubby.test.admission-clock-offset")]:
      Date.parse(iso) - Date.now(),
  });

// Every member, store, order number and page here is synthetic.
describe("a repair Run that Cubby starts by itself", () => {
  const ctx = withTestDb();
  const q = () => repositoryQueries(ctx.db);
  /** The member who has the switches in hand, unless a test names another. */
  let owner: LedgerPartyId;
  const setRepairWritesSwitch = (
    db: typeof ctx.db,
    input: Parameters<typeof writesSwitch.setRepairWritesSwitch>[1],
    by = owner,
  ) => writesSwitch.setRepairWritesSwitch(db, input, by);

  beforeEach(() =>
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          send: async () => undefined,
          sendBatch: async () => undefined,
        },
      }),
    ),
  );
  afterEach(() => {
    setCfEnv(undefined);
    vi.restoreAllMocks();
  });

  async function browser(userId: UserId): Promise<ActiveGrant> {
    const instance = await resolveBrowserInstance(
      ctx.db,
      userId,
      crypto.randomUUID(),
      { autoRegister: true },
    );
    if (instance.kind !== "active") throw new Error("No synthetic browser");
    return {
      grantId: instance.grant.id,
      deviceLabel: instance.grant.deviceLabel,
      member: instance.member,
      memberName: instance.memberName,
    };
  }

  async function member(actor: ActorContext, vendorId: string, name: string) {
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name,
    });
    const account = await insert(ctx.db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: parseEntityId("vendor", vendorId),
    });
    const profile = {
      vendorAccount: parseShortcodeFor("vendorAccount", account.shortcode),
      accountIdentityDigest: await sha256Hex(`${HOST}:${name}`),
      history: { origin: ORIGIN, key: await sha256Hex(`${ORIGIN}/orders`) },
    };
    return { party, account, profile, primary: await browser(actor.userId) };
  }

  /** Another member with an account at the same store and a browser. */
  async function partnerOf(home: { vendor: { id: string } }) {
    const partnerId = testUserId("synthetic-partner");
    await q().insert(user).values({
      id: partnerId,
      name: "Synthetic partner",
      email: "partner@example.test",
      updatedAt: new Date(),
    });
    return member(
      { ...ctx.actor, userId: partnerId },
      home.vendor.id,
      "Synthetic partner",
    );
  }

  async function household() {
    const { db, actor } = ctx;
    const vendor = await insert(db, "vendor", {
      name: "Synthetic store",
      website: ORIGIN,
      browserDomains: [HOST],
      orderUrlTemplate: `${ORIGIN}/orders/{orderId}`,
    });
    const home = await member(actor, vendor.id, "Synthetic member");
    owner = home.party.id;
    await setRepairWritesSwitch(db, { enabled: true, unattended: true });

    const order = (
      orderId: string,
      change: {
        daysAgo?: number;
        account?: "none";
        pinned?: boolean;
        cancelled?: boolean;
      } = {},
    ) =>
      insert(db, "purchase", {
        displayLabel: `Order ${orderId}`,
        date: shiftPlainDate(today(), -(change.daysAgo ?? 1)),
        vendorId: vendor.id,
        orderId,
        itemizationExpectation: "required",
        ...(change.account !== "none" && { vendorAccountId: home.account.id }),
        ...(change.pinned && { purchaserOverrideId: home.party.id }),
        ...(change.cancelled && { lifecycleDisposition: "cancelled" }),
      });

    /** Let this browser run every history check that is due. */
    async function check(
      found = true,
      grant = home.primary,
      profile = home.profile,
    ) {
      const checked: string[] = [];
      for (;;) {
        const claimed = await handleBrowserEvidence(db, grant, {
          action: "claim",
          version: 1,
          histories: [profile],
        });
        if (claimed.action !== "claim" || !claimed.claim) return checked;
        const { run: code, lease, target } = claimed.claim;
        if (target.kind !== "missing_order") throw new Error("Wrong check");
        checked.push(target.orderNumber);
        expect(
          await handleBrowserEvidence(db, grant, {
            action: "report",
            version: 1,
            run: code,
            lease,
            result: {
              kind: "missing_order",
              accountIdentityDigest: profile.accountIdentityDigest,
              finalUrl: `${ORIGIN}/`,
              orderFound: found,
              hasNextPage: false,
            },
          }),
        ).toMatchObject({ accepted: true });
      }
    }

    const admit = (
      grant = home.primary,
      profile = home.profile,
      now = new Date(),
    ) => admitPurchaseGap(db, grant, [profile], now);
    return { ...home, vendor, order, check, admit };
  }

  const load = async (code: RunShortcode | null) => {
    if (!code) throw new Error("No Run was started");
    const [row] = await q().select().from(run).where(eq(run.shortcode, code));
    return row!;
  };
  const finish = async (code: RunShortcode | null) => {
    const { id } = await load(code);
    await q()
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, id));
  };
  const repairs = () =>
    q().$count(
      run,
      and(eq(run.purpose, "purchase_repair"), eq(run.trigger, "scheduled")),
    );

  const visit = async (
    code: RunShortcode | null,
    url: string,
    kind: "read" | "reread" | "follow" = "read",
  ) => {
    const row = await load(code);
    return enqueueBrowserCommand(ctx.db, row.id, {
      commandId: crypto.randomUUID(),
      generation: row.dispatchEventId!,
      piTaskId: crypto.randomUUID(),
      kind,
      url,
    });
  };
  const report = (
    grant: ActiveGrant,
    command: { id: string; claimToken: string; url: string },
    page: Partial<BrowserCommandObservation>,
  ) =>
    reportBrowserCommandResult(ctx.db, grant, command.id, {
      outcome: "completed",
      claimToken: command.claimToken,
      observation: {
        url: command.url,
        finalUrl: command.url,
        origin: ORIGIN,
        title: "Order details",
        kind: "order",
        headings: [],
        text: "",
        tables: [],
        identifiers: {},
        links: [],
        images: [],
        challenge: { detected: false },
        truncated: false,
        observedAt: new Date().toISOString(),
        ...page,
      },
    });
  /** A poll by a browser whose build can leave pictures alone. */
  const claimNext = (grant: ActiveGrant) =>
    claimNextBrowserCommand(ctx.db, grant, undefined, true);
  const claimed = async (grant: ActiveGrant) => {
    const { command } = await claimNext(grant);
    if (!command) throw new Error("No command was handed out");
    return command;
  };

  it("starts one private Run on the browser that found the order", async () => {
    const home = await household();
    const target = await home.order("SYN-1001");
    expect(await home.admit()).toBeNull();
    expect(await home.check()).toEqual(["SYN-1001"]);

    const started = await Promise.all([home.admit(), home.admit()]);
    expect(started.filter(Boolean)).toHaveLength(1);
    const code = started.find(Boolean)!;
    expect(await load(code)).toMatchObject({
      trigger: "scheduled",
      cause: "scheduled",
      status: "running",
      input: {
        mode: "repair",
        includedOnly: true,
        purchaseShortcode: target.shortcode,
        initialUrl: pageOf("SYN-1001"),
        targetGrantId: home.primary.grantId,
      },
    });
    expect(await home.admit()).toBeNull();
    await finish(code);
    expect(await home.admit()).toBeNull();
    expect(await repairs()).toBe(1);
  });

  it("starts once more for new money or a new start page, and for nothing else", async () => {
    const home = await household();
    const target = await home.order("SYN-1001");
    await home.check();
    await finish(await home.admit());
    const change = (set: Partial<typeof purchase.$inferInsert>) =>
      q().update(purchase).set(set).where(eq(purchase.id, target.id));

    await change({ displayLabel: "Renamed" });
    expect(await home.admit()).toBeNull();

    // The bank's charge arrives.
    await insert(ctx.db, "expense", {
      name: "Synthetic store",
      purchaseId: target.id,
      date: today(),
      cost: 1200n,
      lineBasis: "allocation",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    await finish(await home.admit());
    expect(await home.admit()).toBeNull();

    await q()
      .insert(browserOrderLocator)
      .values({
        ledgerPartyId: home.party.id,
        vendorId: home.vendor.id,
        purchaseId: target.id,
        orderKey: "order:SYN-1001",
        verifiedAt: new Date(),
        detailUrl: `${ORIGIN}/account/orders/SYN-1001`,
      });
    const moved = await home.admit();
    expect((await load(moved)).input).toMatchObject({
      initialUrl: `${ORIGIN}/account/orders/SYN-1001`,
    });
    await finish(moved);
    expect(await home.admit()).toBeNull();
    expect(await repairs()).toBe(3);
  });

  it("needs this browser's own found check for the same login", async () => {
    const home = await household();
    await home.order("SYN-1001");
    await home.check(false);
    expect(await home.admit()).toBeNull();

    await home.order("SYN-1002");
    await home.check();
    const second = await browser(ctx.actor.userId);
    expect(await home.admit(second)).toBeNull();
    const otherLogin = {
      ...home.profile,
      accountIdentityDigest: await sha256Hex("another login"),
    };
    expect(await home.admit(home.primary, otherLogin)).toBeNull();

    const partner = await partnerOf(home);
    expect(await home.admit(partner.primary, partner.profile)).toBeNull();
    expect(await home.admit(partner.primary, home.profile)).toBeNull();

    const code = await home.admit();
    expect((await load(code)).input).toMatchObject({
      initialUrl: pageOf("SYN-1002"),
    });
    // Neither the member's other browser nor the partner's gets the page.
    expect(await visit(code, pageOf("SYN-1002"))).toMatchObject({
      status: "queued",
    });
    for (const grant of [second, partner.primary])
      expect(await claimNext(grant)).toMatchObject({
        command: null,
      });
    expect((await claimed(home.primary)).url).toBe(pageOf("SYN-1002"));
  });

  it("admits a purchase without an account only when it is the member's and was found", async () => {
    const home = await household();
    const pinned = await home.order("SYN-1001", {
      account: "none",
      pinned: true,
    });
    await home.order("SYN-1002", { account: "none" });
    expect(await home.admit()).toBeNull();
    expect(await home.check()).toEqual(["SYN-1001"]);
    const code = await home.admit();
    expect((await load(code)).input).toMatchObject({
      purchaseShortcode: pinned.shortcode,
    });
    await finish(code);
    expect(await home.admit()).toBeNull();
  });

  it("starts nothing for a member who did not turn it on", async () => {
    const home = await household();
    const partner = await partnerOf(home);
    await insert(ctx.db, "purchase", {
      date: today(),
      displayLabel: "Synthetic order",
      vendorId: home.vendor.id,
      vendorAccountId: partner.account.id,
      orderId: "SYN-1002",
      itemizationExpectation: "required",
    });
    await home.check(true, partner.primary, partner.profile);
    const start = () => home.admit(partner.primary, partner.profile);
    const own = (unattended?: boolean) =>
      setRepairWritesSwitch(
        ctx.db,
        { enabled: true, ...(unattended !== undefined && { unattended }) },
        partner.party.id,
      );
    expect(await own()).toEqual({ enabled: true, unattended: false });
    expect(await start()).toBeNull();
    expect(await own(true)).toEqual({ enabled: true, unattended: true });
    const code = await start();
    expect(code).not.toBeNull();

    // The household stop stays above it, and each member keeps their own.
    await setRepairWritesSwitch(ctx.db, { enabled: false });
    expect(await visit(code, pageOf("SYN-1002"))).toMatchObject({
      status: "refused",
    });
    await own(false);
    expect(await setRepairWritesSwitch(ctx.db, { enabled: true })).toEqual({
      enabled: true,
      unattended: true,
    });
    expect(await visit(code, pageOf("SYN-1002"))).toMatchObject({
      status: "refused",
    });
  });

  it("starts nothing once the grant is gone", async () => {
    const home = await household();
    await home.order("SYN-1001");
    await home.check();
    await revokeMemberGrant(ctx.db, ctx.actor.userId, home.primary.grantId);
    expect(await home.admit()).toBeNull();
    expect(await repairs()).toBe(0);
  });

  it("skips purchases that no longer need their items from a page", async () => {
    const home = await household();
    const orders = [
      await home.order("SYN-1001"),
      await home.order("SYN-1002"),
      await home.order("SYN-1003"),
      await home.order("SYN-1004"),
    ] as const;
    await home.check();
    const [waived, cancelled, expected, listed] = orders;
    await setDataException(
      ctx.db,
      {
        entityId: waived.shortcode,
        check: "purchase_itemization",
        reason: "history_expired",
        note: "The synthetic archive expired.",
      },
      ctx.actor,
    );
    await q()
      .update(purchase)
      .set({ lifecycleDisposition: "cancelled" })
      .where(eq(purchase.id, cancelled.id));
    await q()
      .update(purchase)
      .set({ itemizationExpectation: "not_expected" })
      .where(eq(purchase.id, expected.id));
    await insert(ctx.db, "expense", {
      name: "Synthetic mug",
      purchaseId: listed.id,
      date: today(),
      cost: 1200n,
      lineBasis: "item_line",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    expect(await home.admit()).toBeNull();
  });

  it("leaves a purchase alone while a member repairs it and after", async () => {
    const home = await household();
    const target = await home.order("SYN-1001");
    await home.check();
    const { runShortcode } = await startPurchaseRepairRun(
      ctx.db,
      { userId: ctx.actor.userId, name: "Synthetic member", email: null },
      {
        ...home.party,
        shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
      },
      {
        purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
        mode: "investigate",
      },
    );
    expect(await home.admit()).toBeNull();
    await finish(runShortcode);
    expect(await home.admit()).toBeNull();
  });

  it("refuses a start page that is not this store's order page", async () => {
    const home = await household();
    await home.order("SYN-1001");
    await home.check();
    for (const orderUrlTemplate of [
      "https://elsewhere.example/orders/{orderId}",
      "javascript:open('{orderId}')",
      `${ORIGIN}/orders`,
      `${ORIGIN}/orders/latest#{orderId}`,
      `${ORIGIN}/orders/{orderId}-1`,
      null,
    ]) {
      await q()
        .update(vendorTable)
        .set({ orderUrlTemplate })
        .where(eq(vendorTable.id, home.vendor.id));
      expect([orderUrlTemplate, await home.admit()]).toEqual([
        orderUrlTemplate,
        null,
      ]);
    }
  });

  it("starts nothing when two stores claim the page's host", async () => {
    const home = await household();
    await home.order("SYN-1001");
    await home.check();
    const twin = await insert(ctx.db, "vendor", {
      name: "Synthetic twin store",
      website: ORIGIN,
      browserDomains: [HOST],
    });
    await insert(ctx.db, "vendorAccount", {
      ledgerPartyId: home.party.id,
      vendorId: twin.id,
    });
    expect(await home.admit()).toBeNull();
  });

  it("stops at the switch, the quiet hours and the sample limits", async () => {
    const home = await household();
    for (const n of [1, 2, 3, 4])
      await home.order(`SYN-100${n}`, { daysAgo: 5 - n });
    await home.check();

    await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
    expect(await home.admit()).toBeNull();
    await setRepairWritesSwitch(ctx.db, { enabled: false, unattended: true });
    expect(await home.admit()).toBeNull();
    await setRepairWritesSwitch(ctx.db, { enabled: true });

    for (const time of ["22:50", "23:30", "06:30"]) {
      setHouseholdClock(`2026-01-15T${time}:00-08:00`);
      expect([time, await home.admit()]).toEqual([time, null]);
    }
    setHouseholdClock("2026-01-15T12:00:00-08:00");

    const newestFirst = [];
    for (let i = 0; i < 4; i++) {
      const code = await home.admit();
      if (!code) break;
      newestFirst.push((await load(code)).input);
      await finish(code);
    }
    expect(newestFirst).toMatchObject(
      ["SYN-1004", "SYN-1003", "SYN-1002"].map((orderId) => ({
        initialUrl: pageOf(orderId),
      })),
    );
    // A new day admits the fourth, until the whole sample is spent.
    await q()
      .update(run)
      .set({ createdAt: sql`${run.createdAt} - interval '2 days'` })
      .where(eq(run.trigger, "scheduled"));
    const spend = async (total: number) => {
      const used = await repairs();
      for (let i = used; i < total; i++)
        await insert(ctx.db, "run", {
          actorUserId: ctx.actor.userId,
          actorName: "Synthetic member",
          actorEmail: "",
          actorLedgerPartyShortcode: home.party.shortcode,
          actorLedgerPartyName: home.party.name,
          actorLedgerPartyKind: "person",
          ledgerPartyId: home.party.id,
          purpose: "purchase_repair",
          trigger: "scheduled",
          status: "completed",
          clientKey: `purchase-gap:synthetic-${i}`,
          createdAt: new Date(Date.now() - 3 * 86_400_000),
        });
    };
    await spend(10);
    expect(await home.admit()).toBeNull();
    await q().delete(run).where(eq(run.clientKey, "purchase-gap:synthetic-9"));
    expect(await home.admit()).not.toBeNull();
  });

  describe("under way", () => {
    async function started() {
      const home = await household();
      await home.order("SYN-1001");
      await home.check();
      return { home, code: await home.admit() };
    }
    /** The same order, repaired because its member asked. */
    async function asked() {
      const home = await household();
      const target = await home.order("SYN-1001");
      const { runShortcode: code } = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
          mode: "repair",
          url: pageOf("SYN-1001"),
        },
        { targetGrantId: home.primary.grantId },
      );
      return { home, code };
    }
    /** The member has the purchase of an earlier Run looked at. */
    async function repairAsMember(
      home: Awaited<ReturnType<typeof household>>,
      code: RunShortcode | null,
      grant = home.primary,
    ) {
      const { purchaseShortcode } = (await load(code)).input as {
        purchaseShortcode: string;
      };
      return startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          purchaseShortcode: parseShortcodeFor("purchase", purchaseShortcode),
          mode: "investigate",
          url: pageOf("SYN-1001"),
        },
        { targetGrantId: grant.grantId },
      );
    }
    const itemLines = () =>
      q().$count(expense, eq(expense.lineBasis, "item_line"));

    it("waits for a browser that can leave its pictures alone", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      expect(await claimNextBrowserCommand(ctx.db, home.primary)).toEqual({
        command: null,
        pendingCount: 0,
      });
      expect(await claimed(home.primary)).toMatchObject({
        url: pageOf("SYN-1001"),
        skipImages: true,
      });
    });

    it.each(["read", "refused", "stopped", "attended"])(
      "keeps an uploaded picture only for a member's own Run: %s",
      async (state) => {
        const attended = state === "attended";
        const { home, code } = await (attended ? asked() : started());
        await visit(code, pageOf("SYN-1001"));
        const { command } = await claimNextBrowserCommand(
          ctx.db,
          home.primary,
          undefined,
          !attended,
        );
        if (!command) throw new Error("No command was handed out");
        expect(command.skipImages).toBe(attended ? undefined : true);
        const uploads = await stageBrowserUploads(
          ctx.db,
          [1, 2].map(() => ({
            contentType: "image/png" as const,
            byteLength: 68,
          })),
        );
        await reserveBrowserMedia(ctx.db, home.primary, uploads);
        const [sent, clip] = uploads;
        if (state === "stopped")
          await setRepairWritesSwitch(ctx.db, {
            enabled: true,
            unattended: false,
          });
        await report(home.primary, command, {
          text: state === "refused" ? "Another page" : "Order SYN-1001",
          images: [
            {
              ref: "i1",
              src: `${ORIGIN}/cup.png`,
              alt: "Synthetic cup",
              width: 90,
              height: 90,
              stagedMediaKey: sent!.imageId,
            },
          ],
        });
        const left = await q()
          .select({ id: image.id })
          .from(image)
          .where(
            inArray(
              image.id,
              uploads.map(({ id }) => id),
            ),
          );
        // The other one could be a member's own clip.
        expect(left.map(({ id }) => id).sort()).toEqual(
          (attended ? uploads : [clip!]).map(({ id }) => id).sort(),
        );
        const { observation } = await readBrowserCommand(
          ctx.db,
          (await load(code)).id,
          { commandId: command.id },
        );
        expect(JSON.stringify(observation)?.includes("cup.png")).toBe(attended);
      },
    );

    it("visits its order page and no other", async () => {
      const { home, code } = await started();
      const other = `${ORIGIN}/orders/SYN-2002`;
      for (const url of [
        `${ORIGIN}/`,
        `${ORIGIN}/orders`,
        other,
        "https://elsewhere.example/orders/SYN-1001",
      ])
        expect([url, await visit(code, url)]).toMatchObject([
          url,
          { status: "refused" },
        ]);
      expect(await visit(code, pageOf("SYN-1001"))).toMatchObject({
        status: "queued",
      });
      const command = await claimed(home.primary);
      expect(
        await report(home.primary, command, {
          text: "Order SYN-1001",
          links: [
            { href: other, ref: "1", label: "Another order", kind: "order" },
          ],
        }),
      ).toMatchObject({ accepted: true });
      for (const kind of ["read", "follow", "reread"] as const)
        expect([kind, await visit(code, other, kind)]).toMatchObject([
          kind,
          { status: "refused" },
        ]);
      expect(await visit(code, pageOf("SYN-1001"), "reread")).toMatchObject({
        status: "queued",
      });
    });

    it("checks no unassigned purchase while the flag is off", async () => {
      const home = await household();
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      await home.order("SYN-1001", { account: "none", pinned: true });
      expect(await home.check()).toEqual([]);
    });

    it("replays no page once the order number changes", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        text: "Order SYN-1001",
      });
      await q()
        .update(purchase)
        .set({ orderId: "SYN-2002" })
        .where(eq(purchase.orderId, "SYN-1001"));
      expect((await visit(code, pageOf("SYN-1001"))).status).toBe("refused");
    });

    it("notes a sign-in page on another host", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        finalUrl: "https://auth.example/signin",
        challenge: { detected: true, reason: "login_required" },
      });
      expect((await visit(code, pageOf("SYN-1001"), "reread")).status).toBe(
        "refused",
      );
    });

    it("starts nothing at a store that asked for a sign-in until it finds an order", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        challenge: { detected: true, reason: "login_required" },
      });
      await finish(code);
      await q()
        .update(purchase)
        .set({ statedTotal: 2200n })
        .where(eq(purchase.orderId, "SYN-1001"));
      expect(await home.admit()).toBeNull();
      await home.order("SYN-1002", { daysAgo: 3 });
      expect(await home.check()).toContain("SYN-1002");
      expect(await home.admit()).not.toBeNull();
    });

    it.each([
      "/orders/SYN-1001",
      "/find?orderId=SYN-1001",
      "/%6Frders?orderId=SYN-1001",
      "/orders/SYN-1001?page=2",
    ])("drops a page with several orders at %s", async (path) => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      const title = "My purchases";
      const finalUrl = ORIGIN + path;
      const lines = [
        "Order #SYN-1001",
        "SYN-1001   Dec 12   $12.00   Mug",
        "SYN-2002   Dec 13   $88.00   Chair",
      ];
      const inspection = captureWasm.inspect_page_bundle({
        pageUrl: finalUrl,
        title,
        lines,
        compactText: lines.join("\n"),
        jsonLd: [],
      });
      const kind =
        inspection.kind === "order" && inspection.conflictingOrderIds
          ? "order_list"
          : browserCommandObservation.shape.kind.parse(inspection.kind);
      const result = await report(home.primary, await claimed(home.primary), {
        kind,
        title,
        finalUrl,
        text: lines.join("\n"),
      });
      const obs = (await q().select().from(browserAgentCommand))[0]
        ?.observation;
      expect([kind, result.status, !!obs]).toEqual(["order", "failed", false]);
    });

    it("does not start at an encoded history address", async () => {
      const home = await household();
      await home.order("SYN-1001");
      await home.check();
      await q()
        .update(vendorTable)
        .set({ orderUrlTemplate: ORIGIN + "/%6Frders?orderId={orderId}" })
        .where(eq(vendorTable.id, home.vendor.id));
      expect(await home.admit()).toBeNull();
    });

    it("drops another order's page that mentions this one", async () => {
      const { home, code } = await started();
      const url = pageOf("SYN-1001");
      await visit(code, url);
      const lines = [
        "Order #SYN-2002",
        "Mug   $88.00",
        "Buy it again from SYN-1001",
      ];
      const inspection = captureWasm.inspect_page_bundle({
        pageUrl: url,
        title: "Order details",
        lines,
        compactText: lines.join("\n"),
        jsonLd: [],
      });
      const kind =
        inspection.kind === "order" && inspection.conflictingOrderIds
          ? "order_list"
          : inspection.kind;
      const result = await report(home.primary, await claimed(home.primary), {
        kind: browserCommandObservation.shape.kind.parse(kind),
        text: lines.join("\n"),
      });
      expect([kind, inspection.orderId, result.status]).toEqual([
        "order",
        "SYN-2002",
        "failed",
      ]);
    });

    it("makes a stop wait for a page being kept, then withholds it", async () => {
      const { home, code } = await started();
      const { id } = await load(code);
      await visit(code, pageOf("SYN-1001"));
      const command = await claimed(home.primary);
      const waiting = (count: number) =>
        expect
          .poll(
            async () =>
              (
                await q().execute<{ count: number }>(
                  sql`SELECT count(*)::int AS count FROM pg_stat_activity
                    WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`,
                )
              ).rows[0]?.count,
            { timeout: 5000, interval: 20 },
          )
          .toBe(count);
      let settled: Promise<unknown> = Promise.resolve();
      await withTransactionDatabase(ctx.db, async (tx) => {
        await repositoryQueries(tx)
          .select()
          .from(browserAgentCommand)
          .for("update");
        const kept = report(home.primary, command, {
          text: "Order SYN-1001",
        });
        await waiting(1);
        const stop = setRepairWritesSwitch(ctx.db, {
          enabled: true,
          unattended: false,
        });
        await waiting(2);
        settled = Promise.all([kept, stop]);
      });
      await settled;
      expect(await q().select().from(browserAgentCommand)).toMatchObject([
        { status: "completed" },
      ]);
      expect(
        await readBrowserCommand(ctx.db, id, { commandId: command.id }),
      ).toMatchObject({ status: "cancelled", observation: null });
    });

    /** What can end under a Run after it was admitted. */
    const endings = {
      switch: () =>
        setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false }),
      waiver: async () =>
        setDataException(
          ctx.db,
          {
            entityId: (await q().select().from(purchase))[0]!.shortcode,
            check: "purchase_itemization",
            reason: "history_expired",
            note: "Synthetic archive expired.",
          },
          ctx.actor,
        ),
      number: () => q().update(purchase).set({ orderId: "SYN-2002" }),
      date: () =>
        q()
          .update(purchase)
          .set({ date: shiftPlainDate(today(), -40) }),
      link: () =>
        q()
          .update(vendorTable)
          .set({ orderUrlTemplate: null })
          .where(eq(vendorTable.website, ORIGIN)),
      check: () =>
        q()
          .update(run)
          .set({ retiredAt: new Date() })
          .where(eq(run.purpose, "background")),
      store: async () => {
        const twin = await insert(ctx.db, "vendor", {
          name: "Synthetic twin store",
          website: ORIGIN,
          browserDomains: [HOST],
        });
        const [party] = await q().select().from(vendorAccount);
        await insert(ctx.db, "vendorAccount", {
          ledgerPartyId: party!.ledgerPartyId,
          vendorId: twin.id,
        });
      },
    };
    const changes = Object.entries<() => Promise<unknown>>(endings);

    it.each(changes)(
      "writes nothing after a change during the second reading: %s",
      async (_name, end) => {
        const { itemize } = await readyToItemize();
        const late = itemize("key", async () => {
          await end();
        });
        await expect(late).rejects.toThrow(/no longer active/);
        expect(await itemLines()).toBe(0);
      },
    );

    it.each(changes)(
      "keeps, delivers and sends no page after a change: %s",
      async (_name, end) => {
        const { home, code } = await started();
        const { id, dispatchEventId } = await load(code);
        await visit(code, pageOf("SYN-1001"));
        const page = { text: "Order SYN-1001" };
        const first = await claimed(home.primary);
        await report(home.primary, first, page);
        const read = () =>
          readBrowserCommand(ctx.db, id, { commandId: first.id });
        const { observation } = await read();
        expect(observation?.text).toBe(page.text);
        await visit(code, pageOf("SYN-1001"), "reread");
        const second = await claimed(home.primary);
        const turn = async () => {
          let sent = false;
          const { agentModelTurn, fenceDispatchOnDb } =
            await import("~/domains/purchase-import/server/operations/agent-services");
          const answer = await agentModelTurn(
            fromPartial<Env>({
              HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
            }),
            { waitUntil: () => {} },
            id,
            {
              generation: dispatchEventId!,
              request: {
                id: crypto.randomUUID(),
                page: observation?.text ?? "",
              },
            },
            async () => {
              sent = true;
              return new Response("synthetic");
            },
            (db) => fenceDispatchOnDb(db, id, "synthetic", dispatchEventId),
          );
          expect(answer.status).toBe(sent ? 200 : 403);
          return sent;
        };
        expect(await turn()).toBe(true);

        await end();
        expect(await turn()).toBe(false);
        expect(await report(home.primary, second, page)).toMatchObject({
          accepted: false,
          status: "cancelled",
        });
        expect(await read()).toMatchObject({
          status: "cancelled",
          observation: null,
        });
        // The member may still look at what was read.
        expect(
          await readMemberPage(
            ctx.db,
            id,
            dispatchEventId,
            await browserPageReference(first.id),
          ),
        ).toMatchObject({ observation: page });
      },
    );

    it("asks again right before the second reader sends the page", async () => {
      const { itemize } = await readyToItemize();
      const late = itemize("key", async (beforeSend) => {
        await beforeSend();
        await endings.switch();
        await expect(beforeSend()).rejects.toThrow(/may not continue/);
      });
      await expect(late).rejects.toThrow(/no longer active/);
    });

    const saveReport = (code: RunShortcode | null) =>
      load(code).then(async (row) =>
        saveBrowserRepairProposal(ctx.db, row.id, {
          generation: row.dispatchEventId!,
          proposalId: crypto.randomUUID(),
          piTaskId: "synthetic",
          proposal: {
            summary: "Review",
            findings: [
              {
                id: "info",
                severity: "info",
                title: "Order",
                detail: "Synthetic review",
                sourceUrl: pageOf("SYN-1001"),
                evidenceQuote: "Pine mug",
              },
            ],
          },
        }),
      );

    it("keeps a report, and none after a stop", async () => {
      const { code } = await readyToItemize();
      expect(await saveReport(code)).toMatchObject({ status: "findings_only" });
      await endings.switch();
      await expect(saveReport(code)).rejects.toThrow(/no longer active/);
      expect(await q().$count(browserRepairProposal)).toBe(1);
    });

    it("starts at a number in the query beside a known history page", async () => {
      const home = await household();
      await home.order("SYN-1001");
      await home.check();
      const setStore = (ordersListUrl: string | null, path: string) =>
        q()
          .update(vendorTable)
          .set({
            agentHints: {
              ordersListUrl,
              notes: [],
              pagination: null,
              orderLinkPattern: null,
            },
            orderUrlTemplate: `${ORIGIN}${path}?orderId={orderId}`,
          })
          .where(eq(vendorTable.id, home.vendor.id));
      for (const [list, path] of [
        [null, "/order-details"],
        [`${ORIGIN}/history`, "/history"],
        [`${ORIGIN}/history`, "/order-details"],
        [`${ORIGIN}/orders`, "/orders"],
      ] as const) {
        await setStore(list, path);
        expect([list, path, await home.admit()]).toEqual([list, path, null]);
      }
      await setStore(`${ORIGIN}/orders`, "/order-details");
      const code = await home.admit();
      const start = `${ORIGIN}/order-details?orderId=SYN-1001`;
      expect((await load(code)).input).toMatchObject({ initialUrl: start });
      await visit(code, start);
      expect(
        await report(home.primary, await claimed(home.primary), {
          text: "Order SYN-1001",
        }),
      ).toMatchObject({ status: "completed" });
    });

    it.each(["paused", "needs_review", "paused_auth"] as const)(
      "gives its slot away while it is %s",
      async (status) => {
        const { home, code } = await started();
        await home.order("SYN-1002");
        await home.check();
        expect(await home.admit()).toBeNull();
        const { id } = await load(code);
        await q().update(run).set({ status }).where(eq(run.id, id));
        const next = await home.admit();
        expect((await load(next)).input).toMatchObject({
          initialUrl: pageOf("SYN-1002"),
        });
      },
    );

    describe("a store that asks for a sign-in or a check", () => {
      /** A history check for a second order meets the store's challenge. */
      async function historyChallenge(
        home: Awaited<ReturnType<typeof household>>,
        change: {
          off?: boolean;
          paused?: boolean;
          reason?: "challenge" | "identity";
        },
      ) {
        await home.order("SYN-1002");
        const next = await handleBrowserEvidence(ctx.db, home.primary, {
          action: "claim",
          version: 1,
          histories: [home.profile],
        });
        if (next.action !== "claim" || !next.claim) throw new Error("No check");
        if (change.off) await endings.switch();
        return handleBrowserEvidence(ctx.db, home.primary, {
          action: "report",
          version: 1,
          lease: next.claim.lease,
          run: next.claim.run,
          ...(change.paused && { profilePaused: true }),
          result: { kind: "refused", reason: change.reason ?? "challenge" },
        });
      }
      const again = async (code: RunShortcode | null) => {
        await setRepairWritesSwitch(ctx.db, {
          enabled: true,
          unattended: true,
        });
        return (await visit(code, pageOf("SYN-1001"), "reread")).status;
      };

      it.each([
        { paused: true },
        {},
        { off: true },
        { off: true, paused: true },
        { reason: "identity" as const },
        { reason: "identity" as const, paused: true },
      ])("is left alone after a history check: %j", async (change) => {
        const { home, code } = await started();
        await historyChallenge(home, change);
        expect(await again(code)).toBe("refused");
      });

      it("stays closed for another person's login until a check there finds an order", async () => {
        const { home, code } = await started();
        await historyChallenge(home, { reason: "identity", paused: true });
        await finish(code);
        const { runShortcode } = await repairAsMember(home, code);
        await visit(runShortcode, pageOf("SYN-1001"));
        await report(home.primary, await claimed(home.primary), {
          text: "Order SYN-1001",
        });
        const open = () =>
          q().$count(
            vendorAccount,
            signedInSince({ vendorAccountId: home.account.id }),
          );
        expect(await open()).toBe(0);
        const check = async (grant: ActiveGrant) => {
          const next = await handleBrowserEvidence(ctx.db, grant, {
            action: "claim",
            version: 1,
            checkHistory: home.profile,
          });
          if (next.action !== "claim" || !next.claim)
            throw new Error("No check");
          await handleBrowserEvidence(ctx.db, grant, {
            action: "report",
            version: 1,
            run: next.claim.run,
            lease: next.claim.lease,
            result: {
              kind: "missing_order",
              accountIdentityDigest: home.profile.accountIdentityDigest,
              finalUrl: `${ORIGIN}/`,
              orderFound: true,
              hasNextPage: false,
            },
          });
        };
        // Another browser's login says nothing about this one's.
        await check(await browser(ctx.actor.userId));
        expect(await open()).toBe(0);
        await check(home.primary);
        expect(await open()).toBe(1);
      });

      it("is left alone when it asked while Runs were off", async () => {
        const { home, code } = await started();
        await visit(code, pageOf("SYN-1001"));
        const { id, claimToken } = await claimed(home.primary);
        await endings.switch();
        await reportBrowserCommandResult(ctx.db, home.primary, id, {
          claimToken,
          outcome: "failed",
          errorCode: "captcha",
          errorMessage: "Challenge",
        });
        expect(await again(code)).toBe("refused");
      });

      it("is asked again after the member's own check finds an order", async () => {
        const { home, code } = await started();
        await visit(code, pageOf("SYN-1001"));
        const { id, claimToken } = await claimed(home.primary);
        const checkNow = async () => {
          const next = await handleBrowserEvidence(ctx.db, home.primary, {
            action: "claim",
            version: 1,
            checkHistory: home.profile,
          });
          return next.action === "claim" ? next.claim : null;
        };
        expect(await checkNow()).toBeNull();
        await reportBrowserCommandResult(ctx.db, home.primary, id, {
          claimToken,
          outcome: "failed",
          errorCode: "login_required",
          errorMessage: "Sign in",
        });
        expect(await again(code)).toBe("refused");
        // While these Runs are off, a found order is not looked for again.
        await endings.switch();
        expect(await checkNow()).toBeNull();
        await setRepairWritesSwitch(ctx.db, {
          enabled: true,
          unattended: true,
        });

        const claim = await checkNow();
        if (!claim) throw new Error("No check");
        expect(claim.target).toMatchObject({ orderNumber: "SYN-1001" });
        await handleBrowserEvidence(ctx.db, home.primary, {
          action: "report",
          version: 1,
          run: claim.run,
          lease: claim.lease,
          result: {
            kind: "missing_order",
            accountIdentityDigest: home.profile.accountIdentityDigest,
            finalUrl: `${ORIGIN}/`,
            orderFound: true,
            hasNextPage: false,
          },
        });
        expect(await again(code)).toBe("queued");
        expect(await checkNow()).toBeNull();
      });
    });

    describe("a store that asked to sign in", () => {
      const reason = async (
        shortcode: string,
        memberPartyId: LedgerPartyId,
      ) => {
        const work = await readRecordWorkQueueWith(
          ctx.db,
          await workQueueComposition(),
          { memberPartyId, memberOnly: true, id: shortcode },
        );
        return work.items.find(({ key }) =>
          key.startsWith("purchase-missing-items:"),
        )?.reason;
      };
      /** The store stops a Run of Cubby's, then its member has a page read. */
      async function stopThenRead(
        page: Partial<BrowserCommandObservation>,
        change: {
          browser?: "other";
          trigger?: "scheduled";
          host?: string;
        } = {},
      ) {
        const { home, code } = await started();
        const { purchaseShortcode } = (await load(code)).input as {
          purchaseShortcode: string;
        };
        await visit(code, pageOf("SYN-1001"));
        await report(home.primary, await claimed(home.primary), {
          challenge: { detected: true, reason: "login_required" },
        });
        await finish(code);
        expect(await reason(purchaseShortcode, home.party.id)).toMatch(
          /^Needs sign-in/u,
        );
        const grant = change.browser
          ? await browser(ctx.actor.userId)
          : home.primary;
        const { runShortcode } = await repairAsMember(home, code, grant);
        await visit(runShortcode, pageOf("SYN-1001"));
        await report(grant, await claimed(grant), page);
        if (change.host)
          await q()
            .update(browserAgentCommand)
            .set({
              observation: sql`${browserAgentCommand.observation} || ${JSON.stringify(
                { finalUrl: `https://${change.host}/orders/SYN-1001` },
              )}::jsonb`,
            })
            .where(eq(browserAgentCommand.status, "completed"));
        if (change.trigger)
          await q()
            .update(run)
            .set({ trigger: change.trigger })
            .where(eq(run.shortcode, runShortcode));
        const open = await q().$count(
          vendorAccount,
          signedInSince({ vendorAccountId: home.account.id }),
        );
        const row = await reason(purchaseShortcode, home.party.id);
        return {
          open: open === 1,
          needsSignIn: !!row?.startsWith("Needs sign-in"),
        };
      }
      const order = { text: "Order SYN-1001" };

      it("is read again once its member had an order read there", async () => {
        expect(await stopThenRead(order)).toEqual({
          open: true,
          needsSignIn: false,
        });
      });

      it.each([
        ["a public page", { kind: "page" as const }, {}],
        [
          "another sign-in page",
          { challenge: { detected: true, reason: "login_required" as const } },
          {},
        ],
        ["another browser", order, { browser: "other" as const }],
        ["a Run of Cubby's own", order, { trigger: "scheduled" as const }],
        ["a page of another store", order, { host: "mystore.example" }],
      ])("stays closed after %s", async (_what, page, change) => {
        expect(await stopThenRead(page, change)).toEqual({
          open: false,
          needsSignIn: true,
        });
      });
    });

    it("leaves a store alone that stopped its member's own repair", async () => {
      const home = await household();
      const target = await home.order("SYN-1001", {
        account: "none",
        pinned: true,
      });
      const { runShortcode } = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
          mode: "repair",
          url: pageOf("SYN-1001"),
        },
        { targetGrantId: home.primary.grantId },
      );
      await visit(runShortcode, pageOf("SYN-1001"));
      const { id, claimToken } = await claimed(home.primary);
      await reportBrowserCommandResult(ctx.db, home.primary, id, {
        claimToken,
        outcome: "failed",
        errorCode: "login_required",
        errorMessage: "Sign in",
      });
      expect(
        await q().$count(
          vendorAccount,
          signedInSince({ vendorAccountId: home.account.id }),
        ),
      ).toBe(0);
    });

    it("goes by the newest check of the order", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      const { id, claimToken } = await claimed(home.primary);
      await reportBrowserCommandResult(ctx.db, home.primary, id, {
        claimToken,
        outcome: "failed",
        errorCode: "captcha",
        errorMessage: "Challenge",
      });
      const next = await handleBrowserEvidence(ctx.db, home.primary, {
        action: "claim",
        version: 1,
        checkHistory: home.profile,
      });
      if (next.action !== "claim" || !next.claim) throw new Error("No check");
      await handleBrowserEvidence(ctx.db, home.primary, {
        action: "report",
        version: 1,
        run: next.claim.run,
        lease: next.claim.lease,
        result: {
          kind: "missing_order",
          accountIdentityDigest: home.profile.accountIdentityDigest,
          finalUrl: `${ORIGIN}/`,
          orderFound: false,
          hasNextPage: false,
        },
      });
      // Another order ends the challenge, and says nothing about this one.
      await home.order("SYN-1002", { daysAgo: 5 });
      expect(await home.check()).toEqual(["SYN-1002"]);
      expect((await visit(code, pageOf("SYN-1001"), "reread")).status).toBe(
        "refused",
      );
      await finish(code);
      expect((await load(await home.admit())).input).toMatchObject({
        initialUrl: pageOf("SYN-1002"),
      });
    });

    it("sends nothing once the member blocks the store", async () => {
      const { home, code } = await started();
      const { id } = await load(code);
      await updateMemberSettings(ctx.db, home.primary.member, {
        deniedDomains: [HOST],
      });
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).toBeNull();
      await finish(code);
      await updateMemberSettings(ctx.db, home.primary.member, {
        deniedDomains: [],
      });
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).not.toBeNull();
    });

    it("shows its member the page after it ended, and no blocked store", async () => {
      const { home, code } = await started();
      const { id, dispatchEventId } = await load(code);
      await visit(code, pageOf("SYN-1001"));
      const command = await claimed(home.primary);
      await report(home.primary, command, { text: "Order SYN-1001" });
      await endings.switch();
      await markRunFailed(ctx.db, {
        runId: id,
        dispatchEventId,
        failureCode: "agent_transient",
      });
      const page = async () =>
        readMemberPage(
          ctx.db,
          id,
          dispatchEventId,
          await browserPageReference(command.id),
        );
      expect((await page()).observation?.text).toBe("Order SYN-1001");
      expect(
        (await readBrowserCommand(ctx.db, id, { commandId: command.id }))
          .observation,
      ).toBeNull();
      await updateMemberSettings(ctx.db, home.primary.member, {
        deniedDomains: [HOST],
      });
      expect((await page()).observation).toBeNull();
    });

    it("notes no sign-in on a page a member's own Run had cancelled", async () => {
      const { home, code } = await asked();
      await visit(code, pageOf("SYN-1001"));
      const { id, claimToken } = await claimed(home.primary);
      await finish(code);
      await reportBrowserCommandResult(ctx.db, home.primary, id, {
        claimToken,
        outcome: "failed",
        errorCode: "captcha",
        errorMessage: "Challenge",
      });
      expect(await q().select().from(browserAgentCommand)).toMatchObject([
        { status: "cancelled", errorCode: null },
      ]);
    });

    it("may close its turn after its own items, until they are undone", async () => {
      const { target, code, itemize } = await readyToItemize();
      const { id } = await load(code);
      const receipt = await itemize();
      if (receipt.status !== "applied") throw new Error("Not applied");
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).not.toBeNull();
      expect(await itemize()).toMatchObject({ ...receipt, replayed: true });

      // A stop holds here too, and leaves the undo alone.
      await endings.switch();
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).toBeNull();
      const undo = () =>
        undoPurchaseItemization(
          ctx.db,
          { ...ctx.actor, writeSource: "repair_undo" },
          { purchaseId: target.id, receiptRef: receipt.receiptRef },
        );
      await undo();
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: true });
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).toBeNull();
    });

    it("may not go on when someone else listed the items", async () => {
      const { target, code } = await readyToItemize();
      await q()
        .update(expense)
        .set({ lineBasis: "item_line" })
        .where(eq(expense.purchaseId, target.id));
      const { id } = await load(code);
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).toBeNull();
    });

    it("delivers no page once the order number changes", async () => {
      const { home, code } = await started();
      const row = await load(code);
      await visit(code, pageOf("SYN-1001"));
      const cmd = await claimed(home.primary);
      await report(home.primary, cmd, { text: "Order SYN-1001" });
      await q()
        .update(purchase)
        .set({ orderId: "SYN-2002" })
        .where(eq(purchase.orderId, "SYN-1001"));
      const result = await readBrowserCommand(ctx.db, row.id, {
        commandId: cmd.id,
      });
      expect(result.status).not.toEqual("completed");
    });

    it("drops a page still being read when a member stops it", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      const cmd = await claimed(home.primary);
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      await report(home.primary, cmd, { text: "Order SYN-1001" });
      expect(
        (await q().select().from(browserAgentCommand))[0]?.observation,
      ).toBeNull();
    });

    it("withholds a page it already has after a stop", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        text: "Order SYN-1001",
      });
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      expect((await visit(code, pageOf("SYN-1001"))).status).toBe("refused");
    });

    it("drops an order history that links to no order", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      const title = "My purchases";
      const finalUrl = ORIGIN + "/orders";
      const lines = [
        "SYN-1001   Dec 12   $12.00   Mug",
        "SYN-2002   Dec 13   $88.00   Chair",
      ];
      const inspection = captureWasm.inspect_page_bundle({
        pageUrl: finalUrl,
        title,
        lines,
        compactText: lines.join("\n"),
        jsonLd: [],
      });
      const kind =
        inspection.kind === "order" && inspection.conflictingOrderIds
          ? "order_list"
          : browserCommandObservation.shape.kind.parse(inspection.kind);
      await report(home.primary, await claimed(home.primary), {
        kind,
        title,
        finalUrl,
        text: lines.join("\n"),
      });
      expect(
        (await q().select().from(browserAgentCommand))[0]?.observation,
      ).toBeNull();
    });

    it("drops a page about a split of the order", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        text: "Order SYN-1001-2",
      });
      expect(
        (await q().select().from(browserAgentCommand))[0]?.observation,
      ).toBeNull();
    });

    it("visits nothing once the grant is gone", async () => {
      const { home, code } = await started();
      await revokeMemberGrant(ctx.db, ctx.actor.userId, home.primary.grantId);
      expect((await visit(code, pageOf("SYN-1001"))).status).toBe("refused");
    });

    it("stops when the order number changes", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await q()
        .update(purchase)
        .set({ orderId: "SYN-2002" })
        .where(eq(purchase.orderId, "SYN-1001"));
      expect((await claimNext(home.primary)).command).toBeNull();
    });

    it("stays unattended through resume, redispatch and funding", async () => {
      const { code } = await started();
      const original = await load(code);
      const control = (
        action: "pause" | "resume" | "retry_dispatch" | "retry",
      ) => controlRun(ctx.db, ctx.actor, { runPublicId: code!, action });
      const host = runServicesFor(
        fromPartial<Env>({
          HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
        }),
        { waitUntil: () => {} },
        original.id,
      );
      let last = original.dispatchEventId!;
      const check = async () => {
        const row = await load(code);
        expect(row.trigger).toBe("scheduled");
        expect(row.dispatchEventId).not.toBe(last);
        expect(await host.canDispatchCoordinator(last)).toBe(false);
        await expect(host.admitInference("paid")).rejects.toThrow(
          /only allows included/,
        );
        last = row.dispatchEventId!;
        expect(await host.canDispatchCoordinator(last)).toBe(true);
        expect(await host.loadScope()).toMatchObject({
          unattended: true,
          includedOnly: true,
          generation: last,
        });
      };
      await control("retry_dispatch");
      await check();
      await pauseRunForAuthorization(ctx.db, original.id);
      await resumeAuthorizedRuns(ctx.db, ctx.actor.userId);
      await check();
      await control("pause");
      await control("resume");
      await check();
      await q()
        .update(run)
        .set({
          status: "needs_review",
          failureCode: "execution_limit",
          updatedAt: new Date(Date.now() - 5000),
        })
        .where(eq(run.id, original.id));
      expect(
        await redispatchFundingPausedImports(ctx.db, new Date(), {
          includedAvailable: false,
        }),
      ).toBe(0);
      expect(
        await redispatchFundingPausedImports(ctx.db, new Date(), {
          includedAvailable: true,
        }),
      ).toBe(1);
      await check();
      await q()
        .update(run)
        .set({ status: "failed" })
        .where(eq(run.id, original.id));
      await expect(control("retry")).rejects.toThrow(/targets|retry/);
      expect(await repairs()).toBe(1);
    });

    it("does not open the history through a template with a fragment", async () => {
      const home = await household();
      await home.order("SYN-1001");
      await home.check();
      await q()
        .update(vendorTable)
        .set({ orderUrlTemplate: ORIGIN + "/orders#{orderId}" })
        .where(eq(vendorTable.id, home.vendor.id));
      expect(await home.admit()).toBeNull();
    });

    it.each([3, 10])(
      "gives the last of %s starts to one of two members",
      async (cap) => {
        const home = await household();
        await home.order("SYN-1001");
        await home.check();
        const partner = await partnerOf(home);
        await setRepairWritesSwitch(
          ctx.db,
          { enabled: true, unattended: true },
          partner.party.id,
        );
        await insert(ctx.db, "purchase", {
          date: today(),
          displayLabel: "Synthetic order",
          vendorId: home.vendor.id,
          vendorAccountId: partner.account.id,
          orderId: "SYN-1002",
          itemizationExpectation: "required",
        });
        expect(
          await home.check(true, partner.primary, partner.profile),
        ).toContain("SYN-1002");
        for (let i = 0; i < cap - 1; i++)
          await insert(ctx.db, "run", {
            actorUserId: ctx.actor.userId,
            actorName: "Synthetic",
            actorEmail: "",
            actorLedgerPartyShortcode: home.party.shortcode,
            actorLedgerPartyName: home.party.name,
            actorLedgerPartyKind: "person",
            ledgerPartyId: home.party.id,
            purpose: "purchase_repair",
            trigger: "scheduled",
            status: "completed",
            clientKey: "purchase-gap:other-" + i,
            createdAt: new Date(Date.now() - (cap === 3 ? 0 : 3 * 86400000)),
          });
        const results = await Promise.all([
          home.admit(),
          home.admit(partner.primary, partner.profile),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await repairs()).toBe(cap);
      },
    );

    it("does not carry a check over to another purchase with the same number", async () => {
      const home = await household();
      const first = await home.order("SYN-1001");
      await home.check();
      await q()
        .update(purchase)
        .set({ orderId: null })
        .where(eq(purchase.id, first.id));
      await home.order("SYN-1001");
      expect(await home.admit()).toBeNull();
    });

    it("does not ask a store again after a sign-in page", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        challenge: { detected: true, reason: "login_required" },
      });
      expect(await visit(code, pageOf("SYN-1001"), "reread")).toMatchObject({
        status: "refused",
      });
    });

    it("is left alone when a member starts their own repair", async () => {
      const { home, code } = await started();
      const row = await load(code);
      const purchaseShortcode = parseShortcodeFor(
        "purchase",
        (await q().select().from(purchase))[0]!.shortcode,
      );
      const manual = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        { purchaseShortcode, mode: "repair" },
      );
      expect(manual.runShortcode).not.toBe(code);
      expect(await load(code)).toMatchObject({
        trigger: "scheduled",
        dispatchEventId: row.dispatchEventId,
        input: { includedOnly: true },
      });
    });

    /** The order's tip as a second bank charge, on a purchase of its own. */
    async function chargedApart(
      { party, vendor }: Awaited<ReturnType<typeof household>>,
      target: { id: PurchaseId },
      charge: typeof financialTransaction.$inferSelect,
      tip: number,
    ) {
      const amount = moneyToMinor(tip);
      const { accountId } = charge;
      const day = charge.transactionDate!;
      const second = await seedBankTransaction(ctx.db, {
        accountId,
        kind: "purchase",
        status: "posted",
        amount,
        transactionDate: day,
        postedDate: day,
        merchant: vendor.name,
      });
      const { id: purchaseId } = await insert(ctx.db, "purchase", {
        date: day,
        vendorId: vendor.id,
        purchaserOverrideId: party.id,
      });
      await insert(ctx.db, "expense", {
        purchaseId,
        name: vendor.name,
        cost: amount,
        date: day,
        lineBasis: "allocation",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        bookingTransactionCode: second.shortcode,
      });
      await q()
        .insert(financialTransactionAllocation)
        .values({ transactionId: second.id, purchaseId, amountMinor: amount });
      await q()
        .update(purchase)
        .set({ statedTotal: null, purchaserOverrideId: party.id })
        .where(eq(purchase.id, target.id));
      await q()
        .update(expense)
        .set({ bookingTransactionCode: charge.shortcode })
        .where(eq(expense.purchaseId, target.id));
      // The bank's own records say these are two charges.
      await q()
        .insert(externalSource)
        .values({ slug: "monarch", label: "Monarch" })
        .onConflictDoNothing();
      const batch = await insert(ctx.db, "transactionImport", {
        source: "monarch",
        label: "Synthetic import",
        fingerprint: crypto.randomUUID(),
      });
      for (const accepted of [charge, second]) {
        const id = parseEntityId(
          "sourceTransactionRecord",
          crypto.randomUUID(),
        );
        await insert(ctx.db, "sourceTransactionRecord", {
          id,
          eventId: id,
          source: "monarch",
          batchId: batch.id,
          identityScope: `monarch:${accountId}`,
          identityKind: "provider",
          providerIdentity: id,
          providerTransactionId: id,
          accountId,
          accountDescriptor: "Synthetic card",
          statementDate: day,
          amount: accepted.amount,
          providerAmount: accepted.amount,
          rawDescription: vendor.name,
          providerStatus: "posted",
          factFingerprint: id,
          acceptedTransactionId: accepted.id,
        });
      }
    }

    /** Its bank placeholder, paid in full by its member's own card. */
    async function pay(
      home: Awaited<ReturnType<typeof household>>,
      target: { id: PurchaseId; date: string | null },
      day = target.date!,
    ) {
      const card = await insert(ctx.db, "financialAccount", {
        name: "Synthetic card",
        identity: { kind: "cash" },
        ledgerPartyId: home.party.id,
        cardNumbers: [
          {
            last4: "4242",
            kind: "primary",
            validFrom: null,
            validTo: null,
            note: null,
          },
        ],
      });
      const charge = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 2000n,
        transactionDate: day,
        postedDate: day,
        merchant: home.vendor.name,
      });
      await q()
        .update(purchase)
        .set({ statedTotal: 2000n })
        .where(eq(purchase.id, target.id));
      await insert(ctx.db, "expense", {
        purchaseId: target.id,
        name: home.vendor.name,
        cost: 2000n,
        date: day,
        lineBasis: "allocation",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
      });
      await q().insert(financialTransactionAllocation).values({
        transactionId: charge.id,
        purchaseId: target.id,
        amountMinor: 2000n,
      });
      return { card, charge };
    }

    /** A Run that has read its page, up to the write. */
    async function readyToItemize({
      checked = true,
      ending = "4242",
      /** Charged apart from the rest of the order. */
      tip = 0,
      printed = `Visa${ending && ` ending in ${ending}`} $${20 + tip}.00`,
      /** Days from the order to the date Cubby recorded. */
      lag = 0,
      ...change
    }: {
      checked?: boolean;
      ending?: string;
      tip?: number;
      printed?: string;
      lag?: number;
      account?: "none";
      pinned?: boolean;
    } = {}) {
      const home = await household();
      const target = await home.order("SYN-1001", change);
      const day = shiftPlainDate(target.date!, -lag);
      const { card, charge } = await pay(home, target, day);
      if (tip) await chargedApart(home, target, charge, tip);
      if (checked) await home.check();
      const code = await home.admit();
      const active = await load(code);
      await visit(code, pageOf("SYN-1001"));
      const command = await claimed(home.primary);
      const text = `Order SYN-1001
Order placed ${day}
Pine mug
Qty: 1
$12.00
Oak tray
Qty: 1
$8.00
${tip ? `Tip $${tip}.00\n` : ""}Grand total $${20 + tip}.00
Payment method
${printed}`;
      await report(home.primary, command, { text });
      const claim = {
        orderId: "SYN-1001",
        orderedAt: day,
        currency: "USD",
        total: 20 + tip,
        subtotal: null,
        lines: [
          { title: "Pine mug", amount: 12 },
          { title: "Oak tray", amount: 8 },
        ].map((line) => ({
          ...line,
          quantity: 1,
          unit: null,
          unitPrice: null,
        })),
        charges: tip
          ? [{ kind: "tip" as const, label: "Tip", amount: tip }]
          : [],
        payments: [
          {
            tender: "card" as const,
            label: ending ? `Visa ending in ${ending}` : "Visa",
            amount: 20 + tip,
            cardLastFour: ending || null,
          },
        ],
        refunds: [],
        tenderNotes: [],
        tender: "single_payment" as const,
        confidence: "high" as const,
        warnings: [],
      };
      const pageRef = await browserPageReference(command.id);
      const enter: EnterRepair = (db, work) =>
        withTransactionDatabase(db, (tx) =>
          work(tx, { runId: active.id, generation: active.dispatchEventId! }),
        );
      const itemize = (
        requestKey = "first",
        during: (beforeSend: () => Promise<void>) => Promise<void> = async () =>
          undefined,
        page = pageRef,
      ) =>
        itemizePurchase(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          enter,
          {
            requestKey,
            purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
            pageRef: page,
            order: claim,
          },
          {
            read: async (_page, { beforeSend }) => (
              await during(beforeSend),
              {
                order: claimAsExtraction(claim),
                model: "synthetic-reader",
              }
            ),
          },
        );
      return {
        home,
        target,
        code,
        charge,
        card,
        itemize,
        enter,
        pageRef,
        text,
      };
    }

    describe("without a history check", () => {
      const lines = () =>
        q().$count(expense, eq(expense.lineBasis, "item_line"));
      const saveFrom = (
        { target, enter, pageRef }: Awaited<ReturnType<typeof readyToItemize>>,
        page = pageRef,
      ) =>
        saveOrderPage(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          enter,
          {
            requestKey: page,
            purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
            pageRef: page,
            orderId: "SYN-1001",
          },
        );

      it("saves nothing before the order page matches the payment in full", async () => {
        const ready = await readyToItemize({ checked: false });
        const { code, itemize } = ready;
        const { input } = await load(code);
        expect(input).toMatchObject({ admission: { orderNumber: "SYN-1001" } });
        expect(input).not.toHaveProperty("admission.accountIdentityDigest");
        const save = () => saveFrom(ready);
        await expect(save()).rejects.toThrow(/Itemize this purchase first/);
        expect(await itemize()).toMatchObject({ status: "applied" });
        expect(await save()).toMatchObject({ status: "applied" });
      });

      it.each([
        ["no printed card", { ending: "" }],
        ["unknown card", {}],
        ["another day", {}],
        ["a card only the readers give", { printed: "Visa $20.00" }],
        [
          "digits that are no card's",
          { printed: "Visa $20.00\nContact phone ending in 4242" },
        ],
        [
          "digits under another label",
          { printed: "Visa $20.00\nContact phone\n•••• 4242" },
        ],
        [
          "a card from a list of them",
          { printed: "Visa $20.00\nYour cards\nVisa ending in 4242" },
        ],
        [
          "two different totals",
          { printed: "Visa ending in 4242\nAmount charged $25.00" },
        ],
        [
          "a card saved for later",
          { printed: "Visa $20.00\nSaved cards\nVisa ending in 4242" },
        ],
        [
          "two cards of the account",
          { printed: "Visa ending in 4242 $20.00\nVisa ending in 4343" },
        ],
        ["an order from long before the recorded date", { lag: 8 }],
        ["an order after the recorded date", { lag: -1 }],
      ] as const)("changes nothing for %s", async (gap, change) => {
        const { itemize, charge, card } = await readyToItemize({
          checked: false,
          ...change,
        });
        if (gap === "two cards of the account")
          await q()
            .update(financialAccount)
            .set({
              cardNumbers: ["4242", "4343"].map((last4) => ({
                last4,
                kind: "unknown" as const,
                validFrom: null,
                validTo: null,
                note: null,
              })),
            })
            .where(eq(financialAccount.id, card.id));
        if (gap === "unknown card")
          await q().update(financialAccount).set({ cardNumbers: [] });
        if (gap === "another day")
          await q()
            .update(financialTransaction)
            .set({ transactionDate: shiftPlainDate(today(), -25) })
            .where(eq(financialTransaction.id, charge.id));
        expect(await itemize()).toMatchObject({
          status: "refused",
          reason: "needs_member",
          field: "payments",
        });
        expect(await lines()).toBe(0);
      });

      it.each([true, false])(
        "joins no tip charged apart, also when a history check knew the login: %s",
        async (checked) => {
          const { itemize } = await readyToItemize({ checked, tip: 2 });
          expect(await itemize()).toMatchObject({
            status: "refused",
            reason: "needs_member",
            field: "payments",
          });
          expect(await lines()).toBe(0);
          expect(await q().$count(purchase, notDeleted(purchase))).toBe(2);
        },
      );

      it("goes on after the bank's later date gave way to the order's", async () => {
        const ready = await readyToItemize({ checked: false, lag: 3 });
        expect(await ready.itemize()).toMatchObject({ status: "applied" });
        expect(await saveFrom(ready)).toMatchObject({ status: "applied" });
      });

      it("stops once the recorded date changes", async () => {
        const { target, itemize } = await readyToItemize({ checked: false });
        await q()
          .update(purchase)
          .set({ date: shiftPlainDate(target.date!, 1) })
          .where(eq(purchase.id, target.id));
        await expect(itemize()).rejects.toThrow(/no longer active/);
      });

      it.each(["own", "shared", "lent"] as const)(
        "names the store account only on a card nobody else uses: %s",
        async (use) => {
          const ready = await readyToItemize({
            checked: false,
            account: "none",
            pinned: true,
          });
          const { home, target, card } = ready;
          const partner = await partnerOf(home);
          const everyone = await insert(ctx.db, "ledgerParty", {
            kind: "household",
            name: "Synthetic household",
          });
          await q()
            .update(financialAccount)
            .set({
              identity: { kind: "credit_card", network: "visa" },
              // One lent out is still its member's, and no less used by others.
              ledgerPartyId: use === "lent" ? home.party.id : everyone.id,
              primaryCardholderId: home.party.id,
              authorizedUsers:
                use === "own"
                  ? []
                  : [
                      {
                        ledgerPartyId: parseShortcodeFor(
                          "ledgerParty",
                          partner.party.shortcode,
                        ),
                        validFrom: null,
                        validTo: null,
                      },
                    ],
            })
            .where(eq(financialAccount.id, card.id));
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          expect(await lines()).toBe(2);
          expect(await saveFrom(ready)).toMatchObject({ status: "applied" });
          const [row] = await q()
            .select({ account: purchase.vendorAccountId })
            .from(purchase)
            .where(eq(purchase.id, target.id));
          expect(row?.account).toBe(use === "own" ? home.account.id : null);
        },
      );

      it.each([
        ["the same payment", (text: string) => text, "applied"],
        [
          "another total",
          (text: string) =>
            text.replaceAll("$20.00", "$25.00").replace("$8.00", "$13.00"),
          "refused",
        ],
        [
          "another card",
          (text: string) => text.replace("4242", "4343"),
          "refused",
        ],
        [
          "no card",
          (text: string) => text.replace(" ending in 4242", ""),
          "refused",
        ],
        [
          "no clear total",
          (text: string) =>
            text
              .replace(
                "Grand total $20.00",
                "Subtotal $20.00\nShipping $5.00\nAmount charged $25.00",
              )
              .replace("4242 $20.00", "4242 $25.00"),
          "refused",
        ],
      ])(
        "reads the order page again with %s",
        async (_what, change, status) => {
          const ready = await readyToItemize({ checked: false });
          const { home, code } = ready;
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          await visit(code, pageOf("SYN-1001"), "reread");
          const command = await claimed(home.primary);
          await report(home.primary, command, { text: change(ready.text) });
          expect(
            await saveFrom(ready, await browserPageReference(command.id)),
          ).toMatchObject({ status });
          // Nor does the first page stand once a later one contradicts it.
          expect(await saveFrom(ready)).toMatchObject({ status });
        },
      );

      it.each(["before", "during"] as const)(
        "books nothing after another read shows another card: %s the second reading",
        async (when) => {
          const { home, code, text, itemize } = await readyToItemize({
            checked: false,
          });
          const reread = async () => {
            await visit(code, pageOf("SYN-1001"), "reread");
            await report(home.primary, await claimed(home.primary), {
              text: text.replace("4242", "4343"),
            });
          };
          if (when === "before") await reread();
          expect(
            await itemize("first", when === "during" ? reread : undefined),
          ).toMatchObject({ status: "refused", field: "payments" });
          expect(await lines()).toBe(0);
        },
      );

      describe("lifts a stop of the store account", () => {
        type Ready = Awaited<ReturnType<typeof readyToItemize>>;
        /** A browser that is gone by now met a stop there, a day ago unless
         * the test says when. */
        async function stoppedBefore(
          { home }: Pick<Ready, "home">,
          change: { login?: "other"; at?: Date; grant?: ActiveGrant } = {},
        ) {
          const met = change.grant ?? (await browser(ctx.actor.userId));
          const at = change.at ?? new Date(Date.now() - 86_400_000);
          const reason = change.login ? "identity" : "challenge";
          const check = await insert(ctx.db, "run", {
            actorUserId: ctx.actor.userId,
            ledgerPartyId: home.party.id,
            actorName: "Synthetic member",
            actorEmail: "",
            purpose: "background",
            status: "failed",
            trigger: "scheduled",
          });
          const input = {
            kind: "browser_evidence",
            grantId: met.grantId,
            approval: { vendorAccount: home.profile.vendorAccount },
            result: { kind: "refused", reason },
            [change.login ? "otherLoginAt" : "challengedAt"]: at.toISOString(),
          };
          await q()
            .update(run)
            .set({ endedAt: at, input: sql`${JSON.stringify(input)}::jsonb` })
            .where(eq(run.id, check.id));
          if (change.grant) return;
          await q()
            .update(browserCompanionGrant)
            .set({ revokedAt: new Date() })
            .where(eq(browserCompanionGrant.id, met.grantId));
        }
        /** Its member asked for the Run, as a stop leaves no other. */
        const byMember = async (
          change?: Parameters<typeof readyToItemize>[0],
        ) => {
          const ready = await readyToItemize({ checked: false, ...change });
          await q()
            .update(run)
            .set({ trigger: "manual" })
            .where(eq(run.shortcode, ready.code!));
          return ready;
        };
        const open = ({ home }: Ready) =>
          q().$count(
            vendorAccount,
            signedInSince({ vendorAccountId: home.account.id }),
          );

        it.each([{ login: "other" as const }, {}])(
          "once an order page proves the member's own login: %j",
          async (stop) => {
            const ready = await byMember();
            await stoppedBefore(ready, stop);
            expect(await open(ready)).toBe(0);
            const saved = await ready.itemize();
            expect(saved).toMatchObject({ status: "applied" });
            expect(await open(ready)).toBe(1);
            if (saved.status !== "applied") return;
            await undoPurchaseItemization(
              ctx.db,
              { ...ctx.actor, writeSource: "repair_undo" },
              { purchaseId: ready.target.id, receiptRef: saved.receiptRef },
            );
            expect(await open(ready)).toBe(0);
          },
        );

        it("not by a page asked for before the stop", async () => {
          const ready = await byMember();
          await stoppedBefore(ready, { login: "other", at: new Date() });
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          expect(await open(ready)).toBe(0);
        });

        it("not by a page that was already open", async () => {
          const ready = await byMember();
          await stoppedBefore(ready, { login: "other" });
          await q().update(browserAgentCommand).set({ piTaskId: "seed" });
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          expect(await open(ready)).toBe(0);
        });

        it.each([
          ["no card", { printed: "Visa $20.00" }],
          ["a date too far from the payment", { lag: 8 }],
        ])(
          "not by a page with %s, which still saves",
          async (_what, change) => {
            const ready = await byMember(change);
            await stoppedBefore(ready, { login: "other" });
            expect(await ready.itemize()).toMatchObject({ status: "applied" });
            expect(await open(ready)).toBe(0);
          },
        );

        it.each([
          ["loaded before the stop", true, 0],
          ["loaded after the stop", false, 1],
        ])("by reading a page again: %s", async (_when, late, opened) => {
          const ready = await byMember();
          await stoppedBefore(ready, {
            login: "other",
            ...(late && { at: new Date() }),
          });
          await visit(ready.code, pageOf("SYN-1001"), "reread");
          const command = await claimed(ready.home.primary);
          await report(ready.home.primary, command, { text: ready.text });
          const page = await browserPageReference(command.id);
          expect(await ready.itemize("first", undefined, page)).toMatchObject({
            status: "applied",
          });
          expect(await open(ready)).toBe(opened);
        });

        it("not by items of a Run that Cubby started", async () => {
          const ready = await readyToItemize({ checked: false });
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          await stoppedBefore(ready, { login: "other" });
          expect(await open(ready)).toBe(0);
        });

        it("not by a page that gave the purchase its order number", async () => {
          const ready = await byMember();
          await stoppedBefore(ready, { login: "other" });
          await q()
            .update(purchase)
            .set({ orderId: null })
            .where(eq(purchase.id, ready.target.id));
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          expect(await open(ready)).toBe(0);
        });

        it("not by a page whose number this Run saved from it", async () => {
          const ready = await byMember();
          const { home, target } = ready;
          await stoppedBefore(ready, { login: "other" });
          await q()
            .update(purchase)
            .set({ orderId: null })
            .where(eq(purchase.id, target.id));
          // A link saved earlier lets the Run fill the number.
          await q()
            .insert(browserOrderLocator)
            .values({
              ledgerPartyId: home.party.id,
              vendorId: home.vendor.id,
              purchaseId: target.id,
              orderKey: "order:SYN-1001",
              orderId: "SYN-1001",
              verifiedAt: new Date(),
              detailUrl: pageOf("SYN-1001"),
            });
          expect(await saveFrom(ready)).toMatchObject({ status: "applied" });
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          expect(await open(ready)).toBe(0);
        });

        it("not by a page that shows another order", async () => {
          const ready = await byMember();
          await stoppedBefore(ready, { login: "other" });
          await visit(ready.code, pageOf("SYN-1001"), "reread");
          const command = await claimed(ready.home.primary);
          await report(ready.home.primary, command, {
            text: `${ready.text}\nBuy again from SYN-1002`,
          });
          const page = await browserPageReference(command.id);
          expect(await ready.itemize("first", undefined, page)).toMatchObject({
            status: "applied",
          });
          expect(await open(ready)).toBe(0);
        });

        it("not by an order whose tip was charged apart", async () => {
          const ready = await byMember({ tip: 2 });
          await stoppedBefore(ready, { login: "other" });
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          expect(await open(ready)).toBe(0);
        });

        it.each([
          ["before the other login", 86_400_000, false],
          ["at the same moment", 0, false],
          ["before it, for a paid order", 86_400_000, true],
        ])(
          "but starts nothing from a check made %s",
          async (_when, earlier, paid) => {
            const home = await household();
            const stale = await home.order("SYN-1002");
            await home.order("SYN-1003", { daysAgo: 5 });
            expect((await home.check()).toSorted()).toEqual([
              "SYN-1002",
              "SYN-1003",
            ]);
            if (paid) await pay(home, stale);
            // The later check of the other order is what ended this stop.
            const at = new Date(Date.now() - 86_400_000);
            await stoppedBefore(
              { home },
              { login: "other", at, grant: home.primary },
            );
            await q()
              .update(run)
              .set({ endedAt: new Date(at.getTime() - earlier) })
              .where(
                sql`${run.input}->'approval'->>'orderNumber' = 'SYN-1002'`,
              );
            const code = await home.admit();
            expect((await load(code)).input).toMatchObject({
              initialUrl: pageOf("SYN-1003"),
            });
            await finish(code);
            expect(await home.admit()).toBeNull();
          },
        );

        it("not by a card someone else uses too", async () => {
          const ready = await byMember();
          await stoppedBefore(ready, { login: "other" });
          const partner = await partnerOf(ready.home);
          await q()
            .update(financialAccount)
            .set({
              authorizedUsers: [
                {
                  ledgerPartyId: parseShortcodeFor(
                    "ledgerParty",
                    partner.party.shortcode,
                  ),
                  validFrom: null,
                  validTo: null,
                },
              ],
            })
            .where(eq(financialAccount.id, ready.card.id));
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          expect(await open(ready)).toBe(0);
        });
      });

      it("keeps the proof to the dispatch that gave it", async () => {
        const ready = await readyToItemize({ checked: false });
        const { code } = ready;
        expect(await ready.itemize()).toMatchObject({ status: "applied" });
        const { id } = await load(code);
        const generation = crypto.randomUUID();
        await q()
          .update(run)
          .set({ dispatchEventId: generation })
          .where(eq(run.id, id));
        // It could use nothing the page says, so the page is not read again.
        expect(await visit(code, pageOf("SYN-1001"))).toMatchObject({
          status: "refused",
        });
        await expect(
          saveFrom({
            ...ready,
            enter: (db, work) =>
              withTransactionDatabase(db, (tx) =>
                work(tx, { runId: id, generation }),
              ),
          }),
        ).rejects.toThrow(/Itemize this purchase first/);
      });
    });

    it("asks only what its member has to decide", async () => {
      const { home, target, pageRef, enter } = await readyToItemize();
      const save = () =>
        saveOrderPage(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          enter,
          {
            requestKey: "page",
            purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
            pageRef,
            orderId: "SYN-1001",
          },
        );
      const questions = async () =>
        (
          await readNeedsYouQuestions(ctx.db, {
            memberPartyId: home.party.id,
          })
        ).items;
      const saved = {
        ledgerPartyId: home.party.id,
        vendorId: home.vendor.id,
        purchaseId: target.id,
        orderKey: "order:SYN-1001",
        verifiedAt: new Date(),
        detailUrl: `${ORIGIN}/account/orders/SYN-1001`,
      };
      await q().insert(browserOrderLocator).values(saved);
      expect(await save()).toMatchObject({ reason: "needs_choice" });
      const [asked] = await questions();
      const [part] = (asked && "parts" in asked && asked.parts) || [];
      expect(part).toMatchObject({ title: "Order SYN-1001" });
      expect(await q().select().from(browserOrderLocator)).toMatchObject([
        saved,
      ]);

      // A stop also keeps it from asking, but not its member from answering.
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      await expect(save()).rejects.toThrow(/no longer active/);
      const yes = part!.choices[0]!.id;
      await answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        { questionId: asked!.id, actionId: yes },
        {
          memberPartyId: home.party.id,
          answer: (tx, row) => answerRepairQuestion(tx, ctx.actor, row, [yes]),
        },
      );
      expect(await questions()).toEqual([]);
      expect(await q().select().from(browserOrderLocator)).toMatchObject([
        {
          ...saved,
          verifiedAt: expect.any(Date),
          detailUrl: pageOf("SYN-1001"),
        },
      ]);
    });

    it("links its items from its order page, and opens no other", async () => {
      const ready = await readyToItemize();
      const { home, target, code, enter } = ready;
      const actor = { ...ctx.actor, writeSource: "pi_repair" as const };
      const purchaseShortcode = parseShortcodeFor("purchase", target.shortcode);
      const itemized = await ready.itemize();
      if (itemized.status !== "applied") throw new Error("Not itemized");
      const link = async (pageRef: string) => {
        const { lines } = await linkProducts(ctx.db, actor, enter, {
          requestKey: pageRef,
          purchaseShortcode,
          pageRef,
          lines: itemized.expenseShortcodes.map((expenseShortcode) => ({
            expenseShortcode,
            choices: [{ create: {} }],
          })),
        });
        return lines;
      };
      // That page came without links, which says nothing about its items.
      expect(await link(ready.pageRef)).toMatchObject(
        [1, 2].map(() => ({ status: "refused", reason: "page_unusable" })),
      );
      expect(await q().$count(needsYouQuestion)).toBe(0);

      const listing = (name: string) =>
        `${ORIGIN}/products/${name.replaceAll(" ", "-")}`;
      const readAgain = async () => {
        await visit(code, pageOf("SYN-1001"), "reread");
        const command = await claimed(home.primary);
        expect(command.skipImages).toBe(true);
        await report(home.primary, command, {
          text: ready.text,
          links: ["Pine mug", "Oak tray", "Pine mug rack"].map((label, i) => ({
            ref: `l${i}`,
            label,
            href: listing(label),
            kind: "other",
          })),
        });
        return command.id;
      };
      const stored = async (id: string) => {
        const [row] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, id));
        return row!.observation!;
      };
      const again = await readAgain();
      expect((await stored(again)).links.map(({ label }) => label)).toEqual([
        "Pine mug",
        "Oak tray",
      ]);
      const linked = await link(await browserPageReference(again));
      // Lines come back by id, in no set order.
      const [named] = await q()
        .select({ code: expense.shortcode })
        .from(expense)
        .where(eq(expense.name, "Pine mug"));
      const mug = linked.find((line) => line.expenseShortcode === named?.code);
      if (mug?.status !== "applied") throw new Error(JSON.stringify(linked));

      // A Product without a cover stays a finding.
      for (const kind of ["read", "follow", "reread"] as const)
        expect([
          kind,
          await visit(code, listing("Pine mug"), kind),
        ]).toMatchObject([kind, { status: "refused" }]);

      const undo = (receiptRef: string) =>
        undoRepairWrite(ctx.db, ctx.actor, home.party.id, {
          purchaseShortcode,
          receiptRef,
        });
      await undo(mug.receiptRef);
      const [line] = await q()
        .select({ productId: expense.productId })
        .from(expense)
        .where(eq(expense.shortcode, mug.expenseShortcode));
      expect(line).toEqual({ productId: null });
    });

    it("itemizes its own purchase unless stopped, and never after an undo", async () => {
      const { home, target, code, itemize } = await readyToItemize();
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      await expect(itemize()).rejects.toThrow(/no longer active/);
      // The other flag alone brings it back: each keeps its own value.
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: true });
      await setRepairWritesSwitch(ctx.db, { enabled: true });
      const receipt = await itemize();
      if (receipt.status !== "applied")
        throw new Error(JSON.stringify(receipt));
      expect(receipt.expenseShortcodes).toHaveLength(2);
      await finish(code);
      expect(await home.admit()).toBeNull();

      await undoPurchaseItemization(
        ctx.db,
        { ...ctx.actor, writeSource: "repair_undo" },
        { purchaseId: target.id, receiptRef: receipt.receiptRef },
      );
      // Even new evidence does not reopen what a member took back.
      await q()
        .update(purchase)
        .set({ statedTotal: 2100n })
        .where(eq(purchase.id, target.id));
      expect(await home.admit()).toBeNull();
      expect(await repairs()).toBe(1);
    });

    it.each([
      "waived",
      "cancelled",
      "revoked",
      "not_expected",
      "undo",
      "account",
      "number",
    ])(
      "writes nothing once the purchase is no longer the one: %s",
      async (why) => {
        const { home, target, itemize } = await readyToItemize();
        if (why === "waived")
          await setDataException(
            ctx.db,
            {
              entityId: target.shortcode,
              check: "purchase_itemization",
              reason: "history_expired",
              note: "Synthetic archive expired.",
            },
            ctx.actor,
          );
        if (why === "cancelled")
          await q()
            .update(purchase)
            .set({ lifecycleDisposition: "cancelled" })
            .where(eq(purchase.id, target.id));
        if (why === "not_expected")
          await q()
            .update(purchase)
            .set({ itemizationExpectation: "not_expected" })
            .where(eq(purchase.id, target.id));
        if (why === "revoked")
          await revokeMemberGrant(
            ctx.db,
            ctx.actor.userId,
            home.primary.grantId,
          );

        if (why === "undo") {
          const first = await itemize("earlier");
          if (first.status !== "applied") throw Error("fixture");
          await undoPurchaseItemization(
            ctx.db,
            { ...ctx.actor, writeSource: "repair_undo" },
            { purchaseId: target.id, receiptRef: first.receiptRef },
          );
        }
        if (why === "account") {
          await q()
            .update(vendorAccount)
            .set({ deletedAt: new Date() })
            .where(eq(vendorAccount.id, home.account.id));
          const replacement = await insert(ctx.db, "vendorAccount", {
            ledgerPartyId: home.party.id,
            vendorId: home.vendor.id,
          });
          await q()
            .update(purchase)
            .set({ vendorAccountId: replacement.id })
            .where(eq(purchase.id, target.id));
        }
        if (why === "number")
          await q()
            .update(purchase)
            .set({ orderId: "SYN-2002" })
            .where(eq(purchase.id, target.id));
        await expect(itemize()).rejects.toThrow(/no longer active|purchase/i);
      },
    );

    it.each([
      ["an order list", { text: "Order SYN-1001\nSYN-2002" }, "order_list"],
      ["another page", { text: "Welcome back" }, "other_page"],
      [
        "a sign-in page",
        { challenge: { detected: true, reason: "login_required" as const } },
        "login_required",
      ],
    ])("keeps nothing from %s", async (_name, page, errorCode) => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), page);
      const [stored] = await q().select().from(browserAgentCommand);
      expect(stored).toMatchObject({
        status: "failed",
        errorCode,
        observation: null,
      });
    });

    it("stops at quiet hours and at the switch", async () => {
      const { home, code } = await started();
      setHouseholdClock("2026-01-15T22:59:00-08:00");
      expect(await visit(code, pageOf("SYN-1001"))).toMatchObject({
        status: "queued",
      });
      setHouseholdClock("2026-01-15T23:01:00-08:00");
      const idle = { command: null };
      expect(await claimNext(home.primary)).toMatchObject(idle);
      expect(await visit(code, pageOf("SYN-1001"), "reread")).toMatchObject({
        status: "refused",
      });

      setHouseholdClock("2026-01-16T12:00:00-08:00");
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      expect(await claimNext(home.primary)).toMatchObject(idle);
      expect(await q().select().from(browserAgentCommand)).toMatchObject([
        { status: "cancelled" },
      ]);
      expect(await visit(code, pageOf("SYN-1001"))).toMatchObject({
        status: "refused",
      });
    });
  });
});
