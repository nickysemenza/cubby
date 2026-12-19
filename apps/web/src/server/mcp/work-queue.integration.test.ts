import { buildActorContext } from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { workQueueContract } from "~/domains/work-queue/work-queue.contract";
import { householdDaysAgo } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { qualitySnapshot, shipment, shipmentItem } from "~/server/db/schema";
import { liveFailingChecks } from "~/server/generic/data-quality/repo/stored";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { loadOperationHandler } from "~/server/operation-runtime/operation-handlers.server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createMcpServer } from "./server";

describe("Work causes MCP", () => {
  const ctx = withTestDb("mcp");

  const read = (
    input: {
      reason?: string;
      cause?: string;
      cursor?: string;
      pageSize?: number;
    },
    actor = buildActorContext(ctx.actor.userId, "mcp", {
      oauthClientId: "synthetic-client",
      agentId: "member-session:synthetic-client",
    }),
  ) =>
    callMcpTool(
      createMcpServer(),
      "activity_read",
      { action: "causes", input },
      {
        ...requireActor(
          createTestRequestContext(ctx.db, {
            auth: { userId: actor.userId },
          }),
        ),
        actorContext: actor,
      },
    );
  const output = workQueueContract.ops.causes.output;

  it("keeps parcel causes, photos and paged check sets within purchase authority", async () => {
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = userId.parse("synthetic-parcel-viewer");
    await getDb(ctx.db).insert(user).values({
      id: other,
      name: "Second buyer",
      email: "second@example.test",
    });
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Second buyer",
      kind: "member",
      userId: other,
    });
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Fixture store",
    });
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: seller.id,
      ledgerPartyId: owner.id,
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: seller.id,
      vendorAccountId: account.id,
      date: "2026-01-12",
    });
    const day = householdDaysAgo(2);
    const parcels = [];
    for (const trackingNumber of ["EXAMPLE-123", "EXAMPLE-456"]) {
      const parcel = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: "https://tracking.example/package",
            externalKey: trackingNumber,
            capturedAt: `${day}T19:00:00Z`,
            content: "Synthetic tracking evidence",
          },
          purchaseId: purchase.shortcode,
          shipments: [
            {
              shipmentId: null,
              sourceShipmentKey: trackingNumber,
              distinctPackageEvidence: null,
              carrierId: null,
              carrierName: null,
              trackingNumber,
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  sourceEventKey: "synthetic-pickup",
                  kind: "carrier_possession",
                  timeBasis: "stated_event",
                  time: { kind: "date", value: day },
                  rawStatus: "Synthetic pickup",
                  location: null,
                  carrierId: null,
                  carrierName: null,
                  trackingNumber,
                },
              ],
            },
          ],
        },
        ctx.actor,
      );
      const shortcode = parcel.shipmentIds[0]!;
      parcels.push({ shortcode });
    }
    const [box] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, parcels[0]!.shortcode));
    const item = await insertFieldsFixture(ctx.db, "product", {
      name: "Fixture mug",
    });
    await getDb(ctx.db)
      .insert(shipmentItem)
      .values({ shipmentId: box!.id, productId: item.id });
    await publishQualityFixtures(ctx.db, "shipment");
    const expected = await liveFailingChecks(
      ctx.db,
      parcels.map(({ shortcode }) => ({ entity: "shipment", shortcode })),
    );
    expect(expected.size).toBe(2);
    expect(expected.get(parcels[0]!.shortcode)).not.toContain(
      "shipment_contents",
    );
    expect(expected.get(parcels[1]!.shortcode)).toContain("shipment_contents");
    const cause = "quality:shipment///agent_work";
    const first = output.parse(
      (await read({ cause, pageSize: 1 })).structuredContent,
    );
    if (!first.nextCursor) throw new Error("Missing parcel continuation");
    const last = output.parse(
      (await read({ cause, pageSize: 1, cursor: first.nextCursor }))
        .structuredContent,
    );
    expect(last.nextCursor).toBeNull();
    const rows = [...first.items, ...last.items];
    expect(rows).toHaveLength(2);
    expect(
      new Map(
        rows.map((row) => [row.id, new Set(row.gaps?.map((gap) => gap.check))]),
      ),
    ).toEqual(expected);
    const viewer = buildActorContext(other, "mcp");
    expect(
      output.parse((await read({ cause }, viewer)).structuredContent).items,
    ).toEqual([]);
    for (const [reason, key, count] of [
      ["shipment-missing-carrier", "shipment-missing-carrier///member_hold", 2],
      ["shipment-product-photo", "shipment-product-photo///evidence_wait", 1],
    ] as const) {
      expect(
        output.parse((await read({ reason, cause: key })).structuredContent)
          .items,
      ).toHaveLength(count);
      expect
        .soft(
          output.parse((await read({ reason }, viewer)).structuredContent)
            .causes,
        )
        .toEqual([]);
      expect
        .soft(
          output.parse(
            (await read({ reason, cause: key }, viewer)).structuredContent,
          ).items,
        )
        .toEqual([]);
    }

    // The shared parcel should restore the photo task without leaking the
    // date of the newer private shipment through the product aggregate.
    const shared = await insertFieldsFixture(ctx.db, "shipment", {
      name: "Shared parcel",
      purpose: "incoming",
      purchaseAssociationReviewed: true,
    });
    const sharedDay = householdDaysAgo(10);
    await getDb(ctx.db)
      .update(shipment)
      .set({ createdAt: new Date(sharedDay + "T12:00:00Z") })
      .where(eq(shipment.id, shared.id));
    await getDb(ctx.db)
      .insert(shipmentItem)
      .values({ shipmentId: shared.id, productId: item.id });
    const photos = { cause: "shipment-product-photo///evidence_wait" };
    expect(
      output.parse((await read(photos, viewer)).structuredContent).items,
    ).toMatchObject([{ id: item.shortcode, date: sharedDay }]);
  });

  it("pages the member's record checks and excludes them from another member's Work", async () => {
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Work owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherUserId = userId.parse("synthetic-other-work-user");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic other Work member",
      email: "other-work@example.test",
    });
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic other Work member",
      kind: "member",
      userId: otherUserId,
    });
    const accounts = [];
    for (const name of ["Synthetic store A", "Synthetic store B"]) {
      const vendor = await insertFieldsFixture(ctx.db, "vendor", { name });
      accounts.push(
        await insertFieldsFixture(ctx.db, "vendorAccount", {
          vendorId: vendor.id,
          ledgerPartyId: owner.id,
        }),
      );
    }
    await publishQualityFixtures(ctx.db, "vendorAccount");

    // A summary can have no record rows at all and still need a next page.
    const raw = (await read({})).structuredContent;
    // The portal can truncate a response before nextCursor if every page
    // repeats the full dictionary of reasons from unrelated sources.
    expect(raw).not.toHaveProperty("reasons");
    const overview = output.parse(raw);
    expect(overview.nextCursor).toBeTruthy();
    expect(overview.totalCount).toBeUndefined();
    const allKeys = new Set<string>();
    let part = overview;
    for (let n = 0; n < 60; n++) {
      for (const group of part.causes) {
        expect(allKeys.has(group.key)).toBe(false);
        allKeys.add(group.key);
      }
      if (!part.nextCursor) break;
      part = output.parse(
        (await read({ cursor: part.nextCursor })).structuredContent,
      );
      expect(part.totalCount).toBeUndefined();
    }
    expect(part.nextCursor).toBeNull();
    expect(
      (
        await read(
          { cursor: overview.nextCursor! },
          buildActorContext(otherUserId, "mcp"),
        )
      ).isError,
    ).toBe(true);
    const filter = { reason: "vendoraccount_display_image" };
    const summary = output.parse((await read(filter)).structuredContent);
    expect(summary.causes).toHaveLength(1);
    const [group] = summary.causes;
    if (!group) throw new Error("Work cause missing");
    expect(allKeys.has(group.key)).toBe(true);
    expect(group).toMatchObject({
      count: 2,
      types: [{ entity: "vendorAccount", count: 2 }],
    });

    const page = { ...filter, cause: group.key, pageSize: 1 };
    const detail = (await read(page)).structuredContent;
    expect(detail).not.toHaveProperty("reasons");
    const first = output.parse(detail);
    expect(first.items[0]?.gaps).toContainEqual({
      check: "vendoraccount_display_image",
      message: expect.any(String),
    });
    expect(first.items).toMatchObject([
      { entity: "vendorAccount", displayImages: [] },
    ]);
    expect(first.items[0]?.assessments).toEqual(
      expect.arrayContaining([
        { check: "vendoraccount_display_image", state: "unresolved" },
        { check: "vendor_account_vendor", state: "passed" },
        { check: "vendor_account_member", state: "passed" },
      ]),
    );
    if (!first.nextCursor) throw new Error("Work continuation missing");
    const continuation = { ...page, cursor: first.nextCursor };
    const second = output.parse((await read(continuation)).structuredContent);
    expect(second.items).toMatchObject([
      { entity: "vendorAccount", displayImages: [] },
    ]);
    expect(second.nextCursor).toBeNull();
    expect(
      new Set([...first.items, ...second.items].map((row) => row.id)),
    ).toEqual(new Set(accounts.map((account) => account.shortcode)));

    const other = buildActorContext(otherUserId, "mcp");
    expect(
      output.parse((await read(filter, other)).structuredContent).causes,
    ).toEqual([]);
    expect(
      output.parse((await read(page, other)).structuredContent).items,
    ).toEqual([]);
    expect((await read(continuation, other)).isError).toBe(true);
    for (const account of accounts)
      await getDb(ctx.db)
        .update(qualitySnapshot)
        .set({ rulesVersion: 0 })
        .where(eq(qualitySnapshot.entityId, account.id));
    const stale = output.parse((await read(page)).structuredContent);
    expect(stale).toMatchObject({
      items: [],
      nextCursor: null,
      partialReason: "incomplete_sources",
      coverage: { incompleteSources: [{ count: 2 }] },
    });
    const hidden = output.parse((await read(page, other)).structuredContent);
    expect(hidden.items).toEqual([]);
    expect(hidden.coverage).toEqual({});
    expect(hidden.partialReason).toBeUndefined();
    const agent = buildActorContext(ctx.actor.userId, "mcp", {
      agentId: "member-pi:synthetic-work-session",
    });
    expect((await read(filter, agent)).isError).toBe(true);
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
    });
    for (const attribution of [
      { agentId: "member-session:other-client" },
      { agentId: "member-session:synthetic-client", runId },
    ]) {
      const blocked = buildActorContext(ctx.actor.userId, "mcp", {
        oauthClientId: "synthetic-client",
        ...attribution,
      });
      expect((await read(filter, blocked)).isError).toBe(true);
    }
  });

  it("reads single-record open checks with member scoping and incomplete coverage without prose", async () => {
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic check owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherUserId = userId.parse("synthetic-other-check-user");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic other check member",
      email: "other-check@example.test",
    });
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic other check member",
      kind: "member",
      userId: otherUserId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Private synthetic vendor",
    });
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: owner.id,
    });
    await publishQualityFixtures(ctx.db, "vendorAccount");

    const callRecordChecks = (id: string, actor = ctx.actor) =>
      callMcpTool(
        createMcpServer(),
        "activity_read",
        { action: "record_checks", input: { id } },
        {
          ...requireActor(
            createTestRequestContext(ctx.db, {
              auth: { userId: actor.userId },
            }),
          ),
          actorContext: actor,
        },
      );
    const recordChecksOutput = workQueueContract.ops.recordChecks.output;

    const delegated = await callRecordChecks(account.shortcode, {
      ...ctx.actor,
      agentId: "background-import",
    });
    expect(delegated.isError).toBe(true);

    const mine = recordChecksOutput.parse(
      (await callRecordChecks(account.shortcode)).structuredContent,
    );
    expect(mine).toMatchObject({
      entity: "vendorAccount",
      id: account.shortcode,
      href: `/vendor-accounts/${account.shortcode}`,
      checks: expect.arrayContaining(["vendoraccount_display_image"]),
    });
    expect(JSON.stringify(mine)).not.toContain("Private synthetic vendor");
    expect(JSON.stringify(mine)).not.toContain("Synthetic check owner");

    const otherView = recordChecksOutput.parse(
      (
        await callRecordChecks(
          account.shortcode,
          buildActorContext(otherUserId, "mcp"),
        )
      ).structuredContent,
    );
    expect(otherView).toMatchObject({
      entity: "vendorAccount",
      id: account.shortcode,
      checks: [],
      counts: { checks: 0, rows: 0 },
    });

    const mail = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: owner.id,
      provider: "gmail",
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-unsettled",
      checksum: "a".repeat(64),
      classification: "related",
      status: "unsettled",
      subject: "Private synthetic receipt",
      receivedAt: new Date(),
    });
    await publishQualityFixtures(ctx.db, "email");
    const emailChecks = recordChecksOutput.parse(
      (await callRecordChecks(mail.shortcode)).structuredContent,
    );
    expect(emailChecks).toMatchObject({
      entity: "email",
      checks: expect.arrayContaining(["email_not_imported"]),
      counts: { byExecutor: { external: 1 } },
    });
    expect(JSON.stringify(emailChecks)).not.toContain(
      "Private synthetic receipt",
    );
    expect(
      recordChecksOutput.parse(
        (
          await callRecordChecks(
            mail.shortcode,
            buildActorContext(otherUserId, "mcp"),
          )
        ).structuredContent,
      ),
    ).toMatchObject({ checks: [], counts: { checks: 0, rows: 0 } });

    // An unpublished product reports incomplete coverage with canonical source keys only.
    const unpublishedProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Private unpublished product",
    });
    const incomplete = recordChecksOutput.parse(
      (await callRecordChecks(unpublishedProduct.shortcode)).structuredContent,
    );
    expect(incomplete.coverage.complete).toBe(false);
    expect(incomplete.coverage.incompleteSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "productsWithIslandedMappings",
          count: 1,
        }),
      ]),
    );
    expect(JSON.stringify(incomplete)).not.toContain(
      "Private unpublished product",
    );
    expect(JSON.stringify(incomplete)).not.toContain("derived-data pass");
  });
});

describe("Standing rule authority", () => {
  const ctx = withTestDb("mcp");

  it("refuses a delegated Run before removing the member's standing answer", async () => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic standing-rule member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const target = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic standing-rule Vendor",
      aliases: ["Synthetic statement alias"],
    });
    const request = {
      headers: new Headers(),
      signal: new AbortController().signal,
      principal: {
        ...systemPrincipal(
          requireActor(
            createTestRequestContext(ctx.db, {
              auth: { userId: ctx.actor.userId },
            }),
          ),
        ),
        channel: "browser" as const,
        credential: "cookie" as const,
      },
    };
    const list = await loadOperationHandler("workQueue.standingRules");
    const visible = await list({ data: {}, request });
    if (!visible.ok) throw new Error("Standing rules unavailable to member");
    const { rules } = workQueueContract.ops.standingRules.output.parse(
      visible.data,
    );
    const rule = rules.find((row) => row.target === target.shortcode);
    if (!rule) throw new Error("Standing Vendor alias missing");
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
    });
    const remove = await loadOperationHandler("workQueue.removeStandingRule");
    const ref = { entity: rule.entity, target: rule.target, key: rule.key };
    const blocked = await remove({
      data: ref,
      request: {
        ...request,
        principal: {
          ...request.principal,
          context: {
            ...request.principal.context,
            actorContext: buildActorContext(ctx.actor.userId, "mcp", { runId }),
          },
        },
      },
    });
    expect(blocked).toMatchObject({
      ok: false,
      error: { reason: "HOUSEHOLD_MEMBER_REQUIRED" },
    });
    const removed = await remove({ data: ref, request });
    expect(removed).toMatchObject({ ok: true, data: { removed: true } });
    const repeated = await remove({ data: ref, request });
    expect(repeated).toMatchObject({ ok: true, data: { removed: false } });
  });
});
