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
import { browserCompanionGrant } from "~/server/db/browser-companion-schema";
import { deviceAlertDelivery, run, user } from "~/server/db/schema";
import { dispatchBackgroundAlerts } from "~/server/generic/push/repo/delivery";
import {
  givePhone,
  syntheticApnsCredentials,
} from "~/server/generic/push/repo/delivery.fixtures";
import * as quiet from "~/server/machinery/cron-gate/policy";

import { pageOf, purchaseGapFixture } from "./admit-purchase-gap.fixtures";
import {
  listSettledPurchaseRepairSignals,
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

  it("opens none of the pages queued behind the one that asks", async () => {
    const { code, status, start, grant, runs } = await stopped();
    await finish(code);
    await start();
    const next = (await runs())[0]!.shortcode as RunShortcode;
    const [first, second] = [page + "/items", page + "/shipping"];
    await visit(next, page);
    const opened = await claimed(grant);
    await report(grant, opened, {
      links: [first, second].map((href, i) => ({
        ref: "l" + i,
        label: "View " + i,
        href,
        kind: "other" as const,
      })),
    });
    const queued = [];
    for (const url of [first, second])
      queued.push(await visit(next, url, "follow"));
    expect(queued).toMatchObject([{ status: "queued" }, { status: "queued" }]);
    const { id, claimToken, url } = await claimed(grant);
    expect(url).toBe(first);
    await reportBrowserCommandResult(ctx.db, grant, id, {
      outcome: "failed",
      claimToken,
      errorCode: "login_required",
      errorMessage: "Synthetic stop",
    });
    await expect(claimed(grant)).rejects.toThrow("No command");
    const told = await listSettledPurchaseRepairSignals(
      ctx.db,
      (await load(next)).id,
    );
    expect(told.map(({ value }) => value.status)).toEqual([
      "completed",
      "failed",
      "cancelled",
    ]);
    expect((await status(next))?.status).toBe("running");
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
