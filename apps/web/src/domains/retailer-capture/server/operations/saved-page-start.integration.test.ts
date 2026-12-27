import {
  parseEntityId,
  parseShortcodeFor,
  userId,
} from "@cubby/schemas/identifiers";
import { eq, isNotNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { createPendingImageRecord } from "~/domains/image/server/repo/image";
import { controlRun } from "~/domains/run/server/repo/run-control";
import {
  browserAgentCommand,
  browserMediaReservation,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import {
  expense,
  purchase,
  run,
  runOperation,
  vendorAccount,
} from "~/server/db/schema";

import { readRepairFindings } from "../repo/browser-repair-state";
import {
  readBrowserRunStatusForGrant,
  repairRunFinished,
} from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import { HOST } from "./itemize-purchase.fixtures";
import { savedPageFixture } from "./saved-page.fixtures";

describe("starting a repair Run on a page the browser saved", () => {
  const ctx = withTestDb();
  const {
    q,
    household,
    bankPurchase,
    queued,
    inEnv,
    orderPage,
    billingPage,
    grantOf,
    save,
    runRow,
    pages,
    agentOf,
  } = savedPageFixture(ctx);
  beforeEach(() => queued.mockClear());

  const photo = async ({ grantId, member }: ActiveGrant, reserved = true) => {
    const image = await createPendingImageRecord(ctx.db, {
      key: crypto.randomUUID(),
      filename: "photo.png",
      size: 67,
      contentType: "image/png",
    });
    if (reserved)
      await q()
        .insert(browserMediaReservation)
        .values({
          imageId: image.id,
          grantId,
          ...member,
          contentType: "image/png",
          byteLength: 67,
        });
    return parseShortcodeFor("image", image.shortcode);
  };
  const pictures = (...keys: Awaited<ReturnType<typeof photo>>[]) =>
    keys.map((stagedMediaKey, at) => ({
      ref: `i${at}`,
      src: `https://${HOST}/${at}.png`,
      alt: "",
      width: 24,
      height: 24,
      stagedMediaKey,
    }));

  it.each(["passive", "member"] as const)(
    "runs a %s order from start to report without a Purchase or an account",
    async (authority) => {
      const home = await household();
      await q()
        .update(vendorAccount)
        .set({ deletedAt: new Date() })
        .where(eq(vendorAccount.vendorId, home.vendor.id));
      const accounts = await q().$count(vendorAccount);
      const grant = await grantOf(home);
      const started = await save(grant, { authority });
      expect(started).toMatchObject({ created: true, photos: [] });
      expect(queued).toHaveBeenCalledTimes(1);

      const row = await runRow(started.runId);
      // The trigger decides quiet hours and limits, and never the authority.
      expect(row).toMatchObject({
        purpose: "purchase_repair",
        status: "running",
        trigger: "manual",
        cause: authority === "member" ? "member_request" : "source_discovered",
        vendorAccountId: null,
        input: { targetKind: "saved_page", authority, vendorAccountId: null },
      });

      const agent = await agentOf(started.runId);
      const { value } = await agent.call("run_read", "repair_context", {
        includeInitialPage: true,
      });
      expect(value).toMatchObject({
        targetKind: "saved_page",
        purchase: null,
        vendorAccount: null,
        savedPage: { page: "order", purchases: [] },
        initialPage: {
          pageRef: agent.pageRef,
          observation: { text: orderPage().text },
        },
      });
      const finished = (generation = agent.generation) =>
        repairRunFinished(ctx.db, row.id, generation, { stopped: true });
      expect(await finished()).toBe(false);
      const report = {
        proposalId: crypto.randomUUID(),
        generation: agent.generation,
        piTaskId: "1",
        proposal: {
          summary: "Nothing was changed.",
          findings: [
            {
              id: "f1",
              severity: "info" as const,
              title: "No purchase was named",
              detail: "The page names no purchase to change.",
            },
          ],
        },
      };
      await expect(
        agent.host.saveBrowserRepairProposal({
          ...report,
          generation: crypto.randomUUID(),
        }),
      ).rejects.toThrow("stale");
      // A replay, also at the same time, files one report.
      expect(
        await Promise.all([
          agent.host.saveBrowserRepairProposal(report),
          agent.host.saveBrowserRepairProposal(report),
        ]),
      ).toEqual(
        [1, 2].map(() => ({
          proposalId: report.proposalId,
          status: "findings_only",
        })),
      );
      expect(await q().$count(browserRepairProposal)).toBe(0);
      expect(
        await q()
          .select()
          .from(runOperation)
          .where(eq(runOperation.kind, "repair_report")),
      ).toEqual([
        expect.objectContaining({
          runId: row.id,
          state: "completed",
          result: {
            generation: agent.generation,
            piTaskId: "1",
            proposal: expect.objectContaining(report.proposal),
          },
        }),
      ]);
      const findings = (over: Partial<ActiveGrant["member"]> = {}) =>
        readRepairFindings(ctx.db, row.id, { ...grant.member, ...over });
      // The whole answer: no task, page or note of the Run comes along.
      expect(await findings()).toEqual({
        status: "findings_only",
        summary: "Nothing was changed.",
        findings: [
          {
            severity: "info",
            title: "No purchase was named",
            detail: "The page names no purchase to change.",
          },
        ],
      });
      expect(
        await findings({ userId: userId.parse("someone-else") }),
      ).toBeUndefined();
      expect(
        await findings({
          ledgerPartyId: parseEntityId("ledgerParty", crypto.randomUUID()),
        }),
      ).toBeUndefined();
      // A later dispatch has not reported yet.
      const dispatched = (dispatchEventId: string) =>
        q().update(run).set({ dispatchEventId }).where(eq(run.id, row.id));
      await dispatched(crypto.randomUUID());
      expect(await findings()).toBeUndefined();
      await dispatched(agent.generation);
      expect(await finished()).toBe(true);
      expect(await finished(crypto.randomUUID())).toBe(false);
      expect(
        await inEnv(() =>
          readBrowserRunStatusForGrant(ctx.db, grant, started.runShortcode),
        ),
      ).toMatchObject({ stage: "completed", summary: "Nothing was changed." });
      // Nothing was made up to hang the Run on.
      expect(await q().$count(purchase)).toBe(0);
      expect(await q().$count(expense)).toBe(0);
      expect(await q().$count(vendorAccount)).toBe(accounts);
    },
  );

  it("files a report under the account or Purchase that the Run has", async () => {
    const home = await household();
    const grant = await grantOf(home);
    const charge = await bankPurchase(home);
    const reported = async (input: Parameters<typeof save>[1]) => {
      const { runId } = await save(grant, input);
      const agent = await agentOf(runId);
      await agent.host.saveBrowserRepairProposal({
        proposalId: crypto.randomUUID(),
        generation: agent.generation,
        piTaskId: "1",
        proposal: { summary: "Done.", findings: [] },
      });
      const [row] = await q()
        .select()
        .from(browserRepairProposal)
        .where(eq(browserRepairProposal.runId, (await runRow(runId)).id));
      return row;
    };
    expect(await reported({})).toMatchObject({
      purchaseId: null,
      vendorAccountId: expect.any(String),
    });
    expect(
      await reported({
        authority: "member",
        purchaseShortcodes: [parseShortcodeFor("purchase", charge.shortcode)],
      }),
    ).toMatchObject({ purchaseId: charge.id });
    expect(
      await q().$count(runOperation, eq(runOperation.kind, "repair_report")),
    ).toBe(0);
  });

  it("keeps one order's own facts of a page Capture saved by itself", async () => {
    const grant = await grantOf(await household());
    const link = {
      ref: "l1",
      label: "Another order",
      href: `https://${HOST}/orders/1002`,
      kind: "order" as const,
    };
    const observation = orderPage({
      links: [link],
      images: pictures(await photo(grant)),
      identifiers: { account: "someone" },
    });
    const passive = await save(grant, { observation });
    const [kept] = await pages(passive.runId);
    expect(kept!.observation).toMatchObject({
      links: [],
      images: [],
      identifiers: {},
    });
    expect(passive.photos).toEqual([]);
    const member = await save(grant, { observation, authority: "member" });
    expect((await pages(member.runId))[0]!.observation).toMatchObject({
      links: [link],
      images: observation.images,
    });
  });

  it("refuses an unusable page before there is a Run", async () => {
    const home = await household();
    const grant = await grantOf(home);
    const charge = await bankPurchase(home);
    const own = [parseShortcodeFor("purchase", charge.shortcode)];
    const incomplete = {
      reason: "loading",
      textChars: 0,
      linkCount: 0,
      retryable: true,
    };
    const billing = { page: "billing", purchaseShortcodes: own } as const;
    const attempts: [string, Parameters<typeof save>[1]][] = [
      [
        "sign-in",
        { observation: orderPage({ challenge: { detected: true } }) },
      ],
      ["unfinished", { observation: orderPage({ incomplete }) }],
      [
        "action address",
        { observation: orderPage({ finalUrl: `https://${HOST}/logout` }) },
      ],
      [
        "unknown store",
        { observation: orderPage({ finalUrl: "https://nobody.example/o/1" }) },
      ],
      [
        "two orders",
        { observation: orderPage({ text: "Order # A-1\nOrder # B-2" }) },
      ],
      ["passive with a target", { purchaseShortcodes: own }],
      ["empty", { authority: "member", observation: orderPage({ text: " " }) }],
      [
        "too large",
        {
          authority: "member",
          observation: orderPage({
            tables: Array.from({ length: 12 }, () => ({
              rows: Array.from({ length: 60 }, () => ["x".repeat(400)]),
            })),
          }),
        },
      ],
      ["billing without charges", { ...billing, observation: orderPage() }],
      [
        "billing without targets",
        { page: "billing", observation: billingPage("February 3, 2026") },
      ],
      [
        "billing for a Purchase that is not there",
        {
          page: "billing",
          observation: billingPage("February 3, 2026"),
          purchaseShortcodes: [parseShortcodeFor("purchase", "PUR-ZZZZ")],
        },
      ],
    ];
    const outcomes: Record<string, string> = {};
    for (const [name, input] of attempts)
      outcomes[name] = await save(grant, input).then(
        () => "started",
        (error: Error) => error.message,
      );
    const targets = "These purchases can't be changed from this page.";
    expect(outcomes).toEqual({
      "sign-in": "The store asked for a sign-in or a check.",
      unfinished: "The page had not finished loading.",
      "action address": "Cubby can't use this page's address.",
      "unknown store": "Cubby doesn't know which store this page belongs to.",
      "two orders":
        "The page is not clearly this order's own. Cubby did not keep the page.",
      "passive with a target": targets,
      empty: "The page is empty.",
      "too large": "The page is too large to hand over whole.",
      "billing without charges": "The page has no list of charges.",
      "billing without targets": targets,
      "billing for a Purchase that is not there": targets,
    });
    expect(await q().$count(run)).toBe(0);
    expect(await q().$count(browserAgentCommand)).toBe(0);
    expect(queued).not.toHaveBeenCalled();
  });

  it("refuses a billing page for a charge that is not known to be the member's", async () => {
    const home = await household();
    const grant = await grantOf(home);
    const observation = billingPage("February 3, 2026");
    const charge = await bankPurchase(home);
    const input = {
      page: "billing" as const,
      observation,
      purchaseShortcodes: [parseShortcodeFor("purchase", charge.shortcode)],
    };
    await q()
      .update(purchase)
      .set({ purchaserOverrideId: null, vendorAccountId: null })
      .where(eq(purchase.id, charge.id));
    await expect(save(grant, input)).rejects.toThrow("can't be changed");
    expect(await q().$count(run)).toBe(0);
  });

  it("does not join a page whose store account is gone", async () => {
    const home = await household();
    const grant = await grantOf(home);
    const prior = await save(grant);
    await q()
      .update(vendorAccount)
      .set({ deletedAt: new Date() })
      .where(eq(vendorAccount.vendorId, home.vendor.id));
    const next = await save(grant);
    expect(next.created).toBe(true);
    expect(next.runId).not.toBe(prior.runId);
  });

  it("delivers one page once, also at the same time", async () => {
    const grant = await grantOf(await household());
    const [first, second] = await Promise.all([save(grant), save(grant)]);
    expect(new Set([first.runId, second.runId]).size).toBe(1);
    expect(first.created).not.toBe(second.created);
    expect(await pages(first.runId)).toHaveLength(1);
    expect(queued).toHaveBeenCalledTimes(1);

    expect(await save(grant, { fingerprint: "b".repeat(64) })).toMatchObject({
      created: true,
    });
  });

  it.each(["passive", "member"] as const)(
    "starts a %s page again only after a Run that did not finish",
    async (authority) => {
      const grant = await grantOf(await household());
      const again = () => save(grant, { authority });
      let last = await again();
      const ended = (set: Partial<typeof run.$inferInsert>) =>
        q().update(run).set(set).where(eq(run.shortcode, last.runShortcode));
      const unfinished: Partial<typeof run.$inferInsert>[] = [
        { status: "failed" },
        { status: "cancelled" },
        { status: "dispatch_failed" },
        // Pi stopped early, which Capture reads as failed.
        { status: "completed", dispatchError: "The model stopped." },
      ];
      for (const set of unfinished) {
        await ended(set);
        const next = await again();
        expect([set, next.created]).toEqual([set, true]);
        expect(next.runId).not.toBe(last.runId);
        last = next;
      }
      const runs = await q().$count(run);
      const pageCount = await q().$count(browserAgentCommand);
      queued.mockClear();
      for (const status of ["running", "paused", "completed"] as const) {
        await ended({ status });
        expect(await again()).toMatchObject({
          runId: last.runId,
          created: false,
        });
      }
      // A duplicate costs nothing: no Run, no page and no model call.
      expect(await q().$count(run)).toBe(runs);
      expect(await q().$count(browserAgentCommand)).toBe(pageCount);
      expect(queued).not.toHaveBeenCalled();
    },
  );

  it("joins only a Run of the same authority and the same Purchases", async () => {
    const home = await household();
    const grant = await grantOf(home);
    const codes = [];
    for (const amount of [20, 30, 40])
      codes.push(
        parseShortcodeFor(
          "purchase",
          (await bankPurchase(home, { amount })).shortcode,
        ),
      );
    const [one, two, three] = codes;
    const order = { authority: "member", page: "order" } as const;
    const named = await save(grant, { ...order, purchaseShortcodes: [one!] });
    // Every array contains the empty one, and a passive page names no Purchase.
    const unnamed = await save(grant, order);
    const passive = await save(grant);
    const enrichment = await save(grant, { ...order, enrichOnly: true });
    expect(enrichment.created).toBe(true);
    expect((await runRow(enrichment.runId)).input).toMatchObject({
      enrichOnly: true,
    });
    expect((await save(grant, { ...order, enrichOnly: true })).runId).toBe(
      enrichment.runId,
    );
    const agent = await agentOf(enrichment.runId);
    const { value } = await agent.call("run_read", "repair_context", {
      includeInitialPage: true,
    });
    expect(value).toMatchObject({
      savedPage: { page: "order", enrichOnly: true, purchases: [] },
    });
    const other = await save(grant, { ...order, purchaseShortcodes: [two!] });
    expect(
      [named, unnamed, passive, other].map(({ created }) => created),
    ).toEqual([true, true, true, true]);

    const billing = {
      page: "billing",
      observation: billingPage("February 3, 2026"),
    } as const;
    const both = await save(grant, {
      ...billing,
      purchaseShortcodes: [one!, two!],
    });
    // The order in which the server names them is no difference.
    expect(
      await save(grant, { ...billing, purchaseShortcodes: [two!, one!] }),
    ).toMatchObject({ runId: both.runId, created: false });
    for (const purchaseShortcodes of [[one!], [one!, two!, three!]])
      expect(
        await save(grant, { ...billing, purchaseShortcodes }),
      ).toMatchObject({ created: true });
    expect(
      await save(grant, {
        ...billing,
        authority: "member",
        purchaseShortcodes: [one!, two!],
      }),
    ).toMatchObject({ created: true });

    // Each still finds its own among the others.
    for (const [input, { runId }] of [
      [{ ...order, purchaseShortcodes: [one!] }, named],
      [order, unnamed],
      [{}, passive],
      [{ ...order, purchaseShortcodes: [two!] }, other],
    ] as const)
      expect(await save(grant, input)).toMatchObject({ runId, created: false });
  });

  it.each(["billing", "order"] as const)(
    "retries an unavailable %s reader only after the Run finishes",
    async (page) => {
      const home = await household();
      const grant = await grantOf(home);
      const charge = await bankPurchase(home, { amount: 20 });
      const again = () =>
        save(grant, {
          page,
          authority: "member",
          observation:
            page === "billing" ? billingPage("February 3, 2026") : orderPage(),
          purchaseShortcodes: [parseShortcodeFor("purchase", charge.shortcode)],
        });
      const first = await again();
      await q()
        .insert(runOperation)
        .values({
          runId: (await runRow(first.runId)).id,
          operationId: page + "-reading:" + charge.shortcode,
          kind: `browser.${page}_reading`,
          state: "failed",
          inputFingerprint: "a".repeat(64),
        });
      expect((await again()).runId).toBe(first.runId);
      await q()
        .update(run)
        .set({ status: "completed" })
        .where(eq(run.shortcode, first.runShortcode));
      const retry = await again();
      expect(retry.runId).not.toBe(first.runId);
      await q()
        .update(run)
        .set({ status: "completed" })
        .where(eq(run.shortcode, retry.runShortcode));
      expect((await again()).runId).toBe(retry.runId);
    },
  );

  it("owns the photos this browser holds until the Run ends", async () => {
    const grant = await grantOf(await household());
    const [held, foreign] = [await photo(grant), await photo(grant, false)];
    const input = {
      authority: "member" as const,
      observation: orderPage({ images: pictures(held, foreign) }),
    };
    const started = await save(grant, input);
    expect(started.photos).toEqual([held]);
    expect((await save(grant, input)).photos).toEqual([held]);
    const consumed = () =>
      q().$count(
        browserMediaReservation,
        isNotNull(browserMediaReservation.consumedAt),
      );
    expect(await consumed()).toBe(0);
    await inEnv(() =>
      controlRun(ctx.db, ctx.actor, {
        runPublicId: started.runShortcode,
        action: "cancel",
      }),
    );
    expect(await consumed()).toBe(1);
    expect((await runRow(started.runId)).status).toBe("cancelled");
  });
});
