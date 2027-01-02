/**
 * Failures: a carrier feed's `related` release is overwritten back to
 * `uncertain` by reconciliation; a feed Email read before its ETA was kept
 * never gains the estimate; the backlog returns an Email it already settled.
 */
import { createHash } from "node:crypto";

import { parseShortcodeFor, userId } from "@cubby/schemas/identifiers";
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
import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { account, user } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  email,
  emailClassificationObservation,
  run,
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
import { admitRetainedMailClassification } from "../service/gmail/retained-classification-admission";
import { selectRetainedClassificationTargets } from "./gmail/retained-classification-admission";
import { setMailImport } from "./mail-import-settings";
import { readEmailMailKeys } from "./mail-rule-evidence";
import { countProofRetryEligible } from "./mail-tracking-recovery";

const longDate = new Intl.DateTimeFormat("en-US", {
  dateStyle: "long",
  timeZone: "UTC",
});

const printed = (day: string) => longDate.format(new Date(`${day}T00:00:00Z`));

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

  it("records missing forecast estimates on already-settled related feed Emails without reopening them, and skips excluded Emails", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const settledTracking = "100000000403";
    const { mail: settledMail, eta } = await feedMail(
      party.id,
      "synthetic-feed-settled",
      settledTracking,
    );
    await readEmailMailKeys(ctx.db, settledMail);
    const settledRunId = await syntheticMailImportRun(ctx.db, ctx.actor, {
      mailboxId: "synthetic-mailbox",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, settledRunId));
    const [settledRow] = await getDb(ctx.db)
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.orderMailId, settledMail.id));
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", settledRow!.shortcode),
          checksum: settledMail.rawChecksum,
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: null,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "FedEx",
            trackingNumber: settledTracking,
            extraTrackingNumbers: [],
            purpose: "unknown",
            observations: [
              {
                sourceEventKey: null,
                kind: "in_transit",
                time: { kind: "date", value: householdLocalDate() },
                timeBasis: "notification_received",
                rawStatus: `Your shipment is on the way ${settledTracking}`,
                location: null,
                carrierId: null,
                carrierName: "FedEx",
                trackingNumber: settledTracking,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    await writeEmailStateWhere(
      ctx.db,
      {
        classification: "related",
        classificationStage: "rule",
        status: "completed",
        runId: settledRunId,
        importAttempts: { revision: settledMail.rawChecksum, count: 1 },
      },
      eq(email.orderMailId, settledMail.id),
    );

    const { mail: excludedMail } = await feedMail(
      party.id,
      "synthetic-feed-excluded",
      "100000000404",
    );
    await writeEmailStateWhere(
      ctx.db,
      { status: "excluded" },
      eq(email.orderMailId, excludedMail.id),
    );

    const first = await recover();
    expect(first.carrierFeeds).toMatchObject({ matched: 1, applied: 1 });
    expect(await estimates()).toEqual([{ kind: "date", value: eta }]);

    const [afterSettled] = await getDb(ctx.db)
      .select({
        status: email.status,
        runId: email.runId,
        importAttempts: email.importAttempts,
      })
      .from(email)
      .where(eq(email.orderMailId, settledMail.id));
    expect(afterSettled).toEqual({
      status: "completed",
      runId: settledRunId,
      importAttempts: { revision: settledMail.rawChecksum, count: 1 },
    });

    const [afterExcluded] = await getDb(ctx.db)
      .select({ status: email.status, classification: email.classification })
      .from(email)
      .where(eq(email.orderMailId, excludedMail.id));
    expect(afterExcluded).toEqual({
      status: "excluded",
      classification: "uncertain",
    });

    const second = await recover();
    expect(second.carrierFeeds).toMatchObject({ matched: 0, remaining: 0 });
  });
});

// Failure: proof-retry backlog counts every nondeleted uncertain quote-proof
// failure instead of only rows the daily retained classification roster selects.
describe("proof-retry eligibility count", () => {
  const ctx = withTestDb();

  it("moves up retained email using the owner's turns and leaves another mailbox in order", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const otherUserId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic member",
      email: "retained-priority@example.test",
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic member",
      userId: otherUserId,
    });
    await getDb(ctx.db)
      .insert(account)
      .values(
        [
          { userId: ctx.actor.userId, accountId: "synthetic-mailbox" },
          { userId: otherUserId, accountId: "other-mailbox" },
        ].map((mailbox) => ({
          ...mailbox,
          id: crypto.randomUUID(),
          providerId: "google",
          updatedAt: new Date(),
        })),
      );
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-mailbox",
      enabled: true,
    });
    await setMailImport(ctx.db, { mailboxId: "other-mailbox", enabled: true });
    const original = async (
      messageId: string,
      order: number,
      otherMember = false,
    ) => {
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: otherMember ? other.id : party.id,
        mailboxId: otherMember ? "other-mailbox" : "synthetic-mailbox",
        messageId,
        checksum: createHash("sha256").update(messageId).digest("hex"),
        receivedAt: new Date(Date.now() - order * 60_000),
      });
      await writeEmailStateWhere(
        ctx.db,
        {
          classification: "uncertain",
          classificationStage: "model",
          classificationReason: retainedMailClassificationWait.invalid_evidence,
        },
        eq(email.id, mail.emailId),
      );
      return mail;
    };
    const newer = await original("newer", 0);
    const otherMail = await original("other-member", 1, true);
    const older = await original("older", 2);
    const boosted = await original("moved-up", 3);
    expect(
      (await selectRetainedClassificationTargets(ctx.db)).map(({ id }) => id),
    ).toEqual([
      newer.emailId,
      otherMail.emailId,
      older.emailId,
      boosted.emailId,
    ]);
    const [row] = await getDb(ctx.db)
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.id, boosted.emailId));
    await mutateWorkPriority(ctx.db, ctx.actor, party.id, {
      id: row!.shortcode,
      check: "email_relevance_undecided",
      intent: "boost",
      reason: "Synthetic priority.",
      revision: null,
    });
    expect(
      (await selectRetainedClassificationTargets(ctx.db)).map(({ id }) => id),
    ).toEqual([
      boosted.emailId,
      otherMail.emailId,
      newer.emailId,
      older.emailId,
    ]);
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-mailbox",
      enabled: false,
    });
    expect(
      (await selectRetainedClassificationTargets(ctx.db)).map(({ id }) => id),
    ).toEqual([otherMail.emailId]);

    // This mailbox was eligible during selection, then disabled before admission.
    let reachedAdmission = false;
    await admitRetainedMailClassification(ctx.db, async (work) => {
      reachedAdmission = true;
      await setMailImport(ctx.db, {
        mailboxId: "other-mailbox",
        enabled: false,
      });
      return withTransactionDatabase(ctx.db, work);
    });
    expect(reachedAdmission).toBe(true);
    expect(
      await getDb(ctx.db)
        .select({ id: run.id })
        .from(run)
        .where(eq(run.purpose, "mail_reclassify")),
    ).toEqual([]);
  });

  it("counts one valid retry and skips linked accepted evidence, exhausted retries, and held mail", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const mailboxId = "synthetic-mailbox";
    const activeRunId = await syntheticMailImportRun(ctx.db, ctx.actor, {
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
