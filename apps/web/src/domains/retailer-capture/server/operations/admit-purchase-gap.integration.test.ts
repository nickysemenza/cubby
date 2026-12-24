import {
  browserCommandObservation,
  browserPageReference,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type RunShortcode,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { stageBrowserUploads } from "~/domains/image/server/repo/image-storage";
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
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { workQueueComposition } from "~/domains/work/server/service/work-queue-composition";
import { shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import {
  browserAgentCommand,
  browserOrderLocator,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { vendor, vendorAccount } from "~/server/db/schema";
import {
  expense,
  financialTransactionAllocation,
  image,
  purchase,
  run,
  vendor as vendorTable,
} from "~/server/db/schema";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { readRecordWorkQueueWith } from "~/server/generic/work-queue/repo/work-queue";
import { captureWasm } from "~/server/wasm-capture";

import { signedInSince } from "../repo/browser-evidence";
import { revokeMemberGrant } from "../repo/grants";
import { reserveBrowserMedia } from "../repo/media-reservations";
import {
  purchaseGapFixture,
  pageOf,
  today,
  ORIGIN,
  HOST,
} from "./admit-purchase-gap.fixtures";
import {
  readBrowserCommand,
  claimNextBrowserCommand,
  enqueueBrowserCommand,
  loadActivePurchaseRepairRun,
  reportBrowserCommandResult,
} from "./browser-command-lifecycle";
import {
  readBrowserRunStatusForGrant,
  saveBrowserRepairProposal,
  startPurchaseRepairRun,
} from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import { readMemberPage } from "./member-browser";

type HistoryStop = { reason?: "challenge" | "identity"; paused?: boolean };

/** Move the kernel's household clock. The harness puts it back. */
const setHouseholdClock = (iso: string) =>
  Object.assign(globalThis, {
    [Symbol.for("cubby.test.admission-clock-offset")]:
      Date.parse(iso) - Date.now(),
  });

// Every member, store, order number and page here is synthetic.
describe("a repair Run that Cubby starts by itself", () => {
  const ctx = withTestDb();
  const {
    household,
    load,
    finish,
    repairs,
    q,
    browser,
    partnerOf,
    visit,
    claimNext,
    claimed,
    setRepairWritesSwitch,
    report,
    orderOf,
    readyToItemize,
    itemLines,
    pastCheck,
    found,
    repairAsMember,
  } = purchaseGapFixture(ctx);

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

  it("starts one private Run for a paid order", async () => {
    const home = await household();
    const target = await home.order("SYN-1001");
    expect(await home.admit()).toBeNull();
    expect(await home.payAll()).toEqual(["SYN-1001"]);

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
    await home.payAll();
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

  it("hands its page to no other browser", async () => {
    const home = await household();
    await home.order("SYN-1002");
    await home.payAll();
    const second = await browser(ctx.actor.userId);
    const partner = await partnerOf(home);
    expect(await home.admit(partner.primary)).toBeNull();
    const code = await home.admit();
    expect(await visit(code, pageOf("SYN-1002"))).toMatchObject({
      status: "queued",
    });
    for (const grant of [second, partner.primary])
      expect(await claimNext(grant)).toMatchObject({ command: null });
    expect((await claimed(home.primary)).url).toBe(pageOf("SYN-1002"));
  });

  it("admits a purchase without an account only when it is the member's and paid", async () => {
    const home = await household();
    const pinned = await home.order("SYN-1001", {
      account: "none",
      pinned: true,
    });
    await home.order("SYN-1002", { account: "none" });
    expect(await home.admit()).toBeNull();
    expect(await home.payAll()).toEqual(["SYN-1001"]);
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
    await home.payAll(partner.primary, partner.account);
    const start = () => home.admit(partner.primary);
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
    await home.payAll();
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
    await home.payAll();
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
    await home.payAll();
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
    await home.payAll();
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
    await home.payAll();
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
    await home.payAll();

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
          coordinatorModel: coordinatorModelFor("purchase_repair"),
          trigger: "scheduled",
          status: "completed",
          clientKey: `purchase-gap:synthetic-${i}`,
          createdAt: new Date(Date.now() - 3 * 86_400_000),
        });
    };
    await spend(40);
    expect(await home.admit()).toBeNull();
    await q().delete(run).where(eq(run.clientKey, "purchase-gap:synthetic-39"));
    expect(await home.admit()).not.toBeNull();
  });

  describe("a Run no browser took a page of", () => {
    type Home = Awaited<ReturnType<typeof household>>;
    async function paidOrder(orderId = "SYN-1001") {
      const home = await household();
      const target = await home.order(orderId);
      await home.payAll();
      return { home, target };
    }
    /** The member has the order repaired, or only looked at. */
    async function asMember(
      home: Home,
      target: { shortcode: string },
      mode: "repair" | "investigate" = "repair",
      grant?: ActiveGrant,
    ) {
      const { runShortcode } = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
          mode,
          url: pageOf("SYN-1001"),
        },
        grant && { targetGrantId: grant.grantId },
      );
      return runShortcode;
    }
    /** Its page request waits out its time, and the Run ends. */
    async function lose(
      code: RunShortcode | null,
      status?: Parameters<typeof finish>[1],
    ) {
      const { id, input, dispatchEventId } = await load(code);
      const { initialUrl } = input as { initialUrl: string };
      const commandId = crypto.randomUUID();
      const asked = await enqueueBrowserCommand(ctx.db, id, {
        commandId,
        generation: dispatchEventId!,
        piTaskId: crypto.randomUUID(),
        kind: "reread",
        url: initialUrl,
      });
      expect(asked.status).toBe("queued");
      expect(
        await readBrowserCommand(ctx.db, id, {
          commandId,
          expireIfPending: true,
        }),
      ).toMatchObject({ errorCode: "browser_away" });
      await saveBrowserRepairProposal(ctx.db, id, {
        proposalId: crypto.randomUUID(),
        generation: dispatchEventId!,
        piTaskId: "report",
        proposal: { summary: "Pi's own words", findings: [] },
      });
      await finish(code, status);
    }
    const aDayPasses = () =>
      q()
        .update(run)
        .set({
          createdAt: sql`${run.createdAt} - interval '1 day'`,
          endedAt: sql`${run.endedAt} - interval '1 day'`,
        });
    const work = async (home: Home, target: { shortcode: string }) =>
      (
        await readRecordWorkQueueWith(ctx.db, await workQueueComposition(), {
          memberPartyId: home.party.id,
          memberOnly: true,
          id: target.shortcode,
        })
      ).items.find(({ key }) => key.startsWith("purchase-missing-items:"))
        ?.reason;
    const inPopup = async (home: Home, code: RunShortcode | null) =>
      (await readBrowserRunStatusForGrant(ctx.db, home.primary, code!))
        ?.summary;
    const SOON = /^Waiting for Chrome\. .* tries again by itself the next/u;
    const TOMORROW = /^Waiting for Chrome\. .* tries again by itself tomorrow/u;
    const NEVER = /^Chrome was away\. .* will not try again by itself/u;

    it("is tried again at once, once more on a later day, and then left", async () => {
      const { home, target } = await paidOrder();
      const other = await browser(ctx.actor.userId);
      const first = await asMember(home, target);
      await lose(first);
      expect(await work(home, target)).toMatch(SOON);
      expect(await inPopup(home, first)).toMatch(SOON);

      // Two browsers poll at the same time.
      const started = await Promise.all([home.admit(), home.admit(other)]);
      const [retry, ...more] = started.filter((code) => code !== null);
      expect(more).toEqual([]);
      expect(await load(retry!)).toMatchObject({
        trigger: "scheduled",
        input: { mode: "repair", includedOnly: true },
      });
      expect(await work(home, target)).not.toMatch(/tries again/u);
      const same = started[0] ? home.primary : other;
      await lose(retry!);
      expect(await home.admit(same)).toBeNull();
      expect(await work(home, target)).toMatch(TOMORROW);

      await aDayPasses();
      expect(await work(home, target)).toMatch(SOON);
      const last = await home.admit(same);
      await lose(last);
      await aDayPasses();
      expect(await home.admit(same)).toBeNull();
      expect(await work(home, target)).toMatch(NEVER);
      expect(await inPopup(home, last)).toMatch(NEVER);
    });

    it.each([
      [
        "only looked",
        async (home: Home, target: { shortcode: string }) =>
          lose(await asMember(home, target, "investigate")),
      ],
      [
        "was stopped",
        async (home: Home, target: { shortcode: string }) =>
          lose(await asMember(home, target), "cancelled"),
      ],
      [
        "asked its member something",
        async (home: Home, target: { shortcode: string }) => {
          const code = await asMember(home, target);
          await insertOperation(getDb(ctx.db), {
            runId: (await load(code)).id,
            operationId: "browser.repair_ask:synthetic",
            kind: "browser.repair_ask",
            inputFingerprint: "synthetic",
            state: "completed",
            result: {},
          });
          await lose(code);
        },
      ],
      [
        "read a page before",
        async (home: Home, target: { shortcode: string }) => {
          const code = await asMember(home, target);
          await visit(code, pageOf("SYN-1001"));
          await report(home.primary, await claimed(home.primary), {
            text: "Order SYN-1001",
          });
          await lose(code);
        },
      ],
      [
        "came after another its member started",
        async (home: Home, target: { shortcode: string }) => {
          await finish(await asMember(home, target, "investigate"));
          await lose(await asMember(home, target));
        },
      ],
    ])("is not tried again when it %s", async (_, end) => {
      const { home, target } = await paidOrder();
      await end(home, target);
      expect(await home.admit()).toBeNull();
      expect(await work(home, target)).not.toMatch(/tries again/u);
    });

    it("is tried again by the browser it was started in and no other", async () => {
      const { home, target } = await paidOrder();
      const other = await browser(ctx.actor.userId);
      await lose(await asMember(home, target, "repair", home.primary));
      expect(await home.admit(other)).toBeNull();
      expect(await work(home, target)).toMatch(SOON);
      expect(await home.admit()).not.toBeNull();
    });

    it("waits for no browser that is gone", async () => {
      const { home, target } = await paidOrder();
      await lose(await asMember(home, target, "repair", home.primary));
      await revokeMemberGrant(ctx.db, ctx.actor.userId, home.primary.grantId);
      expect(await work(home, target)).toMatch(NEVER);
    });

    it("leaves Pi's own words once the order's items are saved", async () => {
      const { home, target } = await paidOrder();
      const code = await asMember(home, target);
      await lose(code);
      expect(await inPopup(home, code)).toMatch(SOON);
      await insert(ctx.db, "expense", {
        name: "Synthetic mug",
        purchaseId: target.id,
        date: today(),
        cost: 1200n,
        lineBasis: "item_line",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
      expect(await inPopup(home, code)).toBe("Pi's own words");
    });

    it("starts nothing with the switch off or in the quiet hours", async () => {
      const { home, target } = await paidOrder();
      await lose(await asMember(home, target));
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      expect(await home.admit()).toBeNull();
      expect(await work(home, target)).toMatch(NEVER);
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: true });
      for (const time of ["22:50", "23:30", "06:30"]) {
        setHouseholdClock(`2026-01-15T${time}:00-08:00`);
        expect([time, await home.admit()]).toEqual([time, null]);
      }
      setHouseholdClock("2026-01-15T12:00:00-08:00");
      expect(await home.admit()).not.toBeNull();
    });

    it("uses one of the day's three and of the forty", async () => {
      const home = await household();
      const [older, newest] = [
        await home.order("SYN-1002", { daysAgo: 2 }),
        await home.order("SYN-1001"),
      ];
      await home.payAll();
      // The newest twice, then the older one while the newest waits.
      for (const orderId of ["SYN-1001", "SYN-1001", "SYN-1002"]) {
        const code = await home.admit();
        expect((await orderOf(code)).orderId).toBe(orderId);
        await lose(code);
      }
      expect(await home.admit()).toBeNull();
      expect(await work(home, older)).toMatch(TOMORROW);

      await aDayPasses();
      expect(await work(home, older)).toMatch(SOON);
      for (let i = 0; i < 37; i++)
        await insert(ctx.db, "run", {
          actorUserId: ctx.actor.userId,
          actorName: "Synthetic member",
          actorEmail: "",
          actorLedgerPartyShortcode: home.party.shortcode,
          actorLedgerPartyName: home.party.name,
          actorLedgerPartyKind: "person",
          ledgerPartyId: home.party.id,
          purpose: "purchase_repair",
          coordinatorModel: coordinatorModelFor("purchase_repair"),
          trigger: "scheduled",
          status: "completed",
          clientKey: `purchase-gap:synthetic-${i}`,
          createdAt: new Date(Date.now() - 3 * 86_400_000),
        });
      expect(await home.admit()).toBeNull();
      expect(await work(home, older)).toMatch(NEVER);
      expect(await work(home, newest)).toMatch(NEVER);
    });
  });

  describe("under way", () => {
    async function started() {
      const home = await household();
      await home.order("SYN-1001");
      await home.payAll();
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

    it("starts nothing at a store that asked for a sign-in", async () => {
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
      expect(await home.payAll()).toEqual(["SYN-1002"]);
      expect(await home.admit()).toBeNull();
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
      await home.payAll();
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
      payment: () => q().delete(financialTransactionAllocation),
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
      await home.payAll();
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
        await home.payAll();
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
      /** A history check for a second order met the store's challenge. */
      async function historyChallenge(
        home: Awaited<ReturnType<typeof household>>,
        { reason = "challenge", paused }: HistoryStop,
      ) {
        const at = new Date().toISOString();
        await pastCheck(
          home.primary,
          home.profile,
          await home.order("SYN-1002"),
          paused
            ? {
                result: null,
                [reason === "identity" ? "otherLoginAt" : "challengedAt"]: at,
              }
            : { result: { kind: "refused", reason } },
        );
      }
      const again = async (code: RunShortcode | null) => {
        await setRepairWritesSwitch(ctx.db, {
          enabled: true,
          unattended: true,
        });
        return (await visit(code, pageOf("SYN-1001"), "reread")).status;
      };

      it.each([
        {},
        { paused: true },
        { reason: "identity" },
        { reason: "identity", paused: true },
      ] satisfies HistoryStop[])(
        "is left alone after a history check: %j",
        async (change) => {
          const { home, code } = await started();
          await historyChallenge(home, change);
          expect(await again(code)).toBe("refused");
        },
      );

      it("stays closed for another person's login until a check there finds an order", async () => {
        const { home, code } = await started();
        await historyChallenge(home, { reason: "identity", paused: true });
        const order = await orderOf(code);
        await finish(code);
        const open = () =>
          q().$count(
            vendorAccount,
            signedInSince({ vendorAccountId: home.account.id }),
          );
        expect(await open()).toBe(0);
        const check = (grant: ActiveGrant) =>
          pastCheck(grant, home.profile, order, found);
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

      it("is asked again after a later check found an order", async () => {
        const { home, code } = await started();
        await visit(code, pageOf("SYN-1001"));
        const { id, claimToken } = await claimed(home.primary);
        await reportBrowserCommandResult(ctx.db, home.primary, id, {
          claimToken,
          outcome: "failed",
          errorCode: "login_required",
          errorMessage: "Sign in",
        });
        expect(await again(code)).toBe("refused");
        await pastCheck(home.primary, home.profile, await orderOf(code), found);
        expect(await again(code)).toBe("queued");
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
      const { id, claimToken, target: about } = await claimed(home.primary);
      expect(about).toEqual({
        kind: "purchase",
        shortcode: target.shortcode,
        label: "Order SYN-1001",
      });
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

    it("stops only the store that asked, when two stores share its host", async () => {
      const home = await household();
      const open = async (name: string) => {
        const store = await insert(ctx.db, "vendor", {
          name,
          website: `${ORIGIN}/${name}`,
        });
        return insert(ctx.db, "vendorAccount", {
          vendorId: store.id,
          ledgerPartyId: home.party.id,
        });
      };
      const pine = await open("pine");
      const oak = await open("oak");
      await q()
        .update(vendor)
        .set({ website: null, browserDomains: [] })
        .where(eq(vendor.id, home.vendor.id));
      const { runShortcode } = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          vendorAccountShortcode: parseShortcodeFor(
            "vendorAccount",
            pine.shortcode,
          ),
          mode: "repair",
          url: `${ORIGIN}/pine/orders`,
        },
        { targetGrantId: home.primary.grantId },
      );
      await visit(runShortcode, `${ORIGIN}/pine/orders`);
      const { id, claimToken, target } = await claimed(home.primary);
      expect(target).toEqual({
        kind: "vendor_account",
        shortcode: pine.shortcode,
        label: "pine",
      });
      await reportBrowserCommandResult(ctx.db, home.primary, id, {
        claimToken,
        outcome: "failed",
        errorCode: "login_required",
        errorMessage: "Sign in",
      });
      const signedIn = (account: { id: string }) =>
        q().$count(
          vendorAccount,
          signedInSince({ vendorAccountId: account.id }),
        );
      expect(await signedIn(pine)).toBe(0);
      expect(await signedIn(oak)).toBeGreaterThan(0);
    });

    it("shows its member the page after it ended", async () => {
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
      const page = await readMemberPage(
        ctx.db,
        id,
        dispatchEventId,
        await browserPageReference(command.id),
      );
      expect(page.observation?.text).toBe("Order SYN-1001");
      expect(
        (await readBrowserCommand(ctx.db, id, { commandId: command.id }))
          .observation,
      ).toBeNull();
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
      await home.payAll();
      await q()
        .update(vendorTable)
        .set({ orderUrlTemplate: ORIGIN + "/orders#{orderId}" })
        .where(eq(vendorTable.id, home.vendor.id));
      expect(await home.admit()).toBeNull();
    });

    it.each([3, 40])(
      "gives the last of %s starts to one of two members",
      async (cap) => {
        const home = await household();
        await home.order("SYN-1001");
        await home.payAll();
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
        expect(await home.payAll(partner.primary, partner.account)).toContain(
          "SYN-1002",
        );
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
            coordinatorModel: coordinatorModelFor("purchase_repair"),
            trigger: "scheduled",
            status: "completed",
            clientKey: "purchase-gap:other-" + i,
            createdAt: new Date(Date.now() - (cap === 3 ? 0 : 3 * 86400000)),
          });
        const results = await Promise.all([
          home.admit(),
          home.admit(partner.primary),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await repairs()).toBe(cap);
      },
    );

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
