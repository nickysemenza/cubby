import { browserPageReference } from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  parseShortcodeFor,
  userId,
} from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { readRecordHops } from "~/domains/observability/server/repo/record-trace-hops";
import {
  canDispatchRunCoordinator,
  controlRun,
} from "~/domains/run/server/repo/run-control";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import * as runFeature from "~/server/ai/run-feature";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, purchase, run } from "~/server/db/schema";

import { readRunRepairWrites, repairLeftWork } from "../repo/repair-writes";
import { enqueueBrowserCommand } from "./browser-command-lifecycle";
import { fillFromBilling } from "./fill-from-billing";
import { itemizePurchase } from "./itemize-purchase";
import { claim, ORDER, readingOf } from "./itemize-purchase.fixtures";
import { lockRepairTarget } from "./repair-target";
import { savedPageFixture } from "./saved-page.fixtures";

describe("what a Run on a saved page may do", () => {
  const ctx = withTestDb();
  const {
    q,
    household,
    bankPurchase,
    undoWrite,
    evidence,
    queued,
    inEnv,
    billingPage,
    orderPage,
    grantOf,
    save,
    runRow,
    pages,
    agentOf,
  } = savedPageFixture(ctx);
  const CELLS = { date: 0, description: 1, amount: 2, status: 3 };
  beforeEach(() => {
    queued.mockClear();
    const reader = vi
      .spyOn(runFeature, "runStructuredFeature")
      .mockResolvedValue({ rows: [CELLS] });
    return () => reader.mockRestore();
  });

  const notAvailable = {
    refused: "The purchase is no longer available to this member.",
  };
  const DAYS = ["February 3, 2026", "January 3, 2026"];
  /** Two charges on the page, both the Run's, and a third that is not. */
  async function billing(authority: "member" | "passive" = "passive") {
    const home = await household();
    const charges = [];
    for (const date of ["2026-02-03", "2026-01-03", "2025-12-03"])
      charges.push(await bankPurchase(home, { date }));
    const codes = charges.map(({ shortcode }) =>
      parseShortcodeFor("purchase", shortcode),
    );
    const grant = await grantOf(home);
    const input = {
      page: "billing" as const,
      authority,
      observation: billingPage(...DAYS, "December 3, 2025"),
      purchaseShortcodes: codes.slice(0, 2),
    };
    const started = await save(grant, input);
    return {
      home,
      grant,
      charges,
      codes,
      input,
      started,
      agent: await agentOf(started.runId),
    };
  }
  type Agent = Awaited<ReturnType<typeof agentOf>>;
  const fill = (
    agent: Agent,
    purchaseShortcode: string,
    requestKey = "fill",
    row = 1,
  ) =>
    agent.call("run", "fill_from_billing", {
      requestKey: `${requestKey}-${purchaseShortcode}`,
      purchaseShortcode,
      pageRef: agent.pageRef,
      row: { table: 0, row, ...CELLS },
    });
  const nameOf = async (purchaseId: string) =>
    (
      await q()
        .select({ name: expense.name })
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, parseEntityId("purchase", purchaseId)),
            notDeleted(expense),
          ),
        )
    )[0]!.name;

  it("fills several charges of one billing page in one Run, and no other", async () => {
    const { home, grant, charges, codes, input, started, agent } =
      await billing();
    const [seed] = await pages(started.runId);
    // Only the list of charges stays of the page.
    expect(seed!.observation).toMatchObject({ text: "", headings: [] });
    expect(seed!.observation!.tables).toHaveLength(1);
    const { value } = await agent.call("run_read", "repair_context", {});
    expect(value).toMatchObject({
      savedPage: {
        page: "billing",
        purchases: [
          { purchaseShortcode: codes[0], date: "2026-02-03", amount: 20 },
          { purchaseShortcode: codes[1], date: "2026-01-03", amount: 20 },
        ],
      },
      initialPage: { pageRef: agent.pageRef },
    });

    const first = await fill(agent, codes[0]!);
    const second = await fill(agent, codes[1]!, "fill", 2);
    expect(first).toMatchObject({ value: { status: "applied" } });
    expect(second).toMatchObject({ value: { status: "applied" } });
    for (const { id } of charges.slice(0, 2))
      expect(await nameOf(id)).toBe("Kiln Watch Plan");
    expect(await q().$count(run)).toBe(1);
    // On the page and the member's, but not one the server named.
    expect(await fill(agent, codes[2]!)).toEqual({
      refused: "Only this Run's own target purchase can be changed.",
    });
    expect(await nameOf(charges[2]!.id)).toBe(home.vendor.name);
    expect(await fill(agent, codes[0]!)).toMatchObject({
      value: { status: "applied", replayed: true },
    });

    // Pi cited the row, on a page that Capture had saved.
    const { hops } = await readRecordHops(
      ctx.db,
      { entity: "purchase", id: charges[0]!.id, shortcode: codes[0]! },
      home.party.id,
    );
    expect(
      hops.find(({ label }) => label === "Billing history fill"),
    ).toMatchObject({
      actor: "Pi",
      route: "browser_capture",
      run: { shortcode: started.runShortcode },
    });

    // An undo sticks: in this Run, and for the page saved again.
    const { receiptRef } = first.value as { receiptRef: string };
    await undoWrite(home, charges[0]!.id, receiptRef);
    const before = await evidence();
    expect(await fill(agent, codes[0]!, "again")).toEqual(notAvailable);
    await expect(
      save(grant, { ...input, fingerprint: "c".repeat(64) }),
    ).rejects.toThrow("can't be changed");
    expect(await evidence()).toEqual(before);
    expect(queued).toHaveBeenCalledTimes(1);
  });

  it("refuses every other read, write and page, also when called directly", async () => {
    const { codes, agent, started } = await billing("member");
    const target = {
      requestKey: "other",
      purchaseShortcode: codes[0]!,
      pageRef: agent.pageRef,
    };
    const before = await evidence();
    // The Run's own gate, and no mistake in the call.
    const gate =
      /^(A saved page does not allow|An active private order repair|A Run on a saved page links no)/;
    for (const [tool, action, input] of [
      ["run", "itemize_purchase", { ...target, order: claim }],
      ["run", "save_order_page", { ...target, orderId: ORDER }],
      [
        "run",
        "link_products",
        {
          ...target,
          lines: [
            {
              expenseShortcode: "EXP-ZZZZ",
              choices: [{ existing: "PRD-ZZZZ" }],
            },
          ],
        },
      ],
      ["run_read", "repair_shop", {}],
      [
        "run_read",
        "repair_receipt",
        { purchaseShortcode: codes[0]!, emailShortcode: "EML-ZZZZ" },
      ],
      ["run_read", "repair_products", { items: [{ name: "Pine mug" }] }],
    ] as const)
      expect([action, await agent.call(tool, action, input)]).toEqual([
        action,
        { refused: expect.stringMatching(gate) },
      ]);
    // Below the tools, the gate that every write goes through.
    for (const capability of [
      "itemize_purchase",
      "save_order_page",
      "link_products",
      "save_product_cover",
    ] as const)
      await expect(
        withTransactionDatabase(ctx.db, (tx) =>
          lockRepairTarget(
            tx,
            ctx.actor,
            {
              runId: parseEntityId("run", started.runId),
              generation: agent.generation,
            },
            codes[0]!,
            { capability, verb: "changed", ofAccount: true },
          ),
        ),
      ).rejects.toThrow("does not allow this change");
    for (const kind of ["read", "reread", "follow"] as const)
      expect(
        await enqueueBrowserCommand(
          ctx.db,
          parseEntityId("run", started.runId),
          {
            generation: agent.generation,
            commandId: crypto.randomUUID(),
            piTaskId: "1",
            kind,
            url: agent.seed.url,
          },
        ),
      ).toMatchObject({ status: "refused" });
    expect(await pages(started.runId)).toHaveLength(1);
    expect(await evidence()).toEqual(before);
  });

  it("lets an order page change only the Purchase its member named", async () => {
    const home = await household();
    const grant = await grantOf(home);
    const [named, other] = [
      await bankPurchase(home),
      await bankPurchase(home, { amount: 30 }),
    ].map(({ shortcode }) => parseShortcodeFor("purchase", shortcode));
    const enter = async (
      runId: string,
      purchaseShortcode: string,
      byReceipt = false,
    ) =>
      withTransactionDatabase(ctx.db, async (tx) =>
        lockRepairTarget(
          tx,
          ctx.actor,
          {
            runId: parseEntityId("run", runId),
            generation: (await runRow(runId)).dispatchEventId,
          },
          purchaseShortcode,
          { capability: "itemize_purchase", verb: "itemized", byReceipt },
        ),
      );
    const passive = await save(grant);
    await expect(enter(passive.runId, named!)).rejects.toThrow("own target");
    const asked = await save(grant, {
      authority: "member",
      observation: orderPage(),
      purchaseShortcodes: [named!],
    });
    expect((await enter(asked.runId, named!)).target.shortcode).toBe(named);
    await expect(enter(asked.runId, other!)).rejects.toThrow("own target");
    // A mail is no part of the page.
    await expect(enter(asked.runId, named!, true)).rejects.toThrow(
      "does not allow this change",
    );
  });

  it("reads the same page again for a member who took its items back", async () => {
    const home = await household();
    const grant = await grantOf(home);
    const charge = await bankPurchase(home);
    const purchaseShortcode = parseShortcodeFor("purchase", charge.shortcode);
    const input = {
      authority: "member" as const,
      purchaseShortcodes: [purchaseShortcode],
    };
    const itemize = async (runId: string) => {
      const { pageRef, generation } = await agentOf(runId);
      const result = await itemizePurchase(
        ctx.db,
        {
          ...ctx.actor,
          agentId: `pi:${runId}:synthetic`,
          writeSource: "pi_repair",
        },
        (db, work) =>
          withTransactionDatabase(db, (tx) =>
            work(tx, { runId: parseEntityId("run", runId), generation }),
          ),
        { requestKey: "items", purchaseShortcode, pageRef, order: claim },
        {
          read: async () => readingOf(),
          pair: async (claimed) =>
            claimed.map((_, at) => ({ a: at + 1, b: at + 1 })),
        },
      );
      if (result.status !== "applied") throw new Error(JSON.stringify(result));
      await q()
        .update(run)
        .set({ status: "completed" })
        .where(eq(run.id, parseEntityId("run", runId)));
      return result;
    };
    const first = await save(grant, input);
    const passive = await save(grant);
    await q()
      .update(run)
      .set({ status: "completed" })
      .where(eq(run.id, parseEntityId("run", passive.runId)));
    const { receiptRef } = await itemize(first.runId);
    const { hops } = await readRecordHops(
      ctx.db,
      { entity: "purchase", id: charge.id, shortcode: purchaseShortcode },
      home.party.id,
    );
    expect(hops.find(({ label }) => label === "Added items")).toMatchObject({
      actor: "Pi",
      route: "browser_capture",
      run: { shortcode: first.runShortcode },
    });
    /** What the Run shows its member, and whether a dispatch saved something. */
    const shown = async (runId: string) => {
      const { id, dispatchEventId } = await runRow(runId);
      return {
        writes: (
          await readRunRepairWrites(ctx.db, id, {
            userId: ctx.actor.userId,
            ledgerPartyId: home.party.id,
          })
        ).map((write) => [write.receiptRef, write.undone]),
        left: await repairLeftWork(ctx.db, id, dispatchEventId!),
        stale: await repairLeftWork(ctx.db, id, crypto.randomUUID()),
      };
    };
    const left = { left: true, stale: false };
    expect(await shown(first.runId)).toEqual({
      writes: [[receiptRef, false]],
      ...left,
    });
    expect(await shown(passive.runId)).toEqual({
      writes: [],
      left: false,
      stale: false,
    });
    const joins = (runId: string) =>
      expect(save(grant, input)).resolves.toMatchObject({
        runId,
        created: false,
      });
    await joins(first.runId);

    await undoWrite(home, charge.id, receiptRef);
    // Capture alone never comes back on an undo.
    expect(await save(grant)).toMatchObject({
      runId: passive.runId,
      created: false,
    });
    const second = await save(grant, input);
    expect(second.created).toBe(true);
    await joins(second.runId);
    // The old undo is no reason for a third Run, a new one is.
    const again = await itemize(second.runId);
    await joins(second.runId);
    await undoWrite(home, charge.id, again.receiptRef);
    // The receipt names its Run, also when the Run's input names no Purchase.
    await q()
      .update(run)
      .set({ input: sql`jsonb_set(${run.input}, '{targets}', '[]')` })
      .where(eq(run.id, parseEntityId("run", second.runId)));
    expect(await shown(first.runId)).toEqual({
      writes: [[receiptRef, true]],
      ...left,
    });
    expect(await shown(second.runId)).toEqual({
      writes: [[again.receiptRef, true]],
      ...left,
    });
    expect((await save(grant, { authority: "member" })).created).toBe(true);
    expect((await save(grant)).runId).toBe(passive.runId);
    expect(
      await readRunRepairWrites(ctx.db, parseEntityId("run", second.runId), {
        userId: userId.parse("someone-else"),
        ledgerPartyId: home.party.id,
      }),
    ).toEqual([]);
    await q()
      .update(run)
      .set({ input: (await runRow(first.runId)).input })
      .where(eq(run.id, parseEntityId("run", second.runId)));
    expect((await save(grant, input)).created).toBe(true);
  });

  it("stops with its browser, its Run and its member", async () => {
    const { home, grant, charges, codes, agent, started } = await billing();
    const runId = parseEntityId("run", started.runId);
    const before = await evidence();
    const closed = async (reason: string) => {
      const refusal = { refused: expect.stringContaining(reason) };
      expect(await fill(agent, codes[0]!)).toEqual(refusal);
      expect(await agent.call("run_read", "repair_context", {})).toEqual(
        refusal,
      );
    };
    await q()
      .update(browserCompanionGrant)
      .set({ revokedAt: new Date() })
      .where(eq(browserCompanionGrant.id, grant.grantId));
    await closed("no longer current");
    await q()
      .update(browserCompanionGrant)
      .set({ revokedAt: null })
      .where(eq(browserCompanionGrant.id, grant.grantId));

    // Another member's Purchase, then another member's login.
    const other = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Other synthetic member",
    });
    const own = eq(purchase.id, charges[0]!.id);
    await q()
      .update(purchase)
      .set({ purchaserOverrideId: other.id })
      .where(own);
    expect(await fill(agent, codes[0]!)).toEqual(notAvailable);
    await q()
      .update(purchase)
      .set({ purchaserOverrideId: home.party.id })
      .where(own);
    await expect(
      fillFromBilling(
        ctx.db,
        { ...ctx.actor, userId: "someone-else" as typeof ctx.actor.userId },
        (db, work) =>
          withTransactionDatabase(db, (tx) =>
            work(tx, { runId, generation: agent.generation }),
          ),
        {
          requestKey: "theirs",
          purchaseShortcode: codes[0]!,
          pageRef: agent.pageRef,
          row: { table: 0, row: 1, ...CELLS },
        },
      ),
    ).rejects.toThrow("no longer active");

    await inEnv(() =>
      controlRun(ctx.db, ctx.actor, {
        runPublicId: started.runShortcode,
        action: "cancel",
      }),
    );
    await closed("Unauthorized repair");
    expect(await evidence()).toMatchObject({
      expenses: before.expenses,
      allocations: before.allocations,
    });
    // The page is gone with the Run, so another one could not read it.
    await expect(
      inEnv(() =>
        controlRun(ctx.db, ctx.actor, {
          runPublicId: started.runShortcode,
          action: "restart",
        }),
      ),
    ).rejects.toThrow("no longer holds any inputs");
    expect(await q().$count(run)).toBe(1);
  });

  it("takes its page along when it resumes, however late", async () => {
    const { codes, agent, started, charges } = await billing();
    const runId = parseEntityId("run", started.runId);
    const long = new Date(Date.now() - 6 * 60 * 60_000);
    await q()
      .update(browserAgentCommand)
      .set({ createdAt: long, completedAt: long, expiresAt: long })
      .where(eq(browserAgentCommand.runId, runId));
    for (const action of ["pause", "resume"] as const)
      await inEnv(() =>
        controlRun(ctx.db, ctx.actor, {
          runPublicId: started.runShortcode,
          action,
        }),
      );
    const { dispatchEventId } = await runRow(started.runId);
    expect(dispatchEventId).not.toBe(agent.generation);
    // A late start of the stopped generation moves nothing.
    expect(
      await canDispatchRunCoordinator(ctx.db, {
        runId,
        eventId: agent.generation,
      }),
    ).toBe(false);
    expect((await pages(started.runId))[0]!.generation).toBe(agent.generation);
    expect(
      await canDispatchRunCoordinator(ctx.db, {
        runId,
        eventId: dispatchEventId!,
      }),
    ).toBe(true);

    expect(await fill(agent, codes[0]!)).toEqual({
      refused: expect.stringContaining("no live originating request"),
    });
    const resumed = await agentOf(started.runId);
    expect(resumed.pageRef).toBe(await browserPageReference(agent.seed.id));
    expect(
      (await resumed.call("run_read", "repair_context", {})).value,
    ).toMatchObject({ initialPage: { pageRef: agent.pageRef } });
    expect(await fill(resumed, codes[0]!)).toMatchObject({
      value: { status: "applied" },
    });
    expect(await nameOf(charges[0]!.id)).toBe("Kiln Watch Plan");
  });
});
