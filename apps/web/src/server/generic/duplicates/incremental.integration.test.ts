import {
  parseEntityId,
  parseShortcodeFor,
  type FinancialAccountId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  decision,
  email,
  emailPurchaseLink,
  emailTrackingRef,
  entityExternalId,
  externalSource,
  financialTransactionAllocation,
  needsYouQuestion,
  productCatalogEntry,
  purchase,
  shipment,
  transactionImport,
  vendor,
} from "~/server/db/schema";
import { loadDuplicateTypeRegistry } from "~/server/entity-kernel/plugins";
import {
  evaluateCapturedDuplicateWrites,
  resolveDuplicateEntityIdsForWrites,
} from "~/server/generic/duplicates/incremental";
import type { DuplicateTypeRegistry } from "~/server/generic/duplicates/registry";
import {
  sweepRegisteredDuplicatesPage,
  type DuplicateSweepCursorState,
} from "~/server/generic/duplicates/runner";
import {
  LIKELY_DUPLICATES_CLUSTER_KEY,
  parseLikelyDuplicateMetadata,
} from "~/server/generic/duplicates/storage";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

const SYNTHETIC_GTIN = "00036000291452";

type OpenDuplicateSnapshot = {
  readonly dedupeKey: string;
  readonly entity: string;
  readonly status: string;
  readonly rank: string | null;
};

describe("Incremental Likely duplicates differential parity (Postgres integration)", () => {
  const ctx = withTestDb();

  async function readOpenDuplicateSnapshot(): Promise<OpenDuplicateSnapshot[]> {
    const rows = await getDb(ctx.db)
      .select({
        dedupeKey: needsYouQuestion.dedupeKey,
        primaryEntity: needsYouQuestion.primaryEntity,
        status: needsYouQuestion.status,
        metadata: needsYouQuestion.metadata,
      })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
          eq(needsYouQuestion.status, "open"),
        ),
      );
    return rows
      .map((row) => ({
        dedupeKey: row.dedupeKey,
        entity: row.primaryEntity,
        status: row.status,
        rank: parseLikelyDuplicateMetadata(row.metadata)?.rank ?? null,
      }))
      .sort((a, b) => a.dedupeKey.localeCompare(b.dedupeKey));
  }

  async function runFullSweep(registry: DuplicateTypeRegistry) {
    let cursor: DuplicateSweepCursorState | null = null;
    let opened = 0;
    let reopened = 0;
    let updated = 0;
    let closed = 0;
    let pages = 0;
    do {
      const step = await sweepRegisteredDuplicatesPage(ctx.db, registry, {
        cursor,
      });
      opened += step.page?.opened ?? 0;
      reopened += step.page?.reopened ?? 0;
      updated += step.page?.updated ?? 0;
      closed += step.page?.closed ?? 0;
      cursor = step.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 50);
    expect(cursor).toBeNull();
    return { opened, reopened, updated, closed };
  }

  async function assertFreshSweepParity(
    registry: DuplicateTypeRegistry,
    incrementalSnapshot: Awaited<ReturnType<typeof readOpenDuplicateSnapshot>>,
  ) {
    await getDb(ctx.db)
      .delete(needsYouQuestion)
      .where(eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY));
    await runFullSweep(registry);
    expect(await readOpenDuplicateSnapshot()).toEqual(incrementalSnapshot);
    return incrementalSnapshot;
  }

  /**
   * Assert that incremental state matches the full sweep in two ways:
   * 1. Running `sweepRegisteredDuplicatesPage` immediately after incremental
   *    evaluation makes zero writes (`opened = reopened = updated = closed = 0`).
   * 2. When `checkFreshSweep` is true, clearing `likely_duplicates` rows and
   *    running a fresh full sweep reproduces the exact same open snapshot.
   */
  async function assertSweepParity(
    registry: DuplicateTypeRegistry,
    options?: { readonly checkFreshSweep?: boolean },
  ) {
    const incrementalSnapshot = await readOpenDuplicateSnapshot();
    const diff = await runFullSweep(registry);
    expect(diff).toEqual({ opened: 0, reopened: 0, updated: 0, closed: 0 });
    expect(await readOpenDuplicateSnapshot()).toEqual(incrementalSnapshot);

    if (options?.checkFreshSweep) {
      return assertFreshSweepParity(registry, incrementalSnapshot);
    }
    return incrementalSnapshot;
  }

  async function makeBankAccount(name = "Synthetic Checking") {
    return createRepoIdentity(ctx, "financialAccount", {
      name,
      identity: { kind: "cash" },
    });
  }

  async function ensureExternalSources(slugs: readonly string[]) {
    for (const slug of slugs) {
      await getDb(ctx.db)
        .insert(externalSource)
        .values({ slug, label: `Synthetic ${slug}`, issuer: slug === "gtin" })
        .onConflictDoNothing();
    }
  }

  async function attachSourceRecord(input: {
    txId: Awaited<ReturnType<typeof insert<"financialTransaction">>>["id"];
    accountId: FinancialAccountId;
    source: string;
    date: string;
    amountMinor: bigint;
    description: string;
    batchKey: string;
  }) {
    await ensureExternalSources([input.source]);
    const existing = await getDb(ctx.db)
      .select({ id: transactionImport.id })
      .from(transactionImport)
      .where(eq(transactionImport.fingerprint, `fp-${input.batchKey}`));
    const batchId =
      existing[0]?.id ??
      (
        await insert(ctx.db, "transactionImport", {
          source: input.source,
          label: `Synthetic ${input.source} ${input.batchKey}`,
          fingerprint: `fp-${input.batchKey}`,
        })
      ).id;

    const id = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
    await insert(ctx.db, "sourceTransactionRecord", {
      id,
      eventId: id,
      source: input.source,
      batchId,
      physicalImportId: null,
      physicalPosition: null,
      identityScope: `${input.source}:${input.accountId}`,
      identityKind: "provider",
      providerIdentity: id,
      providerTransactionId: id,
      accountId: input.accountId,
      accountDescriptor: "Synthetic Card",
      statementDate: input.date,
      amount: input.amountMinor,
      providerAmount: input.amountMinor,
      rawDescription: input.description,
      providerStatus: "posted",
      factFingerprint: `${input.batchKey}:${id}`,
      acceptedTransactionId: input.txId,
    });
    return id;
  }

  async function makeBankOnlyPurchase(input: {
    accountId: FinancialAccountId;
    vendorId: VendorId;
    date: string;
    amountMinor: bigint;
  }) {
    const pur = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: input.vendorId,
      date: input.date,
      orderId: null,
      statedTotal: null,
    });
    const tx = await insert(ctx.db, "financialTransaction", {
      accountId: input.accountId,
      kind: "purchase",
      status: "posted",
      postedDate: input.date,
      amount: input.amountMinor,
      merchant: "Synthetic Bank Charge",
    });
    const [alloc] = await getDb(ctx.db)
      .insert(financialTransactionAllocation)
      .values({
        transactionId: tx.id,
        purchaseId: pur.id,
        amountMinor: input.amountMinor,
        confirmsMerchant: true,
      })
      .returning({ id: financialTransactionAllocation.id });
    const exp = await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: pur.id,
      name: "Synthetic Bank Charge",
      cost: input.amountMinor,
      date: input.date,
      costType: "materials",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
    });
    return { pur, tx, allocId: alloc!.id, exp };
  }

  it("reaches Purchase duplicates from Expense, FinancialTransactionAllocation, EmailPurchaseLink/Email, Shipment, and EmailTrackingRef writes with exact sweep parity", async () => {
    const registry = await loadDuplicateTypeRegistry();
    const account = await makeBankAccount();
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Household Member",
      kind: "member",
    });

    // 1. Expense write triggers same-store exact-total + same-item Purchase pair.
    const storeExp = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Expense Hardware",
    });
    const expPurA = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeExp.id,
      date: "2026-04-01",
      orderId: null,
      statedTotal: null,
    });
    const expPurB = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeExp.id,
      date: "2026-04-01",
      orderId: null,
      statedTotal: null,
    });
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Purchase",
        ids: [expPurA.id, expPurB.id],
        columns: [],
        created: true,
      },
    ]);
    expect(await readOpenDuplicateSnapshot()).toHaveLength(0);

    const expRowA = await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: expPurA.id,
      name: "Synthetic Brass Wrench",
      cost: 4_200n,
      date: "2026-04-01",
      costType: "tools",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    const expRowB = await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: expPurB.id,
      name: "Synthetic Brass Wrench",
      cost: 4_200n,
      date: "2026-04-01",
      costType: "tools",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    // Pass ONLY the Expense write (no Purchase write).
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Expense",
        ids: [expRowA.id, expRowB.id],
        columns: [],
        created: true,
      },
    ]);
    expect(await assertSweepParity(registry)).toHaveLength(1);

    // 2. FinancialTransactionAllocation write turns an unpriced bank Purchase into a match.
    const storeAlloc = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Allocation Market",
    });
    const allocOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeAlloc.id,
      date: "2026-04-10",
      orderId: "SYN-ALLOC-1",
      statedTotal: 3_600n,
    });
    const allocBankPur = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeAlloc.id,
      date: "2026-04-10",
      orderId: null,
      statedTotal: null,
    });
    const allocTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-04-10",
      amount: 3_600n,
      merchant: "Synthetic Allocation Market",
    });
    const [allocRow] = await getDb(ctx.db)
      .insert(financialTransactionAllocation)
      .values({
        transactionId: allocTx.id,
        purchaseId: allocBankPur.id,
        amountMinor: 3_600n,
        confirmsMerchant: true,
      })
      .returning({ id: financialTransactionAllocation.id });

    // Pass ONLY the FinancialTransactionAllocation write.
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "FinancialTransactionAllocation",
        ids: [allocRow!.id],
        columns: [],
        created: true,
      },
    ]);
    const afterAlloc = await assertSweepParity(registry);
    expect(afterAlloc).toHaveLength(2);
    expect(
      afterAlloc.some(
        (row) =>
          row.dedupeKey.includes(allocOrder.id) &&
          row.dedupeKey.includes(allocBankPur.id),
      ),
    ).toBe(true);

    // 3. EmailPurchaseLink + Email.orderKeys writes trigger own_order_in_other_mail proof pair.
    const storeMailA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Harbor Mail Outfitters",
    });
    const storeMailB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Cedar Distinct Courier",
    });
    const mailOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMailA.id,
      date: "2026-04-20",
      orderId: "SYN-MAIL-909",
      statedTotal: 5_100n,
    });
    const mailPeer = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMailB.id,
      date: "2026-04-20",
      orderId: null,
      statedTotal: 5_100n,
    });
    const mailRow = await insert(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic@example.test",
      messageId: "msg-syn-mail-909",
      checksum: "b".repeat(64),
      status: "completed",
      orderKeys: [],
    });
    const [linkRow] = await getDb(ctx.db)
      .insert(emailPurchaseLink)
      .values({
        emailId: mailRow.id,
        purchaseId: mailPeer.id,
        kind: "linked",
      })
      .returning({ id: emailPurchaseLink.id });

    // Link inserted before Email has orderKeys -> still no pair.
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "EmailPurchaseLink",
        ids: [linkRow!.id],
        columns: [],
        created: true,
      },
    ]);
    expect(await assertSweepParity(registry)).toHaveLength(2);

    // Now update Email.orderKeys and pass ONLY the Email write.
    await getDb(ctx.db)
      .update(email)
      .set({ orderKeys: ["SYN-MAIL-909"] })
      .where(eq(email.id, mailRow.id));
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Email",
        ids: [mailRow.id],
        columns: ["orderKeys"],
      },
    ]);
    const afterEmailUpdate = await assertSweepParity(registry);
    expect(afterEmailUpdate).toHaveLength(3);
    expect(
      afterEmailUpdate.some(
        (row) =>
          row.dedupeKey.includes(mailOrder.id) &&
          row.dedupeKey.includes(mailPeer.id) &&
          row.rank === "proof",
      ),
    ).toBe(true);

    // 4. Shipment tracking write links a Purchase to a peer whose linked Email has the same EmailTrackingRef.
    const storeShipA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Birch Parcel Sender One",
    });
    const storeShipB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Maple Parcel Sender Two",
    });
    const shipPurA = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeShipA.id,
      date: "2026-05-01",
      orderId: "SYN-SHP-A",
      statedTotal: 1_900n,
    });
    const shipPurB = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeShipB.id,
      date: "2026-05-15",
      orderId: null,
      statedTotal: 2_800n,
    });
    const shipMailB = await insert(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic@example.test",
      messageId: "msg-syn-ship-b",
      checksum: "d".repeat(64),
      status: "completed",
      orderKeys: [],
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: shipMailB.id,
      purchaseId: shipPurB.id,
      kind: "linked",
    });
    await getDb(ctx.db).insert(emailTrackingRef).values({
      emailId: shipMailB.id,
      normalizedNumber: "1Z999AA10123456784",
      carrier: "ups",
    });
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/synthetic-parcel-a",
          externalKey: "syn-track-scan-1",
          capturedAt: "2026-05-03T12:00:00Z",
          content: "Synthetic shipment scan",
        },
        purchaseId: parseShortcodeFor("purchase", shipPurA.shortcode),
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "1Z999AA10123456784",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: null,
            trackingNumber: "1Z999AA10123456784",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "syn-track-ev-1",
                kind: "in_transit",
                timeBasis: "stated_event",
                time: { kind: "date", value: "2026-05-02" },
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: null,
                trackingNumber: "1Z999AA10123456784",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [shipA] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.purchaseId, shipPurA.id));
    expect(shipA).toBeDefined();
    // Pass ONLY the Shipment write (sibling EmailTrackingRef resolution covers both).
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Shipment",
        ids: [shipA!.id],
        columns: [],
        created: true,
      },
    ]);
    const afterShipment = await assertSweepParity(registry);
    expect(afterShipment).toHaveLength(4);
    expect(
      afterShipment.some(
        (row) =>
          row.dedupeKey.includes(shipPurA.id) &&
          row.dedupeKey.includes(shipPurB.id),
      ),
    ).toBe(true);

    // 5. EmailTrackingRef write connects an email-linked Purchase to a Shipment tracking number.
    const storeRef = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Alder Tracking Ref Shop",
    });
    const refPur = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeRef.id,
      date: "2026-05-20",
      orderId: null,
      statedTotal: 7_700n,
    });
    const refMail = await insert(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic@example.test",
      messageId: "msg-syn-track-ref",
      checksum: "c".repeat(64),
      status: "completed",
      orderKeys: [],
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: refMail.id,
      purchaseId: refPur.id,
      kind: "linked",
    });
    await getDb(ctx.db).insert(emailTrackingRef).values({
      emailId: refMail.id,
      normalizedNumber: "1Z999AA10123456784",
      carrier: "ups",
    });
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "EmailTrackingRef",
        ids: [refMail.id],
        columns: [],
        created: true,
      },
    ]);

    const finalSnapshot = await assertSweepParity(registry, {
      checkFreshSweep: true,
    });
    expect(
      finalSnapshot.some(
        (row) =>
          row.dedupeKey.includes(refPur.id) &&
          row.dedupeKey.includes(shipPurA.id),
      ),
    ).toBe(true);
  });

  it("handles Purchase edit (moved vendor/orderId), Purchase soft-delete partner re-evaluation, and split-charge group dissolution with exact sweep parity", async () => {
    const registry = await loadDuplicateTypeRegistry();
    const account = await makeBankAccount();

    // Part A: Three Purchases sharing orderId -> both (A, B) and (B, C) are contested (`likely`),
    // then soft-deleting A closes (A, B)/(A, C) AND immediately promotes surviving (B, C) to `proof`!
    const storeTrio = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Trio Outfitters",
    });
    const trioA = await insert(ctx.db, "purchase", {
      vendorId: storeTrio.id,
      date: "2026-06-01",
      orderId: "SYN-TRIO-1",
      statedTotal: 5_000n,
    });
    const trioB = await insert(ctx.db, "purchase", {
      vendorId: storeTrio.id,
      date: "2026-06-01",
      orderId: null,
      statedTotal: 5_000n,
    });
    const trioC = await insert(ctx.db, "purchase", {
      vendorId: storeTrio.id,
      date: "2026-06-01",
      orderId: null,
      statedTotal: 5_000n,
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ orderId: "SYN-TRIO-1" })
      .where(eq(purchase.id, trioB.id));
    await getDb(ctx.db)
      .update(purchase)
      .set({ orderId: "SYN-TRIO-1" })
      .where(eq(purchase.id, trioC.id));

    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Purchase",
        ids: [trioA.id, trioB.id, trioC.id],
        columns: ["orderId"],
      },
    ]);
    const trioOpen = await assertSweepParity(registry);
    expect(trioOpen).toHaveLength(3);
    expect(trioOpen.every((row) => row.rank === "likely")).toBe(true);

    // Soft-delete ONLY trioA and pass ONLY trioA's Purchase write.
    await getDb(ctx.db)
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, trioA.id));
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Purchase",
        ids: [trioA.id],
        columns: ["deletedAt"],
      },
    ]);
    const afterSoftDelete = await assertSweepParity(registry);
    expect(afterSoftDelete).toHaveLength(1);
    expect(afterSoftDelete[0]!.dedupeKey).toContain(trioB.id);
    expect(afterSoftDelete[0]!.dedupeKey).toContain(trioC.id);
    expect(afterSoftDelete[0]!.rank).toBe("proof");

    // Part B: Edit trioC's vendorId + orderId away so (trioB, trioC) stops matching.
    const storeOther = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Unrelated Store",
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({
        vendorId: storeOther.id,
        orderId: "SYN-MOVED-999",
        statedTotal: 9_999n,
      })
      .where(eq(purchase.id, trioC.id));
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Purchase",
        ids: [trioC.id],
        columns: ["vendorId", "orderId", "statedTotalMinor"],
        previous: { vendorId: [storeTrio.id] },
      },
    ]);
    expect(await assertSweepParity(registry)).toHaveLength(0);

    // Part C: Split-charge 3-way group formation subsumes existing pair, and soft-deleting
    // one donor closes the 3-way group and reopens the surviving pair.
    const storeSplit = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Split Hardware",
    });
    const splitTarget = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeSplit.id,
      date: "2026-06-10",
      orderId: "SYN-SPLIT-10",
      statedTotal: 10_000n,
    });
    const donor1 = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeSplit.id,
      date: "2026-06-11",
      amountMinor: 4_000n,
    });
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Purchase",
        ids: [splitTarget.id, donor1.pur.id],
        columns: [],
        created: true,
      },
    ]);
    const beforeSecondDonor = await assertSweepParity(registry);
    expect(beforeSecondDonor).toHaveLength(1);
    expect(beforeSecondDonor[0]!.rank).toBe("possible");

    // Second donor arrives -> pass ONLY donor2's write -> 3-way group opens and subsumes (target, donor1).
    const donor2 = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeSplit.id,
      date: "2026-06-12",
      amountMinor: 6_000n,
    });
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Purchase",
        ids: [donor2.pur.id],
        columns: [],
        created: true,
      },
    ]);
    const withGroup = await assertSweepParity(registry);
    expect(withGroup).toHaveLength(1);
    expect(withGroup[0]!.rank).toBe("likely");
    expect(withGroup[0]!.dedupeKey).toContain(splitTarget.id);
    expect(withGroup[0]!.dedupeKey).toContain(donor1.pur.id);
    expect(withGroup[0]!.dedupeKey).toContain(donor2.pur.id);

    // Soft-delete donor2 -> pass ONLY donor2's write -> closes 3-way group and reopens (target, donor1)!
    await getDb(ctx.db)
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, donor2.pur.id));
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Purchase",
        ids: [donor2.pur.id],
        columns: ["deletedAt"],
      },
    ]);
    const afterDonorDelete = await assertSweepParity(registry, {
      checkFreshSweep: true,
    });
    expect(afterDonorDelete).toHaveLength(1);
    expect(afterDonorDelete[0]!.rank).toBe("possible");
    expect(afterDonorDelete[0]!.dedupeKey).toContain(splitTarget.id);
    expect(afterDonorDelete[0]!.dedupeKey).toContain(donor1.pur.id);
    expect(afterDonorDelete[0]!.dedupeKey).not.toContain(donor2.pur.id);
  });

  it("reaches Product duplicates from EntityExternalId, ProductCatalogEntry groupKey, and Vendor.name writes with exact sweep parity", async () => {
    const registry = await loadDuplicateTypeRegistry();
    await ensureExternalSources(["gtin", "upcitemdb"]);

    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Alpine Works",
    });
    const prodA = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Titanium Stove",
      brandId: brand.id,
    });
    const prodB = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Backpacking Burner",
      brandId: brand.id,
    });
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Product",
        ids: [prodA.id, prodB.id],
        columns: [],
        created: true,
      },
    ]);
    expect(await assertSweepParity(registry)).toHaveLength(0);

    // 1. EntityExternalId write triggers shared GTIN duplicate pair.
    const [extA, extB] = await getDb(ctx.db)
      .insert(entityExternalId)
      .values([
        {
          entityKind: "product",
          entityId: prodA.id,
          source: "gtin",
          kind: "gtin_14",
          externalId: SYNTHETIC_GTIN,
          isPrimary: true,
        },
        {
          entityKind: "product",
          entityId: prodB.id,
          source: "upcitemdb",
          kind: "gtin_14",
          externalId: SYNTHETIC_GTIN,
          isPrimary: true,
        },
      ])
      .returning({ id: entityExternalId.id });

    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "EntityExternalId",
        ids: [extA!.id, extB!.id],
        columns: [],
        created: true,
      },
    ]);
    const afterGtin = await assertSweepParity(registry);
    expect(afterGtin).toHaveLength(1);
    expect(afterGtin[0]!.entity).toBe("product");
    expect(afterGtin[0]!.rank).toBe("proof");

    // 2. ProductCatalogEntry groupKey puts both into the same variant group -> closes pair.
    const groupKey = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(productCatalogEntry)
      .values([
        { productId: prodA.id, groupKey, factsHash: "hash-a" },
        { productId: prodB.id, groupKey, factsHash: "hash-b" },
      ]);
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "ProductCatalogEntry",
        ids: [prodA.id, prodB.id],
        columns: ["groupKey"],
      },
    ]);
    expect(await assertSweepParity(registry)).toHaveLength(0);

    // 3. Moving prodB to a different groupKey via ONLY ProductCatalogEntry write reopens pair.
    const otherGroupKey = crypto.randomUUID();
    await getDb(ctx.db)
      .update(productCatalogEntry)
      .set({ groupKey: otherGroupKey })
      .where(eq(productCatalogEntry.productId, prodB.id));
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "ProductCatalogEntry",
        ids: [prodB.id],
        columns: ["groupKey"],
      },
    ]);
    expect(await assertSweepParity(registry)).toHaveLength(1);

    // 4. Vendor.name change turns a brand-prefixed Product name into an exact match.
    const renameBrand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Initial Maker",
    });
    const brandProdA = await insertFieldsFixture(ctx.db, "product", {
      name: "Kettle",
      brandId: renameBrand.id,
    });
    const brandProdB = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Summit Kettle",
      brandId: null,
    });
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Product",
        ids: [brandProdA.id, brandProdB.id],
        columns: [],
        created: true,
      },
    ]);
    expect(await assertSweepParity(registry)).toHaveLength(1);

    await getDb(ctx.db)
      .update(vendor)
      .set({ name: "Synthetic Summit" })
      .where(eq(vendor.id, renameBrand.id));
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Vendor",
        ids: [renameBrand.id],
        columns: ["name"],
      },
    ]);
    const afterRename = await assertSweepParity(registry, {
      checkFreshSweep: true,
    });
    expect(afterRename).toHaveLength(2);
    expect(
      afterRename.some(
        (row) =>
          row.dedupeKey.includes(brandProdA.id) &&
          row.dedupeKey.includes(brandProdB.id),
      ),
    ).toBe(true);
  });

  it("cascades cross-store Purchase and FinancialTransactionAllocation writes into Vendor duplicates with exact sweep parity", async () => {
    const registry = await loadDuplicateTypeRegistry();
    const account = await makeBankAccount();

    // Two related Stores without Purchases -> `store_name_extends` is inactive until both have Purchases.
    const storeA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Cedar Roasters",
    });
    const storeB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Cedar Roasters Online",
    });
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Vendor",
        ids: [storeA.id, storeB.id],
        columns: [],
        created: true,
      },
    ]);
    expect(await assertSweepParity(registry)).toHaveLength(0);

    // Order at storeA + unallocated bank Purchase at storeB (no total on bank Purchase yet).
    const orderA = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeA.id,
      date: "2026-07-01",
      orderId: "SYN-VEND-1",
      statedTotal: 2_800n,
    });
    const bankPurB = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeB.id,
      date: "2026-07-01",
      orderId: null,
      statedTotal: null,
    });
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Purchase",
        ids: [orderA.id, bankPurB.id],
        columns: [],
        created: true,
      },
    ]);
    // Now both Stores have a live Purchase -> Vendor pair opens as `possible` (`store_name_extends`),
    // while Purchase pair does not match yet because bankPurB has no total/allocation.
    const beforeAlloc = await assertSweepParity(registry);
    expect(beforeAlloc).toHaveLength(1);
    expect(beforeAlloc[0]!.entity).toBe("vendor");
    expect(beforeAlloc[0]!.rank).toBe("possible");

    // Add FinancialTransactionAllocation to bankPurB and pass ONLY the allocation write.
    // Cascade: FinancialTransactionAllocation -> Purchase -> Vendor upgrades Vendor pair
    // from `possible` to `likely` (`store_likely_purchase_pair`) AND opens Purchase pair!
    const txB = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-07-01",
      amount: 2_800n,
      merchant: "Synthetic Cedar Roasters",
    });
    const [allocRow] = await getDb(ctx.db)
      .insert(financialTransactionAllocation)
      .values({
        transactionId: txB.id,
        purchaseId: bankPurB.id,
        amountMinor: 2_800n,
        confirmsMerchant: true,
      })
      .returning({ id: financialTransactionAllocation.id });

    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "FinancialTransactionAllocation",
        ids: [allocRow!.id],
        columns: [],
        created: true,
      },
    ]);
    const afterAlloc = await assertSweepParity(registry, {
      checkFreshSweep: true,
    });
    expect(afterAlloc).toHaveLength(2);
    const vendorRow = afterAlloc.find((row) => row.entity === "vendor")!;
    const purchaseRow = afterAlloc.find((row) => row.entity === "purchase")!;
    expect(vendorRow.rank).toBe("likely");
    expect(purchaseRow.rank).toBe("likely");
  });

  it("reaches FinancialTransaction twin duplicates from FinancialTransaction, SourceTransactionRecord, and FinancialTransactionAllocation writes with exact sweep parity", async () => {
    const registry = await loadDuplicateTypeRegistry();
    const account = await makeBankAccount("Synthetic Card Account");
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Twin Grocer",
    });

    const txA = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-08-05",
      amount: 1_950n,
      merchant: "Synthetic Twin Grocer",
      rawDescription: "SYNTHETIC TWIN GROCER",
    });
    const txB = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-08-05",
      amount: 1_950n,
      merchant: "Synthetic Twin Grocer",
      rawDescription: "SYNTHETIC TWIN GROCER",
    });
    const srcA = await attachSourceRecord({
      txId: txA.id,
      accountId: account.entityId,
      source: "monarch",
      date: "2026-08-05",
      amountMinor: 1_950n,
      description: "SYNTHETIC TWIN GROCER",
      batchKey: "inc-twin-a",
    });
    const srcB = await attachSourceRecord({
      txId: txB.id,
      accountId: account.entityId,
      source: "copilot",
      date: "2026-08-05",
      amountMinor: 1_950n,
      description: "SYNTHETIC TWIN GROCER",
      batchKey: "inc-twin-b",
    });

    // Trigger via FinancialTransaction + SourceTransactionRecord write.
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "FinancialTransaction",
        ids: [txB.id],
        columns: [],
        created: true,
      },
      {
        table: "SourceTransactionRecord",
        ids: [srcA, srcB],
        columns: [],
        created: true,
      },
    ]);
    const openedTwins = await assertSweepParity(registry);
    expect(openedTwins).toHaveLength(1);
    expect(openedTwins[0]!.entity).toBe("financialTransaction");

    // Allocate both transactions to one Purchase whose statedTotal covers both ->
    // `bank_shared_covered_purchase` veto closes the twin duplicate card!
    const coveredPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-08-05",
      orderId: "SYN-COVERED-1",
      statedTotal: 3_900n,
    });
    const allocs = await getDb(ctx.db)
      .insert(financialTransactionAllocation)
      .values([
        {
          transactionId: txA.id,
          purchaseId: coveredPurchase.id,
          amountMinor: 1_950n,
          confirmsMerchant: true,
        },
        {
          transactionId: txB.id,
          purchaseId: coveredPurchase.id,
          amountMinor: 1_950n,
          confirmsMerchant: true,
        },
      ])
      .returning({ id: financialTransactionAllocation.id });

    // Pass ONLY the FinancialTransactionAllocation write.
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "FinancialTransactionAllocation",
        ids: allocs.map((row) => row.id),
        columns: [],
        created: true,
      },
    ]);
    expect(await assertSweepParity(registry)).toHaveLength(0);

    // Soft-delete one allocation -> pass ONLY the FinancialTransactionAllocation write -> reopens twin!
    await getDb(ctx.db)
      .update(financialTransactionAllocation)
      .set({ deletedAt: new Date() })
      .where(eq(financialTransactionAllocation.id, allocs[1]!.id));
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "FinancialTransactionAllocation",
        ids: [allocs[1]!.id],
        columns: ["deletedAt"],
      },
    ]);
    const reopenedTwins = await assertSweepParity(registry, {
      checkFreshSweep: true,
    });
    expect(reopenedTwins).toHaveLength(1);
    expect(reopenedTwins[0]!.entity).toBe("financialTransaction");
  });

  it("handles identity Decision writes, enforces the per-entity cap, and reports broad-table overflows safely", async () => {
    const registry = await loadDuplicateTypeRegistry();

    const storeA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Decision Studio",
    });
    const storeB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Synthetic Decision Studio LLC",
    });
    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Vendor",
        ids: [storeA.id, storeB.id],
        columns: [],
        created: true,
      },
    ]);
    expect(await assertSweepParity(registry)).toHaveLength(1);

    // Insert an identity `distinct` Decision and pass ONLY the Decision write -> closes card.
    const [left, right] =
      storeA.id < storeB.id ? [storeA.id, storeB.id] : [storeB.id, storeA.id];
    const [dec] = await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "identity",
        subject: `vendor:${left}`,
        slot: `vendor:${right}`,
        other: `vendor:${right}`,
        kind: "distinct",
        actorKind: "member",
      })
      .returning({ id: decision.id });

    await evaluateCapturedDuplicateWrites(ctx.db, registry, [
      {
        table: "Decision",
        ids: [dec!.id],
        columns: [],
        created: true,
      },
    ]);
    expect(
      await assertSweepParity(registry, { checkFreshSweep: true }),
    ).toEqual([]);

    // Per-entity cap bounds resolved IDs and reports overflow.
    const manyPurchaseIds: PurchaseId[] = Array.from({ length: 5 }, () =>
      parseEntityId("purchase", crypto.randomUUID()),
    );
    const capped = await resolveDuplicateEntityIdsForWrites(
      ctx.db,
      [
        {
          table: "Purchase",
          ids: manyPurchaseIds,
          columns: [],
          created: true,
        },
      ],
      { maxIdsPerEntity: 2 },
    );
    expect(capped.idsByEntity.get("purchase")?.size).toBe(2);
    expect(capped.overflowedEntities.has("purchase")).toBe(true);
    expect(capped.overflowedEntities.has("vendor")).toBe(true);

    // Broad table sets report overflowed entities without throwing.
    const broadResult = await evaluateCapturedDuplicateWrites(
      ctx.db,
      registry,
      [],
      new Set(["Expense"]),
    );
    expect(broadResult.overflowedEntities).toEqual(
      expect.arrayContaining(["purchase", "vendor"]),
    );
  });
});
