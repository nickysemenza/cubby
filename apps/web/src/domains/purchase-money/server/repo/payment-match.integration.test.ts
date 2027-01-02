import { randomUUID } from "node:crypto";

import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  orderEventKey,
  orderObservationFactKeys,
} from "~/domains/purchase-money/server/policy/payment-keys";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decision, sourceOrderObservation } from "~/server/db/schema";

import { orderProofDependencies } from "./payment-match";

describe("orderProofDependencies source-head and rival currency checks", () => {
  const ctx = withTestDb();

  it("reads current DecisionCurrentState for source-head supersession and ignores foreign-currency rival orders", async () => {
    const db = getDb(ctx.db);
    const orderDate = "2026-06-10";
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Match Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Match Merchant",
    });
    const account = await insert(ctx.db, "financialAccount", {
      name: "Synthetic Match Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const tx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(42),
      transactionDate: orderDate,
      postedDate: orderDate,
      merchant: "Synthetic Match Merchant",
    });
    const target = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      purchaserOverrideId: member.id,
      orderId: "SYN-PM-100",
      date: orderDate,
      statedTotal: moneyToMinor(42),
    });
    await insert(ctx.db, "expense", {
      purchaseId: target.id,
      name: "Synthetic Widget",
      cost: moneyToMinor(42),
      costType: "materials",
      date: orderDate,
      economicRole: "vendor",
      future: false,
      lineBasis: "item_line",
      lineKind: "principal",
    });

    const checksum = "a".repeat(64);
    const retained = await retainedMailFixture(ctx.db, {
      ledgerPartyId: member.id,
      vendorId: vendor.id,
      messageId: "msg-pm-100",
      checksum,
      sender: "orders@synthetic-match.test",
      subject: "Order SYN-PM-100",
      receivedAt: new Date(`${orderDate}T12:00:00.000Z`),
      orderKeys: ["SYN-PM-100"],
      content: { snippet: null, bodyText: "Order SYN-PM-100", bodyHtml: null },
    });

    const obsId = randomUUID();
    const obsInput = {
      id: obsId,
      vendorId: vendor.id,
      orderKey: "SYN-PM-100",
      sourceKind: "mail_message" as const,
      sourceExternalKey: "mail:pm-100",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      emailId: retained.emailId,
      checksum,
      contentFingerprint: "b".repeat(64),
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-PM-100",
          merchant: "Synthetic Match Merchant",
          orderedAt: orderDate,
          currency: "USD",
          printedGrandTotal: 42,
          sourceEvent: "confirmation" as const,
          lines: [
            {
              title: "Synthetic Widget",
              amount: 42,
              lineKind: "principal" as const,
            },
          ],
          payments: [],
        },
      },
      productBindings: [],
    };
    await db.insert(sourceOrderObservation).values({
      ...obsInput,
      factKeys: [
        `row:SourceOrderObservation:${obsId}`,
        ...orderObservationFactKeys(obsInput),
      ],
    });

    // Add a foreign-currency order with the same numeric total (42 EUR); must NOT count as a rival.
    const eurObsId = randomUUID();
    await db.insert(sourceOrderObservation).values({
      id: eurObsId,
      vendorId: vendor.id,
      orderKey: "SYN-PM-EUR",
      sourceKind: "vendor_export",
      sourceExternalKey: "export:pm-eur",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      checksum: "c".repeat(64),
      contentFingerprint: "d".repeat(64),
      extraction: {
        status: "ready",
        candidate: {
          orderId: "SYN-PM-EUR",
          merchant: "Synthetic Match Merchant",
          orderedAt: orderDate,
          currency: "EUR",
          printedGrandTotal: 42,
          sourceEvent: "confirmation",
          lines: [],
          payments: [],
        },
      },
      productBindings: [],
      factKeys: [`row:SourceOrderObservation:${eurObsId}`],
    });

    // Insert a source-head set decision, then release it. The historical set row
    // remains in Decision, while DecisionCurrentState reflects the release.
    const eventKey = orderEventKey(obsInput);
    const slot = "source-head:released-slot";
    await db.insert(decision).values({
      channel: "assignment",
      kind: "set",
      subject: `purchaseEvent:${eventKey}`,
      slot,
      field: slot,
      value: { supersedes: [obsId] },
      actorKind: "system",
      actorId: ctx.actor.userId,
      at: new Date("2026-06-10T12:00:00.000Z"),
    });
    await db.insert(decision).values({
      channel: "assignment",
      kind: "release",
      subject: `purchaseEvent:${eventKey}`,
      slot,
      field: slot,
      value: null,
      actorKind: "system",
      actorId: ctx.actor.userId,
      at: new Date("2026-06-10T12:01:00.000Z"),
    });

    const targetCode = parseShortcodeFor("purchase", target.shortcode);
    const depsAfterRelease = await orderProofDependencies(
      repositoryQueries(ctx.db),
      [{ sourceOrderId: obsId, purchaseId: targetCode, postingId: tx.id }],
      "admission",
    );
    expect(depsAfterRelease.get(obsId)).toEqual([]);

    // An active source-head decision keyed by sourceKind:sourceExternalKey under a
    // different subject MUST supersede the observation and report "source".
    const fieldBySource = `source-head:${obsInput.sourceKind}:${obsInput.sourceExternalKey}`;
    await db.insert(decision).values({
      channel: "assignment",
      kind: "set",
      subject: "purchaseEvent:order:vendor:different-subject",
      slot: fieldBySource,
      field: fieldBySource,
      value: { supersedes: [obsId] },
      actorKind: "system",
      actorId: ctx.actor.userId,
      at: new Date("2026-06-10T12:02:00.000Z"),
    });

    const depsAfterActiveSupersede = await orderProofDependencies(
      repositoryQueries(ctx.db),
      [{ sourceOrderId: obsId, purchaseId: targetCode, postingId: tx.id }],
      "admission",
    );
    expect(depsAfterActiveSupersede.get(obsId)).toContain("source");

    // A same-total rival whose currency is null/unknown MUST still count as a
    // rival and raise the "exclusive" gap rather than failing open.
    const nullCurrencyObsId = randomUUID();
    await db.insert(sourceOrderObservation).values({
      id: nullCurrencyObsId,
      vendorId: vendor.id,
      orderKey: "SYN-PM-NULL-CCY",
      sourceKind: "vendor_export",
      sourceExternalKey: "export:pm-null-ccy",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      checksum: "e".repeat(64),
      contentFingerprint: "f".repeat(64),
      extraction: {
        status: "ready",
        candidate: {
          orderId: "SYN-PM-NULL-CCY",
          merchant: "Synthetic Match Merchant",
          orderedAt: orderDate,
          currency: null,
          printedGrandTotal: 42,
          sourceEvent: "confirmation",
          lines: [],
          payments: [],
        },
      },
      productBindings: [],
      factKeys: [`row:SourceOrderObservation:${nullCurrencyObsId}`],
    });
    const depsWithNullCurrencyRival = await orderProofDependencies(
      repositoryQueries(ctx.db),
      [{ sourceOrderId: obsId, purchaseId: targetCode, postingId: tx.id }],
      "admission",
    );
    expect(depsWithNullCurrencyRival.get(obsId)).toContain("exclusive");
  });
});
