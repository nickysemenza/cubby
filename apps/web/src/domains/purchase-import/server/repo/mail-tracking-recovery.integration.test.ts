/**
 * Failures: a carrier feed's `related` release is overwritten back to
 * `uncertain` by reconciliation; a feed Email read before its ETA was kept
 * never gains the estimate; the backlog returns an Email it already settled.
 */
import { createHash } from "node:crypto";

import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  retainedMailClassificationWait,
  UNCERTAIN_MAIL_PROMPT_VERSION,
} from "@cubby/schemas/mailbox-research";
import { recoverMailTrackingInputSchema } from "@cubby/schemas/maintenance";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { writeEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { getDb } from "~/server/db/helpers/core";
import {
  email,
  emailClassificationObservation,
  shipmentObservation,
} from "~/server/db/schema";

import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "../operations/order-import.fixtures";
import { recoverMailTracking } from "../operations/recover-mail-tracking";
import { syntheticMailImportRun } from "../service/gmail/execution.fixtures";
import { readEmailMailKeys } from "./mail-rule-evidence";
import { countProofRetryEligible } from "./mail-tracking-recovery";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const printed = (day: string) => {
  const [year, month, date] = day.split("-").map(Number);
  return `${MONTHS[month! - 1]} ${date}, ${year}`;
};

describe("carrier-feed recovery", () => {
  const ctx = withTestDb();
  const recover = () =>
    recoverMailTracking(
      ctx.db,
      ctx.actor,
      recoverMailTrackingInputSchema.parse({
        dryRun: false,
        drainUnrelated: false,
        recognizeCarriers: false,
        requeueDays: 0,
        reprocessCarrierFeeds: true,
      }),
    );

  const feedMail = async (
    partyId: RetainedMail["ledgerPartyId"],
    messageId: string,
    tracking: string,
  ) => {
    const eta = shiftPlainDate(householdLocalDate(), 3);
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: partyId,
      messageId,
      checksum: createHash("sha256").update(messageId).digest("hex"),
      sender: "FedEx Tracking <TrackingUpdates@fedex.com>",
      subject: `Your shipment is on the way ${tracking}`,
      bodyText: `Tracking number ${tracking}\nScheduled delivery: ${printed(eta)}`,
      receivedAt: new Date(),
    });
    // The classifier abstained before the feed rule read it.
    await writeEmailStateWhere(
      ctx.db,
      {
        classification: "uncertain",
        classificationStage: "model",
        classificationReason: "Synthetic abstention.",
      },
      eq(email.orderMailId, mail.id),
    );
    return { mail, eta };
  };

  const state = async (mail: RetainedMail) =>
    (
      await getDb(ctx.db)
        .select({
          classification: email.classification,
          classificationStage: email.classificationStage,
        })
        .from(email)
        .where(eq(email.orderMailId, mail.id))
    )[0];

  const estimates = async () =>
    (await getDb(ctx.db).select().from(shipmentObservation))
      .filter((row) => row.event.timeBasis === "estimate")
      .map((row) => row.event.time);

  it("keeps the related release through reconciliation and records the ETA once", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const { mail, eta } = await feedMail(
      party.id,
      "synthetic-feed-unread",
      "100000000401",
    );
    const first = await recover();
    expect(first.carrierFeeds).toMatchObject({ matched: 1, applied: 1 });
    expect(await state(mail)).toEqual({
      classification: "related",
      classificationStage: "rule",
    });
    expect(
      await getDb(ctx.db)
        .select({ application: emailClassificationObservation.application })
        .from(emailClassificationObservation)
        .where(eq(emailClassificationObservation.stage, "rule")),
    ).toEqual([{ application: "applied" }]);
    expect(await estimates()).toEqual([{ kind: "date", value: eta }]);

    const second = await recover();
    expect(second.carrierFeeds).toMatchObject({ matched: 0, remaining: 0 });
  });

  // Read and recorded by the earlier shadowing rule: signals stored, an
  // in-transit observation without its ETA, and still `uncertain`.
  it("repairs a feed Email read before its ETA was kept, then leaves the backlog", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const tracking = "100000000402";
    const { mail, eta } = await feedMail(
      party.id,
      "synthetic-feed-read-before",
      tracking,
    );
    await readEmailMailKeys(ctx.db, mail);
    const [row] = await getDb(ctx.db)
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.orderMailId, mail.id));
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", row!.shortcode),
          checksum: mail.rawChecksum,
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: null,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "FedEx",
            trackingNumber: tracking,
            extraTrackingNumbers: [],
            purpose: "unknown",
            observations: [
              {
                sourceEventKey: null,
                kind: "in_transit",
                time: { kind: "date", value: householdLocalDate() },
                timeBasis: "notification_received",
                rawStatus: `Your shipment is on the way ${tracking}`,
                location: null,
                carrierId: null,
                carrierName: "FedEx",
                trackingNumber: tracking,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    expect(await estimates()).toEqual([]);

    const first = await recover();
    expect(first.carrierFeeds).toMatchObject({ matched: 1, applied: 1 });
    expect(await state(mail)).toMatchObject({ classification: "related" });
    expect(await estimates()).toEqual([{ kind: "date", value: eta }]);

    const second = await recover();
    expect(second.carrierFeeds).toMatchObject({ matched: 0, remaining: 0 });
  });
});

// Failure: proof-retry backlog counts every nondeleted uncertain quote-proof
// failure instead of only rows the daily retained classification roster selects.
describe("proof-retry eligibility count", () => {
  const ctx = withTestDb();

  it("counts one valid retry and skips linked accepted evidence, exhausted retries, and held mail", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const mailboxId = "synthetic-mailbox";
    const activeRunId = await syntheticMailImportRun(ctx.db, ctx.actor, {
      ledgerPartyId: party.id,
      mailboxId,
    });
    const original = (messageId: string) =>
      retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId,
        checksum: createHash("sha256").update(messageId).digest("hex"),
      });
    const markProofFailed = (
      mail: RetainedMail,
      extra?: { runId: typeof activeRunId },
    ) =>
      writeEmailStateWhere(
        ctx.db,
        {
          ...extra,
          classification: "uncertain",
          classificationStage: "model",
          classificationReason: retainedMailClassificationWait.invalid_evidence,
        },
        eq(email.orderMailId, mail.id),
      );
    const recordModelAttempt = (mail: RetainedMail) =>
      getDb(ctx.db)
        .insert(emailClassificationObservation)
        .values({
          emailId: mail.emailId,
          checksum: mail.rawChecksum,
          classification: "uncertain" as const,
          stage: "model" as const,
          reason: retainedMailClassificationWait.invalid_evidence,
          promptVersion: UNCERTAIN_MAIL_PROMPT_VERSION,
        });

    const eligible = await original("synthetic-proof-retry-eligible");
    await markProofFailed(eligible);
    await recordModelAttempt(eligible);

    const linked = await original("synthetic-proof-retry-linked");
    const imported = await memberImport(ctx.db, ctx.actor, {
      key: "proof-retry-linked",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "proof-retry-linked",
          vendorId: vendor.shortcode,
          source: mailSource(linked),
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYN-PROOF-LINKED",
              orderedAt: "2026-09-20T18:00:00Z",
              merchant: vendor.name,
              currency: "USD",
              printedGrandTotal: 12,
              lines: [
                {
                  title: "Synthetic service",
                  amount: 12,
                  quantity: 1,
                  lineKind: "principal",
                  costType: "services",
                },
              ],
              payments: [],
              allShipmentsDelivered: true,
            },
          },
        },
      ],
    });
    expect(imported.committed.items[0]?.purchaseId).toBeTruthy();
    await markProofFailed(linked);

    const held = await original("synthetic-proof-retry-held");
    await markProofFailed(held, { runId: activeRunId });

    expect(await countProofRetryEligible(ctx.db)).toBe(1);
    await recordModelAttempt(eligible);
    expect(await countProofRetryEligible(ctx.db)).toBe(0);
  });
});
