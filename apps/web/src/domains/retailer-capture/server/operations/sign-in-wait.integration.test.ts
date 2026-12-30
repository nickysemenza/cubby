import {
  parseShortcodeFor,
  type RunShortcode,
} from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { desc, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { reconcileSettledRun } from "~/domains/purchase-import/server/operations/run-review";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { deviceAlertDelivery, run, user } from "~/server/db/schema";
import { dispatchBackgroundAlerts } from "~/server/generic/push/repo/delivery";
import {
  givePhone,
  syntheticApnsCredentials,
} from "~/server/generic/push/repo/delivery.fixtures";
import * as quiet from "~/server/machinery/cron-gate/policy";

import { pageOf, purchaseGapFixture } from "./admit-purchase-gap.fixtures";
import {
  claimNextBrowserCommand,
  enqueueBrowserCommand,
  readBrowserCommand,
} from "./browser-command-lifecycle";
import {
  readBrowserRunStatusForGrant,
  reportBrowserCommandResult,
  respondBrowserInterventionForGrant,
  startPurchaseRepairRun,
} from "./browser-repair";

// Every member, store, order number and page here is synthetic.
describe("a member's Run that ends at a sign-in", () => {
  const ctx = withTestDb();
  const { household, visit, claimed, report, load, finish, q } =
    purchaseGapFixture(ctx);
  const page = pageOf("SYN-1001");

  beforeEach(() => {
    vi.spyOn(quiet, "quietHoursEndAt").mockReturnValue(null);
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: { send: async () => undefined },
      }),
    );
  });
  afterEach(() => {
    setCfEnv(undefined);
    vi.restoreAllMocks();
  });

  /** A Run its member started met the store's sign-in and has not ended. */
  async function stopped(
    reason: "login_required" | "captcha" = "login_required",
  ) {
    const home = await household();
    const order = await home.order("SYN-1001");
    const grant = home.primary;
    const start = () =>
      startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          purchaseShortcode: parseShortcodeFor("purchase", order.shortcode),
          mode: "repair",
          url: page,
        },
      );
    const block = async (code: RunShortcode) => {
      await visit(code, page);
      const { id, claimToken } = await claimed(grant);
      await reportBrowserCommandResult(ctx.db, grant, id, {
        outcome: "failed",
        claimToken,
        errorCode: reason,
        errorMessage: "Synthetic stop",
      });
    };
    const { runShortcode: code } = await start();
    await block(code);
    const status = (of = code) =>
      readBrowserRunStatusForGrant(ctx.db, grant, of);
    const goOn = async (
      ask: { interventionId: string | null; taskId: string | null },
      of = code,
    ) =>
      respondBrowserInterventionForGrant(ctx.db, grant, of, {
        interventionId: ask.interventionId!,
        taskId: ask.taskId!,
        action: "continue",
      });
    const runs = () =>
      q()
        .select({
          shortcode: run.shortcode,
          before: run.predecessorRunId,
          trigger: run.trigger,
          input: run.input,
        })
        .from(run)
        .where(eq(run.purpose, "purchase_repair"))
        .orderBy(desc(run.createdAt));
    return { home, order, grant, start, block, code, status, goOn, runs };
  }

  it("goes on in one more Run once its member is past the page", async () => {
    const { code, status, goOn, runs, grant, block } = await stopped();
    expect((await status())?.pendingIntervention).toBeNull();
    await finish(code);
    const ended = await status();
    const ask = ended!.pendingIntervention!;
    expect(ended).toMatchObject({
      status: "completed",
      pendingIntervention: { kind: "sign_in", openUrl: page },
    });

    // Capture may tell it twice at once.
    const told = await Promise.allSettled([goOn(ask), goOn(ask)]);
    expect(told.map((one) => one.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const [next, first, ...more] = await runs();
    expect(more).toEqual([]);
    expect(first!.shortcode).toBe(code);
    expect(next).toMatchObject({
      before: (await load(code)).id,
      trigger: "manual",
      input: { initialUrl: page, targetGrantId: grant.grantId, mode: "repair" },
    });
    expect((await status())?.pendingIntervention).toBeNull();

    // A store that lets nobody in starts no third.
    const again = next!.shortcode as RunShortcode;
    await block(again);
    await finish(again);
    expect((await status(again))?.pendingIntervention).toBeNull();
  });

  describe("a group of pages", () => {
    /** A Run that read a page with three links, and may queue them. */
    async function group() {
      const { code, start, grant, runs } = await stopped();
      await finish(code);
      await start();
      const own = await load((await runs())[0]!.shortcode as RunShortcode);
      const urls = ["items", "shipping", "invoice"].map(
        (path) => page + "/" + path,
      );
      const ids: string[] = urls.map(() => crypto.randomUUID());
      const queue = (index: number) =>
        enqueueBrowserCommand(ctx.db, own.id, {
          commandId: ids[index]!,
          generation: own.dispatchEventId!,
          piTaskId: String(index),
          kind: "follow",
          url: urls[index]!,
          ...(index && { after: String(index - 1) }),
        });
      /** Another Pi task asks for a page that may be queued already. */
      const share = (piTaskId: string, index: number) =>
        enqueueBrowserCommand(ctx.db, own.id, {
          commandId: crypto.randomUUID(),
          generation: own.dispatchEventId!,
          piTaskId,
          kind: "follow",
          url: urls[index]!,
        });
      const taken = async (index: number) =>
        (
          await q()
            .select({ id: browserAgentCommand.id })
            .from(browserAgentCommand)
            .where(eq(browserAgentCommand.url, urls[index]!))
        )[0]!.id;
      const next = () => claimNextBrowserCommand(ctx.db, grant, new Date());
      const fail = (
        command: { id: string; claimToken: string },
        errorCode: "login_required" | "tab_closed" = "login_required",
      ) =>
        reportBrowserCommandResult(ctx.db, grant, command.id, {
          outcome: "failed",
          claimToken: command.claimToken,
          errorCode,
          errorMessage: "Synthetic stop",
        });
      const left = async () =>
        (
          await q()
            .select({ id: browserAgentCommand.id })
            .from(browserAgentCommand)
            .where(eq(browserAgentCommand.runId, own.id))
        ).filter(({ id }) => ids.includes(id)).length;
      await visit(own.shortcode as RunShortcode, page);
      await report(grant, await claimed(grant), {
        links: urls.map((href, index) => ({
          ref: "l" + index,
          label: "Part " + index,
          href,
          kind: "other",
        })),
      });
      return { own, urls, ids, queue, share, taken, next, fail, left, grant };
    }

    it("hands out each page once the one before it was read", async () => {
      const { queue, next, urls, grant } = await group();
      expect(await queue(0)).toMatchObject({ status: "queued" });
      expect(await queue(1)).toMatchObject({ status: "queued" });
      const first = await next();
      expect(first).toMatchObject({
        command: { url: urls[0] },
        pendingCount: 1,
      });
      // A report that got lost leaves the first page open.
      expect((await next()).command).toBeNull();
      await report(grant, first.command!, {});
      expect((await next()).command).toMatchObject({ url: urls[1] });
    });

    it.each(["login_required", "tab_closed"] as const)(
      "opens no more once one ended with %s, also when queued later",
      async (reason) => {
        const { own, ids, queue, next, fail, left } = await group();
        await queue(0);
        await queue(1);
        await fail((await next()).command!, reason);
        expect((await next()).command).toBeNull();
        await readBrowserCommand(ctx.db, own.id, { commandId: ids[0]! });
        expect(await left()).toBe(1);
        expect(await queue(1)).toMatchObject({ status: "refused" });
        // Nor one that follows a page that is gone.
        expect(await queue(2)).toMatchObject({ status: "refused" });
      },
    );

    it("refuses one asked for before the page it follows", async () => {
      const { queue, left } = await group();
      expect(await queue(1)).toMatchObject({ status: "refused" });
      expect(await left()).toBe(0);
    });

    it("lets another task share a queued page once it may open", async () => {
      const { ids, queue, share, next, grant } = await group();
      await queue(0);
      await queue(1);
      await report(grant, (await next()).command!, {});
      expect(await share("9", 1)).toMatchObject({
        status: "queued",
        commandId: ids[1],
      });
    });

    it("opens a held page once when another task asks for it alone", async () => {
      const { ids, queue, share, next, grant, left } = await group();
      await queue(0);
      await queue(1);
      const first = await next();
      const own = { status: "queued", commandId: ids[1] };
      expect(await share("9", 1)).toMatchObject(own);
      await report(grant, first.command!, {});
      expect((await next()).command).toMatchObject({ id: ids[1] });
      expect(await left()).toBe(2);
    });

    it("leaves nothing that never opened after Chrome came back late", async () => {
      const { own, ids, queue, next, left } = await group();
      await queue(0);
      await queue(1);
      await q()
        .update(browserAgentCommand)
        .set({ expiresAt: new Date(0) })
        .where(eq(browserAgentCommand.runId, own.id));
      expect((await next()).command).toBeNull();
      const ended = await readBrowserCommand(ctx.db, own.id, {
        commandId: ids[0]!,
        expireIfPending: true,
      });
      expect(ended.status).toBe("expired");
      expect(await left()).toBe(1);
    });

    it.each(["its own", "a shared"])(
      "leaves only %s page no browser took",
      async (whose) => {
        const { own, queue, share, taken, left } = await group();
        const shared = whose === "a shared";
        const first = shared ? await share("9", 0) : await queue(0);
        expect(first).toMatchObject({ status: "queued" });
        const second = shared ? await share("0", 0) : null;
        expect(second ? second.commandId : first.status).toBe(
          shared ? first.commandId : "queued",
        );
        expect(await queue(1)).toMatchObject({ status: "queued" });
        const ended = await readBrowserCommand(ctx.db, own.id, {
          commandId: await taken(0),
          expireIfPending: true,
        });
        expect(ended.errorCode).toBe("browser_away");
        expect(await left()).toBe(shared ? 0 : 1);
      },
    );
  });

  it.each<
    [string, (run: Awaited<ReturnType<typeof stopped>>) => Promise<unknown>]
  >([
    ["its member stopped it", ({ code }) => finish(code, "cancelled")],
    [
      "its member skipped the question",
      async ({ code, grant }) => {
        const ask = { interventionId: "ask-1", taskId: "1" };
        setCfEnv(
          fromPartial<Env>({
            BACKGROUND_QUEUE: { send: async () => undefined },
            PURCHASE_IMPORT_RUN: fromPartial<Env["PURCHASE_IMPORT_RUN"]>({
              getByName: () =>
                fromPartial({
                  fetch: async () =>
                    Response.json({
                      pendingIntervention: { ...ask, kind: "sign_in" },
                    }),
                }),
            }),
          }),
        );
        await respondBrowserInterventionForGrant(ctx.db, grant, code, {
          ...ask,
          action: "cancel",
        });
        await finish(code);
      },
    ],
    [
      "it read the order after all",
      async ({ code, grant }) => {
        await visit(code, page, "reread");
        await report(grant, await claimed(grant), {});
        await finish(code);
      },
    ],
    [
      "its member started another",
      async ({ code, start }) => {
        await finish(code);
        await start();
      },
    ],
    [
      "a day has passed",
      async ({ code }) => {
        await finish(code);
        await q()
          .update(run)
          .set({ endedAt: new Date(Date.now() - 25 * 60 * 60_000) })
          .where(eq(run.shortcode, code));
      },
    ],
    [
      "Cubby started it",
      async ({ code }) => {
        await finish(code);
        await q()
          .update(run)
          .set({ trigger: "scheduled" })
          .where(eq(run.shortcode, code));
      },
    ],
  ])("asks for nothing when %s", async (_why, change) => {
    const item = await stopped();
    await change(item);
    const status = await item.status();
    expect(status?.status).not.toBe("running");
    expect(status?.pendingIntervention).toBeNull();
    await expect(
      item.goOn({ interventionId: crypto.randomUUID(), taskId: "1" }),
    ).rejects.toThrow(/cannot continue/u);
  });

  describe("telling its member's phone", () => {
    async function ended(reason?: "captcha", failed = false) {
      const item = await stopped(reason);
      const { party } = item.home;
      const { userId } = ctx.actor;
      await q()
        .insert(user)
        .values({ id: userId, name: "Member", email: "m@example.test" })
        .onConflictDoNothing();
      await insert(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Synthetic housemate",
      });
      await givePhone(ctx.db, { party, userId }, "a");
      const { id, dispatchEventId } = await load(item.code);
      await reconcileSettledRun(ctx.db, {
        runId: id,
        operationId: "settled:sign-in",
        sequence: 1,
        generation: dispatchEventId!,
        receivedEventIds: new Set([dispatchEventId!]),
        ...(failed && {
          failure: { failureCode: "agent_failed", detail: "Synthetic" },
        }),
      });
      return item;
    }
    /** Sends what is due, or all of it, and returns what the phone shows. */
    async function send(early = false) {
      if (!early)
        await q()
          .update(deviceAlertDelivery)
          .set({ availableAt: new Date(0) });
      const sent: object[] = [];
      await dispatchBackgroundAlerts(ctx.db, {
        credentials: await syntheticApnsCredentials(),
        transport: async ({ body }) => {
          const { aps, entityId } = JSON.parse(body);
          sent.push({ ...aps.alert, entityId });
          return { status: 200, reason: null };
        },
      });
      return sent;
    }

    it.each([
      [undefined, "Sign in to Synthetic store", "Use"],
      [
        "captcha" as const,
        "Synthetic store asks if you are human",
        "Complete the check in",
      ],
    ])("asks once, a minute after a %s stop", async (reason, title, act) => {
      const { order, grant } = await ended(reason);
      const [stoppedCmd] = await q()
        .select({ completedAt: browserAgentCommand.completedAt })
        .from(browserAgentCommand);
      const [delivery] = await q()
        .select({ availableAt: deviceAlertDelivery.availableAt })
        .from(deviceAlertDelivery);
      expect(stoppedCmd?.completedAt).toBeInstanceOf(Date);
      expect(delivery?.availableAt).toBeInstanceOf(Date);
      const delayMs =
        delivery!.availableAt.getTime() - stoppedCmd!.completedAt!.getTime();
      expect(delayMs).toBeGreaterThanOrEqual(59_000);
      expect(delayMs).toBeLessThanOrEqual(65_000);
      await q()
        .update(browserCompanionGrant)
        .set({ deviceLabel: "Synthetic phone Safari" })
        .where(eq(browserCompanionGrant.id, grant.grantId));
      const body = `${act} Synthetic phone Safari, and Cubby will continue.`;
      expect(await send(true)).toEqual([]);
      expect(await send()).toEqual([
        { title, body, entityId: order.shortcode },
      ]);
      expect(await send()).toEqual([]);
    });

    it("asks after a Run that failed too", async () => {
      await ended(undefined, true);
      expect(await send()).toHaveLength(1);
    });

    it("says nothing once its member signed in", async () => {
      const { status, goOn } = await ended();
      await goOn((await status())!.pendingIntervention!);
      expect(await send()).toEqual([]);
    });

    it("says nothing in the quiet hours", async () => {
      vi.mocked(quiet.quietHoursEndAt).mockReturnValue(Date.now() + 60_000);
      await ended();
      expect(await q().$count(deviceAlertDelivery)).toBe(0);
    });
  });
});
