import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  importSourceClaim,
  importSourceOrder,
  purchasePaymentEvidence,
  inventoryEntry,
  purchase,
  run,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  memberImport,
  prepareMemberImport,
  type MemberImportOrder,
} from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { reviewImportEvidence } from "~/server/domains/purchase-import/repo/findings";
import { prepareSourceOrderReconciliation } from "~/server/domains/purchase-import/repo/reconciliation";
import { startImportRunFixture } from "~/server/domains/purchase-import/service/import-run.fixtures";
import { runFinding } from "~/server/testing/run-finding.fixtures";

import { reconcilePurchaseOrder } from "./reconcile-purchase-order";
import { readImportSourceClaimFamily } from "./source-claim-family";

// A canonical source must replay its historical associations before any write;
// aliases cannot be new writable identities, duplicate family order keys cannot
// select an arbitrary owner, and refreshing one order cannot duplicate payment
// sets or change a sibling's accepted checksum/history. Preparation must fence
// against the same retained association regardless of canonicalization.
// Every historical alias key keeps resolving its own owner after canonicalization.
describe("canonical source claim families", () => {
  const ctx = withTestDb();
  const canonicalKey = "browser:example-account:consolidated";

  async function world() {
    const db = getDb(ctx.db);
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Example source-family member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example family seller",
      website: "https://shop.example.test",
      browserDomains: ["shop.example.test"],
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
    });
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });
    function input(
      orderId: string,
      externalKey: string,
      amount: number,
      checksum = "a".repeat(64),
    ): MemberImportOrder {
      return {
        stableOrderId: orderId.toLowerCase(),
        vendorId: vendor.shortcode,
        source: { kind: "vendor_export", externalKey, checksum },
        extraction: {
          status: "ready",
          candidate: {
            orderId,
            orderedAt: "2026-09-01T12:00:00.000Z",
            merchant: "Example family seller",
            currency: "USD",
            printedGrandTotal: amount,
            lines: [{ title: "Shipping", amount, lineKind: "shipping" }],
            payments: [
              {
                amount,
                chargedAt: "2026-09-02T12:00:00.000Z",
                cardLastFour: "1234",
                description: "Example retained payment",
              },
            ],
            allShipmentsDelivered: false,
          },
        },
      };
    }
    const first = input("EXAMPLE-101", "legacy:order-101", 20);
    const second = input("EXAMPLE-102", "legacy:order-102", 30);
    const importedFirst = (
      await memberImport(ctx.db, ctx.actor, {
        key: "family-first",
        orders: [first],
        defaultTrade: "other",
      })
    ).committed.items[0]!;
    const importedSecond = (
      await memberImport(ctx.db, ctx.actor, {
        key: "family-second",
        orders: [second],
        defaultTrade: "other",
      })
    ).committed.items[0]!;
    const [firstPurchase] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.shortcode, importedFirst.purchaseId!));
    if (!firstPurchase) throw new Error("Synthetic first Purchase missing");
    // Model retained associations left by a historical import alongside the
    // records produced through today's public command.
    for (const [source, result] of [
      [first, importedFirst],
      [second, importedSecond],
    ] as const) {
      const [target] = await db
        .select()
        .from(purchase)
        .where(eq(purchase.shortcode, result.purchaseId!));
      const [observation] = await db
        .select()
        .from(sourceOrderObservation)
        .where(
          eq(
            sourceOrderObservation.sourceExternalKey,
            source.source.externalKey,
          ),
        );
      if (!target || !observation)
        throw new Error("Synthetic retained capture missing");
      const [claim] = await db
        .insert(importSourceClaim)
        .values({
          ledgerPartyId: party.id,
          vendorAccountId: account.id,
          kind: "vendor_export",
          externalKey: source.source.externalKey,
          checksum: source.source.checksum,
          firstRunId: run.id,
          lastRunId: run.id,
        })
        .returning();
      if (!claim) throw new Error("Synthetic retained source missing");
      await db.insert(importSourceOrder).values({
        sourceClaimId: claim.id,
        orderKey: observation.orderKey,
        purchaseId: target.id,
        checksum: observation.checksum,
        outputFingerprint: "a".repeat(64),
        originalOrder: {
          checksum: observation.checksum,
          extraction: observation.extraction,
        },
        acceptedObservationId: observation.id,
      });
      await db
        .update(sourceOrderObservation)
        .set({ sourceClaimId: claim.id, purchaseId: target.id })
        .where(eq(sourceOrderObservation.id, observation.id));
      await db
        .update(purchasePaymentEvidence)
        .set({ sourceClaimId: claim.id })
        .where(eq(purchasePaymentEvidence.orderObservationId, observation.id));
    }
    const aliases = await db
      .select()
      .from(importSourceClaim)
      .where(eq(importSourceClaim.ledgerPartyId, party.id));
    const firstAlias = aliases.find(
      (row) => row.externalKey === first.source.externalKey,
    );
    const secondAlias = aliases.find(
      (row) => row.externalKey === second.source.externalKey,
    );
    if (!firstAlias || !secondAlias)
      throw new Error("Synthetic historical aliases missing");
    const [root] = await db
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: party.id,
        vendorAccountId: account.id,
        kind: "vendor_export",
        externalKey: canonicalKey,
        checksum: first.source.checksum,
        firstRunId: run.id,
        lastRunId: run.id,
      })
      .returning();
    if (!root) throw new Error("Synthetic canonical source missing");
    const rootId = root.id;
    async function canonicalize() {
      await db.execute(
        sql`UPDATE "ImportSourceClaim" SET "canonicalClaimId" = ${rootId}::uuid WHERE "id" IN (${firstAlias!.id}::uuid, ${secondAlias!.id}::uuid)`,
      );
    }
    async function prepare(value: MemberImportOrder, operationId: string) {
      return (
        await prepareMemberImport(ctx.db, ctx.actor, {
          key: operationId,
          orders: [value],
        })
      ).prepared.orders[0]!.targetFingerprint;
    }
    return {
      db,
      party,
      root,
      firstAlias,
      secondAlias,
      first,
      second,
      importedFirst,
      firstPurchase,
      run,
      importedSecond,
      canonicalize,
      prepare,
    };
  }

  it("keeps an unassigned Purchase unchanged when replaying the retained observation directly", async () => {
    const f = await world();
    await f.canonicalize();
    expect(f.firstPurchase.vendorAccountId).toBeNull();
    const [retained] = await f.db
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.sourceClaimId, f.firstAlias.id));
    if (!retained) throw new Error("Missing retained observation");
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: retained.id },
      { actor: ctx.actor },
    );
    expect(
      await f.db
        .select()
        .from(purchase)
        .where(eq(purchase.id, f.firstPurchase.id)),
    ).toEqual([f.firstPurchase]);
  });

  it("replays canonical orders with historical IDs, payment bytes, money and preparation fingerprint intact", async () => {
    const f = await world();
    const fingerprint = await f.prepare(f.first, "prepare:before-family");
    await f.canonicalize();
    const associations = await f.db.select().from(importSourceOrder);
    const payments = await f.db.select().from(purchasePaymentEvidence);
    const expenses = await f.db.select().from(expense);
    const canonical = {
      ...f.first,
      source: { ...f.first.source, externalKey: canonicalKey },
    };
    const result = (
      await memberImport(ctx.db, ctx.actor, {
        key: "family-canonical-replay",
        orders: [canonical],
        defaultTrade: "other",
      })
    ).committed.items[0];
    expect(result).toMatchObject({
      outcome: "replayed",
      purchaseId: f.importedFirst.purchaseId,
    });
    expect(await f.db.select().from(importSourceOrder)).toEqual(associations);
    expect(await f.db.select().from(purchasePaymentEvidence)).toEqual(payments);
    expect(await f.db.select().from(expense)).toEqual(expenses);
    expect(await f.prepare(canonical, "prepare:after-family")).toBe(
      fingerprint,
    );
  });

  it("reviews the actual historical owner's payment group while leaving aliases and sibling history intact", async () => {
    const f = await world();
    await f.canonicalize();
    const sibling = await f.db
      .select()
      .from(importSourceOrder)
      .where(eq(importSourceOrder.sourceClaimId, f.secondAlias.id));
    const siblingPayments = await f.db
      .select()
      .from(purchasePaymentEvidence)
      .where(eq(purchasePaymentEvidence.sourceClaimId, f.secondAlias.id));
    const refreshed = {
      ...f.first,
      source: {
        ...f.first.source,
        externalKey: canonicalKey,
        checksum: "b".repeat(64),
      },
      extraction: {
        ...f.first.extraction,
        candidate: {
          ...f.first.extraction.candidate!,
          payments: [
            {
              amount: 20,
              chargedAt: "2026-09-03T12:00:00.000Z",
              cardLastFour: "1234",
              description: "Updated retained payment",
            },
          ],
        },
      },
    };
    const beforePayments = await f.db.select().from(purchasePaymentEvidence);
    const beforeClaims = await f.db.select().from(importSourceClaim);
    const beforeOrders = await f.db.select().from(importSourceOrder);
    const beforeExpenses = await f.db.select().from(expense);
    const beforeStock = await f.db.select().from(inventoryEntry);
    const refreshedImport = await memberImport(ctx.db, ctx.actor, {
      key: "family-refreshed",
      orders: [refreshed],
      defaultTrade: "other",
    });
    const observed = refreshedImport.committed.items[0]!;
    expect(observed.outcome).toBe("conflict");
    const capturedPayments = await f.db.select().from(purchasePaymentEvidence);
    expect(
      capturedPayments.filter((row) =>
        beforePayments.some((prior) => prior.id === row.id),
      ),
    ).toEqual(beforePayments);
    expect(capturedPayments).toHaveLength(beforePayments.length + 1);
    expect(await f.db.select().from(importSourceOrder)).toEqual(beforeOrders);
    const [finding] = await f.db
      .select()
      .from(runFinding)
      .where(eq(runFinding.entityId, f.firstPurchase.id));
    if (!finding) throw new Error("Expected payment reconciliation finding");
    const original = beforeExpenses.find(
      (row) => row.purchaseId === f.firstPurchase.id,
    );
    if (!original) throw new Error("Historical Expense missing");
    const review = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding.id,
        resolution: {
          kind: "attach_only",
          lines: [
            {
              lineIndex: 0,
              expenseId: parseShortcodeFor("expense", original.shortcode),
              productId: null,
            },
          ],
        },
      },
      ctx.actor,
    );
    expect(review.spend).toEqual({ before: 20, after: 20, delta: 0 });
    const input = {
      id: finding.id,
      action: "apply" as const,
      reviewedFingerprint: review.reviewedFingerprint,
    };
    await reviewImportEvidence(ctx.db, input, ctx.actor);
    const acceptedPayments = await f.db.select().from(purchasePaymentEvidence);
    await reviewImportEvidence(ctx.db, input, ctx.actor);
    expect(await f.db.select().from(purchasePaymentEvidence)).toEqual(
      acceptedPayments,
    );
    expect(await f.db.select().from(expense)).toEqual(beforeExpenses);
    expect(await f.db.select().from(inventoryEntry)).toEqual(beforeStock);
    const afterClaims = await f.db.select().from(importSourceClaim);
    expect(
      afterClaims
        .filter((row) => row.id !== f.root.id)
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(
      beforeClaims
        .filter((row) => row.id !== f.root.id)
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
    const [acceptedOrder] = await f.db
      .select()
      .from(importSourceOrder)
      .where(eq(importSourceOrder.sourceClaimId, f.firstAlias.id));
    if (!acceptedOrder?.acceptedObservationId)
      throw new Error("Accepted payment observation missing");
    const payments = await f.db
      .select({
        payment: purchasePaymentEvidence,
        sourceClaimId: sourceOrderObservation.sourceClaimId,
      })
      .from(purchasePaymentEvidence)
      .innerJoin(
        sourceOrderObservation,
        eq(
          sourceOrderObservation.id,
          purchasePaymentEvidence.orderObservationId,
        ),
      )
      .where(
        eq(sourceOrderObservation.id, acceptedOrder.acceptedObservationId),
      );
    expect(payments).toMatchObject([
      {
        sourceClaimId: f.firstAlias.id,
        payment: {
          description: "Updated retained payment",
          amountMinor: 2000n,
        },
      },
    ]);
    expect(payments).toHaveLength(1);
    expect(
      await f.db
        .select()
        .from(importSourceOrder)
        .where(eq(importSourceOrder.sourceClaimId, f.secondAlias.id)),
    ).toEqual(sibling);
    expect(
      await f.db
        .select()
        .from(purchasePaymentEvidence)
        .where(eq(purchasePaymentEvidence.sourceClaimId, f.secondAlias.id)),
    ).toEqual(siblingPayments);
    const [secondAlias] = await f.db
      .select()
      .from(importSourceClaim)
      .where(eq(importSourceClaim.id, f.secondAlias.id));
    expect(secondAlias).toEqual({
      ...f.secondAlias,
      canonicalClaimId: f.root.id,
    });
    const [root] = await f.db
      .select()
      .from(importSourceClaim)
      .where(eq(importSourceClaim.id, f.root.id));
    const [reviewRun] = await f.db
      .select()
      .from(run)
      .where(eq(run.shortcode, refreshedImport.committed.runId));
    expect(root).toEqual({
      ...beforeClaims.find((row) => row.id === f.root.id),
      checksum: refreshed.source.checksum,
      lastRunId: reviewRun?.id,
      updatedAt: expect.any(Date),
    });
    expect(
      await f.db
        .select()
        .from(importSourceClaim)
        .where(eq(importSourceClaim.id, f.firstAlias.id)),
    ).toEqual(beforeClaims.filter((row) => row.id === f.firstAlias.id));
    const [first] = await f.db
      .select()
      .from(importSourceOrder)
      .where(eq(importSourceOrder.sourceClaimId, f.firstAlias.id));
    expect(first?.originalOrder?.checksum).toBe(f.first.source.checksum);
    expect(first?.checksum).toBe(refreshed.source.checksum);
    const later = await memberImport(ctx.db, ctx.actor, {
      key: "family-after-reviewed-refresh",
      orders: [
        {
          ...refreshed,
          source: { ...refreshed.source, checksum: "c".repeat(64) },
          extraction: {
            ...refreshed.extraction,
            candidate: {
              ...refreshed.extraction.candidate!,
              payments: [
                {
                  ...refreshed.extraction.candidate!.payments[0]!,
                  chargedAt: "2026-09-04T12:00:00.000Z",
                },
              ],
            },
          },
        },
      ],
      defaultTrade: "other",
    });
    expect(later.committed.items[0]?.outcome).toBe("conflict");
    expect(await f.db.select().from(expense)).toEqual(beforeExpenses);
    expect(await f.db.select().from(inventoryEntry)).toEqual(beforeStock);
    expect(
      await f.db
        .select()
        .from(importSourceOrder)
        .where(eq(importSourceOrder.id, first!.id)),
    ).toEqual([first]);
  });

  it("refuses duplicate family order associations even when they name the same Purchase", async () => {
    const f = await world();
    await f.canonicalize();
    const [original] = await f.db
      .select()
      .from(importSourceOrder)
      .where(eq(importSourceOrder.sourceClaimId, f.firstAlias.id));
    if (!original) throw new Error("Synthetic association missing");
    await f.db.insert(importSourceOrder).values({
      sourceClaimId: f.root.id,
      orderKey: original.orderKey,
      purchaseId: original.purchaseId,
      checksum: original.checksum,
      outputFingerprint: original.outputFingerprint,
      originalOrder: original.originalOrder,
    });
    const canonical = {
      ...f.first,
      source: { ...f.first.source, externalKey: canonicalKey },
    };
    await expect(
      memberImport(ctx.db, ctx.actor, {
        key: "family-collision",
        orders: [canonical],
      }),
    ).rejects.toThrow(/duplicate.*source.*order|source.*order.*ambiguous/iu);
    await expect(f.prepare(canonical, "prepare:collision")).rejects.toThrow(
      /duplicate.*source.*order|source.*order.*ambiguous/iu,
    );
  });

  it.each(["foreign_alias", "incoming_alias"] as const)(
    "retains the entire source graph when reading a family with a %s",
    async (problem) => {
      const f = await world();
      await f.canonicalize();
      let externalKey = canonicalKey;
      if (problem === "foreign_alias") {
        const other = await insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Other synthetic source owner",
          kind: "member",
        });
        await f.db
          .update(importSourceClaim)
          .set({ ledgerPartyId: other.id })
          .where(eq(importSourceClaim.id, f.secondAlias.id));
      } else {
        externalKey = "synthetic:incoming-source-alias";
        await f.db.insert(importSourceClaim).values({
          ledgerPartyId: f.party.id,
          kind: f.root.kind,
          externalKey,
          canonicalClaimId: f.firstAlias.id,
          checksum: f.root.checksum,
          firstRunId: f.root.firstRunId,
          lastRunId: f.root.lastRunId,
        });
      }
      const before = {
        claims: await f.db.select().from(importSourceClaim),
        orders: await f.db.select().from(importSourceOrder),
        payments: await f.db.select().from(purchasePaymentEvidence),
        expenses: await f.db.select().from(expense),
      };
      await expect(
        readImportSourceClaimFamily(f.db, {
          ledgerPartyId: f.party.id,
          kind: f.root.kind,
          externalKey,
        }),
      ).rejects.toThrow(
        problem === "foreign_alias"
          ? "crosses member ownership"
          : "invalid canonical owner",
      );
      expect(await f.db.select().from(importSourceClaim)).toEqual(
        before.claims,
      );
      expect(await f.db.select().from(importSourceOrder)).toEqual(
        before.orders,
      );
      expect(await f.db.select().from(purchasePaymentEvidence)).toEqual(
        before.payments,
      );
      expect(await f.db.select().from(expense)).toEqual(before.expenses);
    },
  );

  it("refuses an unmapped historical Gmail order key with a null canonical pointer as a writable identity", async () => {
    const f = await world();
    const oldKey = "gmail:example-message:order:EXAMPLE-101";
    const [unmapped] = await f.db
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: f.party.id,
        kind: "mail_message",
        externalKey: oldKey,
        checksum: f.first.source.checksum,
        firstRunId: f.run.id,
        lastRunId: f.run.id,
      })
      .returning();
    if (!unmapped) throw new Error("Synthetic unmapped source missing");
    const [original] = await f.db
      .select()
      .from(importSourceOrder)
      .where(eq(importSourceOrder.sourceClaimId, f.firstAlias.id));
    if (!original) throw new Error("Synthetic historical association missing");
    await f.db.insert(importSourceOrder).values({
      sourceClaimId: unmapped.id,
      orderKey: original.orderKey,
      purchaseId: original.purchaseId,
      checksum: original.checksum,
      outputFingerprint: original.outputFingerprint,
      originalOrder: original.originalOrder,
    });
    expect(unmapped.canonicalClaimId).toBeNull();
    const claims = await f.db.select().from(importSourceClaim);
    const associations = await f.db.select().from(importSourceOrder);
    await expect(
      readImportSourceClaimFamily(
        f.db,
        {
          ledgerPartyId: f.party.id,
          kind: "mail_message",
          externalKey: oldKey,
        },
        { writable: true },
      ),
    ).rejects.toThrow(/historical|canonical/iu);
    expect(await f.db.select().from(importSourceClaim)).toEqual(claims);
    expect(await f.db.select().from(importSourceOrder)).toEqual(associations);
  });

  it("refuses an old alias as a writable writer or prepared identity", async () => {
    const f = await world();
    await f.canonicalize();
    await expect(
      memberImport(ctx.db, ctx.actor, {
        key: "family-alias",
        orders: [f.first],
      }),
    ).rejects.toThrow(/alias|canonical/iu);
    await expect(f.prepare(f.first, "prepare:alias")).rejects.toThrow(
      /alias|canonical/iu,
    );
  });
});
