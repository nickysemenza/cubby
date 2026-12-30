import {
  CAPTURE_PRODUCT_KIND,
  type ProductCaptureInput,
} from "@cubby/schemas/product-capture-research";
import { workResearchInput } from "@cubby/schemas/work-queue";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { setRepairWritesSwitch } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  browserAgentCommand,
  deviceInstall,
  run,
  runOperation,
} from "~/server/db/schema";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import { readWorkResearch } from "./work-research";

describe("Work Research", () => {
  const ctx = withTestDb();

  async function setup() {
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      userId: ctx.actor.userId,
      name: "Research member",
    });
    const other = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Other member",
    });
    const member = { ledgerPartyId: party.id, userId: ctx.actor.userId };
    const asActor = (owner: typeof party) => ({
      actorUserId: member.userId,
      actorName: owner.name,
      actorEmail: "research@example.test",
      actorLedgerPartyShortcode: owner.shortcode,
      actorLedgerPartyName: owner.name,
      actorLedgerPartyKind: owner.kind,
      ledgerPartyId: owner.id,
    });
    const read = (input: Parameters<typeof workResearchInput.parse>[0] = {}) =>
      readWorkResearch(
        ctx.db,
        member,
        workResearchInput.parse(input),
        async () => new Map(),
      );
    return { party, other, asActor, read };
  }

  it("groups Product gaps before paging and scopes attempt details to the member", async () => {
    const { party, other, asActor, read } = await setup();
    const vendor = await insert(ctx.db, "vendor", { name: "Synthetic store" });
    const first = await insert(ctx.db, "product", {
      name: "Synthetic Z kettle",
    });
    const second = await insert(ctx.db, "product", {
      name: "Synthetic Trail Kettle",
      color: "Steel",
    });
    for (const product of [first, second]) {
      const order = await insert(ctx.db, "purchase", {
        date: "2026-12-01",
        purchaserOverrideId: party.id,
        vendorId: vendor.id,
      });
      await insert(ctx.db, "expense", {
        name: product.name,
        productId: product.id,
        purchaseId: order.id,
        date: order.date,
        costType: "materials",
        lineKind: "principal",
        cost: 1200n,
      });
    }
    const visitId = crypto.randomUUID();
    const capture = {
      kind: CAPTURE_PRODUCT_KIND,
      productId: first.id,
      revision: "a".repeat(64),
      publicRunId: null,
      targetGrantId: crypto.randomUUID(),
      accountId: crypto.randomUUID(),
      vendorId: vendor.id,
      binding: {
        purchaseId: crypto.randomUUID(),
        expenseId: crypto.randomUUID(),
        observationId: crypto.randomUUID(),
        lineKey: "synthetic",
      },
      evidenceKey: "b".repeat(64),
      orderNumber: "synthetic",
      historyUrl: null,
      directUrl: null,
      visit: {
        id: visitId,
        kind: "order",
        url: "https://store.example/orders/private",
      },
      visitedHistory: [],
      result: "unresolved",
    } satisfies ProductCaptureInput;
    const attempt = await insert(ctx.db, "run", {
      purpose: "product_enrichment",
      status: "completed",
      trigger: "scheduled",
      ...asActor(party),
      input: capture,
    });
    await getDb(ctx.db)
      .insert(browserAgentCommand)
      .values({
        id: visitId,
        runId: attempt.id,
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        generation: crypto.randomUUID(),
        piTaskId: "synthetic",
        kind: "read",
        url: "https://store.example/orders/private",
        expectedHost: "store.example",
        status: "failed",
        errorCode: "denied_domain",
        expiresAt: new Date(0),
      });
    const foreign = await insert(ctx.db, "run", {
      purpose: "product_enrichment",
      status: "completed",
      trigger: "scheduled",
      ...asActor(other),
      input: {
        ...capture,
        result: "verified",
      },
    });
    const generation = crypto.randomUUID();
    const sourceUrl = "https://store.example/products/trail-kettle";
    const publicAttempt = await insert(ctx.db, "run", {
      purpose: "purchase_repair",
      coordinatorModel: "synthetic-research",
      status: "completed",
      trigger: "scheduled",
      dispatchEventId: generation,
      ...asActor(party),
      input: {
        kind: "included_product_research",
        targetKind: "product",
        mode: "investigate",
        productShortcode: second.shortcode,
        productName: second.name ?? "Synthetic kettle",
        vendorId: vendor.id,
        initialUrl: null,
        allowedOrigins: [],
        productId: second.id,
        publicResearch: true,
      },
    });
    await getDb(ctx.db)
      .insert(runOperation)
      .values({
        runId: publicAttempt.id,
        operationId: "public-listing:synthetic",
        kind: "public_product_research",
        state: "completed",
        inputFingerprint: "synthetic",
        result: {
          generation,
          productId: second.id,
          result: { status: "verified", sourceUrl },
        },
      });
    await publishQualityFixtures(ctx.db, "product");
    expect(
      (await read({ query: second.shortcode })).items[0]?.automatic,
    ).not.toBe("eligible");
    await setRepairWritesSwitch(
      ctx.db,
      { enabled: true, unattended: true },
      party.id,
    );
    const firstPage = await read({
      entity: "product",
      pageSize: 1,
      query: "kettle",
    });
    const secondPage = await read({
      entity: "product",
      pageSize: 1,
      pageIndex: 1,
      query: "kettle",
    });
    expect(firstPage.totalCount).toBe(2);
    expect(firstPage.items[0]?.id).toBe(first.shortcode);
    expect(secondPage.totalCount).toBe(2);
    expect(secondPage.items[0]).toMatchObject({
      id: second.shortcode,
      status: "open",
      automatic: "eligible",
      nextStep: "Cubby can check public evidence when research is scheduled.",
      evidence: [{ host: "store.example", url: sourceUrl }],
    });
    expect(
      new Set([...firstPage.items, ...secondPage.items].map(({ id }) => id)),
    ).toEqual(new Set([first.shortcode, second.shortcode]));
    const result = await read({ query: first.shortcode });
    expect(result.totalCount).toBe(1);
    expect(result.items[0]).toMatchObject({
      id: first.shortcode,
      status: "waiting",
      reason: { code: "denied_domain" },
      nextStep: "Review the attempt for the browser obstacle.",
      attempts: [
        { runId: attempt.shortcode, reason: { code: "denied_domain" } },
      ],
      actions: [],
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        input: {
          ...capture,
          resumeRequestedAt: new Date().toISOString(),
        },
      })
      .where(eq(run.id, attempt.id));
    const queued = await read({ query: first.shortcode });
    expect(queued.items[0]).toMatchObject({
      status: "waiting",
      nextStep: "Cubby is waiting for the browser to resume research.",
      actions: [],
    });
    expect(result.items[0]?.automatic).not.toBe("eligible");
    expect(result.items[0]?.gaps.length).toBeGreaterThan(1);
    expect(result.items[0]?.moreCount).toBe(result.items[0]?.gaps.length);
    expect(JSON.stringify(result)).not.toContain(foreign.shortcode);
    expect(JSON.stringify(result)).not.toContain("/orders/private");
    const pending = await readWorkResearch(
      ctx.db,
      { ledgerPartyId: party.id, userId: ctx.actor.userId },
      workResearchInput.parse({ entity: "product", query: first.shortcode }),
      async () =>
        new Map([
          [
            attempt.shortcode,
            {
              actions: [],
              handoff: {
                host: "store.example",
                accountId: crypto.randomUUID(),
                accountLabel: "Synthetic account",
                deviceId: crypto.randomUUID(),
                deviceLabel: "Synthetic Chrome",
              },
            },
          ],
        ]),
    );
    expect(pending.items[0]).toMatchObject({
      status: "waiting",
      reason: { code: "denied_domain" },
      nextStep:
        "Continue on the connected Chrome device and wait for fresh evidence.",
      actions: [],
    });
    const unscored = await insert(ctx.db, "product", {
      name: "Unpublished kettle",
    });
    await insert(ctx.db, "run", {
      purpose: "product_enrichment",
      status: "completed",
      trigger: "scheduled",
      ...asActor(party),
      input: {
        ...capture,
        productId: unscored.id,
        result: "unresolved",
      },
    });
    expect(
      await read({
        view: "history",
        entity: "product",
        query: unscored.shortcode,
      }),
    ).toEqual({ items: [], totalCount: 0 });
  });

  it("shows an owned scored entity in Open, then retains its genuine research in History", async () => {
    const { party, other, asActor, read } = await setup();
    const device = await insert(ctx.db, "device", {
      name: "Synthetic laptop",
      platform: "macos",
      ledgerPartyId: party.id,
    });
    const foreignDevice = await insert(ctx.db, "device", {
      name: "Other laptop",
      platform: "macos",
      ledgerPartyId: other.id,
    });
    const install = await insert(ctx.db, "deviceInstall", {
      deviceId: device.id,
      installationId: crypto.randomUUID(),
    });
    await insert(ctx.db, "deviceInstall", {
      deviceId: foreignDevice.id,
      installationId: crypto.randomUUID(),
    });
    const attempt = await insert(ctx.db, "run", {
      purpose: "member_session",
      status: "completed",
      trigger: "manual",
      ...asActor(party),
    });
    await getDb(ctx.db)
      .insert(runOperation)
      .values({
        runId: attempt.id,
        operationId: "field-research:synthetic",
        inputFingerprint: "synthetic",
        kind: "member_session_evidence",
        state: "completed",
        result: {
          target: {
            entityKind: "deviceInstall",
            entityId: install.id,
            state: "completed",
          },
        },
      });
    await publishQualityFixtures(ctx.db, "deviceInstall");
    expect(await read({ entity: "deviceInstall" })).toMatchObject({
      totalCount: 1,
      items: [
        {
          id: install.shortcode,
          score: null,
          status: "waiting",
          automatic: "waiting",
          reason: { code: "device_install_version" },
          attempts: [{ runId: attempt.shortcode }],
        },
      ],
    });
    expect(await read({ view: "history", entity: "deviceInstall" })).toEqual({
      totalCount: 0,
      items: [],
    });
    await getDb(ctx.db)
      .update(deviceInstall)
      .set({ appVersion: "1.2.3" })
      .where(eq(deviceInstall.id, install.id));
    await publishQualityFixtures(ctx.db, "deviceInstall");
    expect(await read({ entity: "deviceInstall" })).toEqual({
      totalCount: 0,
      items: [],
    });
    expect(
      await read({ view: "history", entity: "deviceInstall" }),
    ).toMatchObject({
      totalCount: 1,
      items: [
        {
          id: install.shortcode,
          status: "resolved",
          attempts: [{ runId: attempt.shortcode }],
        },
      ],
    });
  });
});
