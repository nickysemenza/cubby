import type { ActorContext } from "@cubby/schemas/context";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import type { IngestMessageInput } from "@cubby/schemas/message-intake";
import type { ShipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { and, eq, sql } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { updateShipmentWhere } from "~/domains/shipment/server/repo/shipment-mutations";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  financialTransactionAllocation,
  meal,
  messageIntakeReceipt,
  purchase,
  shipment,
  shipmentSourceCapture,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";

import { messageIntakeOperatorReport } from "../repo/operator-provenance";
import { resolveToastOrderLocator } from "../repo/receipt-booking";
import { pruneReceiptsBefore } from "../repo/receipt-queries";
import { messageIntakeOperatorBlock } from "../repo/report-message-intake";
import { ingestMessage } from "./ingest-message";
import {
  processMessageIntakeJob,
  retryMessageIntake,
  type MessageIntakeDeps,
} from "./process-message-job";
import type { ToastReceiptDeps } from "./toast-receipt-handler";

// All senders, numbers, merchants and links below are synthetic.
const NOW = new Date("2026-07-15T23:30:00Z"); // 16:30 in Los Angeles
const TRACKING = "1Z999AA10123456784";

const message = (
  content: string,
  overrides: Partial<IngestMessageInput> = {},
): IngestMessageInput => ({
  channel: "sms",
  sender: "12345",
  content,
  receivedAt: "2026-07-15T16:00:00-07:00",
  hint: "auto",
  dryRun: false,
  ...overrides,
});

const TOAST_PAGE = `
# Synthetic Noodle House
123 Example St
Check #42
7/15/2026 12:15 PM
Dine In
| 2 x Synthetic Dumplings | $14.00 |
| Synthetic Noodle Bowl | $16.50 |
| Subtotal | $30.50 |
| Tax | $2.76 |
| Tip | $5.00 |
| Total | $38.26 |
| Visa 4242 | $38.26 |
`;

const fetchPage =
  (markdown: string): NonNullable<ToastReceiptDeps["fetchPage"]> =>
  async (url) => ({
    outcome: "ok",
    url,
    finalUrl: url,
    title: "Receipt",
    markdown,
    source: "fetch",
    status: 200,
    truncated: false,
    browserMsUsed: 0,
  });

/** Inline processing, no network, no model. */
const deps = (extra: Partial<MessageIntakeDeps> = {}): MessageIntakeDeps => ({
  enqueue: async () => false,
  now: () => NOW,
  extractors: {
    sms: async () => {
      throw new Error("No model in tests.");
    },
    toast: async () => {
      throw new Error("No model in tests.");
    },
  },
  ...extra,
});

const incoming = (key: string): ShipmentEvidence => ({
  shipmentId: null,
  sourceShipmentKey: key,
  distinctPackageEvidence: null,
  carrierId: null,
  carrierName: "UPS",
  trackingNumber: null,
  extraTrackingNumbers: [],
  purpose: "incoming",
  observations: [
    {
      sourceEventKey: `${key}-shipped`,
      kind: "vendor_shipped",
      timeBasis: "stated_event",
      time: { kind: "instant", value: "2026-07-13T18:00:00Z" },
      rawStatus: "Synthetic shipped",
      location: null,
      carrierId: null,
      carrierName: "UPS",
      trackingNumber: null,
    },
  ],
});

describe("imports.ingestMessage", () => {
  const ctx = withTestDb();

  const member = async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    return { userId: ctx.actor.userId, ledgerPartyId: party.id };
  };
  const receipts = () => getDb(ctx.db).select().from(messageIntakeReceipt);

  it("dry runs write nothing", async () => {
    const who = await member();
    const result = await ingestMessage(
      ctx.db,
      who,
      message(`UPS: Your package ${TRACKING} was delivered today at 2:14 PM.`, {
        dryRun: true,
      }),
      deps(),
    );
    expect(result).toMatchObject({
      status: "recorded",
      dryRun: true,
      receiptId: null,
      parserStage: "deterministic",
    });
    expect(result.preview).toContain(TRACKING);
    expect(await receipts()).toHaveLength(0);
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(0);
  });

  it("reports an unreadable Toast receipt without fetching a malformed link", async () => {
    const who = await member();
    const input = message("Receipt: https://www.toasttab.com/receipts/short");
    const dryRun = await ingestMessage(
      ctx.db,
      who,
      { ...input, dryRun: true },
      deps(),
    );
    expect(dryRun).toMatchObject({
      status: "failed",
      domain: "receipt",
      parserStage: "receipt_fetch",
      receiptId: null,
    });
    expect(await receipts()).toHaveLength(0);

    let fetches = 0;
    const result = await ingestMessage(
      ctx.db,
      who,
      input,
      deps({
        fetchPage: async (url, options) => {
          fetches++;
          return fetchPage(TOAST_PAGE)(url, options);
        },
      }),
    );
    expect(result).toMatchObject({
      status: "failed",
      domain: "receipt",
      parserStage: "receipt_fetch",
    });
    expect(result.summary).toContain("link missing");
    expect(fetches).toBe(0);
  });

  it("records a carrier text inline once per day and reports it on the Shipment", async () => {
    const who = await member();
    const text = `UPS: Your package ${TRACKING} was delivered today at 2:14 PM.`;
    const first = await ingestMessage(ctx.db, who, message(text), deps());
    expect(first).toMatchObject({
      status: "recorded",
      domain: "shipment",
      parserStage: "deterministic",
    });
    const ref = first.entityRefs.find((entry) => entry.entity === "shipment");
    expect(ref).toBeDefined();

    // Same sender, same body, later the same household day: the offline flush.
    const again = await ingestMessage(
      ctx.db,
      who,
      message(`  ${text}  `, { receivedAt: "2026-07-15T16:20:00-07:00" }),
      deps(),
    );
    expect(again).toMatchObject({
      status: "duplicate",
      receiptId: first.receiptId,
    });
    expect(await receipts()).toHaveLength(1);

    const captures = await getDb(ctx.db).select().from(shipmentSourceCapture);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.sourceKey).toMatch(/^sms_message:/u);

    const [row] = await receipts();
    expect(row).toMatchObject({ status: "recorded", pendingContent: null });

    const block = await messageIntakeOperatorBlock(ctx.db, ref!);
    expect(block?.health).not.toBe("warning");
    expect(block?.block).toMatchObject({ key: "operator:message-intake" });
  });

  it("drops verification codes without keeping their text", async () => {
    const who = await member();
    const result = await ingestMessage(
      ctx.db,
      who,
      message("Your verification code is 123456. Do not share it."),
      deps(),
    );
    expect(result.status).toBe("ignored");
    const [row] = await receipts();
    expect(row).toMatchObject({
      status: "ignored",
      pendingContent: null,
      retainedSnippet: null,
    });
  });

  it("refuses an inline SMS capture from an unattended Run", async () => {
    await member();
    const runActor = {
      ...ctx.actor,
      runId: "00000000-0000-4000-8000-000000000001",
    } as ActorContext;
    await expect(
      recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "sms_message",
            externalKey: "synthetic-key",
            sender: "12345",
            sentAt: { kind: "instant", value: "2026-07-15T23:00:00Z" },
            capturedAt: "2026-07-15T23:00:00Z",
            content: `UPS: ${TRACKING} delivered`,
          },
          purchaseId: null,
          shipments: [{ ...incoming("run"), trackingNumber: TRACKING }],
        },
        runActor,
      ),
    ).rejects.toThrow(/interactive shipment captures/u);
  });

  it("attaches a trackingless text to the Shipment whose own evidence names its shipper", async () => {
    const who = await member();
    const tracked = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "sms_message",
          externalKey: "synthetic-customs",
          sender: "12345",
          sentAt: { kind: "instant", value: "2026-07-14T21:00:00Z" },
          capturedAt: "2026-07-14T21:00:00Z",
          content: `UPS: ${TRACKING} from SYNTHETIC BROKER cleared customs and is on the way.`,
        },
        purchaseId: null,
        shipments: [
          {
            ...incoming("customs"),
            trackingNumber: TRACKING,
            observations: [
              {
                ...incoming("customs").observations[0]!,
                kind: "in_transit",
                rawStatus: `UPS: ${TRACKING} from SYNTHETIC BROKER cleared customs and is on the way.`,
                trackingNumber: TRACKING,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const code = tracked.shipmentIds[0]!;

    const named = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: On the Way. Expect your SYNTHETIC BROKER package on 07/16/2026 between 10:15 AM and 12:15 PM. Reply STOP to cancel msgs",
      ),
      deps(),
    );
    expect(named.status).toBe("recorded");
    expect(named.entityRefs).toContainEqual({ entity: "shipment", id: code });

    const other = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: On the Way. Expect your SYNTHETIC BROK package on 07/16/2026 between 10:15 AM and 12:15 PM. Reply STOP to cancel msgs",
      ),
      deps(),
    );
    expect(other).toMatchObject({ status: "unmatched", candidates: [] });
  });

  it("attaches a trackingless text only to its one matching Shipment", async () => {
    const who = await member();
    const seed = async (key: string, orderId: string) => {
      const created = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: "https://tracking.example/package",
            externalKey: key,
            capturedAt: "2026-07-14T09:00:00Z",
            content: `Synthetic tracking evidence ${key}`,
          },
          purchaseId: null,
          shipments: [
            {
              ...incoming(key),
              carrierName: null,
              trackingNumber: `SYNTHETIC-${key.toUpperCase()}`,
              observations: incoming(key).observations.map((observation) => ({
                ...observation,
                carrierName: null,
              })),
            },
          ],
        },
        ctx.actor,
      );
      const code = created.shipmentIds[0]!;
      await updateShipmentWhere(
        ctx.db,
        { orderId },
        eq(shipment.shortcode, code),
      );
      return code;
    };
    const only = await seed("one", "SYN-1001");
    await seed("twin-a", "SYN-2002");
    await seed("twin-b", "SYN-2002");

    const matched = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: A package for order #SYN-1001 was delivered today at 1:05 PM.",
      ),
      deps(),
    );
    expect(matched.status).toBe("recorded");
    expect(matched.entityRefs).toContainEqual({ entity: "shipment", id: only });

    const ambiguous = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: A package for order #SYN-2002 was delivered today at 1:10 PM.",
      ),
      deps(),
    );
    expect(ambiguous.status).toBe("unmatched");
    expect(ambiguous.candidates).toHaveLength(2);

    const missing = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: A package for order #SYN-3003 was delivered today at 1:15 PM.",
      ),
      deps(),
    );
    expect(missing).toMatchObject({ status: "unmatched", candidates: [] });

    // A replayed text is judged as of its own day: delivery after it does not hide the Shipment.
    const later = await seed("later", "SYN-4004");
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/package",
          externalKey: "later-delivered",
          capturedAt: "2026-07-21T09:00:00Z",
          content: "Synthetic tracking evidence later-delivered",
        },
        purchaseId: null,
        shipments: [
          {
            ...incoming("later"),
            shipmentId: later,
            carrierName: null,
            trackingNumber: "SYNTHETIC-LATER",
            observations: [
              {
                ...incoming("later").observations[0]!,
                sourceEventKey: "later-delivered",
                kind: "delivered",
                time: { kind: "instant", value: "2026-07-20T20:00:00Z" },
                rawStatus: "Synthetic delivered",
                carrierName: null,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const replayed = await ingestMessage(
      ctx.db,
      who,
      message("UPS: A package for order #SYN-4004 is out for delivery today."),
      deps(),
    );
    expect(replayed.status).toBe("recorded");
    expect(replayed.entityRefs).toContainEqual({
      entity: "shipment",
      id: later,
    });

    // No Shipment yet: the one recent Purchase from the printed shipper gets one.
    const printed = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Outfitters",
    });
    const ordered = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: printed.id,
      date: "2026-07-10",
    });
    const announced = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: On the Way. ups.com/su/Synth02 Expect your SYNTHETIC OUTFITTERS WH 2 package on 07/17/2026 between 10:30 AM and 1:30 PM.",
      ),
      deps(),
    );
    expect(announced.status).toBe("recorded");
    const created = announced.entityRefs.find(
      (ref) => ref.entity === "shipment",
    );
    const [onPurchase] = await getDb(ctx.db)
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(eq(shipment.shortcode, created!.id));
    expect(onPurchase?.purchaseId).toBe(ordered.id);
    const delivered = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: Delivered your SYNTHETIC OUTFITTERS WH 2 package on 07/17/2026 at 11:05 AM.",
        { receivedAt: "2026-07-17T11:10:00-07:00" },
      ),
      deps(),
    );
    expect(delivered.entityRefs).toContainEqual(created);

    // A store's order-number texts: the first makes the Shipment on the
    // Purchase, the later ones find it through that Purchase's order number.
    const store = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Hardware",
    });
    await insertWithShortcode(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-07-15",
      orderId: "SYNORD7788",
    });
    const confirmed = await ingestMessage(
      ctx.db,
      who,
      message(
        "Your Synthetic Hardware Order # SYNORD7788 has been picked up by a local driver and is now out for delivery.",
      ),
      deps(),
    );
    expect(confirmed.status).toBe("recorded");
    const dropped = await ingestMessage(
      ctx.db,
      who,
      message(
        "Your Synthetic Hardware Order # SYNORD7788 has been delivered.",
        { receivedAt: "2026-07-15T19:45:00-07:00" },
      ),
      deps(),
    );
    expect(dropped.status).toBe("recorded");
    expect(dropped.entityRefs).toEqual(
      confirmed.entityRefs.filter((ref) => ref.entity === "shipment"),
    );

    const kept = (await receipts()).filter((row) => row.status === "unmatched");
    expect(kept).toHaveLength(2);
    for (const row of kept) {
      expect(row.pendingContent).toBeNull();
      expect(row.retainedSnippet).toContain("SYN-");
    }
  });

  it("does not match by seller when orderId disagrees with a Purchase or Shipment", async () => {
    const who = await member();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Outfitters",
    });

    // Purchase with a different non-null orderId must not match by seller name.
    await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-07-10",
      orderId: "SYN-OLD-11111",
    });
    const wrongPurchase = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: A package from Synthetic Outfitters was delivered. Order #SYN-NEW-99999",
      ),
      deps(),
    );
    expect(wrongPurchase).toMatchObject({
      status: "unmatched",
      candidates: [],
    });

    // Shipment whose Purchase has a different non-null orderId must not match by seller name.
    const purchaseWithOldOrder = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-07-11",
      orderId: "SYN-OLD-22222",
    });
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/package",
          externalKey: "old-purchase-order",
          capturedAt: "2026-07-14T09:00:00Z",
          content: "Synthetic tracking evidence old-purchase-order",
        },
        purchaseId: purchaseWithOldOrder.shortcode,
        shipments: [
          {
            ...incoming("old-purchase-order"),
            trackingNumber: "SYNTHETIC-OLD-PUR",
          },
        ],
      },
      ctx.actor,
    );

    // Shipment with its own different non-null orderId (on a Purchase with null orderId) must not match either.
    const purchaseNullOrder = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-07-12",
      orderId: null,
    });
    const createdShip = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/package",
          externalKey: "old-shipment-order",
          capturedAt: "2026-07-14T09:00:00Z",
          content: "Synthetic tracking evidence old-shipment-order",
        },
        purchaseId: purchaseNullOrder.shortcode,
        shipments: [
          {
            ...incoming("old-shipment-order"),
            trackingNumber: "SYNTHETIC-OLD-SHP",
          },
        ],
      },
      ctx.actor,
    );
    await updateShipmentWhere(
      ctx.db,
      { orderId: "SYN-OLD-33333" },
      eq(shipment.shortcode, createdShip.shipmentIds[0]!),
    );

    const wrongShipment = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: A package from Synthetic Outfitters is out for delivery. Order #SYN-NEW-99999",
        { receivedAt: "2026-07-15T16:05:00-07:00" },
      ),
      deps(),
    );
    expect(wrongShipment).toMatchObject({
      status: "unmatched",
      candidates: [],
    });

    // A Purchase with a null orderId may still match by seller when the text carries an orderId.
    const openPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-07-13",
      orderId: null,
    });
    const matchedNullOrder = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: A package from Synthetic Outfitters was delivered today. Order #SYN-NEW-99999",
        { receivedAt: "2026-07-15T16:10:00-07:00" },
      ),
      deps(),
    );
    expect(matchedNullOrder.status).toBe("recorded");
    const createdRef = matchedNullOrder.entityRefs.find(
      (ref) => ref.entity === "shipment",
    );
    expect(createdRef).toBeDefined();
    const [linked] = await getDb(ctx.db)
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(eq(shipment.shortcode, createdRef!.id));
    expect(linked?.purchaseId).toBe(openPurchase.id);
  });

  it("serializes concurrent trackingless ingests so one Purchase gets one Shipment", async () => {
    const who = await member();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Goods",
    });
    const ordered = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-07-10",
    });

    const [first, second] = await Promise.all([
      ingestMessage(
        ctx.db,
        who,
        message(
          "UPS: On the Way. Expect your SYNTHETIC GOODS package on 07/17/2026 between 10:30 AM and 1:30 PM.",
          { receivedAt: "2026-07-15T16:00:00-07:00" },
        ),
        deps(),
      ),
      ingestMessage(
        ctx.db,
        who,
        message(
          "UPS: Out for delivery today. Expect your SYNTHETIC GOODS package.",
          { receivedAt: "2026-07-15T16:01:00-07:00" },
        ),
        deps(),
      ),
    ]);

    expect(first.status).toBe("recorded");
    expect(second.status).toBe("recorded");
    const shipments = await getDb(ctx.db)
      .select({ id: shipment.id, shortcode: shipment.shortcode })
      .from(shipment)
      .where(eq(shipment.purchaseId, ordered.id));
    expect(shipments).toHaveLength(1);
    expect(first.entityRefs).toContainEqual({
      entity: "shipment",
      id: shipments[0]!.shortcode,
    });
    expect(second.entityRefs).toContainEqual({
      entity: "shipment",
      id: shipments[0]!.shortcode,
    });

    const third = await ingestMessage(
      ctx.db,
      who,
      message(
        "UPS: Delivered your SYNTHETIC GOODS package on 07/17/2026 at 11:05 AM.",
        { receivedAt: "2026-07-17T11:10:00-07:00" },
      ),
      deps(),
    );
    expect(third.status).toBe("recorded");
    expect(third.entityRefs).toContainEqual({
      entity: "shipment",
      id: shipments[0]!.shortcode,
    });
  });

  it("recovers queue rejection and handles an accepted duplicate delivery once", async () => {
    const owner = await member();
    const text = message("https://toasttab.com/receipts/synthetic-retry");
    let deliveredId: string | undefined;
    await expect(
      ingestMessage(
        ctx.db,
        owner,
        text,
        deps({
          enqueue: async (job) => {
            if (job.kind === "message_intake_process")
              deliveredId = job.receiptId;
            throw new Error("The queue response was lost");
          },
        }),
      ),
    ).rejects.toThrow("The queue response was lost");
    const [queued] = await receipts();
    expect(queued).toMatchObject({
      id: deliveredId,
      status: "queued",
      pendingContent: text.content,
    });
    expect(await pruneReceiptsBefore(ctx.db, new Date("2100-01-01"))).toBe(0);
    const id = queued!.id;
    let fetches = 0;
    const reading = deps({
      fetchPage: (url, options) => {
        fetches++;
        return fetchPage(TOAST_PAGE)(url, options);
      },
    });
    const [retry] = await Promise.all([
      ingestMessage(ctx.db, owner, text, reading),
      processMessageIntakeJob(ctx.db, id, reading),
    ]);
    expect(["duplicate", "queued", "recorded"]).toContain(retry.status);
    expect(fetches).toBe(1);
    expect(await receipts()).toEqual([
      expect.objectContaining({ status: "recorded", pendingContent: null }),
    ]);
  });

  it("redispatches a queued receipt without an accepted duplicate delivery", async () => {
    const owner = await member();
    const text = message("https://toasttab.com/receipts/synthetic-resubmit");
    await expect(
      ingestMessage(
        ctx.db,
        owner,
        text,
        deps({
          enqueue: async () => {
            throw new Error("Synthetic queue rejection");
          },
        }),
      ),
    ).rejects.toThrow("Synthetic queue rejection");
    const [queued] = await receipts();
    expect(queued).toMatchObject({ status: "queued" });
    const retried = await ingestMessage(
      ctx.db,
      owner,
      text,
      deps({ fetchPage: fetchPage(TOAST_PAGE) }),
    );
    expect(retried).toMatchObject({
      status: "recorded",
      receiptId: queued!.id,
    });
    expect(await receipts()).toEqual([
      expect.objectContaining({ id: queued!.id, status: "recorded" }),
    ]);
  });

  it("preserves a failed receipt's text across a rejected requeue", async () => {
    const body = message(
      "https://toasttab.com/receipts/synthetic-failed-retry",
    );
    const failed = await ingestMessage(
      ctx.db,
      await member(),
      body,
      deps({ fetchPage: fetchPage(TOAST_PAGE.replaceAll("$38.26", "$39.26")) }),
    );
    const id = failed.receiptId!;
    expect(failed.status).toBe("failed");
    expect(await receipts()).toEqual([
      expect.objectContaining({
        retainedSnippet: body.content,
        error: expect.stringContaining("No model in tests."),
      }),
    ]);
    await expect(
      retryMessageIntake(
        ctx.db,
        id,
        deps({
          enqueue: async () => {
            throw new Error("Synthetic requeue rejected");
          },
        }),
      ),
    ).rejects.toThrow("Synthetic requeue rejected");
    expect(await receipts()).toEqual([
      expect.objectContaining({
        status: "queued",
        pendingContent: body.content,
        retainedSnippet: null,
      }),
    ]);
    expect(
      await retryMessageIntake(
        ctx.db,
        id,
        deps({
          fetchPage: fetchPage(TOAST_PAGE),
        }),
      ),
    ).toMatchObject({ status: "recorded" });
  });

  it("uses the shipment hint retained on the queued receipt", async () => {
    let readings = 0;
    const outcome = await ingestMessage(
      ctx.db,
      await member(),
      message("Your Amazon order has been delivered https://example.com/syn", {
        hint: "shipment",
      }),
      deps({
        extractors: {
          sms: async () => {
            readings++;
            throw new Error("Synthetic model unavailable");
          },
        },
      }),
    );
    expect(readings).toBe(1);
    expect(outcome).toMatchObject({ status: "failed", domain: "shipment" });
  });

  it("keeps shipment evidence recorded when Parcel handoff fails", async () => {
    let parcelJobs = 0;
    const result = await ingestMessage(
      ctx.db,
      await member(),
      message(`UPS package ${TRACKING} delivered today at 2pm`),
      deps({
        enqueue: async (job) => {
          if (job.kind === "parcel_register_shipment") parcelJobs++;
          throw new Error("Synthetic queue unavailable");
        },
      }),
    );
    expect(parcelJobs).toBe(1);
    expect(result.status).toBe("recorded");
    expect(result.entityRefs).toEqual([
      expect.objectContaining({ entity: "shipment" }),
    ]);
  });

  it("rolls back a Toast Meal when receipt settlement fails and can retry", async () => {
    const owner = await member();
    const text = message("https://toasttab.com/receipts/synthetic-rollback");
    const queued = await ingestMessage(
      ctx.db,
      owner,
      text,
      deps({ enqueue: async () => true }),
    );
    const id = queued.receiptId!;
    await getDb(ctx.db).execute(sql`
      ALTER TABLE "MessageIntakeReceipt"
      ADD CONSTRAINT "synthetic_no_settlement" CHECK ("completedAt" IS NULL)
    `);
    try {
      await expect(
        processMessageIntakeJob(
          ctx.db,
          id,
          deps({ fetchPage: fetchPage(TOAST_PAGE) }),
        ),
      ).rejects.toThrow(/synthetic_no_settlement|Failed query/u);
      expect(await getDb(ctx.db).select().from(meal)).toHaveLength(0);
      expect(await receipts()).toEqual([
        expect.objectContaining({
          status: "queued",
          pendingContent: text.content,
        }),
      ]);
    } finally {
      await getDb(ctx.db).execute(sql`
        ALTER TABLE "MessageIntakeReceipt" DROP CONSTRAINT "synthetic_no_settlement"
      `);
    }
    expect(
      await retryMessageIntake(
        ctx.db,
        id,
        deps({
          fetchPage: fetchPage(TOAST_PAGE),
        }),
      ),
    ).toMatchObject({ status: "recorded" });
    expect(await getDb(ctx.db).select().from(meal)).toHaveLength(1);
  });

  it("separates Toast checks whose long tokens share a 128-character prefix", async () => {
    const owner = await member();
    const prefix = "a".repeat(128);
    const run = (suffix: string) =>
      ingestMessage(
        ctx.db,
        owner,
        message(`https://toasttab.com/receipts/${prefix}${suffix}`),
        deps({ fetchPage: fetchPage(TOAST_PAGE) }),
      );
    const first = await run("first");
    const second = await run("second");
    expect(first.status).toBe("recorded");
    expect(second.status).toBe("recorded");
    expect(
      first.entityRefs.find((ref) => ref.entity === "purchase"),
    ).not.toEqual(second.entityRefs.find((ref) => ref.entity === "purchase"));
    expect(await getDb(ctx.db).select().from(meal)).toHaveLength(2);
  });

  it("reuses a legacy Toast locator only for its exact retained token", async () => {
    const owner = await member();
    const prefix = "b".repeat(128);
    const oldToken = `${prefix}old`;
    const newToken = `${prefix}new`;
    const run = (token: string) =>
      ingestMessage(
        ctx.db,
        owner,
        message(`https://toasttab.com/receipts/${token}`),
        deps({ fetchPage: fetchPage(TOAST_PAGE) }),
      );
    const old = await run(oldToken);
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceOrderObservation);
    const legacy = `${observation!.vendorId}/receipt/${prefix}`;
    await getDb(ctx.db)
      .update(sourceOrderObservation)
      .set({ orderKey: legacy })
      .where(eq(sourceOrderObservation.id, observation!.id));
    expect(
      await resolveToastOrderLocator(ctx.db, observation!.vendorId, oldToken),
    ).toBe(prefix);
    const next = await run(newToken);
    expect(next.status).toBe("recorded");
    expect(old.entityRefs.find((ref) => ref.entity === "purchase")).not.toEqual(
      next.entityRefs.find((ref) => ref.entity === "purchase"),
    );
    // Simulate a historical capture whose different full token reused this prefix.
    await getDb(ctx.db)
      .update(sourceOrderObservation)
      .set({ orderKey: legacy })
      .where(eq(sourceOrderObservation.sourceExternalKey, `toast:${newToken}`));
    expect(
      await resolveToastOrderLocator(ctx.db, observation!.vendorId, oldToken),
    ).toBeNull();
  });

  it("books a Toast receipt as a Vendor, Purchase and Meal", async () => {
    const who = await member();
    const result = await ingestMessage(
      ctx.db,
      who,
      message(
        "Thanks for dining with us! https://www.toasttab.com/receipts/synthetic-token-1",
        { sender: "Synthetic Noodle House" },
      ),
      deps({ fetchPage: fetchPage(TOAST_PAGE) }),
    );
    expect(result).toMatchObject({ status: "recorded", domain: "receipt" });
    const entities = result.entityRefs.map((ref) => ref.entity).sort();
    expect(entities).toEqual(["meal", "purchase", "vendor"]);

    const [restaurant] = await getDb(ctx.db)
      .select()
      .from(vendor)
      .where(eq(vendor.name, "Synthetic Noodle House"));
    expect(restaurant?.aliases).toContain("TST* Synthetic Noodle House");
    const purchases = await getDb(ctx.db)
      .select()
      .from(purchase)
      .where(eq(purchase.vendorId, restaurant!.id));
    expect(purchases).toHaveLength(1);
    expect(
      await getDb(ctx.db).select().from(sourceOrderObservation),
    ).toMatchObject([{ route: "message_receipt" }]);
    const meals = await getDb(ctx.db).select().from(meal);
    expect(meals).toHaveLength(1);
    expect(meals[0]).toMatchObject({
      date: "2026-07-15",
      mealType: "lunch",
      mealKind: "eating_out",
    });

    const [row] = await receipts();
    expect(row).toMatchObject({ status: "recorded", pendingContent: null });

    const mealRef = result.entityRefs.find((ref) => ref.entity === "meal")!;
    const report = await messageIntakeOperatorReport(ctx.db, mealRef);
    expect(report.blocks).not.toHaveLength(0);
  });

  it("returns the conflicting Vendor when a Toast name has a compact collision", async () => {
    const who = await member();
    const existing = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic NoodleHouse",
    });
    const result = await ingestMessage(
      ctx.db,
      who,
      message("Receipt: https://www.toasttab.com/receipts/synthetic-collision"),
      deps({ fetchPage: fetchPage(TOAST_PAGE) }),
    );
    expect(result).toMatchObject({
      status: "unmatched",
      candidates: [{ entity: "vendor", id: existing.shortcode }],
    });
    expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(0);
  });

  it("books a Toast receipt under the Vendor already holding its bank charge", async () => {
    const who = await member();
    // The statement named the restaurant without Toast's location or accent.
    const known = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Nóodle",
    });
    const charge = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: known.id,
      date: "2026-07-16",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: charge.id,
      name: "Synthetic Noodle charge",
      date: "2026-07-16",
      cost: 3_826n,
      economicRole: "vendor",
      lineKind: "principal",
      costType: "services",
      lineBasis: "allocation",
    });
    const result = await ingestMessage(
      ctx.db,
      who,
      message("Receipt: https://www.toasttab.com/receipts/synthetic-token-3"),
      deps({
        fetchPage: fetchPage(
          TOAST_PAGE.replace(
            "# Synthetic Noodle House",
            "# Synthetic Noodle - Example Street",
          ),
        ),
      }),
    );
    expect(result.status).toBe("recorded");
    const restaurants = await getDb(ctx.db).select().from(vendor);
    expect(restaurants.map((row) => row.name)).not.toContain(
      "Synthetic Noodle - Example Street",
    );
    const booked = await getDb(ctx.db).select().from(purchase);
    expect(booked.map((row) => row.id)).toEqual([charge.id]);
  });

  it("logs one Meal for a receipt link texted on two days", async () => {
    const who = await member();
    const link = "https://www.toasttab.com/receipts/synthetic-token-4/again";
    // The restaurant re-sends the receipt the next day, worded differently.
    const copies = [
      [`Receipt: ${link}`, "2026-07-15T16:00:00-07:00"],
      [
        `Your tip was added. Updated receipt: ${link}`,
        "2026-07-16T09:00:00-07:00",
      ],
    ] as const;
    const results = await Promise.all(
      copies.map(([content, receivedAt]) =>
        ingestMessage(
          ctx.db,
          who,
          message(content, { receivedAt }),
          deps({ fetchPage: fetchPage(TOAST_PAGE) }),
        ),
      ),
    );
    expect(results.map((result) => result.status)).toEqual([
      "recorded",
      "recorded",
    ]);
    expect(await getDb(ctx.db).select().from(meal)).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(1);
  });

  it("reuses the Toast Meal after intake receipts are pruned", async () => {
    const who = await member();
    const link = "https://www.toasttab.com/receipts/synthetic-pruned-meal";
    const first = await ingestMessage(
      ctx.db,
      who,
      message(link),
      deps({ fetchPage: fetchPage(TOAST_PAGE) }),
    );
    expect(first.status).toBe("recorded");
    const priorMeal = first.entityRefs.find(({ entity }) => entity === "meal");
    const priorPurchase = first.entityRefs.find(
      ({ entity }) => entity === "purchase",
    );
    expect(priorMeal).toBeDefined();
    expect(priorPurchase).toBeDefined();
    expect(await pruneReceiptsBefore(ctx.db, new Date("2100-01-01"))).toBe(1);

    const replay = await ingestMessage(
      ctx.db,
      who,
      message(link),
      deps({ fetchPage: fetchPage(TOAST_PAGE) }),
    );
    expect(replay.status).toBe("recorded");
    expect(replay.entityRefs).toContainEqual(priorMeal);
    expect(replay.entityRefs).toContainEqual(priorPurchase);
    expect(await getDb(ctx.db).select().from(meal)).toHaveLength(1);
  });

  describe("a Toast receipt sent again with a tip", () => {
    const TIPPED = TOAST_PAGE.replace("$5.00", "$8.00").replaceAll(
      "$38.26",
      "$41.26",
    );

    async function home() {
      const who = await member();
      const card = await insertWithShortcode(ctx.db, "financialAccount", {
        name: "Synthetic card",
        identity: { kind: "credit_card", network: "visa" },
        cardNumbers: [
          {
            last4: "4242",
            kind: "primary",
            validFrom: null,
            validTo: null,
            note: null,
          },
        ],
        ledgerPartyId: who.ledgerPartyId,
      });
      let sent = 0;
      const send = (page: string) =>
        ingestMessage(
          ctx.db,
          who,
          message(
            `Receipt ${++sent}: https://www.toasttab.com/receipts/synthetic-token-6/again`,
            { receivedAt: `2026-07-16T17:0${sent}:00-07:00` },
          ),
          deps({ fetchPage: fetchPage(page) }),
        );
      const post = (amount = 4_126n) =>
        seedBankTransaction(ctx.db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount,
          postedDate: "2026-07-16",
          merchant: "SYNTHETIC NOODLE HOUSE",
        });
      const settle = ({ id }: Awaited<ReturnType<typeof post>>) =>
        reconcilePurchaseOrder(
          ctx.db,
          { kind: "transaction", transactionId: id },
          { actor: ctx.actor },
        );
      const purchases = () =>
        getDb(ctx.db)
          .select({ id: purchase.id, total: purchase.statedTotal })
          .from(purchase)
          .where(notDeleted(purchase));
      const totalOf = async (id: string) =>
        (await purchases()).find((row) => row.id === id)?.total;
      const allocationsFor = (purchaseId: PurchaseId) =>
        getDb(ctx.db)
          .select({
            transactionId: financialTransactionAllocation.transactionId,
            amountMinor: financialTransactionAllocation.amountMinor,
          })
          .from(financialTransactionAllocation)
          .where(
            and(
              eq(financialTransactionAllocation.purchaseId, purchaseId),
              notDeleted(financialTransactionAllocation),
            ),
          );
      await send(TOAST_PAGE);
      const [first] = await purchases();
      const linesOf = () =>
        getDb(ctx.db)
          .select({ id: expense.id, cost: expense.cost })
          .from(expense)
          .where(and(eq(expense.purchaseId, first!.id), notDeleted(expense)));
      const decideIdentity = (
        kind: "same" | "distinct",
        charge: Awaited<ReturnType<typeof post>>,
        purchaseId: string,
      ) =>
        appendDecisionFixtures(ctx.db, ctx.actor, [
          {
            channel: "identity",
            kind,
            subject: `financialTransaction:${charge.id}`,
            field: `purchase:${purchaseId}`,
          },
        ]);
      return {
        first: first!,
        send,
        post,
        settle,
        purchases,
        totalOf,
        allocationsFor,
        linesOf,
        decideIdentity,
      };
    }

    it("leaves both Purchases alone when the charge posted first", async () => {
      const t = await home();
      const charge = await t.post();
      await t.settle(charge);
      const before = await t.purchases();
      const revised = await t.send(TIPPED);
      expect(revised.summary).toContain("differs");
      expect(await t.purchases()).toEqual(before);
      expect(await t.totalOf(t.first.id)).toBe(3_826n);
      expect(await t.allocationsFor(t.first.id)).toEqual([]);
    });

    it("waits for a later charge without claiming booked, then updates the Purchase", async () => {
      const t = await home();
      const waiting = await t.send(TIPPED);
      expect(waiting).toMatchObject({ status: "recorded" });
      expect(waiting.summary).not.toContain("booked as");
      expect(await t.totalOf(t.first.id)).toBe(3_826n);
      await t.settle(await t.post());
      expect(await t.purchases()).toEqual([{ id: t.first.id, total: 4_126n }]);
    });

    it.each([
      ["capitalisation", TIPPED.replace("Noodle Bowl", "noodle bowl")],
      ["date", TIPPED.replace("7/15/2026", "7/16/2026")],
    ])(
      "updates the original Purchase after two revised copies differing only in %s",
      async (_how, second) => {
        const t = await home();
        const firstCopy = await t.send(TIPPED);
        expect(firstCopy).toMatchObject({ status: "recorded" });
        expect(firstCopy.summary).not.toContain("booked as");
        const secondCopy = await t.send(second);
        expect(secondCopy).toMatchObject({ status: "recorded" });
        expect(secondCopy.summary).not.toContain("booked as");
        expect(await t.totalOf(t.first.id)).toBe(3_826n);
        await t.settle(await t.post());
        expect(await t.purchases()).toEqual([
          { id: t.first.id, total: 4_126n },
        ]);
      },
    );

    it("keeps the updated total and does not claim booked when the original is re-sent", async () => {
      const t = await home();
      await t.send(TIPPED);
      await t.settle(await t.post());
      expect(await t.totalOf(t.first.id)).toBe(4_126n);
      const resent = await t.send(TOAST_PAGE);
      expect(resent.summary).not.toContain("booked as");
      expect(await t.totalOf(t.first.id)).toBe(4_126n);
      const recased = await t.send(
        TIPPED.replace("Noodle Bowl", "noodle bowl"),
      );
      expect(recased.summary).toContain("$41.26 booked");
    });

    it("updates the original Purchase when the member marks the charge same as the original after the copy arrived", async () => {
      const t = await home();
      const waiting = await t.send(TIPPED);
      expect(waiting.summary).not.toContain("booked as");
      const charge = await t.post();
      await t.decideIdentity("same", charge, t.first.id);
      await t.settle(charge);
      expect(await t.purchases()).toEqual([{ id: t.first.id, total: 4_126n }]);
      expect(await t.allocationsFor(t.first.id)).toEqual([
        { transactionId: charge.id, amountMinor: 4_126n },
      ]);
    });

    it("does not claim booked, or restore an item, after one was removed", async () => {
      const t = await home();
      const [removed] = await t.linesOf();
      await getDb(ctx.db)
        .update(expense)
        .set({ deletedAt: new Date() })
        .where(eq(expense.id, removed!.id));
      const kept = await t.linesOf();
      expect((await t.send(TOAST_PAGE)).summary).toContain("differs");
      await t.settle(await t.post());
      expect((await t.send(TIPPED)).summary).toContain("differs");
      expect(await t.linesOf()).toEqual(kept);
    });

    it("changes no money when a copy at the same total arrives", async () => {
      const t = await home();
      const [removed] = await t.linesOf();
      await getDb(ctx.db)
        .update(expense)
        .set({ deletedAt: new Date() })
        .where(eq(expense.id, removed!.id));
      const kept = await t.linesOf();
      const charge = await t.post(3_826n);
      await t.decideIdentity("distinct", charge, t.first.id);
      await t.send(TOAST_PAGE.replace("Noodle Bowl", "Eggplant"));
      await t.send(
        TOAST_PAGE.replace("Noodle Bowl", "Rice").replace(
          "7/15/2026",
          "11/15/2026",
        ),
      );
      expect(await t.linesOf()).toEqual(kept);
      expect(await t.allocationsFor(t.first.id)).toEqual([]);
      expect(await t.purchases()).toEqual([{ id: t.first.id, total: 3_826n }]);
    });

    it("does not bring back a deleted Purchase months later", async () => {
      const t = await home();
      const deletedAt = new Date();
      await getDb(ctx.db).update(expense).set({ deletedAt });
      await getDb(ctx.db).update(purchase).set({ deletedAt });
      const resent = await t.send(
        TOAST_PAGE.replace("7/15/2026", "11/15/2026"),
      );
      expect(resent.summary).not.toContain("booked as");
      expect(await t.purchases()).toEqual([]);
    });

    it("does not claim booked when the original is re-sent after an item's cost is edited", async () => {
      const t = await home();
      const [edited] = await t.linesOf();
      await getDb(ctx.db)
        .update(expense)
        .set({ cost: edited!.cost! - 400n })
        .where(eq(expense.id, edited!.id));
      const resent = await t.send(TOAST_PAGE);
      expect(resent.summary).not.toContain("booked as");
    });

    it("records a first-time receipt conflicting with a manual Purchase, logs the Meal, and says it differs", async () => {
      const who = await member();
      const seller = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Noodle House",
      });
      const manual = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: seller.id,
        purchaserOverrideId: who.ledgerPartyId,
        date: "2026-07-15",
        statedTotal: 3_826n,
      });
      await insertWithShortcode(ctx.db, "expense", {
        purchaseId: manual.id,
        name: "Synthetic lunch special",
        date: "2026-07-15",
        cost: 3_826n,
        economicRole: "vendor",
        lineKind: "principal",
        costType: "services",
        lineBasis: "item_line",
      });

      const result = await ingestMessage(
        ctx.db,
        who,
        message(
          "Receipt: https://www.toasttab.com/receipts/synthetic-token-manual-conflict",
        ),
        deps({ fetchPage: fetchPage(TOAST_PAGE) }),
      );
      const repeated = await ingestMessage(
        ctx.db,
        who,
        message(
          "Again: https://www.toasttab.com/receipts/synthetic-token-manual-conflict",
        ),
        deps({ fetchPage: fetchPage(TOAST_PAGE) }),
      );
      expect(repeated.summary).toContain("differs");
      expect(result).toMatchObject({ status: "recorded", domain: "receipt" });
      expect(result.summary).not.toContain("booked as");
      expect(result.entityRefs).toContainEqual({
        entity: "purchase",
        id: manual.shortcode,
      });
      expect(result.entityRefs.some((ref) => ref.entity === "meal")).toBe(true);
      expect(await getDb(ctx.db).select().from(meal)).toHaveLength(1);
      expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(1);
    });
  });

  it("asks the model when the page reading does not add up", async () => {
    const who = await member();
    const page = TOAST_PAGE.replaceAll("$38.26", "$39.26");
    const result = await ingestMessage(
      ctx.db,
      who,
      message("Receipt: https://www.toasttab.com/receipts/synthetic-token-5"),
      deps({
        fetchPage: fetchPage(page),
        extractors: {
          toast: async () => ({
            restaurantName: "Synthetic Noodle House",
            streetAddress: null,
            orderDate: "2026-07-15",
            orderTime: "12:15",
            checkNumber: "42",
            diningOption: "dine_in",
            lines: [
              { title: "Synthetic Dumplings", amount: 14, quantity: 2 },
              { title: "Synthetic Noodle Bowl", amount: 16.5, quantity: null },
            ],
            tax: 2.76,
            tip: 6,
            fees: [],
            discounts: [],
            grandTotal: 39.26,
            payments: [],
            cardSlip: null,
          }),
        },
      }),
    );
    expect(result.status).toBe("recorded");
    const [row] = await receipts();
    expect(row?.parserStage).toBe("llm");
  });

  it("fails a Toast receipt whose totals do not conserve cents", async () => {
    const who = await member();
    const result = await ingestMessage(
      ctx.db,
      who,
      message("Receipt: https://www.toasttab.com/receipts/synthetic-token-2"),
      deps({
        fetchPage: fetchPage(TOAST_PAGE.replaceAll("$38.26", "$39.26")),
      }),
    );
    expect(result.status).toBe("failed");
    expect(await getDb(ctx.db).select().from(meal)).toHaveLength(0);
    const [row] = await receipts();
    expect(row?.retainedSnippet).toContain("toasttab.com/receipts");
  });
});
