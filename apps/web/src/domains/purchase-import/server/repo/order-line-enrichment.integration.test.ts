import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import {
  createImageStorageService,
  productionImageStoragePorts,
} from "~/domains/image/server/repo/image-storage";
import {
  fillCatalogGtin,
  loadCatalogIdentityCandidates,
} from "~/domains/product/server/repo/catalog-identity";
import {
  claimCatalogLookups,
  finishCatalogLookup,
  nextCatalogLookupAt,
  requestCatalogLookups,
} from "~/domains/product/server/repo/catalog-requests";
import { ORDER_LINE_BINDING_CHANGED_MESSAGE } from "~/domains/product/server/repo/cover-lookup";
import {
  runCatalogPage,
  fillProductIdentityFromCatalog,
  type CatalogVariant,
} from "~/domains/product/server/service/catalog-identity";
import {
  runDirectProductCoverLookup,
  runProductCoverLookupPage,
  type ProductCoverLookupPorts,
} from "~/domains/product/server/service/cover-lookup";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { startImportRunFixture } from "~/domains/purchase-import/server/service/import-run.fixtures";
import { commitOrderEvidence } from "~/domains/purchase-money/server/repo/order-purchase-settlement";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import {
  derivedDirtyTarget,
  DERIVED_BROAD_ENTITY_ID,
} from "~/server/db/derived-write-schema";
import { withAfterCommitScope } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  entityAttachment,
  entityExternalId,
  expense,
  ledgerParty,
  productCatalogLookup,
  productCoverLookup,
  purchase,
  qualitySnapshot,
  sourceOrderObservation,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { publishQualitySnapshots } from "~/server/generic/data-quality/repo/stored";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";

import { requestOrderLineEnrichment } from "./order-line-enrichment";

const ONE_PIXEL_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);
const IMAGE = (name: string) => `https://img.gear.example.test/${name}.png`;
const PAGE = (name: string) => `https://gear.example.test/products/${name}`;

type CaptureLine = {
  title: string;
  amount: number;
  imageUrl?: string;
  productUrl?: string;
  sku?: string;
  productCode?: string;
};

/** Only object storage and the image host are fake; staging runs the real repository. */
class ImageSeams {
  fetched: string[] = [];
  duringFetch: (() => Promise<void>) | null = null;

  readonly storage = createImageStorageService({
    ...productionImageStoragePorts,
    objectStorage: {
      ...productionImageStoragePorts.objectStorage,
      upload: async () => undefined,
      deleteObject: async () => undefined,
    },
    externalFetch: {
      ...productionImageStoragePorts.externalFetch,
      fetchResponse: async () =>
        new Response(new Uint8Array(ONE_PIXEL_PNG), {
          headers: { "content-type": "image/png" },
        }),
    },
  });

  readonly ports: ProductCoverLookupPorts = {
    imageUrlFor: async () => {
      throw new Error("an order-line request never asks the UPC catalog");
    },
    stage: async (db, input) => {
      this.fetched.push(input.sourceUrl);
      await this.duringFetch?.();
      return this.storage.stageCatalogImage(db, input);
    },
    discard: (db, staged) => this.storage.discardStagedCatalogImage(db, staged),
  };
}

describe("order-line enrichment", () => {
  const ctx = withTestDb();
  const q = () => repositoryQueries(ctx.db);
  const clearCapturedQualityInputs = () => q().delete(derivedDirtyTarget);

  async function world(actor: ActorContext) {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic capture member",
      kind: "member",
      userId: actor.userId,
    });
    const otherMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });
    const retailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Gear Shop",
      website: "https://gear.example.test",
      orderEvidence: "online_account",
    });
    const product = async (name: string) =>
      insertWithShortcode(ctx.db, "product", { name });
    return { member, otherMember, retailer, product };
  }

  const order = (
    retailerCode: string,
    orderId: string,
    lines: CaptureLine[],
    extra: { vendorAccountId?: string } = {},
  ) => {
    const total = lines.reduce((sum, line) => sum + line.amount, 0);
    return {
      vendorId: retailerCode,
      ...extra,
      source: { externalKey: `synthetic-gear:${orderId}` },
      orderId,
      orderedAt: "2026-10-14",
      currency: "USD",
      printedGrandTotal: total,
      lines: lines.map(({ productCode: _code, ...line }) => ({
        ...line,
        lineKind: "principal" as const,
        costType: "tools" as const,
      })),
      payments: [
        {
          amount: total,
          chargedAt: "2026-10-14T12:00:00Z",
          tender: "card" as const,
          cardLastFour: "4242",
        },
      ],
      productResolutions: lines.flatMap((line, lineIndex) =>
        line.productCode
          ? [
              {
                kind: "existing" as const,
                lineIndex,
                productId: line.productCode,
              },
            ]
          : [],
      ),
    };
  };

  const capture = (
    memberId: string,
    orders: ReturnType<typeof order>[],
    runId?: string,
  ) =>
    ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      parseEntityId("ledgerParty", memberId),
      ingestRetailerCaptureInput.parse({
        ...(runId ? { runId } : {}),
        orders,
      }),
    );

  const observation = async (orderId: string) => {
    const [row] = await q()
      .select()
      .from(sourceOrderObservation)
      .where(
        eq(
          sourceOrderObservation.sourceExternalKey,
          `synthetic-gear:${orderId}`,
        ),
      );
    if (!row) throw new Error(`No observation for ${orderId}`);
    return row;
  };

  const settle = async (orderId: string) =>
    settleOrderEvidence(ctx.db, [await observation(orderId)], {
      actor: ctx.actor,
    });

  const coverRequest = async (productId: string) =>
    (
      await q()
        .select()
        .from(productCoverLookup)
        .where(
          eq(productCoverLookup.productId, parseEntityId("product", productId)),
        )
    )[0];

  const itemCovers = (productId: string) =>
    q()
      .select({ id: entityAttachment.id })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, productId),
          eq(entityAttachment.purpose, "item"),
          notDeleted(entityAttachment),
        ),
      );

  const runCoverPass = (seams: ImageSeams) =>
    runProductCoverLookupPage(
      ctx.db,
      seams.ports,
      <T>(work: (tx: Database) => Promise<T>) =>
        repositoryTransactionDatabase(ctx.db, work),
      { limit: 5 },
    );

  it("records one binding-keyed cover request with settlement and none again on replay", async () => {
    const { member, retailer, product } = await world(ctx.actor);
    const mug = await product("Synthetic enamel mug");
    const kettle = await product("Synthetic camp kettle");
    const captured = order(retailer.shortcode, "SYN-ENR-1", [
      {
        title: "Synthetic enamel mug",
        amount: 12,
        imageUrl: IMAGE("mug"),
        productCode: mug.shortcode,
      },
      {
        title: "Synthetic camp kettle",
        amount: 30,
        productCode: kettle.shortcode,
      },
    ]);
    await capture(member.id, [captured]);
    // Capture alone writes no request: nothing binds a line to an Expense yet.
    expect(await coverRequest(mug.id)).toBeUndefined();

    await q()
      .insert(productCoverLookup)
      .values({
        productId: mug.id,
        gtin: "00012345678905",
        lookupCode: "012345678905",
        galleryFingerprint: sql`md5('##')`,
        status: "pending",
        attempts: 0,
        nextAttemptAt: new Date(),
      });
    const [settled] = await settle("SYN-ENR-1");
    expect(settled?.status).toBe("settled");
    const held = await observation("SYN-ENR-1");
    const request = await coverRequest(mug.id);
    expect(request).toMatchObject({
      status: "pending",
      attempts: 0,
      sourceUrl: IMAGE("mug"),
    });
    expect(request?.lookupCode).toMatch(
      new RegExp(`^order-line:${held.id}:[a-f0-9]{64}:0$`),
    );
    // The image-less line asks for nothing.
    expect(await coverRequest(kettle.id)).toBeUndefined();

    // A second settlement and a repeated delivery of the same capture keep
    // the one request: same evidence, same request id.
    await settle("SYN-ENR-1");
    await capture(member.id, [captured]);
    expect((await coverRequest(mug.id))?.requestId).toBe(request?.requestId);
    expect(
      await q()
        .select({ productId: productCoverLookup.productId })
        .from(productCoverLookup),
    ).toHaveLength(1);
  });

  it("publishes the bound line's image once, and refuses it when the line is relinked during the fetch", async () => {
    const { member, retailer, product } = await world(ctx.actor);
    const lantern = await product("Synthetic lantern");
    const stove = await product("Synthetic stove");
    const other = await product("Synthetic other stove");
    await capture(member.id, [
      order(retailer.shortcode, "SYN-ENR-2", [
        {
          title: "Synthetic lantern",
          amount: 25,
          imageUrl: IMAGE("lantern"),
          productCode: lantern.shortcode,
        },
      ]),
      order(retailer.shortcode, "SYN-ENR-3", [
        {
          title: "Synthetic stove",
          amount: 40,
          imageUrl: IMAGE("stove"),
          productCode: stove.shortcode,
        },
      ]),
    ]);
    await settle("SYN-ENR-2");
    await settle("SYN-ENR-3");

    const seams = new ImageSeams();
    // While the stove image is fetched, a member relinks its line's Expense
    // to another Product. The cover must not land on either Product.
    seams.duringFetch = async () => {
      if (seams.fetched.at(-1) !== IMAGE("stove")) return;
      await q()
        .update(expense)
        .set({ productId: parseEntityId("product", other.id) })
        .where(eq(expense.productId, parseEntityId("product", stove.id)));
    };
    const page = await runCoverPass(seams);
    expect(page.failures).toEqual([]);
    expect(seams.fetched.toSorted()).toEqual([
      IMAGE("lantern"),
      IMAGE("stove"),
    ]);

    expect(await coverRequest(lantern.id)).toMatchObject({
      status: "attached",
    });
    expect(await itemCovers(lantern.id)).toHaveLength(1);
    expect(await coverRequest(stove.id)).toMatchObject({
      status: "cancelled",
      lastError: ORDER_LINE_BINDING_CHANGED_MESSAGE,
    });
    expect(await itemCovers(stove.id)).toHaveLength(0);
    expect(await itemCovers(other.id)).toHaveLength(0);

    // A later pass and a replayed settlement add nothing: the published cover
    // and the refused request both stand.
    await settle("SYN-ENR-2");
    const again = await runCoverPass(new ImageSeams());
    expect(again.claimed).toBe(0);
    expect(await itemCovers(lantern.id)).toHaveLength(1);
  });

  it("refuses a Product bound to two lines that show different variants", async () => {
    const { member, retailer, product } = await world(ctx.actor);
    const tee = await product("Synthetic trail tee");
    await capture(member.id, [
      order(retailer.shortcode, "SYN-ENR-4", [
        {
          title: "Synthetic trail tee S",
          amount: 20,
          imageUrl: IMAGE("tee-small"),
          productCode: tee.shortcode,
        },
        {
          title: "Synthetic trail tee M",
          amount: 20,
          imageUrl: IMAGE("tee-medium"),
          productCode: tee.shortcode,
        },
      ]),
    ]);
    await settle("SYN-ENR-4");
    expect(await coverRequest(tee.id)).toBeUndefined();
    expect(
      await requestOrderLineEnrichment(ctx.db, {
        productIds: [parseEntityId("product", tee.id)],
      }),
    ).toEqual({
      requestedCovers: [],
      conflicts: [{ productId: tee.id, reason: "variant_images" }],
    });
  });

  it("requests a cover when a Product is linked to a settled line later", async () => {
    const { member, retailer, product } = await world(ctx.actor);
    const tarp = await product("Synthetic tarp");
    await capture(member.id, [
      order(retailer.shortcode, "SYN-ENR-5", [
        { title: "Synthetic tarp", amount: 18, imageUrl: IMAGE("tarp") },
      ]),
    ]);
    await settle("SYN-ENR-5");
    const held = await observation("SYN-ENR-5");
    const [line] = await q()
      .select({ code: expense.shortcode, productId: expense.productId })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, held.purchaseId!), notDeleted(expense)),
      );
    expect(await coverRequest(tarp.id)).toBeUndefined();

    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", line!.code),
      { productId: parseShortcodeFor("product", tarp.shortcode) },
      ctx.actor,
    );
    expect(await coverRequest(tarp.id)).toMatchObject({
      status: "pending",
      sourceUrl: IMAGE("tarp"),
    });
  });

  it("rolls back a binding transaction if its durable request fails", async () => {
    const name = "Synthetic rollback member";
    await expect(
      repositoryTransactionDatabase(ctx.db, async (tx) => {
        await insertWithShortcode(tx, "ledgerParty", { name, kind: "member" });
        await requestOrderLineEnrichment(tx, {
          observationIds: ["not-a-uuid"],
        });
      }),
    ).rejects.toThrow(/uuid|query/i);
    expect(
      await q()
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(eq(ledgerParty.name, name)),
    ).toHaveLength(0);
  });

  it("refuses another member's account at ingest and never infers a sole account at settlement", async () => {
    const { member, otherMember, retailer, product } = await world(ctx.actor);
    const otherRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Other Gear",
      orderEvidence: "online_account",
    });
    const memberAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: retailer.id,
      ledgerPartyId: member.id,
    });
    const otherMemberAccount = await insertWithShortcode(
      ctx.db,
      "vendorAccount",
      { vendorId: retailer.id, ledgerPartyId: otherMember.id },
    );
    const memberOtherVendorAccount = await insertWithShortcode(
      ctx.db,
      "vendorAccount",
      { vendorId: otherRetailer.id, ledgerPartyId: member.id },
    );
    const pack = await product("Synthetic daypack");
    const lines = [
      { title: "Synthetic daypack", amount: 55, productCode: pack.shortcode },
    ];

    await expect(
      capture(member.id, [
        order(retailer.shortcode, "SYN-ACC-0", lines, {
          vendorAccountId: otherMemberAccount.shortcode,
        }),
      ]),
    ).rejects.toThrow(/belongs to another household member/);
    const mismatchedRun = await startImportRunFixture(ctx.db, {
      ledgerPartyId: parseEntityId("ledgerParty", member.id),
      vendorAccountId: parseEntityId(
        "vendorAccount",
        memberOtherVendorAccount.id,
      ),
      trigger: "manual",
    });
    await expect(
      capture(
        member.id,
        [order(retailer.shortcode, "SYN-ACC-0", lines)],
        parseShortcodeFor("run", mismatchedRun.publicId),
      ),
    ).rejects.toThrow(/not this member's account/);
    expect(
      await q()
        .select({ id: sourceOrderObservation.id })
        .from(sourceOrderObservation),
    ).toHaveLength(0);

    const commit = async (orderId: string) =>
      commitOrderEvidence(ctx.db, ctx.actor, {
        observations: [await observation(orderId)],
        decisions: [],
        acceptedReplayObservations: new Set(),
        reimportProofs: [],
        explicitReceiptObservationIds: [],
        applyDefaultTrade: false,
      });
    const accountOf = async (orderId: string) => {
      const held = await observation(orderId);
      const [row] = await q()
        .select({ vendorAccountId: purchase.vendorAccountId })
        .from(purchase)
        .where(eq(purchase.id, held.purchaseId!));
      return row?.vendorAccountId ?? null;
    };

    // The member's only account at this retailer is not proof of ownership.
    await capture(member.id, [order(retailer.shortcode, "SYN-ACC-1", lines)]);
    await commit("SYN-ACC-1");
    expect(await accountOf("SYN-ACC-1")).toBeNull();

    // A capture Run explicitly bound to the member's account at this retailer is.
    const boundRun = await startImportRunFixture(ctx.db, {
      ledgerPartyId: parseEntityId("ledgerParty", member.id),
      vendorAccountId: parseEntityId("vendorAccount", memberAccount.id),
      trigger: "manual",
    });
    await capture(
      member.id,
      [order(retailer.shortcode, "SYN-ACC-2", lines)],
      parseShortcodeFor("run", boundRun.publicId),
    );
    await commit("SYN-ACC-2");
    expect(await accountOf("SYN-ACC-2")).toBe(memberAccount.id);
  });

  it("reaches an identifier wait on the first catalog page after the quality drain", async () => {
    const { member, retailer, product } = await world(ctx.actor);
    const item = await product("Synthetic product awaiting quality");
    await capture(member.id, [
      {
        ...order(retailer.shortcode, "SYN-QUALITY", [
          {
            title: "Synthetic product awaiting quality",
            amount: 10,
            productCode: item.shortcode,
          },
        ]),
        orderedAt: new Date().toISOString().slice(0, 10),
      },
    ]);
    await settle("SYN-QUALITY");
    const lookup = () =>
      q()
        .select()
        .from(productCatalogLookup)
        .where(eq(productCatalogLookup.productId, item.id));
    const ports = {
      lookupVariants: async () => {
        throw new Error("An identifier wait must not call the provider");
      },
    };
    await runCatalogPage(ctx.db, ports);
    expect(await lookup()).toMatchObject([
      {
        attempts: 0,
        nextAttemptAt: null,
        outcome: { status: "awaiting_quality" },
      },
    ]);

    const queue = captureBackgroundQueue();
    try {
      await withAfterCommitScope(() => drainFixtureDerivedWrites(ctx.db));
      expect(
        queue.messages.filter(
          (job) => "kind" in job && job.kind === "product_cover_lookup",
        ),
      ).toEqual([{ version: 4, kind: "product_cover_lookup" }]);
    } finally {
      queue.restore();
    }
    await runCatalogPage(ctx.db, ports);
    expect(await lookup()).toMatchObject([
      {
        attempts: 1,
        nextAttemptAt: null,
        outcome: {
          status: "waiting",
          waits: [{ kind: null, reason: "no_identifier" }],
        },
      },
    ]);
  });

  it("bounds the catalog page and recovers quality waits whose wake was lost", async () => {
    const ids = [];
    for (let i = 0; i < 11; i++) {
      const row = await insertWithShortcode(ctx.db, "product", {
        name: `Synthetic catalog product ${i}`,
      });
      ids.push(parseEntityId("product", row.id));
    }
    await requestCatalogLookups(ctx.db, ids, "synthetic evidence");
    expect(await runCatalogPage(ctx.db)).toBe(10);
    expect(await runCatalogPage(ctx.db)).toBe(1);
    expect(await runCatalogPage(ctx.db)).toBe(0);
    expect(await nextCatalogLookupAt(ctx.db)).toBeNull();

    // Simulate a committed snapshot whose after-commit wake was lost.
    await clearCapturedQualityInputs();
    await q()
      .insert(qualitySnapshot)
      .values(
        ids.map((entityId) => ({
          entityId,
          kind: "product" as const,
          rulesVersion: storedEntryFor("product").rulesVersion,
          checks: { product_external_id: "gap" as const },
        })),
      );
    const sweep = await runDirectProductCoverLookup(ctx.db);
    expect(sweep.claimed).toBe(10);
    expect(sweep.nextAt).toBeInstanceOf(Date);
    expect(await q().select().from(productCatalogLookup)).toContainEqual(
      expect.objectContaining({ outcome: { status: "awaiting_quality" } }),
    );
    expect(await runDirectProductCoverLookup(ctx.db)).toMatchObject({
      claimed: 1,
      nextAt: null,
    });
    expect(
      (await q().select().from(productCatalogLookup)).map(
        (row) => row.attempts,
      ),
    ).toEqual(Array.from({ length: 11 }, () => 1));
  });

  it("keeps a retry that becomes due after the overdue recheck starts", async () => {
    const ids = [];
    for (const name of [
      "Synthetic overdue catalog item",
      "Synthetic newly due catalog item",
    ]) {
      const row = await insertWithShortcode(ctx.db, "product", { name });
      ids.push(parseEntityId("product", row.id));
    }
    await requestCatalogLookups(ctx.db, ids, "synthetic evidence");
    const cutoff = Date.now() - 60_000;
    const newlyDue = new Date(cutoff + 50);
    await q()
      .update(productCatalogLookup)
      .set({ nextAttemptAt: new Date(cutoff - 50) })
      .where(eq(productCatalogLookup.productId, ids[0]!));
    await q()
      .update(productCatalogLookup)
      .set({ nextAttemptAt: newlyDue })
      .where(eq(productCatalogLookup.productId, ids[1]!));
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const locker = repositoryTransactionDatabase(ctx.db, async (tx) => {
      await repositoryQueries(tx).execute(
        sql`SELECT 1 FROM "ProductCatalogLookup" FOR UPDATE`,
      );
      locked.resolve();
      await release.promise;
    });
    await Promise.race([locked.promise, locker]);
    vi.useFakeTimers({ toFake: ["Date"], now: cutoff });
    try {
      expect(
        await runDirectProductCoverLookup(ctx.db, {
          skipOverdueWhenIdle: true,
        }),
      ).toMatchObject({ claimed: 0, nextAt: newlyDue });
    } finally {
      vi.useRealTimers();
      release.resolve();
      await locker;
    }
  });

  it("rejects a late result after the final catalog lease expires", async () => {
    const row = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic catalog product",
    });
    const id = parseEntityId("product", row.id);
    await requestCatalogLookups(ctx.db, [id], "synthetic evidence");
    await q()
      .insert(qualitySnapshot)
      .values({
        entityId: id,
        kind: "product",
        rulesVersion: storedEntryFor("product").rulesVersion,
        checks: { product_external_id: "gap" },
      });
    await clearCapturedQualityInputs();
    await q().update(productCatalogLookup).set({ attempts: 4 });
    const [claim] = await claimCatalogLookups(ctx.db, 1);
    expect(claim).toMatchObject({ productId: id, attempts: 5 });
    expect((await nextCatalogLookupAt(ctx.db))!.getTime()).toBeGreaterThan(
      Date.now(),
    );

    await q()
      .update(productCatalogLookup)
      .set({ nextAttemptAt: new Date(0) });
    const [candidate] = await loadCatalogIdentityCandidates(ctx.db, [id]);
    expect(
      await fillCatalogGtin(
        ctx.db,
        {
          productId: id,
          requestId: claim!.requestId,
          expected: candidate!.facts,
          gtin: "00012345678905",
          sourceUrl: null,
        },
        ctx.actor,
      ),
    ).toEqual({ status: "unchanged", reason: "binding_changed" });
    await finishCatalogLookup(ctx.db, claim!, { status: "no_match" });
    expect(await runCatalogPage(ctx.db)).toBe(1);

    await finishCatalogLookup(ctx.db, claim!, { status: "filled" });
    expect(await q().select().from(productCatalogLookup)).toMatchObject([
      {
        attempts: 5,
        nextAttemptAt: null,
        outcome: { status: "failed", reason: "attempt_interrupted" },
      },
    ]);
  });

  it("parks a request when the same-version quality snapshot has outstanding Product work", async () => {
    const row = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic stale quality",
    });
    const id = parseEntityId("product", row.id);
    const snapshot = {
      entityId: id,
      kind: "product" as const,
      rulesVersion: storedEntryFor("product").rulesVersion,
      checks: { product_brand: "pass" as const },
    };
    await q().insert(qualitySnapshot).values(snapshot);
    await requestCatalogLookups(ctx.db, [id], "synthetic identity revision");
    expect(await runCatalogPage(ctx.db)).toBe(1);
    expect(await q().select().from(productCatalogLookup)).toMatchObject([
      {
        attempts: 0,
        nextAttemptAt: null,
        outcome: { status: "awaiting_quality" },
      },
    ]);
    const queue = captureBackgroundQueue();
    try {
      await withAfterCommitScope(async () => {
        expect(
          await publishQualitySnapshots(ctx.db, {
            kind: "product",
            ids: [id],
            rows: [snapshot],
          }),
        ).toEqual([]);
        await clearCapturedQualityInputs();
      });
      expect(queue.messages).toEqual([
        { version: 4, kind: "product_cover_lookup" },
      ]);
    } finally {
      queue.restore();
    }
    expect(await runCatalogPage(ctx.db)).toBe(1);
  });

  it.each([
    ["sweep:product.dataQuality", DERIVED_BROAD_ENTITY_ID, "sweep"],
    ["table:ProductCategory", "00000000-0000-0000-0000-00000000aaaa", "update"],
    ["table:InventoryEntry", "00000000-0000-0000-0000-00000000bbbb", "update"],
  ] as const)(
    "holds current-version snapshots during %s work",
    async (compute, entityId, op) => {
      const row = await insertWithShortcode(ctx.db, "product", {
        name: "Synthetic catalog product",
      });
      const id = parseEntityId("product", row.id);
      await clearCapturedQualityInputs();
      await q()
        .insert(qualitySnapshot)
        .values({
          entityId: id,
          kind: "product",
          rulesVersion: storedEntryFor("product").rulesVersion,
          checks: { product_brand: "pass" },
        });
      await q().insert(derivedDirtyTarget).values({ compute, entityId, op });
      await requestCatalogLookups(ctx.db, [id], "synthetic evidence");
      expect(await runCatalogPage(ctx.db)).toBe(1);
      expect(await q().select().from(productCatalogLookup)).toMatchObject([
        {
          attempts: 0,
          nextAttemptAt: null,
          outcome: { status: "awaiting_quality" },
        },
      ]);
    },
  );

  it("fills an absent GTIN only from one exact catalog variant and returns contradictions", async () => {
    const { member, retailer, product } = await world(ctx.actor);
    const stove = await product("Synthetic alcohol stove");
    const twin = await product("Synthetic stove twin");
    const hazy = await product("Synthetic hazy listing");
    await capture(member.id, [
      order(retailer.shortcode, "SYN-CAT-1", [
        {
          title: "Synthetic alcohol stove",
          amount: 22,
          productUrl: PAGE("stove"),
          productCode: stove.shortcode,
        },
        {
          title: "Synthetic stove twin",
          amount: 22,
          productUrl: PAGE("twin"),
          productCode: twin.shortcode,
        },
        {
          title: "Synthetic hazy listing",
          amount: 9,
          productUrl: PAGE("hazy"),
          productCode: hazy.shortcode,
        },
      ]),
    ]);
    await settle("SYN-CAT-1");
    let providerCalls = 0;
    const offline = {
      lookupVariants: async () => {
        providerCalls++;
        throw new Error("Synthetic timeout");
      },
    };
    expect(await runCatalogPage(ctx.db, offline)).toBe(3);
    for (let i = 0; i < 5; i++)
      expect(await runCatalogPage(ctx.db, offline)).toBe(0);
    expect(providerCalls).toBe(0);
    const pending = await q().select().from(productCatalogLookup);
    expect(pending).toHaveLength(3);
    for (const row of pending) {
      expect(row.outcome).toMatchObject({ status: "awaiting_quality" });
      expect(row.nextAttemptAt).toBeNull();
      expect(row.attempts).toBe(0);
    }
    expect(await nextCatalogLookupAt(ctx.db)).toBeNull();

    const ids = [stove, twin, hazy].map((item) =>
      parseEntityId("product", item.id),
    );
    const rows = ids.map((entityId) => ({
      entityId,
      kind: "product" as const,
      rulesVersion: storedEntryFor("product").rulesVersion,
      checks: { product_external_id: "gap" as const },
    }));
    const queue = captureBackgroundQueue();
    try {
      await withAfterCommitScope(async () => {
        await repositoryTransactionDatabase(ctx.db, async (tx) => {
          for (const row of rows)
            await publishQualitySnapshots(tx, {
              kind: "product",
              ids: [row.entityId],
              rows: [row],
            });
          expect(queue.messages).toEqual([]);
        });
        await clearCapturedQualityInputs();
      });
      await publishQualitySnapshots(ctx.db, { kind: "product", ids, rows });
      expect(queue.messages).toEqual([
        { version: 4, kind: "product_cover_lookup" },
      ]);
    } finally {
      queue.restore();
    }

    const due = () =>
      q()
        .update(productCatalogLookup)
        .set({ nextAttemptAt: new Date(0) });
    expect(await runCatalogPage(ctx.db, offline)).toBe(3);
    expect(providerCalls).toBe(1);
    for (const row of await q().select().from(productCatalogLookup)) {
      expect(row.outcome).toMatchObject({ status: "failed" });
      expect(row.nextAttemptAt).not.toBeNull();
      expect(row.attempts).toBe(1);
    }
    expect((await nextCatalogLookupAt(ctx.db))!.getTime()).toBeGreaterThan(
      Date.now(),
    );
    await due();
    const gtin = "012345678905";
    const asked: string[][] = [];
    const variants: CatalogVariant[] = [
      {
        variantId: "gid://shopify/ProductVariant/11",
        gtin,
        productUrl: PAGE("stove"),
        inputs: [
          { id: PAGE("stove"), match: "exact" },
          // The same barcode answers the twin's page too.
          { id: PAGE("twin"), match: "exact" },
        ],
      },
      {
        variantId: "gid://shopify/ProductVariant/12",
        gtin: "036000291452",
        productUrl: PAGE("hazy"),
        inputs: [{ id: PAGE("hazy"), match: "exact" }],
      },
      {
        variantId: "gid://shopify/ProductVariant/13",
        gtin: "042100005264",
        productUrl: PAGE("hazy"),
        inputs: [{ id: PAGE("hazy"), match: "exact" }],
      },
    ];
    const ports = {
      lookupVariants: async (identifiers: string[]) => {
        asked.push(identifiers);
        return variants;
      },
    };
    await runCatalogPage(ctx.db, ports);
    await runCatalogPage(ctx.db, ports);
    const outcomes = await q().select().from(productCatalogLookup);
    // One batched, deduplicated call for every candidate's inputs.
    expect(asked).toHaveLength(1);
    expect(asked[0]!.toSorted()).toEqual(
      [PAGE("hazy"), PAGE("stove"), PAGE("twin")].toSorted(),
    );
    // One variant matched by two Products fills neither, whatever the order.
    const byProduct = new Map(
      outcomes.map((row) => [row.productId, row.outcome]),
    );
    const pair = [ids[0]!, ids[1]!].toSorted();
    for (const id of pair)
      expect(byProduct.get(id)).toEqual({
        productId: id,
        status: "possible_duplicate",
        gtin: "00012345678905",
        productIds: pair,
      });
    expect(byProduct.get(ids[2]!)).toMatchObject({ status: "ambiguous" });
    const filledIds = () =>
      q()
        .select({
          entityId: entityExternalId.entityId,
          externalId: entityExternalId.externalId,
          url: entityExternalId.url,
        })
        .from(entityExternalId)
        .where(notDeleted(entityExternalId));
    expect(await filledIds()).toEqual([]);

    // Alone, the stove fills; the twin then contradicts the stove's GTIN.
    expect(
      await fillProductIdentityFromCatalog(ctx.db, [ids[0]!], { ports }),
    ).toEqual([
      {
        productId: ids[0],
        status: "filled",
        gtin: "00012345678905",
        sourceUrl: PAGE("stove"),
      },
    ]);
    expect(
      await fillProductIdentityFromCatalog(ctx.db, [ids[1]!], { ports }),
    ).toEqual([
      {
        productId: ids[1],
        status: "conflict",
        recorded: { productId: stove.id, gtin: "00012345678905" },
        catalog: { gtin: "00012345678905", sourceUrl: PAGE("stove") },
      },
    ]);
    expect(await filledIds()).toEqual([
      {
        entityId: stove.id,
        externalId: "00012345678905",
        url: PAGE("stove"),
      },
    ]);

    // A repeat delivery changes nothing; a provider outage is returned for retry.
    const repeat = await fillProductIdentityFromCatalog(ctx.db, [ids[0]!], {
      ports,
    });
    expect(repeat).toEqual([
      { productId: ids[0], status: "unchanged", reason: "gtin_present" },
    ]);
    await q()
      .update(qualitySnapshot)
      .set({
        checks: { product_external_id: "pass", product_nutrition: "gap" },
      })
      .where(eq(qualitySnapshot.entityId, stove.id));
    expect(
      await fillProductIdentityFromCatalog(ctx.db, [ids[0]!], {
        ports: {
          ...ports,
          foodIds: async (codes) => {
            expect(codes).toEqual(["00012345678905"]);
            return [123];
          },
        },
      }),
    ).toMatchObject([
      { status: "review", provider: "usda_branded", reason: "USDA FDC 123" },
    ]);
    await q()
      .update(qualitySnapshot)
      .set({ checks: { product_external_id: "pass", product_brand: "gap" } })
      .where(eq(qualitySnapshot.entityId, stove.id));
    expect(
      await fillProductIdentityFromCatalog(ctx.db, [ids[0]!], { ports }),
    ).toMatchObject([{ status: "no_match", provider: "upc_catalog" }]);
    const outage = await fillProductIdentityFromCatalog(ctx.db, [ids[2]!], {
      ports: {
        lookupVariants: async () => {
          throw new Error("catalog unavailable");
        },
      },
    });
    expect(outage).toEqual([
      expect.objectContaining({ productId: ids[2], status: "failed" }),
    ]);
  });
});
