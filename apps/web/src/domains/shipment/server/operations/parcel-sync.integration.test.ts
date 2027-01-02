import { randomUUID } from "node:crypto";

import {
  type LedgerPartyId,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type {
  RecordShipmentEvidenceInput,
  ShipmentEvidence,
} from "@cubby/schemas/shipment-evidence";
import { testUserId } from "@cubby/schemas/testing";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, like, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  mergeShipment,
  recordShipmentEvidence,
} from "~/domains/shipment/server/repo/evidence";
import {
  PARCEL_EMPTY_DELIVERED_WARNING,
  shipmentOperatorReport,
} from "~/domains/shipment/server/repo/report-shipment-operator";
import { claimDueTrackingLinks } from "~/domains/shipment/server/repo/tracking-links";
import {
  claimTrackingRegistration,
  recordTrackingProviderSync,
  releaseTrackingRegistrationsForAccount,
  settleTrackingRegistration,
} from "~/domains/shipment/server/repo/tracking-registrations";
import { normalizeParcelDelivery } from "~/domains/shipment/server/service/parcel/normalize";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { session, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  deviceAlertDelivery,
  deviceInstall,
  email,
  parcelSyncReceipt,
  shipment,
  shipmentObservation,
  shipmentTrackingLink,
  shipmentTrackingRegistration,
} from "~/server/db/schema";
import type {
  ExternalAccountJsonObject,
  ExternalAccountState,
} from "~/server/generic/external-account/rpc";

import {
  connectParcel,
  disconnectParcel,
  type ParcelAccountHandle,
} from "./parcel-account";
import {
  registerShipmentWithParcel,
  runParcelSync,
  type ParcelSyncAccount,
} from "./parcel-sync";

const API_KEY = "synthetic-parcel-key-0123456789abcdef";
const UPS_NUMBER = "1Z999AA10123456784";
const DAY_MS = 86_400_000;

const pad = (value: number) => String(value).padStart(2, "0");
/** A UTC wall clock `days` back, as UPS prints it in Parcel. */
const isoLike = (days: number) => {
  const at = new Date(Date.now() - days * DAY_MS);
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())} 09:15`;
};
/** The same day in Amazon's yearless weekday form. */
const amazonDate = (days: number) => {
  const at = new Date(Date.now() - days * DAY_MS);
  const weekday = at.toLocaleDateString("en-US", {
    weekday: "long",
    timeZone: "UTC",
  });
  const month = at.toLocaleDateString("en-US", {
    month: "long",
    timeZone: "UTC",
  });
  return `${weekday}, ${month} ${at.getUTCDate()} 5:06 PM`;
};

const upsDelivery = (overrides: Record<string, unknown> = {}) => ({
  carrier_code: "ups",
  description: "Synthetic order",
  status_code: 2,
  tracking_number: UPS_NUMBER,
  events: [
    {
      event: "Arrived at Facility",
      date: isoLike(1),
      location: "Example City, CA",
    },
    { event: "Shipper created a label", date: isoLike(3) },
  ],
  ...overrides,
});

const amazonDelivery = (
  orderId: string,
  shipmentId: string,
  description?: string,
) => ({
  carrier_code: "amzlus",
  ...(description ? { description } : {}),
  status_code: 2,
  tracking_number: orderId,
  extra_information: shipmentId,
  events: [
    { event: "Package arrived at a carrier facility", date: amazonDate(1) },
  ],
});

function fakeParcelAccount(initial: Partial<ExternalAccountState> = {}) {
  let state: ExternalAccountState = {
    provider: "parcel",
    connected: true,
    hasCredentials: true,
    accountLabel: null,
    meta: null,
    updatedAt: null,
    ...initial,
  };
  const calls = { burst: 0, clear: 0 };
  const account: ParcelSyncAccount = {
    getAccountState: async () => state,
    patchAccountMeta: async ({ patch }) => {
      const meta: ExternalAccountJsonObject = { ...state.meta };
      for (const [key, value] of Object.entries(patch))
        if (value === null) delete meta[key];
        else meta[key] = value;
      state = { ...state, meta };
      return state;
    },
    reserveQuota: async ({ rejectIfCapPaused }) =>
      rejectIfCapPaused && state.meta?.capReachedAtMs != null
        ? { ok: false, reason: "cap_paused" }
        : {
            ok: true,
            quotas: [],
            credentials: { apiKey: API_KEY },
          },
    reportGateOutcome: async () => ({
      provider: "parcel",
      connected: true,
      status: "open",
      retryAt: null,
      streak: 0,
      upstream429Count: 0,
      localDeferralCount: 0,
      lastUpstream429At: null,
      lastErrorDetail: null,
      updatedAt: null,
    }),
    getQuotaStatus: async () => [],
    scheduleBurstAlarm: async () => {
      calls.burst++;
    },
    clearBurstAlarm: async () => {
      calls.clear++;
    },
  };
  return { account, calls, meta: () => state.meta };
}

function parcelPorts(
  deliveries: () => unknown[],
  options: {
    initial?: Partial<ExternalAccountState>;
    account?: (
      ledgerPartyId: string,
      fallback: ParcelSyncAccount,
    ) => ParcelSyncAccount | null;
    /** The household default; defaults to the first member discovered. */
    householdDefault?: () => string | null;
    /** Parcel's answer to an add; defaults to `{ success: true }`. */
    addReply?: () => Response | Promise<Response>;
  } = {},
) {
  const fake = fakeParcelAccount(options.initial);
  const added: { tracking_number: string; carrier_code: string }[] = [];
  const seen: string[] = [];
  return {
    fake,
    added,
    ports: {
      account: (ledgerPartyId: string) => {
        if (!seen.includes(ledgerPartyId)) seen.push(ledgerPartyId);
        return options.account
          ? options.account(ledgerPartyId, fake.account)
          : fake.account;
      },
      householdDefault: {
        get: async () =>
          options.householdDefault
            ? options.householdDefault()
            : (seen[0] ?? null),
      },
      telemetry: async () => {},
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.includes("/add-delivery/")) {
          added.push(await request.json());
          return options.addReply
            ? options.addReply()
            : Response.json({ success: true });
        }
        return Response.json({ success: true, deliveries: deliveries() });
      }) as typeof fetch,
    },
  };
}

/** An in-memory household default, as `CronGateDO` holds it. */
function memoryHouseholdDefault(initial: string | null = null) {
  let value = initial;
  return {
    get: async () => value,
    set: async (id: string) => {
      value = id;
    },
    clearIf: async (id: string) => {
      if (value === id) value = null;
    },
  };
}

const registrationFor = async (
  db: Parameters<typeof getDb>[0],
  shortcode: string,
) => {
  const [row] = await getDb(db)
    .select({ registration: shipmentTrackingRegistration })
    .from(shipmentTrackingRegistration)
    .innerJoin(
      shipment,
      eq(shipment.id, shipmentTrackingRegistration.shipmentId),
    )
    .where(eq(shipment.shortcode, shortcode));
  return row?.registration ?? null;
};

async function seedAdditionalMember(
  db: Db,
  seed: string,
  name: string,
  email: string,
) {
  const memberUserId = testUserId(seed);
  await getDb(db).insert(user).values({
    id: memberUserId,
    name,
    email,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return insertWithShortcode(db, "ledgerParty", {
    name,
    kind: "member",
    userId: memberUserId,
  });
}

describe("Parcel tracking sync", () => {
  const ctx = withTestDb();

  it("repeats an unchanged carrier_api poll instead of inserting it again", async () => {
    const normalized = () =>
      normalizeParcelDelivery(upsDelivery(), {
        externalAccountKey: "parcel:synthetic-member",
        capturedAt: new Date(Date.now() - 60_000),
      });
    const first = normalized();
    const input = {
      source: first.source,
      purchaseId: null,
      shipments: [first.packet!],
    };
    const created = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    expect(created.shipmentIds).toHaveLength(1);
    expect(created.insertedObservations).toBe(2);
    const again = normalized();
    const repeated = await recordShipmentEvidence(
      ctx.db,
      { ...input, source: again.source, shipments: [again.packet!] },
      ctx.actor,
    );
    expect(repeated.shipmentIds).toEqual(created.shipmentIds);
    expect(repeated.insertedObservations).toBe(0);
    expect(repeated.repeatedObservations).toBe(2);
  });

  it("refuses carrier_api evidence written as a Run", async () => {
    const normalized = normalizeParcelDelivery(upsDelivery(), {
      externalAccountKey: "parcel:synthetic-member",
      capturedAt: new Date(Date.now() - 60_000),
    });
    await expect(
      recordShipmentEvidence(
        ctx.db,
        {
          source: normalized.source,
          purchaseId: null,
          shipments: [normalized.packet!],
        },
        {
          ...ctx.actor,
          runId: parseEntityId("run", "00000000-0000-4000-8000-0000000000aa"),
        },
      ),
    ).rejects.toThrow(/provider sync/);
  });

  it("creates one standalone Amazon Shipment and keeps converging on it", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const { ports, fake } = parcelPorts(() => [
      amazonDelivery(
        "111-0000000-0000001",
        "SyntheticShipA1",
        "Synthetic Kitchen Scale",
      ),
    ]);
    const [summary] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(summary).toMatchObject({
      deliveriesSeen: 1,
      standaloneShipments: 1,
      error: null,
    });
    const second = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(second[0]).toMatchObject({ standaloneShipments: 0, error: null });
    const shipments = await getDb(ctx.db).select().from(shipment);
    expect(shipments).toHaveLength(1);
    expect(shipments[0]).toMatchObject({
      orderId: "111-0000000-0000001",
      name: "Synthetic Kitchen Scale",
    });
    const registration = await registrationFor(ctx.db, shipments[0]!.shortcode);
    expect(registration).toMatchObject({
      status: "synced_from_provider",
      carrierCode: "amzlus",
      trackingNumber: "111-0000000-0000001",
      lastParcelStatusCode: 2,
      emptyDeliveredWarning: false,
    });
    expect(fake.meta()).toMatchObject({ recentDeliveryCount: 1 });
    expect(await getDb(ctx.db).select().from(parcelSyncReceipt)).toHaveLength(
      2,
    );
  });

  it("joins an Amazon delivery to the Shipment an earlier source names by its shipment id", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const earlier: ShipmentEvidence = {
      shipmentId: null,
      sourceShipmentKey:
        "orderId=111-0000000-0000002:shipmentId=SyntheticShipB2:index=0",
      distinctPackageEvidence: "Synthetic Amazon package notice.",
      carrierId: null,
      carrierName: null,
      trackingNumber: null,
      extraTrackingNumbers: [],
      purpose: "incoming",
      observations: [
        {
          sourceEventKey: "shipped",
          kind: "vendor_shipped",
          timeBasis: "stated_event",
          time: { kind: "date", value: isoLike(4).slice(0, 10) },
          rawStatus: "Shipped",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: null,
        },
      ],
    };
    const prior = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/amazon-synthetic",
          externalKey: "synthetic-amazon-notice",
          capturedAt: new Date(Date.now() - 2 * DAY_MS).toISOString(),
          content: "Synthetic Amazon shipment notice",
        },
        purchaseId: null,
        shipments: [earlier],
      },
      ctx.actor,
    );
    const { ports } = parcelPorts(() => [
      amazonDelivery("111-0000000-0000002", "SyntheticShipB2"),
    ]);
    const [summary] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(summary).toMatchObject({ standaloneShipments: 0, error: null });
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(1);
    const registration = await registrationFor(ctx.db, prior.shipmentIds[0]!);
    expect(registration?.status).toBe("synced_from_provider");
  });

  it("flags a scanless completed delivery without recording it delivered, and arms bursts for out-for-delivery", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    let deliveries: unknown[] = [upsDelivery()];
    const { ports, fake } = parcelPorts(() => deliveries);
    await runParcelSync(ctx.db, "hourly", {}, ports);
    const [tracked] = await getDb(ctx.db).select().from(shipment);
    expect(tracked?.trackingNumber).toBe(UPS_NUMBER);
    expect(fake.calls).toEqual({ burst: 0, clear: 1 });

    deliveries = [
      upsDelivery({
        status_code: 4,
        events: [
          { event: "Out For Delivery Today", date: isoLike(0) },
          ...upsDelivery().events,
        ],
      }),
    ];
    await runParcelSync(ctx.db, "burst", {}, ports);
    expect(fake.calls.burst).toBe(1);

    deliveries = [upsDelivery({ status_code: 0, events: [] })];
    await runParcelSync(ctx.db, "hourly", {}, ports);
    const registration = await registrationFor(ctx.db, tracked!.shortcode);
    expect(registration).toMatchObject({
      emptyDeliveredWarning: true,
      lastParcelStatusCode: 0,
    });
    const kinds = (
      await getDb(ctx.db)
        .select({ event: shipmentObservation.event })
        .from(shipmentObservation)
        .where(eq(shipmentObservation.shipmentId, tracked!.id))
    ).map((row) => row.event.kind);
    expect(kinds).toContain("out_for_delivery");
    expect(kinds).not.toContain("delivered");
  });

  it("stands public tracking-page polling down while a tracking API tracks the Shipment", async () => {
    const normalized = normalizeParcelDelivery(upsDelivery(), {
      externalAccountKey: "parcel:synthetic-member",
      capturedAt: new Date(Date.now() - 60_000),
    });
    const recorded = await recordShipmentEvidence(
      ctx.db,
      {
        source: normalized.source,
        purchaseId: null,
        shipments: [normalized.packet!],
      },
      ctx.actor,
    );
    const [row] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, recorded.shipmentIds[0]!));
    const shipmentId = parseEntityId("shipment", row!.id);
    const now = new Date();
    await getDb(ctx.db)
      .insert(shipmentTrackingLink)
      .values([
        {
          url: "https://tracking.example/synthetic-linked",
          portalKind: "narvar",
          shipmentId,
          nextCheckAt: new Date(now.getTime() - 60_000),
          expiresAt: new Date(now.getTime() + DAY_MS),
        },
        {
          url: "https://tracking.example/synthetic-unlinked",
          portalKind: "narvar",
          nextCheckAt: new Date(now.getTime() - 60_000),
          expiresAt: new Date(now.getTime() + DAY_MS),
        },
      ]);
    let checkAt = now;
    const due = async () => {
      const rows = await claimDueTrackingLinks(ctx.db, checkAt, 10);
      checkAt = new Date(checkAt.getTime() + 6 * 60_000);
      return rows.map((link) => link.url);
    };
    expect(await due()).toHaveLength(2);
    // While the 5-minute claim lease is active, an immediate re-claim returns nothing.
    expect(
      await claimDueTrackingLinks(ctx.db, new Date(now.getTime() + 60_000), 10),
    ).toEqual([]);

    await getDb(ctx.db).insert(shipmentTrackingRegistration).values({
      shipmentId,
      provider: "parcel",
      carrierCode: "ups",
      trackingNumber: UPS_NUMBER,
      status: "registered",
    });
    expect(await due()).toEqual([
      "https://tracking.example/synthetic-unlinked",
    ]);

    await getDb(ctx.db)
      .update(shipmentTrackingRegistration)
      .set({ status: "rejected" })
      .where(eq(shipmentTrackingRegistration.shipmentId, shipmentId));
    expect(await due()).toHaveLength(2);
  });
});

/** A synthetic UPS reference: `1Z` and sixteen characters. */
const upsNumber = (index: number) =>
  `1Z999AA1${String(index).padStart(10, "0")}`;

type Db = Parameters<typeof getDb>[0];
type Actor = Parameters<typeof recordShipmentEvidence>[2];

/** Records one Parcel-shaped UPS delivery as evidence, outside any sync. */
async function seedUpsShipment(
  db: Db,
  actor: Actor,
  number: string,
  events: { event: string; date: string }[],
  extraTrackingNumbers: ShipmentEvidence["extraTrackingNumbers"] = [],
) {
  const normalized = normalizeParcelDelivery(
    upsDelivery({ tracking_number: number, events }),
    {
      externalAccountKey: "parcel:synthetic-seed",
      capturedAt: new Date(Date.now() - 60_000),
    },
  );
  const recorded = await recordShipmentEvidence(
    db,
    {
      source: normalized.source,
      purchaseId: null,
      shipments: [{ ...normalized.packet!, extraTrackingNumbers }],
    },
    actor,
  );
  const [row] = await getDb(db)
    .select()
    .from(shipment)
    .where(eq(shipment.shortcode, recorded.shipmentIds[0]!));
  return row!;
}

const AMAZON_TRACKER = (orderId: string, shipmentId: string, index = 0) =>
  `https://www.amazon.com/progress-tracker/package?_encoding=UTF8&orderId=${orderId}&packageIndex=${index}&shipmentId=${shipmentId}`;

/**
 * A retained Amazon notice Email linking one box (or, with `indexes`, several
 * parcels sharing one shipment id), recorded as evidence for its first index,
 * trackingless unless `trackingNumber` names a UPS reference.
 */
async function amazonNotice(
  db: Db,
  actor: Actor,
  partyId: string,
  orderId: string,
  shipmentId: string,
  options: { indexes?: number[]; trackingNumber?: string } = {},
) {
  const indexes = options.indexes ?? [0];
  const trackingNumber = options.trackingNumber ?? null;
  const carrierName = trackingNumber ? "UPS" : null;
  const messageId = `synthetic-amazon-${orderId}-${shipmentId}-${randomUUID()}`;
  const checksum = await sha256Hex(messageId);
  await retainedMailFixture(db, {
    ledgerPartyId: partyId as Parameters<
      typeof retainedMailFixture
    >[1]["ledgerPartyId"],
    messageId,
    checksum,
    content: {
      snippet: null,
      bodyText: null,
      bodyHtml: `<p>Synthetic shipped notice</p>${indexes
        .map(
          (index) =>
            `<a href="${AMAZON_TRACKER(orderId, shipmentId, index).replaceAll("&", "&amp;")}">Track package</a>`,
        )
        .join("")}`,
    },
  });
  const [message] = await getDb(db)
    .select()
    .from(email)
    .where(eq(email.messageId, messageId));
  const source = {
    kind: "email",
    emailId: parseShortcodeFor("email", message!.shortcode),
    checksum,
  } satisfies RecordShipmentEvidenceInput["source"];
  const packet: ShipmentEvidence = {
    shipmentId: null,
    sourceShipmentKey: `amazon:${orderId}:shipmentId=${shipmentId}:packageIndex=${indexes[0]}`,
    distinctPackageEvidence: "Synthetic Amazon notice for one package",
    carrierId: null,
    carrierName,
    trackingNumber,
    extraTrackingNumbers: [],
    purpose: "incoming",
    observations: [
      {
        sourceEventKey: "shipped",
        kind: "vendor_shipped",
        timeBasis: "stated_event",
        time: { kind: "date", value: isoLike(3).slice(0, 10) },
        rawStatus: "Shipped",
        location: null,
        carrierId: null,
        carrierName,
        trackingNumber,
      },
    ],
  };
  const recorded = await recordShipmentEvidence(
    db,
    { source, purchaseId: null, shipments: [packet] },
    actor,
  );
  return recorded.shipmentIds[0]!;
}

const parcelRegistrations = async (db: Db) =>
  getDb(db)
    .select({
      shortcode: shipment.shortcode,
      status: shipmentTrackingRegistration.status,
    })
    .from(shipmentTrackingRegistration)
    .innerJoin(
      shipment,
      eq(shipment.id, shipmentTrackingRegistration.shipmentId),
    );

describe("Parcel Amazon box matching", () => {
  const ctx = withTestDb();

  it("(a) joins a Gmail-first box exactly by order and shipment id", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const gmail = await amazonNotice(
      ctx.db,
      ctx.actor,
      world.party.id,
      "111-0000000-0000101",
      "SynthBoxA1",
    );
    const { ports } = parcelPorts(() => [
      amazonDelivery("111-0000000-0000101", "SynthBoxA1"),
    ]);
    const [summary] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(summary).toMatchObject({ standaloneShipments: 0, error: null });
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(1);
    expect(await parcelRegistrations(ctx.db)).toEqual([
      { shortcode: gmail, status: "synced_from_provider" },
    ]);
  });

  it("does not trust a Parcel-style package key from an unrelated page", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const orderId = "111-0000000-0000110";
    const boxId = "SynthUnprovenBox";
    const normalized = normalizeParcelDelivery(amazonDelivery(orderId, boxId), {
      externalAccountKey: "parcel:synthetic-member",
      capturedAt: new Date(),
    });
    const packet = normalized.packet!;
    const unrelated = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          externalKey: "unrelated-package-page",
          url: "https://tracking.example.test/package",
          capturedAt: new Date().toISOString(),
          content: "Synthetic package shipped",
        },
        purchaseId: null,
        shipments: [packet],
      },
      ctx.actor,
    );
    expect(unrelated.shipmentIds).toHaveLength(1);

    const fromMail = await amazonNotice(
      ctx.db,
      ctx.actor,
      world.party.id,
      orderId,
      boxId,
    );
    expect(unrelated.shipmentIds).not.toContain(fromMail);

    const { ports } = parcelPorts(() => [amazonDelivery(orderId, boxId)]);
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(await parcelRegistrations(ctx.db)).toEqual([
      { shortcode: fromMail, status: "synced_from_provider" },
    ]);
  });

  it("(b) keeps a Parcel-first box on Parcel's own Shipment after Gmail arrives", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const { ports } = parcelPorts(() => [
      amazonDelivery("111-0000000-0000102", "SynthBoxB1"),
    ]);
    const [first] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(first).toMatchObject({ standaloneShipments: 1, error: null });
    const [parcelOwned] = await parcelRegistrations(ctx.db);
    const gmail = await amazonNotice(
      ctx.db,
      ctx.actor,
      world.party.id,
      "111-0000000-0000102",
      "SynthBoxB1",
    );
    // The later Gmail notice joins Parcel's Shipment by its exact key; no duplicate.
    expect(gmail).toBe(parcelOwned?.shortcode);
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(1);
    const [second] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(second).toMatchObject({ standaloneShipments: 0, error: null });
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(1);
    // Parcel's exact `amazon:<order>:<shipment>` key wins; nothing is skipped as ambiguous.
    expect(await parcelRegistrations(ctx.db)).toEqual([parcelOwned]);
  });

  it("(c) gives two boxes on one order with distinct shipment ids their own Shipments", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const gmail = await amazonNotice(
      ctx.db,
      ctx.actor,
      world.party.id,
      "111-0000000-0000103",
      "SynthBoxC1",
    );
    const { ports } = parcelPorts(() => [
      amazonDelivery("111-0000000-0000103", "SynthBoxC1"),
      amazonDelivery("111-0000000-0000103", "SynthBoxC2"),
    ]);
    const [summary] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(summary).toMatchObject({ standaloneShipments: 1, error: null });
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(2);
    const registrations = await parcelRegistrations(ctx.db);
    expect(registrations).toHaveLength(2);
    expect(registrations.map((row) => row.shortcode)).toContain(gmail);
    // A second pull converges: no new Shipment for either box.
    const [again] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(again).toMatchObject({ standaloneShipments: 0, error: null });
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(2);
  });

  it("(d) never matches an overlapping shipment id by substring", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const prior = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/amazon-overlap",
          externalKey: "synthetic-amazon-overlap",
          capturedAt: new Date(Date.now() - 2 * DAY_MS).toISOString(),
          content: "Synthetic Amazon shipment notice",
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey:
              "orderId=111-0000000-0000104:shipmentId=SynthAbc12:index=0",
            distinctPackageEvidence: "Synthetic Amazon package notice.",
            carrierId: null,
            carrierName: null,
            trackingNumber: null,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "shipped",
                kind: "vendor_shipped",
                timeBasis: "stated_event",
                time: { kind: "date", value: isoLike(4).slice(0, 10) },
                rawStatus: "Shipped",
                location: null,
                carrierId: null,
                carrierName: null,
                trackingNumber: null,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const { ports } = parcelPorts(() => [
      amazonDelivery("111-0000000-0000104", "SynthAbc1"),
    ]);
    const [summary] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(summary).toMatchObject({ standaloneShipments: 1, error: null });
    const registrations = await parcelRegistrations(ctx.db);
    expect(registrations).toHaveLength(1);
    expect(registrations[0]?.shortcode).not.toBe(prior.shipmentIds[0]);
  });
});

/** A push-enabled install for the member, so milestone admission has a target. */
async function alertDevice(db: Db, actor: Actor, partyId: LedgerPartyId) {
  const sessionId = randomUUID();
  await getDb(db)
    .insert(session)
    .values({
      id: sessionId,
      token: randomUUID(),
      userId: actor.userId,
      expiresAt: new Date(Date.now() + DAY_MS),
      updatedAt: new Date(),
    });
  const phone = await insertWithShortcode(db, "device", {
    name: "Synthetic phone",
    platform: "ios",
    ledgerPartyId: partyId,
  });
  const install = await insertWithShortcode(db, "deviceInstall", {
    deviceId: phone.id,
    installationId: randomUUID(),
  });
  await getDb(db)
    .update(deviceInstall)
    .set({
      backgroundAlerts: true,
      pushRegistration: {
        token: "a".repeat(64),
        userId: actor.userId,
        sessionId,
        generation: randomUUID(),
        environment: "development",
        appIdentity: "production",
      },
    })
    .where(eq(deviceInstall.id, install.id));
}

const milestoneKeys = async (db: Db) =>
  (
    await getDb(db)
      .select({ key: deviceAlertDelivery.creationKey })
      .from(deviceAlertDelivery)
      .where(like(deviceAlertDelivery.creationKey, "shipment-milestone:%"))
  ).map((row) => row.key);

describe("Parcel milestones and dates", () => {
  const ctx = withTestDb();

  it("records a failed attempt (status 6) as an attempt and never pushes it as delivered", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    await alertDevice(ctx.db, ctx.actor, world.party.id);
    let deliveries: unknown[] = [
      upsDelivery({
        status_code: 6,
        events: [
          { event: "Package could not be delivered", date: isoLike(0) },
          ...upsDelivery().events,
        ],
      }),
    ];
    const { ports } = parcelPorts(() => deliveries);
    await runParcelSync(ctx.db, "hourly", {}, ports);
    const kinds = (
      await getDb(ctx.db)
        .select({ event: shipmentObservation.event })
        .from(shipmentObservation)
    ).map((row) => row.event.kind);
    expect(kinds).toContain("delivery_attempt");
    expect(kinds).not.toContain("delivered");
    expect(
      (await milestoneKeys(ctx.db)).filter((key) => key.endsWith(":delivered")),
    ).toEqual([]);
    // Control: the same device hears a real delivery.
    deliveries = [
      upsDelivery({
        status_code: 0,
        events: [
          { event: "Delivered, Front Door", date: isoLike(0) },
          ...upsDelivery().events,
        ],
      }),
    ];
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(
      (await milestoneKeys(ctx.db)).filter((key) => key.endsWith(":delivered")),
    ).toHaveLength(1);
  });

  it("refuses future-dated local and date stated events but keeps future estimates", async () => {
    const page = (
      time: ShipmentEvidence["observations"][number]["time"],
      timeBasis: "stated_event" | "estimate",
    ) =>
      recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: `https://tracking.example/future-${randomUUID()}`,
            externalKey: `synthetic-future-${randomUUID()}`,
            capturedAt: new Date(Date.now() - 60_000).toISOString(),
            content: "Synthetic tracking page",
          },
          purchaseId: null,
          shipments: [
            {
              shipmentId: null,
              sourceShipmentKey: null,
              distinctPackageEvidence: null,
              carrierId: null,
              carrierName: "UPS",
              trackingNumber: upsNumber(900),
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  sourceEventKey: `scan-${randomUUID()}`,
                  kind: "in_transit",
                  timeBasis: "stated_event",
                  time: { kind: "date", value: isoLike(1).slice(0, 10) },
                  rawStatus: "Arrived at Facility",
                  location: null,
                  carrierId: null,
                  carrierName: "UPS",
                  trackingNumber: upsNumber(900),
                },
                {
                  sourceEventKey: `future-${randomUUID()}`,
                  kind: "delivered",
                  timeBasis,
                  time,
                  rawStatus: "Delivered",
                  location: null,
                  carrierId: null,
                  carrierName: "UPS",
                  trackingNumber: upsNumber(900),
                },
              ],
            },
          ],
        },
        ctx.actor,
      );
    await expect(
      page({ kind: "date", value: "2099-01-01" }, "stated_event"),
    ).rejects.toThrow(/only an estimate may name a future day/);
    await expect(
      page(
        { kind: "local", value: "2099-01-01T10:00", timezone: null },
        "stated_event",
      ),
    ).rejects.toThrow(/only an estimate may name a future day/);
    await expect(
      page({ kind: "date", value: "2099-01-01" }, "estimate"),
    ).resolves.toMatchObject({ insertedObservations: 2 });
  });

  it("admits no push for a milestone dated after tomorrow", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    await alertDevice(ctx.db, ctx.actor, world.party.id);
    const inTwoDays = shiftPlainDate(householdLocalDate(), 2);
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/synthetic-ahead",
          externalKey: "synthetic-ahead",
          capturedAt: new Date(Date.now() - 60_000).toISOString(),
          content: "Synthetic tracking page",
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: null,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "UPS",
            trackingNumber: upsNumber(901),
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "ahead-delivered",
                kind: "delivered",
                timeBasis: "stated_event",
                time: { kind: "date", value: inTwoDays },
                rawStatus: "Delivered",
                location: null,
                carrierId: null,
                carrierName: "UPS",
                trackingNumber: upsNumber(901),
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    expect(await milestoneKeys(ctx.db)).toEqual([]);
  });
});

describe("Parcel registration safety", () => {
  const ctx = withTestDb();

  it.each([
    { status: "registered", reconnect: false },
    { status: "disconnected", reconnect: true },
    { status: "uncertain", reconnect: false },
    { status: "uncertain", reconnect: true },
  ])(
    "ignores a deleted $status replay (reconnect: $reconnect) and allows reuse",
    async ({ status, reconnect }) => {
      await memberImportWorld(ctx.db, ctx.actor);
      const number = upsNumber(51);
      const seeded = await seedUpsShipment(ctx.db, ctx.actor, number, [
        { event: "Arrived at Facility", date: isoLike(1) },
      ]);
      let description = `Cubby ${seeded.shortcode}`;
      const deliveries = () => [
        upsDelivery({ tracking_number: number, description }),
      ];
      const original = parcelPorts(deliveries, {
        initial: { meta: { connectionGeneration: 1 } },
        addReply: () =>
          status === "uncertain"
            ? new Response("upstream timeout", { status: 504 })
            : Response.json({ success: true }),
      });
      await registerShipmentWithParcel(ctx.db, seeded.id, original.ports);
      expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
        status: status === "uncertain" ? "uncertain" : "registered",
      });
      await getDb(ctx.db)
        .update(shipment)
        .set({ deletedAt: new Date() })
        .where(eq(shipment.id, seeded.id));
      if (status === "disconnected") {
        const disconnected = parcelPorts(() => [], {
          initial: { connected: false, meta: { connectionGeneration: 2 } },
        });
        await runParcelSync(ctx.db, "hourly", {}, disconnected.ports);
      }
      expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
        status,
      });
      const { ports } = reconnect
        ? parcelPorts(deliveries, {
            initial: { meta: { connectionGeneration: 2 } },
          })
        : original;
      for (let pull = 0; pull < 2; pull++) {
        const [replay] = await runParcelSync(ctx.db, "hourly", {}, ports);
        expect(replay).toMatchObject({
          deliveriesSeen: 1,
          standaloneShipments: 0,
          error: null,
        });
      }
      expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(1);
      description = "Different delivery";
      const [reuse] = await runParcelSync(ctx.db, "hourly", {}, ports);
      expect(reuse).toMatchObject({ standaloneShipments: 1, error: null });
    },
  );

  it("does not suppress another member's delivery with the same label and tracking number", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const number = upsNumber(52);
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, number, [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const { ports } = parcelPorts(
      () => [
        upsDelivery({
          tracking_number: number,
          description: `Cubby ${seeded.shortcode}`,
        }),
      ],
      { householdDefault: () => world.party.id },
    );
    await registerShipmentWithParcel(ctx.db, seeded.id, ports);
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      ledgerPartyId: world.party.id,
      status: "registered",
    });
    await getDb(ctx.db)
      .update(shipment)
      .set({ deletedAt: new Date() })
      .where(eq(shipment.id, seeded.id));

    const other = await seedAdditionalMember(
      ctx.db,
      "synthetic-parcel-replay-member",
      "Synthetic Parcel member",
      "parcel-replay-member@example.test",
    );
    const [summary] = await runParcelSync(
      ctx.db,
      "manual",
      { ledgerPartyId: other.id },
      ports,
    );
    expect(summary).toMatchObject({
      ledgerPartyId: other.id,
      standaloneShipments: 1,
      error: null,
    });
  });

  it("keeps a confirmed cap through a low recent count until a manual add succeeds", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(1), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const { ports, fake, added } = parcelPorts(() => [upsDelivery()], {
      initial: { meta: { capReachedAtMs: 1, recentDeliveryCount: 199 } },
    });
    const [summary] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(summary?.capWarning).toBe(true);
    expect(fake.meta()).toMatchObject({
      capReachedAtMs: 1,
      recentDeliveryCount: 1,
    });
    expect(added).toEqual([]);
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "paused_cap",
      attemptCount: 0,
    });
    await registerShipmentWithParcel(ctx.db, seeded.id, ports);
    expect(added.map((row) => row.tracking_number)).toEqual([upsNumber(1)]);
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "registered",
      claimToken: null,
    });
    expect(fake.meta()).not.toHaveProperty("capReachedAtMs");
  });

  it("claims a registration once and never lets a late outcome overwrite a newer state", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(2), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const now = new Date();
    const target = {
      shipmentId: seeded.id,
      provider: "parcel" as const,
      ledgerPartyId: randomUUID(),
      carrierCode: "ups",
      trackingNumber: upsNumber(2),
      connectionGeneration: 0,
      at: now,
    };
    const first = await claimTrackingRegistration(ctx.db, target);
    expect(first).not.toBeNull();
    expect(await claimTrackingRegistration(ctx.db, target)).toBeNull();
    await recordTrackingProviderSync(ctx.db, {
      ...target,
      statusCode: 2,
      emptyDeliveredWarning: false,
    });
    expect(
      await settleTrackingRegistration(ctx.db, {
        shipmentId: seeded.id,
        provider: "parcel",
        token: first!,
        connectionGeneration: 0,
        status: "pending",
        lastError: "late failure",
        attempted: true,
        at: now,
      }),
    ).toBe(false);
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "synced_from_provider",
      lastError: null,
    });

    // A claim abandoned past its lease can be taken over; only the new holder settles.
    const other = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(3), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const stale = {
      ...target,
      shipmentId: other.id,
      trackingNumber: upsNumber(3),
    };
    const abandoned = await claimTrackingRegistration(ctx.db, stale);
    const later = new Date(now.getTime() + 11 * 60_000);
    const fresh = await claimTrackingRegistration(ctx.db, {
      ...stale,
      at: later,
    });
    expect(fresh).not.toBeNull();
    const settle = (token: string, status: "registered" | "pending") =>
      settleTrackingRegistration(ctx.db, {
        shipmentId: other.id,
        provider: "parcel",
        token,
        connectionGeneration: 0,
        status,
        lastError: null,
        attempted: true,
        at: later,
      });
    expect(await settle(abandoned!, "pending")).toBe(false);
    expect(await settle(fresh!, "registered")).toBe(true);
    expect(await settle(fresh!, "pending")).toBe(false);
    expect(await registrationFor(ctx.db, other.shortcode)).toMatchObject({
      status: "registered",
      attemptCount: 1,
    });
  });

  it("defers a Shipment whose purchaser's account is unreadable instead of using the household default", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const purchaser = await seedAdditionalMember(
      ctx.db,
      "synthetic-unreachable-parcel-member",
      "Synthetic unreachable member",
      "unreachable-parcel@example.test",
    );
    const owned = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(4), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const unowned = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(5), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const bought = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: world.vendor.id,
      date: householdLocalDate(),
      purchaserOverrideId: purchaser.id,
    });
    await getDb(ctx.db)
      .update(shipment)
      .set({ purchaseId: bought.id })
      .where(eq(shipment.id, owned.id));
    const { ports, added } = parcelPorts(() => [], {
      account: (ledgerPartyId, fallback) =>
        ledgerPartyId === purchaser.id
          ? {
              ...fallback,
              getAccountState: async () => {
                throw new Error("synthetic account object unavailable");
              },
            }
          : fallback,
    });
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(added.map((row) => row.tracking_number)).toEqual([upsNumber(5)]);
    expect(await registrationFor(ctx.db, owned.shortcode)).toBeNull();
    expect(await registrationFor(ctx.db, unowned.shortcode)).toMatchObject({
      status: "registered",
    });
  });

  it("selects candidates by recent activity, past a backlog of delivered Shipments", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    // Created first, so a newest-created window of 40 would never reach it.
    const active = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(100), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    for (let index = 0; index < 42; index++)
      await seedUpsShipment(ctx.db, ctx.actor, upsNumber(200 + index), [
        { event: "Delivered", date: isoLike(1) },
      ]);
    const { ports, added } = parcelPorts(() => []);
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(added.map((row) => row.tracking_number)).toEqual([upsNumber(100)]);
    expect(await registrationFor(ctx.db, active.shortcode)).toMatchObject({
      status: "registered",
    });
  });

  it("resumes tracking-page polling when the Parcel account disconnects or the Shipment has no number", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(6), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const shipmentId = parseEntityId("shipment", seeded.id);
    const now = new Date();
    await getDb(ctx.db)
      .insert(shipmentTrackingLink)
      .values({
        url: "https://tracking.example/synthetic-resume",
        portalKind: "narvar",
        shipmentId,
        nextCheckAt: new Date(now.getTime() - 60_000),
        expiresAt: new Date(now.getTime() + DAY_MS),
      });
    await getDb(ctx.db)
      .insert(shipmentTrackingRegistration)
      .values({
        shipmentId,
        provider: "parcel",
        ledgerPartyId: world.party.id,
        carrierCode: "ups",
        trackingNumber: upsNumber(6),
        status: "registered",
      });
    let checkAt = now;
    const due = async () => {
      const rows = await claimDueTrackingLinks(ctx.db, checkAt, 10);
      checkAt = new Date(checkAt.getTime() + 6 * 60_000);
      return rows.map((link) => link.url);
    };
    expect(await due()).toEqual([]);
    const { ports } = parcelPorts(() => [], {
      initial: { connected: false, hasCredentials: false },
    });
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "disconnected",
    });
    expect(await due()).toEqual(["https://tracking.example/synthetic-resume"]);

    // An active registration on a Shipment without its own number never suppresses the page.
    await getDb(ctx.db)
      .update(shipmentTrackingRegistration)
      .set({ status: "registered" })
      .where(eq(shipmentTrackingRegistration.shipmentId, shipmentId));
    await getDb(ctx.db)
      .update(shipment)
      .set({ trackingNumber: null })
      .where(eq(shipment.id, shipmentId));
    expect(await due()).toEqual(["https://tracking.example/synthetic-resume"]);
  });

  it("matches alternate tracking numbers, warns about unplaced scanless completions and survives a malformed estimate", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const seeded = await seedUpsShipment(
      ctx.db,
      ctx.actor,
      upsNumber(7),
      [{ event: "Arrived at Facility", date: isoLike(1) }],
      [{ carrierId: null, carrierName: "UPS", trackingNumber: upsNumber(8) }],
    );
    expect(seeded.extraTrackingNumbers).toHaveLength(1);
    const { ports } = parcelPorts(() => [
      upsDelivery({
        tracking_number: upsNumber(8),
        timestamp_expected: 1e15,
        events: [{ event: "Departed Facility", date: isoLike(0) }],
      }),
      upsDelivery({
        tracking_number: upsNumber(9),
        status_code: 0,
        events: [],
      }),
    ]);
    const [summary] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(summary).toMatchObject({
      deliveriesSeen: 2,
      standaloneShipments: 0,
      updatedShipments: 1,
      error: null,
    });
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(1);
    expect(summary?.warnings).toHaveLength(1);
    const [receipt] = await getDb(ctx.db).select().from(parcelSyncReceipt);
    expect(receipt?.warning).toMatch(/completed with no scans/);
    expect(receipt?.warning).not.toContain(upsNumber(9));
    // Only the placed delivery counts as synced from Parcel; the unplaced
    // scanless one recorded no Shipment, so it claims no registration.
    const synced = await getDb(ctx.db)
      .select({
        shipmentId: shipmentTrackingRegistration.shipmentId,
        status: shipmentTrackingRegistration.status,
      })
      .from(shipmentTrackingRegistration);
    expect(synced).toEqual([
      { shipmentId: seeded.id, status: "synced_from_provider" },
    ]);
  });
});

/** A Settings-side Parcel account object: credentials, flags and meta in memory. */
function fakeParcelHandle(): {
  handle: ParcelAccountHandle;
  state: () => ExternalAccountState;
  credentials: () => ExternalAccountJsonObject | null;
} {
  let state: ExternalAccountState = {
    provider: null,
    connected: false,
    hasCredentials: false,
    accountLabel: null,
    meta: null,
    updatedAt: null,
  };
  let credentials: ExternalAccountJsonObject | null = null;
  const bump = () => {
    const generation = Number(state.meta?.connectionGeneration ?? 0) + 1;
    state = {
      ...state,
      meta: { ...state.meta, connectionGeneration: generation },
    };
  };
  const gate = {
    provider: "parcel" as const,
    connected: true,
    status: "open" as const,
    retryAt: null,
    streak: 0,
    upstream429Count: 0,
    localDeferralCount: 0,
    lastUpstream429At: null,
    lastErrorDetail: null,
    updatedAt: null,
  };
  const handle: ParcelAccountHandle = {
    getAccountState: async () => state,
    patchAccountMeta: async ({ patch }) => {
      const meta: ExternalAccountJsonObject = { ...state.meta };
      for (const [key, value] of Object.entries(patch))
        if (value === null) delete meta[key];
        else meta[key] = value;
      state = { ...state, meta };
      return state;
    },
    setCredentials: async (input) => {
      credentials = input.credentials;
      state = {
        ...state,
        provider: input.provider,
        connected: input.credentials !== null,
        hasCredentials: input.credentials !== null,
        ...(input.accountLabel !== undefined && {
          accountLabel: input.accountLabel,
        }),
      };
      bump();
      return state;
    },
    disconnect: async () => {
      credentials = null;
      state = { ...state, connected: false, hasCredentials: false };
      bump();
      return state;
    },
    gateState: async () => gate,
    reportGateOutcome: async () => gate,
    clearRateLimit: async () => gate,
    reserveQuota: async () => ({
      ok: true,
      quotas: [],
      credentials,
    }),
    getQuotaStatus: async () => [],
    burstState: async () => null,
  };
  return { handle, state: () => state, credentials: () => credentials };
}

const trackingApiBlock = (
  report: Awaited<ReturnType<typeof shipmentOperatorReport>>,
) =>
  report.blocks.find(
    (
      block,
    ): block is Extract<(typeof report.blocks)[number], { kind: "records" }> =>
      block.kind === "records" && block.key === "operator:tracking-api",
  );

describe("Parcel account and operator surfaces", () => {
  const ctx = withTestDb();

  it("warns on a scanless completion in shipment.operator and offers Sync Parcel now", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    let deliveries: unknown[] = [upsDelivery()];
    const { ports } = parcelPorts(() => deliveries);
    await runParcelSync(ctx.db, "hourly", {}, ports);
    deliveries = [upsDelivery({ status_code: 0, events: [] })];
    await runParcelSync(ctx.db, "hourly", {}, ports);
    const [tracked] = await getDb(ctx.db).select().from(shipment);

    const report = await shipmentOperatorReport(ctx.db, tracked!.shortcode);
    expect(report.operator?.health).toBe("warning");
    expect(report.operator?.summary).toContain(PARCEL_EMPTY_DELIVERED_WARNING);
    const block = trackingApiBlock(report);
    expect(block?.rows).toMatchObject([
      {
        title: "Parcel · ups",
        trailing: UPS_NUMBER,
        state: { kind: "running", label: "Synced" },
      },
    ]);
    expect(block?.rows[0]?.lines).toContainEqual({
      text: PARCEL_EMPTY_DELIVERED_WARNING,
      tone: "warning",
    });
    expect(block?.commands).toMatchObject([
      {
        label: "Sync Parcel now",
        // The account that tracks it, not whoever presses the button.
        request: {
          kind: "operation",
          operation: "parcel.syncNow",
          body: { ledgerPartyId: world.party.shortcode },
        },
      },
    ]);
  });

  it("offers Register in Parcel exactly while a Parcel account is connected, then shows the registration", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(21), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const connected = new Set<string>();
    const report = () =>
      shipmentOperatorReport(ctx.db, seeded.shortcode, {
        connectedParcelMembers: async () => connected,
      });
    // A recent sync receipt alone never offers it: only a live connection does.
    const { ports, added } = parcelPorts(() => []);
    await runParcelSync(ctx.db, "burst", {}, ports);
    const before = trackingApiBlock(await report());
    expect(before?.rows).toEqual([]);
    expect(before?.commands).toEqual([]);

    connected.add(world.party.id);
    const offered = trackingApiBlock(await report());
    expect(offered?.commands).toMatchObject([
      {
        label: "Register in Parcel",
        request: {
          kind: "operation",
          operation: "parcel.registerShipment",
          body: { shipmentId: seeded.shortcode },
        },
      },
    ]);

    expect(
      await registerShipmentWithParcel(ctx.db, seeded.id, ports),
    ).toMatchObject({ status: "registered" });
    expect(
      await registerShipmentWithParcel(ctx.db, seeded.id, ports),
    ).toMatchObject({ status: "already_registered" });
    expect(added).toMatchObject([
      { tracking_number: upsNumber(21), carrier_code: "ups" },
    ]);
    const registered = trackingApiBlock(await report());
    expect(registered?.rows).toMatchObject([
      { state: { kind: "running", label: "Registered" } },
    ]);
    expect(registered?.commands?.map((command) => command.label)).toEqual([
      "Sync Parcel now",
    ]);
  });

  it("stores a key only after Parcel accepts it, never echoing it, and releases registrations on disconnect", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const fake = fakeParcelHandle();
    const householdDefault = memoryHouseholdDefault();
    const refusing = (async () =>
      Response.json(
        { success: false, error_message: `Invalid api key ${API_KEY}` },
        { status: 401 },
      )) as typeof fetch;
    const refused = connectParcel(
      ctx.db,
      {
        ledgerPartyId: world.party.id,
        account: fake.handle,
        connect: { apiKey: API_KEY, isHouseholdDefault: true },
      },
      refusing,
      householdDefault,
    );
    await expect(refused).rejects.toThrow(/didn't accept this API key/u);
    await expect(refused).rejects.not.toThrow(API_KEY);
    expect(fake.credentials()).toBeNull();

    const accepting = (async () =>
      Response.json({
        success: true,
        deliveries: [
          upsDelivery(),
          upsDelivery({ tracking_number: upsNumber(3) }),
        ],
      })) as typeof fetch;
    const connected = await connectParcel(
      ctx.db,
      {
        ledgerPartyId: world.party.id,
        account: fake.handle,
        connect: { apiKey: API_KEY, isHouseholdDefault: true },
      },
      accepting,
      householdDefault,
    );
    expect(connected).toMatchObject({
      connected: true,
      isHouseholdDefault: true,
      recentDeliveryCount: 2,
      capWarning: false,
    });
    expect(JSON.stringify(connected)).not.toContain(API_KEY);
    expect(fake.credentials()).toEqual({ apiKey: API_KEY });

    // A tracked Shipment on this account returns to tracking pages on disconnect.
    const { ports } = parcelPorts(() => [upsDelivery()]);
    await runParcelSync(ctx.db, "hourly", {}, ports);
    const [tracked] = await getDb(ctx.db).select().from(shipment);
    expect((await registrationFor(ctx.db, tracked!.shortcode))?.status).toBe(
      "synced_from_provider",
    );
    const disconnected = await disconnectParcel(
      ctx.db,
      { ledgerPartyId: world.party.id, account: fake.handle },
      householdDefault,
    );
    expect(await householdDefault.get()).toBeNull();
    expect(disconnected).toMatchObject({
      connected: false,
      isHouseholdDefault: false,
    });
    expect((await registrationFor(ctx.db, tracked!.shortcode))?.status).toBe(
      "disconnected",
    );
  });
});

describe("Parcel Amazon sibling boxes", () => {
  const ctx = withTestDb();

  it("keeps parcels sharing one shipment id off Parcel's box, and joins a numbered notice that names it exactly", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const { ports } = parcelPorts(() => [
      amazonDelivery("111-0000000-0000201", "SynthShared1"),
      amazonDelivery("111-0000000-0000202", "SynthSingle1"),
    ]);
    const [first] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(first).toMatchObject({ standaloneShipments: 2, error: null });
    const parcelOwned = new Map(
      (await parcelRegistrations(ctx.db)).map((row) => [row.shortcode, row]),
    );

    // One notice links packageIndex 0 and 1 under the same shipment id: two
    // parcels Parcel's single `amazon:<order>:<shipment>` key cannot tell apart.
    const sibling = await amazonNotice(
      ctx.db,
      ctx.actor,
      world.party.id,
      "111-0000000-0000201",
      "SynthShared1",
      { indexes: [0, 1] },
    );
    expect(parcelOwned.has(sibling)).toBe(false);

    // A numbered notice for a single-parcel box still joins Parcel's Shipment.
    const numbered = await amazonNotice(
      ctx.db,
      ctx.actor,
      world.party.id,
      "111-0000000-0000202",
      "SynthSingle1",
      { trackingNumber: upsNumber(300) },
    );
    expect(parcelOwned.has(numbered)).toBe(true);
    const [joined] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.shortcode, numbered));
    expect(joined?.trackingNumber).toBe(upsNumber(300));
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(3);
  });

  it("never joins a named box onto an order's Shipment that names no Amazon shipment id", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const unboxed = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(301), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    await getDb(ctx.db).execute(
      sql`UPDATE "Shipment" SET "orderId" = '111-0000000-0000203' WHERE id = ${unboxed.id}::uuid`,
    );
    const { ports } = parcelPorts(() => [
      amazonDelivery("111-0000000-0000203", "SynthSibling2"),
    ]);
    const [summary] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(summary).toMatchObject({ standaloneShipments: 1, error: null });
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(2);
    expect(await registrationFor(ctx.db, unboxed.shortcode)).not.toMatchObject({
      carrierCode: "amzlus",
    });
  });
});

describe("Parcel add outcomes and connections", () => {
  const ctx = withTestDb();

  it("settles an add with an unknown outcome as uncertain, then lets the next pull decide", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const listed = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(400), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    let deliveries: unknown[] = [];
    const { ports, added } = parcelPorts(() => deliveries, {
      addReply: () => new Response("upstream timeout", { status: 504 }),
    });
    const [first] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(added.map((row) => row.tracking_number)).toEqual([upsNumber(400)]);
    expect(first?.error).toMatch(/left unknown/u);
    expect(await registrationFor(ctx.db, listed.shortcode)).toMatchObject({
      status: "uncertain",
      claimToken: null,
    });
    const [receipt] = await getDb(ctx.db).select().from(parcelSyncReceipt);
    expect(receipt?.error).toMatch(/left unknown/u);

    // An uncertain add is never retried blind, and manual adds wait for the pull too.
    expect(
      await registerShipmentWithParcel(ctx.db, listed.id, ports),
    ).toMatchObject({ status: "deferred" });
    expect(added).toHaveLength(1);

    // The next pull lists it: Parcel stored the add after all.
    deliveries = [
      upsDelivery({
        tracking_number: upsNumber(400),
        events: [{ event: "Departed Facility", date: isoLike(0) }],
      }),
    ];
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(added).toHaveLength(1);
    expect(await registrationFor(ctx.db, listed.shortcode)).toMatchObject({
      status: "synced_from_provider",
    });
  });

  it("keeps an unlisted uncertain add pending reconciliation after a partial pull", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const number = upsNumber(607);
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, number, [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    let deliveries: unknown[] = [];
    const { ports, added } = parcelPorts(() => deliveries, {
      addReply: () => new Response("upstream timeout", { status: 504 }),
    });
    await registerShipmentWithParcel(ctx.db, seeded.id, ports);
    expect(added).toHaveLength(1);

    deliveries = [
      upsDelivery({ tracking_number: upsNumber(608) }),
      { tracking_number: number },
    ];
    const [partial] = await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(partial?.error).toContain("1 unreadable deliveries");
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "uncertain",
    });
    expect(added).toHaveLength(1);

    deliveries = [upsDelivery({ tracking_number: number }), { rejected: true }];
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "synced_from_provider",
    });
    expect(added).toHaveLength(1);
  });

  it("reports a deferral when another pull has already settled the add claim", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const number = upsNumber(611);
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, number, [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const { ports, added } = parcelPorts(() => [], {
      addReply: async () => {
        await recordTrackingProviderSync(ctx.db, {
          shipmentId: seeded.id,
          provider: "parcel",
          ledgerPartyId: world.party.id,
          connectionGeneration: 0,
          at: new Date(),
          carrierCode: "ups",
          trackingNumber: number,
          statusCode: 2,
          emptyDeliveredWarning: false,
        });
        return Response.json({ success: true });
      },
    });
    await expect(
      registerShipmentWithParcel(ctx.db, seeded.id, ports),
    ).resolves.toMatchObject({
      status: "deferred",
    });
    expect(added).toHaveLength(1);
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "synced_from_provider",
      claimToken: null,
    });
  });

  it("discards a pull response from a replaced connection", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const { ports, fake } = parcelPorts(() => [], {
      initial: { meta: { connectionGeneration: 1 } },
    });
    ports.fetch = async () => {
      await fake.account.patchAccountMeta({
        provider: "parcel",
        patch: {
          connectionGeneration: 2,
          recentDeliveryCount: 9,
          lastSyncedAtMs: 1,
        },
      });
      return Response.json({ success: true, deliveries: [upsDelivery()] });
    };
    const [summary] = await runParcelSync(
      ctx.db,
      "manual",
      { ledgerPartyId: world.party.id },
      ports,
    );
    expect(summary).toMatchObject({ localDeferralCount: 1, deliveriesSeen: 0 });
    expect(fake.meta()).toMatchObject({
      connectionGeneration: 2,
      recentDeliveryCount: 9,
      lastSyncedAtMs: 1,
    });
    expect(fake.calls).toEqual({ burst: 0, clear: 0 });
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(0);
  });

  it("does not add when scoped rediscovery finds a new connection", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const old = fakeParcelAccount({ meta: { connectionGeneration: 1 } });
    const next = fakeParcelAccount({ meta: { connectionGeneration: 2 } });
    let discoveries = 0;
    const { ports, added } = parcelPorts(() => [], {
      account: () => (++discoveries === 1 ? old.account : next.account),
    });
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(609), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    await runParcelSync(
      ctx.db,
      "manual",
      { ledgerPartyId: world.party.id },
      ports,
    );
    expect(discoveries).toBe(2);
    expect(added).toHaveLength(0);
    expect(await registrationFor(ctx.db, seeded.shortcode)).toBeNull();
  });

  it("releases an uncertain add Parcel never listed back to pending and retries it", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const missing = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(401), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    let reply = () => new Response(null, { status: 202 });
    const { ports, added } = parcelPorts(() => [], {
      addReply: () => reply(),
    });
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(await registrationFor(ctx.db, missing.shortcode)).toMatchObject({
      status: "uncertain",
    });
    reply = () => Response.json({ success: true });
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(added.map((row) => row.tracking_number)).toEqual([
      upsNumber(401),
      upsNumber(401),
    ]);
    expect(await registrationFor(ctx.db, missing.shortcode)).toMatchObject({
      status: "registered",
    });
  });

  it("adds nothing for an account whose pull failed this sync", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const waiting = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(402), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const { ports } = parcelPorts(() => []);
    const attemptedUrls: string[] = [];
    const failing = {
      ...ports,
      fetch: (async (input: RequestInfo | URL) => {
        attemptedUrls.push(new Request(input).url);
        return new Response("<html>maintenance</html>", {
          status: 200,
        });
      }) as typeof fetch,
    };
    const [summary] = await runParcelSync(ctx.db, "hourly", {}, failing);
    expect(summary?.error).toMatch(/deliveries envelope/u);
    expect(attemptedUrls).toEqual([
      "https://api.parcel.app/external/deliveries/?filter_mode=recent",
    ]);
    expect(await registrationFor(ctx.db, waiting.shortcode)).toBeNull();
  });

  it("checks the cap pause with the add's quota reservation, and never for a manual add", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(403), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const reservations: { bucket: string; rejectIfCapPaused?: boolean }[] = [];
    const { ports, fake } = parcelPorts(() => [], {
      account: (_, fallback) => ({
        ...fallback,
        reserveQuota: async (input) => {
          reservations.push({
            bucket: input.quotas[0]!.bucketKey,
            rejectIfCapPaused: input.rejectIfCapPaused,
          });
          // The store fills between the pull and the add.
          if (input.quotas[0]!.bucketKey === "parcel:add")
            await fallback.patchAccountMeta({
              provider: "parcel",
              patch: { capReachedAtMs: 1 },
            });
          return fallback.reserveQuota(input);
        },
      }),
    });
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(reservations).toContainEqual({
      bucket: "parcel:add",
      rejectIfCapPaused: true,
    });
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "paused_cap",
      attemptCount: 0,
    });
    reservations.length = 0;
    await registerShipmentWithParcel(ctx.db, seeded.id, ports);
    expect(reservations).toContainEqual({
      bucket: "parcel:add",
      rejectIfCapPaused: undefined,
    });
    expect(fake.meta()).not.toHaveProperty("capReachedAtMs");
  });

  it("fences adds and registrations on the account's connection generation", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(404), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const now = new Date();
    const target = {
      shipmentId: seeded.id,
      provider: "parcel" as const,
      ledgerPartyId: world.party.id,
      carrierCode: "ups",
      trackingNumber: upsNumber(404),
      connectionGeneration: 1,
      at: now,
    };
    const newer = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(610), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    await recordTrackingProviderSync(ctx.db, {
      ...target,
      shipmentId: newer.id,
      trackingNumber: upsNumber(610),
      connectionGeneration: 3,
      statusCode: 2,
      emptyDeliveredWarning: false,
    });
    // An add in flight when the member disconnects can never land afterwards.
    const token = await claimTrackingRegistration(ctx.db, target);
    expect(
      await releaseTrackingRegistrationsForAccount(ctx.db, {
        beforeGeneration: 2,
        provider: "parcel",
        ledgerPartyId: world.party.id,
        at: now,
      }),
    ).toBe(1);
    expect(
      await settleTrackingRegistration(ctx.db, {
        shipmentId: seeded.id,
        provider: "parcel",
        token: token!,
        connectionGeneration: 1,
        status: "registered",
        lastError: null,
        attempted: true,
        at: now,
      }),
    ).toBe(false);
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "disconnected",
      claimToken: null,
    });

    expect(await registrationFor(ctx.db, newer.shortcode)).toMatchObject({
      status: "synced_from_provider",
      connectionGeneration: 3,
    });

    // A synced row from the old key is released and re-added under the new one.
    await recordTrackingProviderSync(ctx.db, {
      ...target,
      statusCode: 2,
      emptyDeliveredWarning: false,
    });
    const { ports, added } = parcelPorts(() => [], {
      initial: { meta: { connectionGeneration: 2 } },
    });
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(added.map((row) => row.tracking_number)).toEqual([upsNumber(404)]);
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "registered",
      connectionGeneration: 2,
    });
  });

  it("releases synced registrations when a key is replaced", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const fake = fakeParcelHandle();
    const householdDefault = memoryHouseholdDefault();
    const accepting = (async () =>
      Response.json({ success: true, deliveries: [] })) as typeof fetch;
    const connect = () =>
      connectParcel(
        ctx.db,
        {
          ledgerPartyId: world.party.id,
          account: fake.handle,
          connect: { apiKey: API_KEY },
        },
        accepting,
        householdDefault,
      );
    await connect();
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(405), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    await recordTrackingProviderSync(ctx.db, {
      shipmentId: seeded.id,
      provider: "parcel",
      ledgerPartyId: world.party.id,
      carrierCode: "ups",
      trackingNumber: upsNumber(405),
      statusCode: 2,
      emptyDeliveredWarning: false,
      connectionGeneration: 1,
      at: new Date(),
    });
    await fake.handle.patchAccountMeta({
      provider: "parcel",
      patch: { capReachedAtMs: 1, lastSyncedAtMs: 1 },
    });
    const replaced = await connect();
    expect(replaced).toMatchObject({
      connected: true,
      capReachedAt: null,
      lastSyncedAt: null,
      isHouseholdDefault: false,
    });
    expect(await registrationFor(ctx.db, seeded.shortcode)).toMatchObject({
      status: "disconnected",
    });
  });

  it("registers only under the purchaser or the one household default, and says so", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const unowned = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(406), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const { ports, added } = parcelPorts(() => [], {
      householdDefault: () => null,
    });
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(added).toEqual([]);
    expect(
      await registerShipmentWithParcel(ctx.db, unowned.id, ports),
    ).toMatchObject({ status: "no_account" });
  });

  it("records an unregistrable carrier as unsupported so it stops filling candidate pages", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const unknown = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(407), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    await getDb(ctx.db)
      .update(shipment)
      .set({ trackingNumber: "SYNTHETIC-UNKNOWN-CARRIER-1", carrierId: null })
      .where(eq(shipment.id, unknown.id));
    const { ports, added } = parcelPorts(() => []);
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(added).toEqual([]);
    expect(await registrationFor(ctx.db, unknown.shortcode)).toMatchObject({
      status: "unsupported",
      attemptCount: 0,
    });
    expect(
      await registerShipmentWithParcel(ctx.db, unknown.id, ports),
    ).toMatchObject({ status: "ineligible" });
  });

  it("adds a package once its carrier becomes known", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const late = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(409), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const setCarrier = (carrierId: typeof shipment.$inferSelect.carrierId) =>
      getDb(ctx.db)
        .update(shipment)
        .set({
          trackingNumber: "SYNTHETIC-LATE-CARRIER-1",
          carrierId,
          updatedAt: new Date(),
        })
        .where(eq(shipment.id, late.id));
    const carrier = await insertWithShortcode(ctx.db, "vendor", {
      name: "UPS",
    });
    await setCarrier(null);
    const { ports, added } = parcelPorts(() => []);
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(added).toEqual([]);
    await setCarrier(carrier.id);
    await runParcelSync(ctx.db, "hourly", {}, ports);
    expect(added).toHaveLength(1);
    expect(await registrationFor(ctx.db, late.shortcode)).toMatchObject({
      status: "registered",
      carrierCode: "ups",
    });
  });

  it("only adds under the member a member-scoped sync pulled", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const other = await seedAdditionalMember(
      ctx.db,
      "synthetic-second-parcel-member",
      "Synthetic second member",
      "second-parcel@example.test",
    );
    const owned = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(408), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const bought = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: world.vendor.id,
      date: householdLocalDate(),
      purchaserOverrideId: other.id,
    });
    await getDb(ctx.db)
      .update(shipment)
      .set({ purchaseId: bought.id })
      .where(eq(shipment.id, owned.id));
    const { ports, added } = parcelPorts(() => []);
    const summaries = await runParcelSync(
      ctx.db,
      "manual",
      { ledgerPartyId: world.party.id },
      ports,
    );
    expect(summaries.map((summary) => summary.ledgerPartyId)).toEqual([
      world.party.id,
    ]);
    // The other member's Shipment waits for their own account's sync.
    expect(added).toEqual([]);
    expect(await registrationFor(ctx.db, owned.shortcode)).toBeNull();
  });
});

describe("Parcel registrations in reports and merges", () => {
  const ctx = withTestDb();

  it("shows Parcel-covered tracking pages as covered, never overdue", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const seeded = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(500), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const shipmentId = parseEntityId("shipment", seeded.id);
    await getDb(ctx.db)
      .insert(shipmentTrackingLink)
      .values({
        url: "https://tracking.example/synthetic-covered",
        portalKind: "narvar",
        shipmentId,
        nextCheckAt: new Date(Date.now() - 3 * DAY_MS),
        expiresAt: new Date(Date.now() + DAY_MS),
      });
    const report = () =>
      shipmentOperatorReport(ctx.db, seeded.shortcode, {
        connectedParcelMembers: async () => new Set(),
      });
    expect((await report()).operator?.summary).toMatch(/overdue/u);
    await getDb(ctx.db)
      .insert(shipmentTrackingRegistration)
      .values({
        shipmentId,
        provider: "parcel",
        carrierCode: "ups",
        trackingNumber: upsNumber(500),
        status: "registered",
      });
    const covered = await report();
    expect(covered.operator?.summary).not.toMatch(/overdue/u);
    const links = covered.blocks.flatMap((block) =>
      block.kind === "records" && block.key === "operator:links"
        ? block.rows
        : [],
    );
    expect(links).toMatchObject([
      { state: { kind: "skipped", label: "Covered by Parcel" } },
    ]);
  });

  it("moves a retired Shipment's registration onto the survivor in a merge", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const target = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(501), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    const source = await seedUpsShipment(ctx.db, ctx.actor, upsNumber(502), [
      { event: "Arrived at Facility", date: isoLike(1) },
    ]);
    await getDb(ctx.db)
      .insert(shipmentTrackingRegistration)
      .values([
        {
          shipmentId: parseEntityId("shipment", target.id),
          provider: "parcel",
          carrierCode: "ups",
          trackingNumber: upsNumber(501),
          status: "rejected",
        },
        {
          shipmentId: parseEntityId("shipment", source.id),
          provider: "parcel",
          carrierCode: "ups",
          trackingNumber: upsNumber(502),
          status: "registered",
          emptyDeliveredWarning: true,
        },
      ]);
    await mergeShipment(
      ctx.db,
      { sourceId: source.shortcode, targetId: target.shortcode },
      ctx.actor,
    );
    const rows = await getDb(ctx.db)
      .select()
      .from(shipmentTrackingRegistration);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      shipmentId: target.id,
      status: "registered",
      emptyDeliveredWarning: true,
    });
  });
});
