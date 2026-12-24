import { type QualityTerm, qualityStatusOf } from "@cubby/schemas/data-quality";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { BROAD_MAIL_DEFERRED_REASON } from "@cubby/schemas/mailbox-research";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  publishEmailLinkDecision,
  retractAutomaticEmailLinks,
} from "~/domains/email/server/repo/email-link-write";
import {
  setHistoricalMailImport,
  setMailImport,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { restoreFoldedPurchases } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  deletePurchases,
  mergePurchases,
} from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { derivedCaptureTables } from "~/server/db/derived-capture";
import { storedDerived } from "~/server/db/derived-declarations";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import {
  email,
  emailClassificationObservation,
  emailPurchaseLink,
  importSourceClaim,
  importSourceOrder,
  orderMailEvent,
  purchase as purchaseTable,
  qualitySnapshot,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipmentObservation,
  shipmentObservationCapture,
  orderMail,
  run as runTable,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import {
  derivedSink,
  isDerivedSink,
} from "~/server/generic/derived/repo/compute";
import {
  readDerivedQueue,
  readCapturedWrites,
} from "~/server/generic/derived/repo/write-capture";
import {
  resolveInputTargets,
  writtenInputs,
  type DerivedWrite,
} from "~/server/generic/derived/repo/write-targets";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { requireActor } from "~/server/http/request-context";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { fixtureComputes } from "~/server/testing/derived-refresh";
import { createTestRequestContext } from "~/server/testing/request-context";

import { emailChecks } from "./checks/email";
import { qualityStateCode, statusFromStates } from "./sql";

// Failure modes: original/import evidence crosses Email or member boundaries;
// filtered list counts and Work queue branches re-run live acceptance policy;
// reads publish repairs or source writes fail to enroll the quality family.
describe("Email data quality", () => {
  const ctx = withTestDb();

  it("rejects completed Mail import Runs without an owner", async () => {
    await expect(
      insertWithShortcode(ctx.db, "run", {
        ledgerPartyId: null,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic member",
        actorEmail: "member@example.test",
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
        trigger: "manual",
        status: "completed",
      }),
    ).rejects.toMatchObject({
      cause: { code: "23514", constraint: "Run_import_party_check" },
    });
  });

  it.each([
    "current",
    "other owner",
    "stale checksum",
    "detached",
    "heuristic",
    "waiting",
    "changed",
  ] as const)(
    "checks the shipment behind a completed email (%s)",
    async (scenario) => {
      const q = getDb(ctx.db);
      const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic buyer",
        kind: "member",
      });
      const other = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic observer",
        kind: "member",
      });
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic store",
      });
      const target = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: vendor.id,
        purchaserOverrideId: scenario === "other owner" ? other.id : owner.id,
      });
      const checksum = "a".repeat(64);
      const holder = await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: owner.id,
        mailboxId: "synthetic-mailbox",
        messageId: "parcel",
        checksum: scenario === "stale checksum" ? "b".repeat(64) : checksum,
        classification: "related",
        status: "completed",
      });
      await q
        .update(email)
        .set({
          latestOutcome: scenario === "waiting" ? "waiting" : "linked",
        })
        .where(eq(email.id, holder.id));
      const [link] = await q
        .insert(emailPurchaseLink)
        .values({
          emailId: holder.id,
          purchaseId: target.id,
          kind: "linked",
          source: scenario === "heuristic" ? "heuristic" : "import",
          changed: scenario === "changed",
          ownerEligible: true,
        })
        .returning();
      const check = async () =>
        (await emailChecks.evaluate(ctx.db, [holder.id]))[0]?.checks
          .email_not_imported;
      expect(await check()).toBe("gap");
      const orderNumber = "SYN-TRACK-423";
      const matched = await insertWithShortcode(ctx.db, "shipment", {
        name: "Synthetic parcel",
        purpose: "incoming",
        purchaseId: scenario === "detached" ? null : target.id,
      });
      const sourceKey = `email:${holder.id}`;
      const [capture] = await q
        .insert(shipmentSourceCapture)
        .values({
          sourceKey,
          checksum,
          emailId: holder.id,
          actorUserId: ctx.actor.userId,
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", holder.shortcode),
            checksum,
          },
        })
        .returning();
      const [pkg] = await q
        .insert(shipmentSourcePackage)
        .values({
          sourceKey,
          packageKey: "pkg-1",
          shipmentId: matched.id,
        })
        .returning();
      const [obs] = await q
        .insert(shipmentObservation)
        .values({
          shipmentId: matched.id,
          sourceCaptureId: capture!.id,
          sourceKey,
          sourcePackageId: pkg!.id,
          occurrenceKey: "occ-1",
          fingerprint: "fp-syn-parcel-1",
          event: {
            sourceEventKey: null,
            kind: "in_transit",
            time: { kind: "date", value: "2026-06-10" },
            timeBasis: "stated_event",
            rawStatus: "In transit",
            location: null,
            carrierId: null,
            carrierName: null,
            trackingNumber: orderNumber,
          },
          firstSeenAt: new Date("2026-06-10T10:00:00Z"),
          lastSeenAt: new Date("2026-06-10T10:00:00Z"),
        })
        .returning();
      expect(await check()).toBe(scenario === "current" ? "pass" : "gap");
      if (scenario !== "current") return;
      async function expectRefresh(write: DerivedWrite) {
        const rule = storedDerived("email", "dataQuality")!;
        const ids = await Promise.all(
          writtenInputs(rule, write).map((input) =>
            resolveInputTargets(ctx.db, rule, input, write, 20),
          ),
        );
        expect(ids.flat()).toContain(holder.id);
      }
      await expectRefresh({
        table: "Shipment",
        ids: [matched.id],
        columns: ["purchaseId"],
      });
      await expectRefresh({
        table: "ShipmentObservation",
        ids: [obs!.id],
        columns: ["supersededById"],
      });
      await expectRefresh({
        table: "ShipmentSourceCapture",
        ids: [capture!.id],
        columns: ["checksum"],
      });
      await expectRefresh({
        table: "EmailPurchaseLink",
        ids: [link!.id],
        columns: ["changed"],
      });
      await expectRefresh({
        table: "Purchase",
        ids: [target.id],
        columns: ["purchaserOverrideId"],
      });
      for (const status of ["pending", "excluded", "unsettled"] as const) {
        await q.update(email).set({ status }).where(eq(email.id, holder.id));
        expect(await check()).toBe("gap");
      }
      await q
        .update(email)
        .set({ status: "completed" })
        .where(eq(email.id, holder.id));
      // Superseding an observation withdraws both its primary and additional
      // captures until the current observation independently cites the email.
      const replacementChecksum = "c".repeat(64);
      const [next] = await q
        .insert(shipmentSourceCapture)
        .values({
          sourceKey,
          checksum: replacementChecksum,
          emailId: holder.id,
          actorUserId: ctx.actor.userId,
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", holder.shortcode),
            checksum: replacementChecksum,
          },
        })
        .returning();
      const [replacement] = await q
        .insert(shipmentObservation)
        .values({
          ...obs!,
          id: crypto.randomUUID(),
          sourceCaptureId: next!.id,
          fingerprint: "fp-syn-parcel-2",
        })
        .returning();
      await q
        .update(shipmentObservation)
        .set({ supersededById: replacement!.id })
        .where(eq(shipmentObservation.id, obs!.id));
      expect(await check()).toBe("gap");
      const bridge = async (observationId: string) =>
        q
          .insert(shipmentObservationCapture)
          .values({
            observationId,
            captureId: capture!.id,
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
          })
          .returning();
      await bridge(obs!.id);
      expect(await check()).toBe("gap");
      const [live] = await bridge(replacement!.id);
      expect(await check()).toBe("pass");
      await expectRefresh({
        table: "ShipmentObservationCapture",
        ids: [live!.id],
        columns: [],
        created: true,
      });
    },
  );

  // The historical JSON containment contract includes explicit JSON null,
  // ignores missing keys/scalars, and fences by live completed Run ownership.
  it("preserves source containment and completed-import fences", async () => {
    for (const scenario of [
      "exact",
      "unsettled",
      "extra-fields",
      "other-member",
      "failed",
      "deleted",
      "other-purpose",
      "scalar-sources",
      "missing-key",
      "explicit-null",
    ] as const) {
      const party = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: `Synthetic ${scenario} member`,
        kind: "member",
      });
      const [original] = await getDb(ctx.db)
        .insert(orderMail)
        .values({ ledgerPartyId: party.id, rawChecksum: "c".repeat(64) })
        .returning();
      if (!original) throw new Error("Synthetic original was not created");
      const message = await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-containment-mailbox",
        messageId: scenario,
        checksum: "c".repeat(64),
        classification: "related",
        status: scenario === "unsettled" ? "unsettled" : "pending",
        orderMailId:
          scenario === "explicit-null" || scenario === "missing-key"
            ? null
            : original.id,
      });
      const importParty =
        scenario === "other-member"
          ? await insertWithShortcode(ctx.db, "ledgerParty", {
              name: "Synthetic other importer",
              kind: "member",
            })
          : party;
      const run = await insertWithShortcode(ctx.db, "run", {
        ledgerPartyId: importParty.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic member",
        actorEmail: "member@example.test",
        actorLedgerPartyShortcode: importParty.shortcode,
        actorLedgerPartyName: importParty.name,
        actorLedgerPartyKind: importParty.kind,
        purpose: scenario === "other-purpose" ? "ai_suggest" : "mail_import",
        coordinatorModel:
          scenario === "other-purpose"
            ? null
            : coordinatorModelFor("mail_import"),
        trigger: "manual",
        status: scenario === "failed" ? "failed" : "completed",
        deletedAt: scenario === "deleted" ? new Date() : null,
      });
      const source =
        scenario === "explicit-null"
          ? { orderMailId: null }
          : scenario === "missing-key"
            ? {}
            : {
                orderMailId: original.id,
                ...(scenario === "extra-fields"
                  ? { checksum: "synthetic-checksum" }
                  : {}),
              };
      // Malformed historical inputs bypass the current write schema on purpose.
      const input = {
        sources: scenario === "scalar-sources" ? source : [source],
      };
      await getDb(ctx.db).execute(
        sql`UPDATE ${runTable} SET input = ${JSON.stringify(input)}::jsonb WHERE id = ${run.id}`,
      );
      const [result] = await emailChecks.evaluate(ctx.db, [message.id]);
      const expected = ["exact", "extra-fields", "explicit-null"].includes(
        scenario,
      )
        ? "pass"
        : "gap";
      expect({ scenario, state: result?.checks.email_not_imported }).toEqual({
        scenario,
        state: expected,
      });
    }
  });
});

/**
 * Failure modes: a write the evaluator reads leaves its Email stale until the
 * daily rebuild, or a routine edit reaches every Email of the household member
 * and sweeps the mailbox. Writes go through the capture triggers and the drain.
 */
describe("Email data quality refresh scope", () => {
  const ctx = withTestDb();
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());

  /** Drain captured writes; report the Emails re-evaluated and broad targets. */
  async function drain() {
    const evaluated = new Set<string>();
    const sink = fixtureComputes["quality.email"];
    if (!sink || !isDerivedSink(sink))
      throw new Error("Email quality is not a sink");
    const computes = {
      ...fixtureComputes,
      "quality.email": derivedSink({
        ...sink,
        prepare: (db, ids) => {
          for (const id of ids) evaluated.add(id);
          return sink.prepare(db, ids);
        },
      }),
    };
    const broad = new Set<string>();
    for (let batch = 0; batch < 20; batch++) {
      const outcome = await drainDerivedWrites(ctx.db, computes);
      expect(outcome.failure).toBeUndefined();
      for (const target of outcome.broad) broad.add(target);
      if (!outcome.more)
        return {
          emails: [...evaluated].sort(),
          broad: broad.has("email.dataQuality"),
        };
    }
    throw new Error("Captured writes exceeded 20 drains");
  }

  const only = (...ids: string[]) => ({ emails: ids.sort(), broad: false });

  const checksOf = async (id: string) => {
    const [row] = await getDb(ctx.db)
      .select({ checks: qualitySnapshot.checks })
      .from(qualitySnapshot)
      .where(eq(qualitySnapshot.entityId, id));
    return row?.checks;
  };

  const imported = async (id: string) =>
    (await checksOf(id))?.email_not_imported;

  async function household() {
    const q = getDb(ctx.db);
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic mailbox owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other buyer",
      kind: "member",
    });
    const third = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic third buyer",
      kind: "member",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic scoped store",
    });
    const account = (ledgerPartyId: typeof owner.id) =>
      insertWithShortcode(ctx.db, "vendorAccount", {
        vendorId: vendor.id,
        ledgerPartyId,
      });
    const run = await insertWithShortcode(ctx.db, "run", {
      ledgerPartyId: owner.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic member",
      actorEmail: "member@example.test",
      actorLedgerPartyShortcode: owner.shortcode,
      actorLedgerPartyName: owner.name,
      actorLedgerPartyKind: owner.kind,
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      trigger: "manual",
      status: "failed",
    });

    /** One retained related Email of the owner. */
    const message = async (key: string) => {
      const checksum = "a".repeat(64);
      const [original] = await q
        .insert(orderMail)
        .values({
          ledgerPartyId: owner.id,
          vendorId: vendor.id,
          rawChecksum: checksum,
        })
        .returning();
      const holder = await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: owner.id,
        mailboxId: "synthetic-scope-mailbox",
        messageId: key,
        checksum,
        classification: "related",
        status: "pending",
        orderMailId: original!.id,
      });
      return { id: holder.id, checksum, originalId: original!.id };
    };

    /** A Purchase the member imported, so its import claim names the member. */
    const importedPurchase = async (
      key: string,
      vendorAccountId: typeof vendorAccount.$inferSelect.id | null = null,
    ) => {
      const row = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: vendorAccountId ? key : null,
        vendorAccountId,
      });
      const [claim] = await q
        .insert(importSourceClaim)
        .values({
          ledgerPartyId: owner.id,
          kind: "mail_message",
          externalKey: `gmail:synthetic-scope-mailbox:${key}`,
          checksum: "a".repeat(64),
          firstRunId: run.id,
          lastRunId: run.id,
        })
        .returning();
      await q.insert(importSourceOrder).values({
        sourceClaimId: claim!.id,
        orderKey: key,
        purchaseId: row.id,
        checksum: "a".repeat(64),
        outputFingerprint: "b".repeat(64),
      });
      return row;
    };

    const observe = async (
      mail: Awaited<ReturnType<typeof message>>,
      key: string,
      purchaseId: typeof purchaseTable.$inferSelect.id | null,
    ) => {
      const [row] = await q
        .insert(sourceOrderObservation)
        .values({
          ledgerPartyId: owner.id,
          emailId: mail.id,
          purchaseId,
          vendorId: vendor.id,
          orderKey: key,
          sourceKind: "mail_message",
          sourceExternalKey: `gmail:synthetic-scope-mailbox:${key}`,
          checksum: mail.checksum,
          contentFingerprint: "b".repeat(64),
          productBindings: [],
          extraction: {
            status: "ready",
            candidate: {
              orderId: key,
              orderedAt: "2026-10-01",
              merchant: "Synthetic scoped store",
              currency: "USD",
              printedGrandTotal: 10,
              lines: [
                { title: "Synthetic item", amount: 10, lineKind: "principal" },
              ],
              payments: [],
            },
          },
        })
        .returning();
      return row!;
    };

    const reimport = (observationId: string, purchaseId: string) =>
      q.insert(decision).values({
        channel: "assignment",
        kind: "set",
        subject: `purchaseEvent:${observationId}`,
        slot: "reimport-purchase:synthetic-prior",
        field: "reimport-purchase",
        value: {
          purchaseId,
          observationId,
          priorPurchaseId: crypto.randomUUID(),
        },
        actorKind: "member",
        actorId: ctx.actor.userId,
      });

    const link = async (
      mail: Awaited<ReturnType<typeof message>>,
      purchaseId: typeof purchaseTable.$inferSelect.id,
    ) => {
      const [event] = await q
        .insert(orderMailEvent)
        .values({
          orderMailId: mail.originalId,
          event: "placed",
          sourceKey: `synthetic-scope-${mail.id}`,
        })
        .returning();
      await publishEmailLinkDecision(
        ctx.db,
        {
          eventId: event!.id,
          purchaseId,
          decision: "linked",
          evidenceChecksum: mail.checksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "agent",
          emailId: mail.id,
        },
        "automatic",
      );
    };

    return {
      owner,
      other,
      third,
      account,
      message,
      importedPurchase,
      observe,
      reimport,
      link,
    };
  }

  /** How an Email reaches the Purchase its import check reads. */
  const routes = ["accepted", "reimport", "link"] as const;

  /** One Email supplied by `route`, beside a sibling Email with its own order. */
  async function supplied(route: (typeof routes)[number]) {
    const home = await household();
    const ownAccount = await home.account(home.owner.id);
    const otherAccount = await home.account(home.other.id);
    const target = await home.importedPurchase("SYN-TARGET", ownAccount.id);
    const mail = await home.message("synthetic-target");
    const sibling = await home.message("synthetic-sibling");
    const siblingOrder = await home.importedPurchase("SYN-SIBLING");
    await home.observe(sibling, "SYN-SIBLING", siblingOrder.id);
    if (route === "accepted") await home.observe(mail, "SYN-TARGET", target.id);
    if (route === "reimport") {
      const observation = await home.observe(mail, "SYN-TARGET", null);
      await home.reimport(observation.id, target.id);
    }
    if (route === "link") await home.link(mail, target.id);
    // The link projection is itself an input and would mask a missing path.
    await getDb(ctx.db).delete(emailPurchaseLink);
    await drain();
    expect(await imported(mail.id)).toBe("pass");
    expect(await imported(sibling.id)).toBe("pass");
    return { ...home, ownAccount, otherAccount, target, mail, sibling };
  }

  it("keeps a routine edit of an imported Purchase off every Email", async () => {
    const { target } = await supplied("accepted");
    await executeEntityAs(
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
      "update",
      {
        entity: "purchase",
        id: parseShortcodeFor("purchase", target.shortcode),
        data: { notes: "Synthetic routine note" },
      },
    );
    expect(await drain()).toEqual(only());
  });

  it("resolves a mailbox past the target limit to the affected Email", async () => {
    const { target, mail, owner, third, ownAccount } =
      await supplied("accepted");
    for (let index = 0; index < 260; index++)
      await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: owner.id,
        mailboxId: "synthetic-scope-mailbox",
        messageId: `synthetic-bulk-${index}`,
        checksum: "c".repeat(64),
        classification: "unrelated",
        status: "completed",
      });
    await drain();
    const q = getDb(ctx.db);
    await q
      .update(purchaseTable)
      .set({ notes: "Synthetic routine note" })
      .where(eq(purchaseTable.id, target.id));
    expect(await drain()).toEqual(only());
    await q
      .update(purchaseTable)
      .set({ purchaserOverrideId: third.id })
      .where(eq(purchaseTable.id, target.id));
    expect(await drain()).toEqual(only(mail.id));
    expect(await imported(mail.id)).toBe("gap");
    await q
      .update(purchaseTable)
      .set({ purchaserOverrideId: null })
      .where(eq(purchaseTable.id, target.id));
    await drain();
    await q
      .update(vendorAccount)
      .set({ ledgerPartyId: third.id })
      .where(eq(vendorAccount.id, ownAccount.id));
    expect(await drain()).toEqual(only(mail.id));
    expect(await imported(mail.id)).toBe("gap");
  }, 60_000);

  it.each(routes)(
    "refreshes only the Email a Purchase supplies by %s",
    async (route) => {
      const f = await supplied(route);
      const { target, mail, third, ownAccount, otherAccount } = f;
      const q = getDb(ctx.db);
      const editPurchase = (
        values: Partial<typeof purchaseTable.$inferInsert>,
      ) =>
        q
          .update(purchaseTable)
          .set(values)
          .where(eq(purchaseTable.id, target.id));
      const settles = async (state: "pass" | "gap") => {
        // Purchase writers may republish link rows; measure the direct path.
        await q.delete(emailPurchaseLink);
        expect(await drain()).toEqual(only(mail.id));
        expect(await imported(mail.id)).toBe(state);
      };

      await editPurchase({ purchaserOverrideId: third.id });
      await settles("gap");
      await editPurchase({ purchaserOverrideId: null });
      await settles("pass");

      await editPurchase({ vendorAccountId: otherAccount.id });
      await settles("gap");
      await editPurchase({ vendorAccountId: ownAccount.id });
      await settles("pass");

      const ownedBy = (ledgerPartyId: typeof third.id) =>
        q
          .update(vendorAccount)
          .set({ ledgerPartyId })
          .where(eq(vendorAccount.id, ownAccount.id));
      await ownedBy(third.id);
      await settles("gap");
      await ownedBy(f.owner.id);
      await settles("pass");

      await deletePurchases(
        ctx.db,
        [parseShortcodeFor("purchase", target.shortcode)],
        ctx.actor,
      );
      await settles("gap");
      await restoreFoldedPurchases(ctx.db, {
        purchaseIds: [target.id],
        redirects: [],
        expenseIds: [],
        now: new Date(),
      });
      await settles("pass");
    },
  );

  it.each(routes)(
    "follows a Purchase supplied by %s to its merge survivor",
    async (route) => {
      const { target, mail, third, importedPurchase, otherAccount } =
        await supplied(route);
      const q = getDb(ctx.db);
      const survivor = await importedPurchase("SYN-SURVIVOR");
      const last = await importedPurchase("SYN-LAST");
      const merge = async (
        keep: { shortcode: string },
        gone: { shortcode: string },
      ) => {
        await mergePurchases(
          ctx.db,
          {
            keepId: parseShortcodeFor("purchase", keep.shortcode),
            mergeIds: [parseShortcodeFor("purchase", gone.shortcode)],
          },
          ctx.actor,
        );
      };
      await drain();
      await merge(survivor, target);
      await q.delete(emailPurchaseLink);
      expect(await drain()).toEqual(only(mail.id));
      expect(await imported(mail.id)).toBe("pass");

      // The evidence still names the absorbed Purchase.
      await q
        .update(purchaseTable)
        .set({ purchaserOverrideId: third.id })
        .where(eq(purchaseTable.id, survivor.id));
      expect(await drain()).toEqual(only(mail.id));
      expect(await imported(mail.id)).toBe("gap");
      await q
        .update(purchaseTable)
        .set({ purchaserOverrideId: null, vendorAccountId: otherAccount.id })
        .where(eq(purchaseTable.id, survivor.id));
      await drain();
      expect(await imported(mail.id)).toBe("gap");
      await q
        .update(vendorAccount)
        .set({ deletedAt: new Date() })
        .where(eq(vendorAccount.id, otherAccount.id));
      expect(await drain()).toEqual(only(mail.id));
      expect(await imported(mail.id)).toBe("pass");

      // A later merge repoints the first redirect past the Purchase it retires.
      await q
        .update(purchaseTable)
        .set({ purchaserOverrideId: third.id })
        .where(eq(purchaseTable.id, last.id));
      expect(await drain()).toEqual(only());
      await merge(last, survivor);
      await q.delete(emailPurchaseLink);
      expect(await drain()).toEqual(only(mail.id));
      expect(await imported(mail.id)).toBe("gap");
    },
  );

  it("refreshes the Email whose accepted order, reimport or link changes", async () => {
    const home = await household();
    const order = await home.importedPurchase("SYN-NEW");
    const [accepted, reimported, linked, moved] = [
      await home.message("synthetic-accepted"),
      await home.message("synthetic-reimported"),
      await home.message("synthetic-linked"),
      await home.message("synthetic-moved"),
    ];
    const pending = await home.observe(reimported, "SYN-REIMPORT", null);
    await drain();
    for (const mail of [accepted, reimported, linked, moved])
      expect(await imported(mail.id)).toBe("gap");

    const observation = await home.observe(accepted, "SYN-NEW", order.id);
    expect(await drain()).toEqual(only(accepted.id));
    expect(await imported(accepted.id)).toBe("pass");

    // Rebinding an observation refreshes the Email it left, too.
    await getDb(ctx.db)
      .update(sourceOrderObservation)
      .set({ emailId: moved.id })
      .where(eq(sourceOrderObservation.id, observation.id));
    expect(await drain()).toEqual(only(accepted.id, moved.id));
    expect(await imported(accepted.id)).toBe("gap");
    expect(await imported(moved.id)).toBe("pass");

    await home.reimport(pending.id, order.id);
    expect(await drain()).toEqual(only(reimported.id));
    expect(await imported(reimported.id)).toBe("pass");

    await home.link(linked, order.id);
    expect(await drain()).toEqual(only(linked.id));
    expect(await imported(linked.id)).toBe("pass");
    await retractAutomaticEmailLinks(ctx.db, {
      emailId: linked.id,
      evidenceChecksum: linked.checksum,
      decidedByUserId: ctx.actor.userId,
    });
    expect(await drain()).toEqual(only(linked.id));
    expect(await imported(linked.id)).toBe("gap");
  });

  it("refreshes only history-deferred Emails when historical mail import toggles", async () => {
    const home = await household();
    const deferred = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: home.owner.id,
      mailboxId: "synthetic-scope-mailbox",
      messageId: "synthetic-deferred",
      checksum: "d".repeat(64),
      classification: "uncertain",
      classificationReason: BROAD_MAIL_DEFERRED_REASON,
      status: "pending",
    });
    const sibling = await home.message("synthetic-non-deferred");
    await drain();
    expect(await checksOf(deferred.id)).toMatchObject({
      email_relevance_undecided: "not_applicable",
      email_original_missing: "not_applicable",
    });

    await setHistoricalMailImport(ctx.db, true);
    expect(await drain()).toEqual(only(deferred.id));
    expect(await checksOf(deferred.id)).toMatchObject({
      email_relevance_undecided: "gap",
      email_original_missing: "gap",
    });

    // No-op toggle and unrelated mailbox toggle leave Emails untouched.
    await setHistoricalMailImport(ctx.db, true);
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-scope-mailbox",
      enabled: true,
    });
    expect(await drain()).toEqual(only());

    await setHistoricalMailImport(ctx.db, false);
    expect(await drain()).toEqual(only(deferred.id));
    expect(await checksOf(deferred.id)).toMatchObject({
      email_relevance_undecided: "not_applicable",
      email_original_missing: "not_applicable",
    });
    expect(sibling.id).not.toBe(deferred.id);
  });

  it("escalates historical mail import toggle to an Email quality sweep past 250 deferred Emails", async () => {
    const home = await household();
    for (let index = 0; index < 251; index++)
      await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: home.owner.id,
        mailboxId: "synthetic-scope-mailbox",
        messageId: `synthetic-deferred-bulk-${index}`,
        checksum: "d".repeat(64),
        classification: "uncertain",
        classificationReason: BROAD_MAIL_DEFERRED_REASON,
        status: "pending",
      });
    await drain();
    queue.messages.length = 0;

    await setHistoricalMailImport(ctx.db, true);
    expect(
      (await readCapturedWrites(ctx.db, 50)).filter(
        (row) => row.table === "Email",
      ),
    ).toEqual([]);
    expect((await readDerivedQueue(ctx.db)).sweeps).toEqual([
      expect.objectContaining({ target: "email.dataQuality" }),
    ]);
    expect(queue.messages).toContainEqual(
      expect.objectContaining({
        kind: "derived_target_sweep",
        target: "email.dataQuality",
      }),
    );
  }, 60_000);

  it("refreshes both Emails when a carried purchase link moves or loses its original", async () => {
    const home = await household();
    const q = getDb(ctx.db);
    const order = await home.importedPurchase("SYN-CARRIED");
    const first = await home.message("synthetic-carried-first");
    const second = await home.message("synthetic-carried-second");
    const sibling = await home.message("synthetic-carried-sibling");
    const [event] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: first.originalId,
        event: "placed",
        sourceKey: `synthetic-carried-${first.id}`,
      })
      .returning();
    const published = await publishEmailLinkDecision(
      ctx.db,
      {
        eventId: event!.id,
        purchaseId: order.id,
        decision: "linked",
        evidenceChecksum: first.checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: null,
        emailId: first.id,
      },
      "member",
    );
    // Member links outlive their event.
    await q.delete(orderMailEvent).where(eq(orderMailEvent.id, event!.id));
    await q.delete(emailPurchaseLink);
    await drain();
    expect(await imported(first.id)).toBe("pass");
    expect(await imported(second.id)).toBe("gap");

    // Moving the OrderMail itself to another Email refreshes both Emails, and a
    // subsequent Purchase edit refreshes only the Email now holding it.
    await q
      .update(email)
      .set({ orderMailId: null })
      .where(eq(email.id, first.id));
    await q
      .update(email)
      .set({ orderMailId: first.originalId })
      .where(eq(email.id, second.id));
    await q.delete(emailPurchaseLink);
    expect(await drain()).toEqual(only(first.id, second.id));
    expect(await imported(first.id)).toBe("gap");
    expect(await imported(second.id)).toBe("pass");

    await q
      .update(purchaseTable)
      .set({ purchaserOverrideId: home.third.id })
      .where(eq(purchaseTable.id, order.id));
    expect(await drain()).toEqual(only(second.id));
    expect(await imported(second.id)).toBe("gap");
    expect(sibling.id).not.toBe(second.id);

    // Move the original back so first holds first.originalId and second holds second.originalId.
    await q
      .update(email)
      .set({ orderMailId: second.originalId })
      .where(eq(email.id, second.id));
    await q
      .update(email)
      .set({ orderMailId: first.originalId })
      .where(eq(email.id, first.id));
    await q
      .update(purchaseTable)
      .set({ purchaserOverrideId: null })
      .where(eq(purchaseTable.id, order.id));
    await drain();

    // Appending a replacement Decision in the same slot with another Email's
    // originalId refreshes both the prior Email and the new Email end-to-end.
    const [priorRow] = await q
      .select()
      .from(decision)
      .where(eq(decision.id, published.id));
    const [replaced] = await q
      .insert(decision)
      .values({
        channel: priorRow!.channel,
        kind: priorRow!.kind,
        subject: priorRow!.subject,
        slot: priorRow!.slot,
        field: priorRow!.field,
        value: {
          ...(priorRow!.value as Record<string, unknown>),
          originalId: second.originalId,
        },
        other: null,
        actorKind: priorRow!.actorKind,
        actorId: priorRow!.actorId,
      })
      .returning();
    expect(await drain()).toEqual(only(first.id, second.id));
    expect(await imported(first.id)).toBe("gap");
    expect(await imported(second.id)).toBe("pass");

    // Capture must retain previous value.originalId so deletes reach the Email
    // even when no sibling Decision or OrderMailEvent survives.
    expect(derivedCaptureTables().get("Decision")?.previous).toContain(
      "value.originalId",
    );

    const resolveTargets = async (
      key: "dataQuality" | "emailProjection",
      write: DerivedWrite,
    ) => {
      const rule = storedDerived("email", key)!;
      const targets = await Promise.all(
        writtenInputs(rule, write).map((input) =>
          resolveInputTargets(ctx.db, rule, input, write, 20),
        ),
      );
      return [...new Set(targets.flat())].sort();
    };

    // The email projection also reaches the Email now holding the original
    // alongside value.emailId (which still names the prior Email).
    expect(
      await resolveTargets("emailProjection", {
        table: "Decision",
        ids: [replaced!.id],
        columns: ["value"],
      }),
    ).toEqual([first.id, second.id].sort());

    // Deleting the link Decisions when their event is gone still reaches the
    // Email via previous value.originalId.
    await q.delete(decision).where(eq(decision.id, priorRow!.id));
    await q.delete(decision).where(eq(decision.id, replaced!.id));
    expect(
      await resolveTargets("dataQuality", {
        table: "Decision",
        ids: [replaced!.id],
        columns: [],
        created: true,
        previous: { "value.originalId": [second.originalId] },
      }),
    ).toEqual([second.id]);
  });

  it("does not refresh Email data quality when EmailClassificationObservation changes", async () => {
    const home = await household();
    const mail = await home.message("synthetic-classification-obs");
    await drain();

    await getDb(ctx.db).insert(emailClassificationObservation).values({
      emailId: mail.id,
      checksum: mail.checksum,
      classification: "related",
      stage: "rule",
      application: "observed",
    });
    expect(await drain()).toEqual(only());
    expect(derivedCaptureTables().has("EmailClassificationObservation")).toBe(
      false,
    );
  });
});

/**
 * Stored status comes from the TS core. The `dataStatus` filter and
 * `entity.records` derive status in SQL from published check states, so it
 * must agree with the TS core on every combination of suggestion, kind and
 * state.
 */
describe("quality status: TS and SQL agree", () => {
  const ctx = withTestDb();
  const states = [
    "not_applicable",
    "satisfied",
    "gap",
    "excepted",
  ] as const satisfies readonly QualityTerm["state"][];

  /** A deterministic spread of term sets: empty, single and mixed records. */
  const cases = (): QualityTerm[][] => {
    let seed = 7;
    const next = (length: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % length;
    };
    const result: QualityTerm[][] = [[]];
    for (let index = 0; index < 160; index++) {
      result.push(
        Array.from({ length: 1 + next(4) }, () => ({
          assessed: next(2) === 0,
          defect: next(3) === 0,
          state: states[next(states.length)]!,
        })),
      );
    }
    return result;
  };

  it("computes the same status for every term set", async () => {
    const all = cases();
    const rows = sql.join(
      all.map((terms, index) => {
        const sqlTerms = terms.map((term) => ({
          ...term,
          state: sql.raw(String(qualityStateCode[term.state])),
        }));
        return sql`SELECT ${index} AS "index", ${statusFromStates(sqlTerms)} AS "status"`;
      }),
      sql` UNION ALL `,
    );
    const result = z
      .array(
        z.object({
          index: z.coerce.number(),
          status: z.string(),
        }),
      )
      .parse(await unwrapDb(ctx.db).execute(rows, "objects"));
    expect(result).toHaveLength(all.length);
    for (const row of result) {
      expect({ index: row.index, status: row.status }).toEqual({
        index: row.index,
        status: qualityStatusOf(all[row.index]!),
      });
    }
  });
});
