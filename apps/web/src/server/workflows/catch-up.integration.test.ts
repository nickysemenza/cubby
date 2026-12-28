import { entitySchema } from "@cubby/schemas/entity";
import {
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { eq, inArray, sql } from "drizzle-orm";
import { Client } from "pg";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { identityPairKey } from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import * as splitRepo from "~/domains/financial-transaction/server/repo/split-order-payments";
import {
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { dirtyUnsettledEmailsForLinkedShipmentsPage } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import {
  emailPurchaseLink,
  emailTrackingRef,
  needsYouQuestion,
  orderMailEvent,
  shipment,
  shipmentObservation,
  shopOrder,
} from "~/server/db/schema";

import { discoverPurchases } from "./catch-up";

// A client binds `query` when it connects, so record before the pool opens.
const statements: { text: string; values: unknown[] }[] = [];
let recording = false;
const query = Client.prototype.query;
const statementSchema = z.object({
  text: z.string(),
  values: z.array(z.unknown()).optional(),
});
Object.assign(Client.prototype, {
  query(this: Client, ...args: unknown[]) {
    const statement = statementSchema.safeParse(args[0]).data;
    if (recording && statement)
      statements.push({
        text: statement.text,
        values:
          statement.values ?? z.array(z.unknown()).catch([]).parse(args[1]),
      });
    return Reflect.apply(query, this, args);
  },
});

const WATERMARK = "purchase-discovery-watermark";
const DAY_MS = 86_400_000;
const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY_MS).toISOString();

describe("purchase discovery sweep", () => {
  const ctx = withTestDb();

  const watermark = async () => {
    const [row] = await getDb(ctx.db)
      .select({ payload: observabilitySnapshot.payload })
      .from(observabilitySnapshot)
      .where(eq(observabilitySnapshot.key, WATERMARK));
    return z
      .object({
        lastSweepAt: z.string(),
        lastFullVerificationAt: z.string(),
        incomplete: z.boolean().default(false),
      })
      .optional()
      .parse(row?.payload);
  };

  /** The last sweep ended a day ago; the weekly one is due only when `full`. */
  const startAfterSweep = async (full = false) => {
    const payload = {
      lastSweepAt: daysAgo(1),
      lastFullVerificationAt: daysAgo(full ? 8 : 2),
    };
    await getDb(ctx.db)
      .insert(observabilitySnapshot)
      .values({ key: WATERMARK, payload, computedAt: new Date() })
      .onConflictDoUpdate({
        target: observabilitySnapshot.key,
        set: { payload },
      });
    return payload;
  };

  /** Nothing carries a recent timestamp, as after a quiet day or raw SQL. */
  const age = () =>
    withTransaction(ctx.db, async (tx) => {
      // The generic Brand's trigger refuses any other update.
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      for (const [table, column] of [
        ["Email", "updatedAt"],
        ["Email", "projectionComputedAt"],
        ["Expense", "updatedAt"],
        ["FinancialTransaction", "updatedAt"],
        ["FinancialTransactionAllocation", "updatedAt"],
        ["LedgerTransfer", "updatedAt"],
        ["Product", "updatedAt"],
        ["Purchase", "updatedAt"],
        ["Run", "updatedAt"],
        ["Shipment", "updatedAt"],
        ["ShipmentSourceCapture", "createdAt"],
        ["ShopOrder", "updatedAt"],
        ["Vendor", "updatedAt"],
      ] as const)
        await tx.execute(
          sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column)} = now() - interval '30 days'`,
        );
    });

  const sweep = async () => {
    let cursor: Parameters<typeof discoverPurchases>[1] = null;
    for (let pages = 0; pages < 50; pages += 1) {
      const page = await discoverPurchases(ctx.db, cursor, {
        deadline: new Date(Date.now() + 25_000),
        signal: new AbortController().signal,
        fence: async () => {},
        renew: async () => true,
        fenced: async (work) => work(ctx.db),
      });
      if (page.done) return;
      cursor = page.cursor;
    }
    throw new Error("The sweep did not end.");
  };

  const parcel = async (tracking: string, purchaseId: string | null) => {
    const { shipmentIds } = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: `https://carrier.example/track/${tracking}`,
          externalKey: tracking,
          capturedAt: "2026-07-01T12:00:00Z",
          content: `Tracking ${tracking} in transit`,
        },
        purchaseId: purchaseId
          ? parseShortcodeFor("purchase", purchaseId)
          : null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: tracking,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: tracking,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: `${tracking}:transit`,
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-01" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: tracking,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [row] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.shortcode, shipmentIds[0]!));
    return row!;
  };

  const unsettledMail = async (
    ledgerPartyId: LedgerPartyId,
    messageId: string,
    number: string,
    ref: string | null = number,
  ) => {
    const mail = await insert(ctx.db, "email", {
      mailboxId: "synthetic",
      messageId,
      sender: "ship@carrier.example",
      subject: "Parcel notice",
      receivedAt: new Date("2026-07-02T12:00:00Z"),
      classification: "related",
      status: "unsettled",
      checksum: messageId,
      ledgerPartyId,
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "Email" SET status = ${emailStatus.enum.unsettled}, "trackingKeys" = ${JSON.stringify([{ number, carrier: null }])}::jsonb WHERE id = ${mail.id}::uuid`,
    );
    if (ref)
      await getDb(ctx.db)
        .insert(emailTrackingRef)
        .values({ emailId: mail.id, normalizedNumber: ref });
    return mail;
  };

  it.each([{ full: false }, { full: true }])(
    "links late evidence whose rows carry no recent updatedAt (full: $full)",
    async ({ full }) => {
      const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const db = getDb(ctx.db);
      const own = { vendorId: vendor.id, purchaserOverrideId: party.id };

      // A parcel its Email already names gains its Purchase through raw SQL.
      const box = await parcel("SYNTHETIC-PARCEL-1", null);
      const notice = await unsettledMail(
        party.id,
        "notice",
        "SYNTHETIC-PARCEL-1",
        "SYNTHETICPARCEL1",
      );
      const bought = await insert(ctx.db, "purchase", {
        ...own,
        date: "2026-07-01",
      });
      await db.execute(
        sql`UPDATE "Shipment" SET "purchaseId" = ${bought.id}::uuid WHERE id = ${box.id}::uuid`,
      );

      // An unlinked Shop order meets a late Purchase.
      const lead = await insert(ctx.db, "shopOrder", {
        ledgerPartyId: party.id,
        vendorId: vendor.id,
        shopOrderId: "synthetic-lead",
        source: "email",
        displayName: "Synthetic order lead",
        placedAt: new Date("2026-08-10T19:00:00Z"),
        total: 7_300n,
        currency: "USD",
        rawPayload: {},
      });
      const late = await insert(ctx.db, "purchase", {
        ...own,
        date: "2026-08-10",
        statedTotal: 7_300n,
      });

      // A `delivered` Email arrives after its order's parcel.
      const orderId = "SYN-DELIVERED-1";
      const order = await insert(ctx.db, "purchase", {
        ...own,
        orderId,
        date: "2026-07-01",
      });
      const open = await parcel("SYNTHETIC-PARCEL-2", order.shortcode);
      const delivered = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        vendorId: vendor.id,
        messageId: "delivered",
        checksum: "d".repeat(64),
        subject: `Your order ${orderId} was delivered`,
        receivedAt: new Date("2026-07-03T12:00:00Z"),
        bodyText: `Order ${orderId} has been delivered. Tracking number: SYNTHETIC-PARCEL-2`,
      });
      const [event] = await db
        .insert(orderMailEvent)
        .values({
          orderMailId: delivered.id,
          event: "delivered",
          orderId,
          sourceKey: "synthetic:delivered",
        })
        .returning();
      await publishEmailLinkDecision(ctx.db, {
        emailId: delivered.emailId,
        eventId: event!.id,
        purchaseId: order.id,
        decision: "linked",
        evidenceChecksum: delivered.rawChecksum,
        proposedBy: "agent",
        decidedByUserId: ctx.actor.userId,
      });

      const state = async () => ({
        noticeLinks: (
          await db
            .select({ id: emailPurchaseLink.purchaseId })
            .from(emailPurchaseLink)
            .where(eq(emailPurchaseLink.emailId, notice.id))
        ).map((row) => row.id),
        lead: (
          await db
            .select({ id: shopOrder.linkedPurchaseId })
            .from(shopOrder)
            .where(eq(shopOrder.id, lead.id))
        )[0]?.id,
        delivered: (
          await db
            .select({ event: shipmentObservation.event })
            .from(shipmentObservation)
            .where(eq(shipmentObservation.shipmentId, open.id))
        ).some((row) => row.event.kind === "delivered"),
      });
      await age();
      expect(await state()).toEqual({
        noticeLinks: [],
        lead: null,
        delivered: false,
      });
      await startAfterSweep(full);
      await sweep();
      expect(await state()).toEqual({
        noticeLinks: [bought.id],
        lead: late.id,
        delivered: true,
      });
    },
  );

  it.each([{ full: false }, { full: true }])(
    "asks about a new charge that repeats a long-unchanged one (full: $full)",
    async ({ full }) => {
      const { party } = await memberImportWorld(ctx.db, ctx.actor);
      const account = await insert(ctx.db, "financialAccount", {
        name: "Synthetic card",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: party.id,
      });
      const charge = {
        accountId: account.id,
        kind: "purchase",
        status: "posted",
        amount: 9_100n,
        postedDate: "2026-07-01",
        transactionDate: "2026-07-01",
        merchant: "Synthetic bookshop",
        proofTier: "proven",
      } as const;
      const old = await insert(ctx.db, "financialTransaction", charge);
      await age();
      const copy = await insert(ctx.db, "financialTransaction", charge);
      await startAfterSweep(full);
      await sweep();
      expect(
        await getDb(ctx.db)
          .select({ dedupeKey: needsYouQuestion.dedupeKey })
          .from(needsYouQuestion),
      ).toEqual([
        {
          dedupeKey: `duplicate:twin:${identityPairKey("financialTransaction", old.id, copy.id)}`,
        },
      ]);
    },
  );

  it.each([{ full: false }, { full: true }])(
    "retries a refused candidate next sweep though nothing changed (full: $full)",
    async ({ full }) => {
      const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const order = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-07-01",
      });
      await age();
      const before = await startAfterSweep(full);
      const group = {
        id: order.id,
        shortcode: order.shortcode,
        donors: [],
      };
      const spy = vi.spyOn(splitRepo, "splitOrderPayments");
      try {
        // The full sweep runs every phase, so only it needs no change here.
        if (!full)
          await getDb(ctx.db).execute(
            sql`UPDATE "Purchase" SET "updatedAt" = now()`,
          );
        spy.mockImplementation(async (_db, id) => {
          if (id) throw new Error("Synthetic conflict");
          return [group];
        });
        await sweep();
        await age();
        const held = await watermark();
        expect(held?.lastSweepAt).toBe(before.lastSweepAt);
        // The weekly cadence advances whether or not a candidate was refused.
        expect(
          Date.parse(held!.lastFullVerificationAt) >
            Date.parse(before.lastFullVerificationAt),
        ).toBe(full);

        // No table changed since, yet the next sweep tries again.
        spy.mockReset().mockResolvedValue([]);
        await sweep();
        expect(spy).toHaveBeenCalled();
        const settled = await watermark();
        expect(Date.parse(settled!.lastSweepAt)).toBeGreaterThan(
          Date.parse(before.lastSweepAt),
        );

        // Nothing is left to retry, so an idle sweep skips the phase.
        spy.mockClear();
        await sweep();
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("resumes a cursor a build without the retry flag wrote", async () => {
    const before = await startAfterSweep();
    const sweepStartedAt = new Date().toISOString();
    const page = await discoverPurchases(
      ctx.db,
      {
        phase: "refunds",
        after: null,
        financeAfter: null,
        sweepStartedAt,
        watermarkAt: before.lastSweepAt,
        fullVerification: false,
      },
      {
        deadline: new Date(Date.now() + 25_000),
        signal: new AbortController().signal,
        fence: async () => {},
        renew: async () => true,
        fenced: async (work) => work(ctx.db),
      },
    );
    expect(page).toEqual({ cursor: null, done: true });
    expect(await watermark()).toEqual({
      ...before,
      lastSweepAt: sweepStartedAt,
      incomplete: false,
    });
  });

  it("finds an Email by number however either side prints it", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const link = async (trackingNumber: string) => {
      const bought = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-07-01",
      });
      const box = await parcel(trackingNumber, null);
      await getDb(ctx.db).execute(
        sql`UPDATE "Shipment" SET "purchaseId" = ${bought.id}::uuid, "trackingNumber" = ${trackingNumber} WHERE id = ${box.id}::uuid`,
      );
    };
    const usps = "9400111899223100001234";
    await link(usps);
    await link("SHORT7");
    await link("SYNTHETIC-9");
    await link("SYNTHETIC-10");
    const found = [
      // Stored before USPS routing prefixes were dropped.
      await unsettledMail(party.id, "routed", `42094110${usps}`),
      // Too short to be stored as a ref.
      await unsettledMail(party.id, "short", "short7", null),
    ];
    // Equal without punctuation, but not the same printed number.
    await unsettledMail(party.id, "punctuated", "SYNTHETIC9", "SYNTHETIC9");
    // Keys written without their ref wait for the weekly sweep.
    const unindexed = await unsettledMail(
      party.id,
      "unindexed",
      "SYNTHETIC-10",
      null,
    );
    const ids = async (trackingRefsOnly: boolean) =>
      (
        await dirtyUnsettledEmailsForLinkedShipmentsPage(ctx.db, null, {
          trackingRefsOnly,
        })
      ).emailIds;
    const sorted = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
    expect(await ids(true)).toEqual(sorted(found));
    expect(await ids(false)).toEqual(sorted([...found, unindexed]));
  });

  it("reads no whole Email or Run table on an idle sweep", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const bought = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-07-01",
    });
    await parcel("SYNTHETIC-PARCEL-3", bought.shortcode);
    await getDb(ctx.db).execute(sql`
      WITH rows AS MATERIALIZED (
        SELECT g, gen_random_uuid() AS id, 'EML-P' || lpad(g::text, 5, '0') AS code
        FROM generate_series(1, 3000) AS g
      ), identity AS (
        INSERT INTO "Entity" (id, kind, shortcode) SELECT id, ${entitySchema.enum.email}, code FROM rows
      )
      INSERT INTO "Email" (id, shortcode, "ledgerPartyId", "mailboxId", "messageId", checksum, status, subject, "receivedAt")
      SELECT id, code, ${party.id}::uuid, 'synthetic', 'bulk-' || g, 'bulk-' || g, ${emailStatus.enum.unsettled}, repeat('Synthetic ', 20), now() - g * interval '1 hour'
      FROM rows
    `);
    await getDb(ctx.db).execute(sql`
      WITH rows AS MATERIALIZED (
        SELECT g, gen_random_uuid() AS id, 'RUN-P' || lpad(g::text, 5, '0') AS code
        FROM generate_series(1, 3000) AS g
      ), identity AS (
        INSERT INTO "Entity" (id, kind, shortcode) SELECT id, ${entitySchema.enum.run}, code FROM rows
      )
      INSERT INTO "Run" (id, shortcode, trigger, purpose, status, "coordinatorModel", "actorUserId", "actorName", "actorEmail", "ledgerPartyId")
      SELECT id, code, ${runTrigger.enum.scheduled}, ${runPurpose.enum.background}, ${runStatus.enum.completed}, 'synthetic', ${ctx.actor.userId}, 'Synthetic', 'synthetic@example.test', ${party.id}::uuid
      FROM rows
    `);
    await age();
    await getDb(ctx.db).execute(sql`VACUUM ANALYZE`);
    await startAfterSweep();
    statements.length = 0;
    recording = true;
    try {
      await sweep();
    } finally {
      recording = false;
    }
    const reads = statements.filter(({ text }) =>
      /^\s*(?:select|with)\b[\s\S]*"(?:Email|Run)"/iu.test(text),
    );
    const node: ParseableSchema<PlanNode> = z.object({
      "Node Type": z.string(),
      "Relation Name": z.string().optional(),
      "Actual Loops": z.number(),
      Plans: z.lazy(() => z.array(node)).optional(),
    });
    const scans: string[] = [];
    const visit = (plan: PlanNode, text: string) => {
      if (
        plan["Node Type"] === "Seq Scan" &&
        plan["Actual Loops"] > 0 &&
        ["Email", "Run"].includes(plan["Relation Name"] ?? "")
      )
        scans.push(`${plan["Relation Name"]}: ${text.slice(0, 200)}`);
      for (const child of plan.Plans ?? []) visit(child, text);
    };
    const client = new Client({ connectionString: ctx.databaseUrl });
    await client.connect();
    try {
      for (const { text, values } of reads) {
        const { rows } = await client.query(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
          values,
        );
        const [plan] = z
          .array(z.object({ "QUERY PLAN": z.array(z.object({ Plan: node })) }))
          .parse(rows);
        visit(plan!["QUERY PLAN"][0]!.Plan, text);
      }
    } finally {
      await client.end();
    }
    expect(scans).toEqual([]);
    expect(reads.some(({ text }) => text.includes("EmailTrackingRef"))).toBe(
      true,
    );
  });

  const runSplitPackageSweep = async (scenario: {
    prefixCount: number;
    prefixKind: "reviewed_or_linked" | "unlinked";
    orderId: string;
    trackingPrefix: string;
    checksumChar: string;
    /** The Purchase has no order number: pkgA links by its checkout, pkgB only through pkgA. */
    chained?: boolean;
  }) => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);
    const fillerOrder =
      scenario.prefixKind === "reviewed_or_linked"
        ? await insert(ctx.db, "purchase", {
            vendorId: vendor.id,
            purchaserOverrideId: party.id,
            orderId: `${scenario.orderId}-FILLER`,
            date: "2026-07-01",
          })
        : null;

    const total = scenario.prefixCount + (scenario.chained ? 0 : 2);
    const pool: Array<{ id: typeof shipment.$inferSelect.id }> = [];
    for (let i = 0; i < total; i += 1) {
      const row = await insert(ctx.db, "shipment", {
        name: `Synthetic split pool ${i + 1}`,
        purpose: "incoming",
      });
      pool.push({ id: row.id });
    }
    pool.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const prefixRows = pool.slice(0, scenario.prefixCount);
    if (scenario.prefixKind === "reviewed_or_linked") {
      for (const [idx, row] of prefixRows.entries()) {
        await db
          .update(shipment)
          .set(
            idx % 2 === 0
              ? { purchaseAssociationReviewed: true }
              : { purchaseId: fillerOrder!.id },
          )
          .where(eq(shipment.id, row.id));
      }
    }

    let [pkgA, pkgB] = pool.slice(scenario.prefixCount);
    if (scenario.chained) {
      const { shipmentIds } = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: "https://carrier.example/track/synthetic",
            externalKey: "synthetic-chained",
            capturedAt: "2026-07-01T12:00:00Z",
            content: "Two synthetic parcels in transit",
          },
          purchaseId: null,
          shipments: ["A", "B"].map((label) => {
            const tracking = `${scenario.trackingPrefix}-${label}`;
            return {
              shipmentId: null,
              sourceShipmentKey: tracking,
              distinctPackageEvidence: null,
              carrierId: null,
              carrierName: "Synthetic Parcel Carrier",
              trackingNumber: tracking,
              extraTrackingNumbers: [],
              purpose: "incoming" as const,
              observations: [
                {
                  sourceEventKey: `${tracking}:transit`,
                  kind: "in_transit" as const,
                  time: { kind: "date" as const, value: "2026-07-01" },
                  timeBasis: "stated_event" as const,
                  rawStatus: "In transit",
                  location: null,
                  carrierId: null,
                  carrierName: "Synthetic Parcel Carrier",
                  trackingNumber: tracking,
                },
              ],
            };
          }),
        },
        ctx.actor,
      );
      [pkgA, pkgB] = await db
        .select({ id: shipment.id })
        .from(shipment)
        .where(inArray(shipment.shortcode, shipmentIds))
        .orderBy(shipment.trackingNumber);
    }
    if (!pkgA || !pkgB) throw new Error("Expected two packages");
    await db
      .update(shipment)
      .set({ orderId: scenario.orderId })
      .where(inArray(shipment.id, [pkgA.id, pkgB.id]));

    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      purchaserOverrideId: party.id,
      orderId: scenario.chained ? null : scenario.orderId,
      date: "2026-07-01",
    });
    if (scenario.chained) {
      const checkout = await insert(ctx.db, "shopOrder", {
        ledgerPartyId: party.id,
        vendorId: vendor.id,
        shopOrderId: `${scenario.orderId.toLowerCase()}-checkout`,
        source: "email",
        displayName: "Synthetic checkout",
        placedAt: new Date("2026-07-01T12:00:00Z"),
        total: 1_000n,
        currency: "USD",
        rawPayload: {},
        linkedPurchaseId: order.id,
      });
      // Only pkgA's own capture names the checkout.
      await db.execute(sql`
        WITH copied AS (
          INSERT INTO "ShipmentSourceCapture"
            (id, "sourceKey", checksum, source, "shopOrderId", "actorUserId")
          SELECT gen_random_uuid(), 'synthetic-checkout', checksum, source,
            ${checkout.id}::uuid, "actorUserId"
          FROM "ShipmentSourceCapture"
          RETURNING id
        )
        INSERT INTO "ShipmentObservationCapture"
          (id, "observationId", "captureId", "firstSeenAt", "lastSeenAt")
        SELECT gen_random_uuid(), seen.id, copied.id, now(), now() FROM "ShipmentObservation" seen, copied
        WHERE seen."shipmentId" = ${pkgA.id}::uuid`);
    }
    const delivered = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
      messageId: `msg-${scenario.orderId.toLowerCase()}`,
      checksum: scenario.checksumChar.repeat(64),
      subject: `Your order ${scenario.orderId} was delivered`,
      receivedAt: new Date("2026-07-03T12:00:00Z"),
      bodyText: `Order ${scenario.orderId} has been delivered.`,
    });
    const [event] = await db
      .insert(orderMailEvent)
      .values({
        orderMailId: delivered.id,
        event: "delivered",
        orderId: scenario.orderId,
        sourceKey: `${scenario.orderId.toLowerCase()}:delivered`,
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      emailId: delivered.emailId,
      eventId: event!.id,
      purchaseId: order.id,
      decision: "linked",
      evidenceChecksum: delivered.rawChecksum,
      proposedBy: "agent",
      decidedByUserId: ctx.actor.userId,
    });

    await sweep();

    const linkedRows = await db
      .select({ id: shipment.id, purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(inArray(shipment.id, [pkgA.id, pkgB.id]));
    const byId = new Map(linkedRows.map((row) => [row.id, row.purchaseId]));
    const deliveredObs = (
      await db
        .select({
          shipmentId: shipmentObservation.shipmentId,
          event: shipmentObservation.event,
        })
        .from(shipmentObservation)
        .where(inArray(shipmentObservation.shipmentId, [pkgA.id, pkgB.id]))
    ).filter((row) => row.event.kind === "delivered");

    return {
      orderId: order.id,
      pkgAPurchaseId: byId.get(pkgA.id),
      pkgBPurchaseId: byId.get(pkgB.id),
      deliveredObs,
    };
  };

  it("links both unlinked packages before evaluating delivered mail after 50+ reviewed or linked Shipments", async () => {
    const res = await runSplitPackageSweep({
      // 99 unrelated reviewed/linked rows place pkgA at index 99 (end of page 2)
      // and pkgB at index 100 (start of page 3) under a combined 50-row Shipment scan.
      prefixCount: 99,
      prefixKind: "reviewed_or_linked",
      orderId: "SYN-SPLIT-REVIEWED-1",
      trackingPrefix: "SYN-SPLIT-REV",
      checksumChar: "e",
    });
    expect(res.pkgAPurchaseId).toBe(res.orderId);
    expect(res.pkgBPurchaseId).toBe(res.orderId);
    expect(res.deliveredObs).toEqual([]);
  });

  it("links both unlinked packages across an unlinked page boundary before evaluating delivered mail", async () => {
    const res = await runSplitPackageSweep({
      // 49 unrelated unlinked rows place pkgA at index 49 (end of unlinked page 1)
      // and pkgB at index 50 (start of unlinked page 2).
      prefixCount: 49,
      prefixKind: "unlinked",
      orderId: "SYN-SPLIT-UNLINKED-1",
      trackingPrefix: "SYN-SPLIT-UNL",
      checksumChar: "f",
    });
    expect(res.pkgAPurchaseId).toBe(res.orderId);
    expect(res.pkgBPurchaseId).toBe(res.orderId);
    expect(res.deliveredObs).toEqual([]);
  });

  it("links a package that resolves only through its sibling before evaluating delivered mail", async () => {
    const res = await runSplitPackageSweep({
      prefixCount: 0,
      prefixKind: "unlinked",
      orderId: "SYN-SPLIT-CHAINED-1",
      trackingPrefix: "SYN-SPLIT-CHN",
      checksumChar: "a",
      chained: true,
    });
    expect(res.pkgAPurchaseId).toBe(res.orderId);
    expect(res.pkgBPurchaseId).toBe(res.orderId);
    expect(res.deliveredObs).toEqual([]);
  });
});

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string | undefined;
  "Actual Loops": number;
  Plans?: PlanNode[] | undefined;
}
