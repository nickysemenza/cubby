import { parseShortcodeFor } from "@cubby/schemas/identifiers";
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
import { expense, purchase, run, vendorAccount } from "~/server/db/schema";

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
      const started = await save(await grantOf(home), { authority });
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
      await agent.host.saveBrowserRepairProposal({
        proposalId: crypto.randomUUID(),
        generation: agent.generation,
        piTaskId: "1",
        proposal: { summary: "Nothing was changed.", findings: [] },
      });
      const [report] = await q()
        .select()
        .from(browserRepairProposal)
        .where(eq(browserRepairProposal.runId, row.id));
      expect(report).toMatchObject({
        status: "findings_only",
        purchaseId: null,
        vendorAccountId: null,
      });
      // Nothing was made up to hang the Run on.
      expect(await q().$count(purchase)).toBe(0);
      expect(await q().$count(expense)).toBe(0);
      expect(await q().$count(vendorAccount)).toBe(accounts);
    },
  );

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

  it("delivers one page once, also at the same time", async () => {
    const grant = await grantOf(await household());
    const [first, second] = await Promise.all([save(grant), save(grant)]);
    expect(new Set([first.runId, second.runId]).size).toBe(1);
    expect(first.created).not.toBe(second.created);
    expect(await pages(first.runId)).toHaveLength(1);
    expect(queued).toHaveBeenCalledTimes(1);

    // A stop is no reason for Capture to start over. Its member may.
    await inEnv(() =>
      controlRun(ctx.db, ctx.actor, {
        runPublicId: first.runShortcode,
        action: "cancel",
      }),
    );
    expect(await save(grant)).toMatchObject({
      runId: first.runId,
      created: false,
    });
    const asked = await save(grant, { authority: "member" });
    expect(asked.created).toBe(true);
    expect(await save(grant, { authority: "member" })).toMatchObject({
      runId: asked.runId,
      created: false,
    });
    expect(await save(grant, { fingerprint: "b".repeat(64) })).toMatchObject({
      created: true,
    });
  });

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
