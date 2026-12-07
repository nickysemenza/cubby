import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import {
  parseEntityId,
  parseShortcodeFor,
  type EmailId,
  type PurchaseId,
  type ShopOrderId,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  decisionChannel,
  type KernelGapAction,
} from "@cubby/schemas/kernel/stage";
import {
  recordShipmentEvidenceInput,
  retainedShipmentEvidence,
  shipmentObservationInput,
  datedShipmentEventTime,
  type RecordShipmentEvidenceInput,
  type ShipmentEvidence,
  type ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";
import {
  SHIPMENT_IDENTITY_PERIOD_DAYS,
  shipmentPurpose,
  type ShipmentPurpose,
} from "@cubby/schemas/shipment-fields";
import { sha256Hex } from "@cubby/shared/sha256";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { requested, requestedRows } from "~/server/db/helpers/requested";
import {
  email,
  ledgerParty,
  purchase,
  run,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shopOrder,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import {
  readRetainedMail,
  type RetainedMail,
} from "~/server/domains/mail/repo/retained-mail";
import { gmailExecutionPolicy } from "~/server/domains/purchase-import/repo/gmail/execution-policy";
import { loadImportScope } from "~/server/domains/purchase-import/repo/import-scope";
import { readEmailMailKeys } from "~/server/domains/purchase-import/repo/mail-rule-evidence";
import { assertMailRunMembership } from "~/server/domains/purchase-import/repo/mail-run-membership";
import { assertMailSourceIdentityReady } from "~/server/domains/purchase-import/repo/mail-source-identity";
import { ORDER_SOURCE_DESCRIPTORS } from "~/server/domains/purchase-money/policy/order-source-descriptors";
import {
  dirtyEmailStatesForFulfillmentLink,
  propagateShipmentPurchaseToShopOrders,
  purchaseOwnerMatchesParty,
  resolveShipmentPurchaseFromSources,
} from "~/server/domains/purchase-money/repo/fulfillment-graph";
import { closePacketReview } from "~/server/domains/run/repo/import-review-gaps";
import { runPurposePolicy } from "~/server/domains/run/repo/purpose-policy";
import {
  assessCarrierPacket,
  carrierCaptureEvidence,
  carrierClaimsConflict,
  carrierFormatEvidence,
  carrierFormatExcludes,
  deliveryFieldCodes,
  loadCarrierHistory,
  resolveCarrierName,
  withoutDeliveryFieldCarrier,
} from "~/server/domains/shipment/repo/carrier-evidence";
import {
  normalizeTrackingNumber,
  trackingIdentityNumber,
  vendorPackageLink,
} from "~/server/domains/shipment/repo/carrier-recognition";
import {
  appendShipmentHeader,
  updateShipmentWhere,
} from "~/server/domains/shipment/repo/shipment-mutations";
import { shopShipmentCaptures } from "~/server/domains/shop/policy/shipments";
import { resolveProductBrand } from "~/server/domains/vendor/repo/product-brand";
import { resolveEntityIdentity } from "~/server/entity-kernel/repo/entity-identity";
import {
  assertNotFuture,
  constraintViolation,
} from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { append } from "~/server/kernel/api";
import { evidenceRow } from "~/server/kernel/declare";
import { enterHouseholdGate } from "~/server/kernel/gate";
import { syncWorkItemsForScopes } from "~/server/kernel/work-item-projection";
import { publishWorkGap } from "~/server/kernel/work-publication";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";

import { deduplicateShipmentTrackingReferences } from "./carrier-references";
import { shipmentCaptureEvidence } from "./source-evidence";
import { canonicalShipment } from "./timeline";

// Pending preparations retain their literal provenance. This private Email ingress
// still requires dated observations and shares all source/identity/write enforcement.
export const retainedRecordInput = z.strictObject({
  ...recordShipmentEvidenceInput.shape,
  source: recordShipmentEvidenceInput.shape.source.options[0],
  shipments: z
    .array(
      retainedShipmentEvidence.safeExtend({
        purpose: shipmentPurpose,
        observations: z
          .array(
            shipmentObservationInput
              .extend({ time: datedShipmentEventTime })
              .refine(
                (event) =>
                  event.timeBasis !== "notification_received" ||
                  event.time.kind === "date",
                "Notification fallback uses its calendar date at date-only precision.",
              ),
          )
          .min(1)
          .max(500),
      }),
    )
    .min(1)
    .max(50),
});

export type ShipmentWriterInput = Omit<
  RecordShipmentEvidenceInput,
  "shipments"
> &
  Pick<z.infer<typeof retainedRecordInput>, "shipments">;

type ShipmentRow = typeof shipment.$inferSelect;
type ObservationRow = typeof shipmentObservation.$inferSelect;
type SourcePackageRow = typeof shipmentSourcePackage.$inferSelect;
type SubmittedPacket = ShipmentWriterInput["shipments"][number];

const identityCandidateSchema = z.object({
  id: z.uuid(),
  shortcode: z.string(),
  purchase_id: z.uuid().nullable(),
  first_day: z.string().nullable(),
  last_day: z.string().nullable(),
  carrier_conflict: z.boolean(),
});

const identityWindowSchema = z.object({
  first: z.string().nullable(),
  last: z.string().nullable(),
});

type IdentityCandidate = z.infer<typeof identityCandidateSchema>;
type IdentityWindow = z.infer<typeof identityWindowSchema>;

export const canonical = (value: unknown) =>
  canonicalJson(jsonSnapshot.parse(value));

/** Same digest as `sha256Hex(canonical(value))`; stored fingerprints keep their bytes. */
export const canonicalDigest = (value: unknown) =>
  sha256CanonicalJson(jsonSnapshot.parse(value));

export const shipmentPurposesDisagree = (
  first: ShipmentPurpose,
  second: ShipmentPurpose,
) => first !== "unknown" && second !== "unknown" && first !== second;

const withinIdentityPeriod = (days: readonly (string | null)[]) => {
  const dates = days
    .filter((day) => day !== null)
    .map((day) => Date.parse(day));
  return (
    dates.length > 0 &&
    Math.max(...dates) - Math.min(...dates) <=
      SHIPMENT_IDENTITY_PERIOD_DAYS * 86400000
  );
};

const sourcePackageSpelling = (key: string) =>
  key.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, "") || key;

// Intake and explicit corrections share this transaction lock: replay cannot race a package merge.
// The household gate comes first: these writers append evidence under it.
export async function lockShipmentWrites(db: Database) {
  await enterHouseholdGate(db);
  await getDb(db).execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('shipment-evidence-intake', 0))`,
  );
}

export async function carrierReference(
  db: Database,
  code: ShipmentEvidence["carrierId"],
  name: string | null,
) {
  const identity = code ? await resolveEntityIdentity(db, code) : null;
  const carrierCode =
    identity?.state === "redirected" &&
    identity.kind === "vendor" &&
    !identity.canonicalDeletedAt
      ? parseShortcodeFor("vendor", identity.canonicalShortcode)
      : (code ?? (await resolveCarrierName(db, name))?.code ?? null);
  if (code && carrierCode && name?.trim()) {
    const [claimed] = await getDb(db)
      .select({ name: vendor.name, aliases: vendor.aliases })
      .from(vendor)
      .where(and(eq(vendor.shortcode, carrierCode), notDeleted(vendor)))
      .for("share");
    const literal = name.trim().toLowerCase();
    if (
      claimed &&
      ![claimed.name, ...claimed.aliases].some(
        (alias) => alias.trim().toLowerCase() === literal,
      )
    )
      return constraintViolation(
        "Carrier reference and literal carrier name disagree; verify the Vendor identity or its alias.",
      );
  }
  return {
    code: carrierCode,
    id: carrierCode
      ? await withTransaction(db, (tx) => resolveProductBrand(tx, carrierCode))
      : null,
  };
}

export async function purchaseReference(
  db: Database,
  code: RecordShipmentEvidenceInput["purchaseId"],
) {
  if (!code) return null;
  const id = await resolveOrThrow(db, "purchase", code);
  const [row] = await getDb(db)
    .select({ id: purchase.id })
    .from(purchase)
    .where(and(eq(purchase.id, id), notDeleted(purchase)))
    .for("share")
    .limit(1);
  if (!row)
    return constraintViolation(
      "The Purchase changed during shipment intake; read it again.",
    );
  return row.id;
}

// Ownership is checked on the Purchase's effective owner (purchaserOverrideId
// falling back to purchasing VendorAccount), never inferred from who paid.
async function purchaseSourceOwner(db: Database, id: PurchaseId) {
  const [row] = await getDb(db)
    .select({
      purchaserOverrideId: purchase.purchaserOverrideId,
      accountPartyId: vendorAccount.ledgerPartyId,
    })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(and(eq(purchase.id, id), notDeleted(purchase)))
    .for("share", { of: purchase });
  return row;
}

export async function assertPurchaseSourceOwner(
  db: Database,
  id: PurchaseId | null,
  ownerId: string | null,
) {
  if (!id || !ownerId) return;
  const row = await purchaseSourceOwner(db, id);
  if (!row)
    return constraintViolation("The Shipment's Purchase is no longer live.");
  if (
    !purchaseOwnerMatchesParty({
      purchaserOverrideId: row.purchaserOverrideId,
      accountPartyId: row.accountPartyId,
      partyId: ownerId,
    })
  )
    constraintViolation(
      "The shipment Email and Purchase belong to different members.",
    );
}

async function shipmentSourceOwners(db: Database, shipmentId: string) {
  const sources = await getDb(db)
    .select({
      ownerId: sql<
        string | null
      >`coalesce(${email.ledgerPartyId}, ${shopOrder.ledgerPartyId})`,
    })
    .from(shipmentObservation)
    .innerJoin(
      shipmentSourceCapture,
      eq(shipmentSourceCapture.id, shipmentObservation.sourceCaptureId),
    )
    .leftJoin(email, eq(email.id, shipmentSourceCapture.emailId))
    .leftJoin(shopOrder, eq(shopOrder.id, shipmentSourceCapture.shopOrderId))
    .where(
      eq(shipmentObservation.shipmentId, parseEntityId("shipment", shipmentId)),
    );
  return [
    ...new Set(
      sources.flatMap((source) => (source.ownerId ? [source.ownerId] : [])),
    ),
  ];
}

export async function assertShipmentAssociation(
  db: Database,
  shipmentId: string,
  purchaseId: PurchaseId | null,
) {
  if (!purchaseId) return;
  for (const ownerId of await shipmentSourceOwners(db, shipmentId))
    await assertPurchaseSourceOwner(db, purchaseId, ownerId);
}

/** Retain the verified source capture and return its owner and notification date facts. */
export async function retainSourceCapture(
  db: Database,
  input: ShipmentWriterInput,
  actor: ActorContext,
  authority?: "discovery",
) {
  for (const packet of input.shipments)
    for (const observation of packet.observations)
      if (observation.time.kind === "instant")
        assertNotFuture("observation.time", observation.time.value);
  const source = input.source;
  let emailId: EmailId | null = null;
  let shopOrderId: ShopOrderId | null = null;
  let ownerId: string | null = null;
  let sourceKey: string;
  let checksum: string;
  let originalContent: RetainedMail["content"] | null = null;
  let notificationDate: string | null = null;
  if (source.kind === "email") {
    emailId = await resolveOrThrow(db, "email", source.emailId);
    const [message] = await getDb(db)
      .select()
      .from(email)
      .where(and(eq(email.id, emailId), notDeleted(email)))
      .for("share");
    if (!message?.orderMailId)
      return constraintViolation(
        "Shipment Email requires a retained original.",
      );
    const parties = await getDb(db)
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(
        and(
          eq(ledgerParty.userId, actor.userId),
          eq(ledgerParty.kind, "member"),
          notDeleted(ledgerParty),
        ),
      );
    const [original] = await readRetainedMail(
      db,
      {
        ledgerPartyIds: parties.map((row) => row.id),
        orderMailIds: [message.orderMailId],
      },
      "share",
    );
    if (!original || original.rawChecksum !== source.checksum)
      return constraintViolation(
        "Shipment Email is foreign, missing or changed; read its original again.",
      );
    await assertMailSourceIdentityReady(getDb(db), original);
    if (actor.runId) {
      const scope = await loadImportScope(db, actor.runId, actor);
      if (
        scope.ledgerPartyId !== original.ledgerPartyId ||
        scope.status !== "running"
      )
        return constraintViolation(
          "The active import Run does not own this Email or is not running.",
        );
      const mailSources = runPurposePolicy(scope.purpose).mailSources;
      if (mailSources === "admitted")
        await assertMailRunMembership(getDb(db), actor.runId, original.id);
      else if (mailSources !== "owner") {
        if (
          authority !== "discovery" ||
          scope.purpose !== "mail_discovery" ||
          (await gmailExecutionPolicy(db, actor.runId, original)) !== "import"
        )
          return constraintViolation(
            "This Run cannot record shipment evidence.",
          );
      }
    }
    ownerId = original.ledgerPartyId;
    originalContent = original.content;
    notificationDate = original.receivedAt
      ? householdLocalDate(original.receivedAt)
      : null;
    sourceKey = `email:${emailId}`;
    checksum = source.checksum;
  } else if (source.kind === "shop_order") {
    if (
      !actor.runId ||
      !ORDER_SOURCE_DESCRIPTORS.shop_order.shipmentTrust.allowsRunCapture
    )
      return constraintViolation(
        "Shop shipment evidence requires its active Shop sync Run.",
      );
    const [row] = await getDb(db)
      .select({
        id: shopOrder.id,
        owner: shopOrder.ledgerPartyId,
        payload: shopOrder.rawPayload,
        capturedAt: shopOrder.lastSyncedAt,
        purchaseCode: purchase.shortcode,
      })
      .from(shopOrder)
      .innerJoin(
        run,
        and(
          eq(run.id, actor.runId),
          eq(run.actorUserId, actor.userId),
          eq(run.ledgerPartyId, shopOrder.ledgerPartyId),
          eq(run.purpose, "shop_sync"),
          eq(run.status, "running"),
          notDeleted(run),
          isNull(run.retiredAt),
        ),
      )
      .leftJoin(purchase, eq(shopOrder.linkedPurchaseId, purchase.id))
      .where(
        and(eq(shopOrder.shortcode, source.shopOrderId), notDeleted(shopOrder)),
      )
      .for("share", { of: [shopOrder, run] });
    if (!row)
      return constraintViolation(
        "This Shop sync Run does not own the order or is no longer running.",
      );
    const payload = z.record(z.string(), z.json()).parse(row.payload);
    const expected = shopShipmentCaptures(
      payload,
      row.capturedAt,
      source.shopOrderId,
    );
    const submitted = canonical({ source, shipments: input.shipments });
    if (
      input.purchaseId !== row.purchaseCode ||
      !expected.some((packet) => canonical(packet) === submitted)
    )
      return constraintViolation(
        "Shop shipment evidence must match the retained Shop order snapshot.",
      );
    assertNotFuture("capturedAt", source.capturedAt);
    shopOrderId = row.id;
    ownerId = row.owner;
    sourceKey = `shop_order:${source.shopOrderId}`;
    checksum = await canonicalDigest({
      number: source.trackingNumber,
      carrier: source.carrierName,
      content: source.content,
    });
  } else {
    if (actor.runId)
      return constraintViolation(
        "Unattended mail processing cannot submit interactive shipment captures.",
      );
    assertNotFuture("capturedAt", source.capturedAt);
    if (source.kind === "sms_export" && source.sentAt.kind === "instant")
      assertNotFuture("sentAt", source.sentAt.value);
    sourceKey =
      source.kind === "tracking_page"
        ? `tracking_page:${actor.userId}:${source.url}:${source.externalKey}`
        : `sms_export:${actor.userId}:${source.externalKey}`;
    checksum = await sha256Hex(
      source.kind === "sms_export"
        ? canonical({
            sender: source.sender,
            sentAt: source.sentAt,
            content: source.content,
          })
        : source.content,
    );
    if (source.kind === "sms_export") {
      notificationDate =
        source.sentAt.kind === "instant"
          ? householdLocalDate(new Date(source.sentAt.value))
          : source.sentAt.kind === "date" || source.sentAt.kind === "local"
            ? source.sentAt.value.slice(0, 10)
            : null;
      const prior = await getDb(db)
        .select({ checksum: shipmentSourceCapture.checksum })
        .from(shipmentSourceCapture)
        .where(eq(shipmentSourceCapture.sourceKey, sourceKey))
        .limit(1);
      if (prior[0] && prior[0].checksum !== checksum)
        return constraintViolation(
          "The exported SMS source changed; review its original instead of replacing it.",
        );
    }
  }
  await append(db, [
    evidenceRow(shipmentCaptureEvidence, {
      sourceKey,
      checksum,
      source,
      originalContent,
      emailId,
      shopOrderId,
      actorUserId: actor.userId,
    }),
  ]);
  const [capture] = await getDb(db)
    .select()
    .from(shipmentSourceCapture)
    .where(
      and(
        eq(shipmentSourceCapture.sourceKey, sourceKey),
        eq(shipmentSourceCapture.checksum, checksum),
      ),
    );
  if (!capture) throw new Error("Shipment source capture was not retained.");
  if (capture.source.kind === "shop_order") {
    // A replay of an undated snapshot retains the day Cubby first received it.
    notificationDate = householdLocalDate(new Date(capture.source.capturedAt));
    for (const packet of input.shipments)
      for (const observation of packet.observations)
        if (observation.timeBasis === "notification_received")
          observation.time = { kind: "date", value: notificationDate };
  }
  for (const packet of input.shipments)
    for (const observation of packet.observations)
      if (
        observation.timeBasis === "notification_received" &&
        (source.kind === "tracking_page" ||
          notificationDate === null ||
          observation.time.kind !== "date" ||
          observation.time.value !== notificationDate)
      )
        constraintViolation(
          "Notification fallback must use the source notification's Los Angeles calendar date.",
        );
  return { capture, sourceKey, emailId, ownerId, notificationDate };
}

/** Parcels the retained original links that this source key names. The key is extractor
 * text and cannot prove anything alone: counters, labels and order ids can share its
 * spelling. Without a retained link (tracking pages, SMS) a package stays source-local.
 */
function retainedPackages(
  capture: Parameters<typeof carrierCaptureEvidence>[0],
  packageKey: string,
) {
  const tokens = packageKey.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const packages = new Map<
    string,
    NonNullable<ReturnType<typeof vendorPackageLink>>
  >();
  for (const { href } of carrierCaptureEvidence(capture).links) {
    const linked = vendorPackageLink(href);
    if (!linked) continue;
    const at = tokens.indexOf(linked.shipmentId.toLowerCase());
    // Index follows the shipment id, with or without one label: `id=X:index=0`.
    if (
      at >= 0 &&
      (tokens[at + 1] === linked.index || tokens[at + 2] === linked.index)
    )
      packages.set(canonical(linked), linked);
  }
  return packages;
}

/** The item list a notice states for its only parcel of this shipment, or null. Equal
 * lists never identify a parcel: two boxes can hold identical lists, and a source can
 * repeat its order's items. Amazon can also renumber one parcel between its notices, so
 * they only hold a packet for review rather than guess either way. A single line or a
 * grouped notice is too weak to raise that review.
 */
function retainedParcelItems(
  capture: Parameters<typeof carrierCaptureEvidence>[0],
  parcel: { order: string; shipmentId: string },
) {
  const { links, texts } = carrierCaptureEvidence(capture);
  const indexes = new Set(
    links.flatMap(({ href }) => {
      const linked = vendorPackageLink(href);
      return linked?.order === parcel.order &&
        linked.shipmentId === parcel.shipmentId
        ? [linked.index]
        : [];
    }),
  );
  if (indexes.size !== 1) return null;
  for (const text of texts) {
    const lines = [
      ...text.matchAll(
        /^[ \t]*\* +(.+?)[ \t]*$\s*^[ \t]*Quantity: *(\d+)[ \t]*$/gmu,
      ),
    ].map(([, name, quantity]) => ({
      name: name?.toLowerCase(),
      quantity,
    }));
    if (new Set(lines.map(({ name }) => name)).size >= 2)
      return canonical(
        [...lines].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")),
      );
  }
  return null;
}

/** The live Shipment another retained source links to the same parcel. Each candidate
 * must fit this packet before it counts: a parcel id reused in a separate period is no
 * rival. None fits: a separate Shipment. Several fit, or any fitting Shipment lists the
 * same items under another parcel number: "ambiguous", never a guess.
 */
async function retainedPackageShipment(
  db: Database,
  input: {
    capture: typeof shipmentSourceCapture.$inferSelect;
    ownerId: string | null;
    packageKey: string;
    purpose: ShipmentPurpose;
    purchaseId: PurchaseId | null;
    window: IdentityWindow;
  },
) {
  const packages = retainedPackages(input.capture, input.packageKey);
  if (!packages.size) return undefined;
  const spelling = sourcePackageSpelling(input.packageKey);
  const packageIds = requestedRows(
    [...packages.values()].map(({ shipmentId }) => ({
      id: shipmentId.toLowerCase(),
    })),
    { id: "text" },
    "requested_package",
  );
  const bound = await getDb(db)
    .select({
      id: shipment.id,
      shortcode: shipment.shortcode,
      purchaseId: shipment.purchaseId,
      purpose: shipment.purpose,
      packageKey: shipmentSourcePackage.packageKey,
      source: shipmentSourceCapture.source,
      originalContent: shipmentSourceCapture.originalContent,
    })
    .from(shipmentSourcePackage)
    .innerJoin(shipment, eq(shipment.id, shipmentSourcePackage.shipmentId))
    .innerJoin(
      shipmentSourceCapture,
      eq(shipmentSourceCapture.sourceKey, shipmentSourcePackage.sourceKey),
    )
    .innerJoin(
      sql`LATERAL (SELECT 1 FROM ${packageIds.from} WHERE
        lower(regexp_replace(${shipmentSourcePackage.packageKey}, '[^[:alnum:]]', '', 'g')) = ${spelling}
        OR position(${packageIds.col("id")} in lower(${shipmentSourcePackage.packageKey})) > 0
        LIMIT 1) matched_package`,
      sql`true`,
    )
    .where(
      and(
        notDeleted(shipment),
        ne(shipmentSourcePackage.sourceKey, input.capture.sourceKey),
      ),
    );
  const sameParcel = (row: (typeof bound)[number]) =>
    sourcePackageSpelling(row.packageKey) === spelling &&
    [...retainedPackages(row, row.packageKey).keys()].some((key) =>
      packages.has(key),
    );
  const listsSameItems = (row: (typeof bound)[number]) =>
    [...packages.values()].some((parcel) => {
      const items = retainedParcelItems(input.capture, parcel);
      return (
        items !== null &&
        [...retainedPackages(row, row.packageKey).values()].some(
          (other) =>
            other.order === parcel.order &&
            other.shipmentId === parcel.shipmentId &&
            retainedParcelItems(row, other) === items,
        )
      );
    });
  const proven = new Map(bound.filter(sameParcel).map((row) => [row.id, row]));
  const reviewCandidates = bound.filter(
    (row) => !proven.has(row.id) && listsSameItems(row),
  );
  const fits = async (candidate: (typeof bound)[number]) => {
    if (
      shipmentPurposesDisagree(input.purpose, candidate.purpose) ||
      (input.purchaseId &&
        candidate.purchaseId &&
        candidate.purchaseId !== input.purchaseId)
    )
      return false;
    const purchaseOwner = candidate.purchaseId
      ? await purchaseSourceOwner(db, candidate.purchaseId)
      : null;
    if (
      (candidate.purchaseId && !purchaseOwner) ||
      (purchaseOwner &&
        input.ownerId &&
        !purchaseOwnerMatchesParty({
          purchaserOverrideId: purchaseOwner.purchaserOverrideId,
          accountPartyId: purchaseOwner.accountPartyId,
          partyId: input.ownerId,
        })) ||
      (await shipmentSourceOwners(db, candidate.id)).some(
        (ownerId) => ownerId !== input.ownerId,
      )
    )
      return false;
    const period = identityWindowSchema.parse(
      (
        await getDb(db).execute(
          sql`SELECT first_day::text AS first, last_day::text AS last FROM shipment_identity_window(${candidate.id}::uuid)`,
          "objects",
        )
      )[0],
    );
    return Boolean(
      period.first &&
      input.window.first &&
      withinIdentityPeriod([
        input.window.first,
        input.window.last,
        period.first,
        period.last,
      ]),
    );
  };
  for (const candidate of reviewCandidates)
    if (await fits(candidate)) return "ambiguous" as const;
  const fitting = [];
  for (const candidate of proven.values())
    if (await fits(candidate)) fitting.push(candidate);
  const [match, rival] = fitting;
  if (rival) return "ambiguous" as const;
  return match ? canonicalShipment(db, match.shortcode) : undefined;
}

async function loadIdentityCandidates(
  db: Database,
  references: readonly { number: string; carrier: string | null }[],
  observations: readonly ShipmentObservationInput[],
  notificationDate: string | null,
) {
  const dates = await getDb(db).execute(
    sql`SELECT
    min(shipment_event_day(e))::text AS first, max(shipment_event_day(e))::text AS last
    FROM jsonb_array_elements(${JSON.stringify(observations)}::jsonb) e`,
    "objects",
  );
  const observedWindow = identityWindowSchema.parse(dates[0]);
  const window = {
    first: observedWindow.first ?? notificationDate,
    last: observedWindow.last ?? notificationDate,
  };
  const result = await getDb(db).execute(
    sql`SELECT id, shortcode, purchase_id,
    first_day::text, last_day::text, carrier_conflict FROM shipment_identity_candidates(
    (SELECT coalesce(jsonb_agg(jsonb_build_object('trackingNumber', r->>'trackingNumber',
      'carrier', shipment_carrier_key(r->>'carrier'))), '[]'::jsonb)
     FROM jsonb_array_elements(${JSON.stringify(references.map((ref) => ({ trackingNumber: ref.number, carrier: ref.carrier })))}::jsonb) r),
    ${window.first}::date, ${window.last}::date)`,
    "objects",
  );
  return {
    window,
    candidates: z.array(identityCandidateSchema).parse(result),
  };
}

/** Select a retained revision using the same ordering for replay and admission. */
function selectObservationRevision(input: {
  versions: readonly ObservationRow[];
  current: ObservationRow | undefined;
  fingerprint: string;
  literalFingerprint: string;
  observedAt: Date;
  revisesFromSameCapture: boolean;
}) {
  const { current, observedAt } = input;
  const matching = input.versions
    .filter(
      (version) =>
        version.fingerprint === input.fingerprint ||
        (version.event.timeBasis === undefined &&
          version.fingerprint === input.literalFingerprint),
    )
    .sort((a, b) => b.firstSeenAt.getTime() - a.firstSeenAt.getTime());
  const prior =
    matching.find((version) => version.firstSeenAt <= observedAt) ??
    matching.at(-1);
  const restored =
    prior?.supersededById &&
    current &&
    !current.memberReviewed &&
    observedAt >= current.lastSeenAt &&
    observedAt > prior.lastSeenAt;
  const keepCurrent =
    current &&
    (current.memberReviewed ||
      (prior && !restored) ||
      current.lastSeenAt >= observedAt);
  const canSupersede =
    !current ||
    (!current.memberReviewed &&
      (input.revisesFromSameCapture
        ? current.lastSeenAt <= observedAt
        : current.lastSeenAt < observedAt));
  return { prior, restored, keepCurrent, canSupersede };
}

// Without wording, carrier or place: what must agree for one source to restate an event.
const restatedEvent = (event: ShipmentObservationInput) =>
  canonical({
    kind: event.kind,
    time: event.time,
    forecast: event.timeBasis === "estimate",
    trackingNumber: normalizeTrackingNumber(event.trackingNumber ?? ""),
  });
const eventPlace = (event: ShipmentObservationInput) =>
  event.location?.trim().toLowerCase() ?? null;

/**
 * Occurrence identities for one packet, keeping stored keys and fingerprints. A keyless
 * identity hashes the submitted wording and carrier hints, so re-reading identical source
 * content under a new extraction looks like a new event. Only that same capture can revise
 * an occurrence, and only when exactly one unclaimed occurrence and one unmatched
 * observation restate each other, first apart from carrier hints and then apart from
 * wording. Anything else stays a separate event: same-day occurrences are never guessed.
 */
async function resolveObservationIdentities(
  supported: ReadonlySet<string>,
  observations: readonly ShipmentObservationInput[],
  history: readonly ObservationRow[],
) {
  const occurrences = new Map<string, number>();
  const identified: Array<{
    observation: ShipmentObservationInput;
    fingerprint: string;
    literalFingerprint: string;
    occurrenceKey: string;
    revisesFromSameCapture: boolean;
  }> = [];
  for (const observation of observations) {
    const fingerprint = await canonicalDigest(observation);
    const { timeBasis: _timeBasis, ...literalObservation } = observation;
    const literalFingerprint = await canonicalDigest(literalObservation);
    const ordinal = occurrences.get(literalFingerprint) ?? 0;
    occurrences.set(literalFingerprint, ordinal + 1);
    identified.push({
      observation,
      fingerprint,
      literalFingerprint,
      occurrenceKey: observation.sourceEventKey
        ? `event:${observation.sourceEventKey}`
        : `content:${literalFingerprint}:${ordinal}`,
      revisesFromSameCapture: false,
    });
  }
  const known = new Set(history.map((version) => version.occurrenceKey));
  const claimed = new Set(
    identified
      .map(({ occurrenceKey }) => occurrenceKey)
      .filter((key) => known.has(key)),
  );
  const sourceVersions = history.filter(
    (version) => version.sourceEventKey === null && !version.memberReviewed,
  );
  const unmatched = () =>
    identified.filter(
      ({ observation, occurrenceKey }) =>
        observation.sourceEventKey === null && !claimed.has(occurrenceKey),
    );
  // An earlier correction already holds this wording under the original occurrence.
  for (const entry of unmatched()) {
    const revised = sourceVersions.find(
      (version) =>
        !claimed.has(version.occurrenceKey) &&
        (version.fingerprint === entry.fingerprint ||
          (version.event.timeBasis === undefined &&
            version.fingerprint === entry.literalFingerprint)),
    );
    if (!revised) continue;
    entry.occurrenceKey = revised.occurrenceKey;
    claimed.add(revised.occurrenceKey);
  }
  if (!sourceVersions.length || !unmatched().length) return identified;
  for (const restated of [
    (event: ShipmentObservationInput) =>
      canonical([restatedEvent(event), eventPlace(event), event.rawStatus]),
    restatedEvent,
  ]) {
    const pending = unmatched();
    for (const entry of pending) {
      const key = restated(entry.observation);
      const open = new Map(
        sourceVersions
          .filter(
            (version) =>
              supported.has(version.id) &&
              !claimed.has(version.occurrenceKey) &&
              restated(version.event) === key,
          )
          .map((version) => [version.occurrenceKey, version.event]),
      );
      const [only, rival] = open.entries();
      if (
        !only ||
        rival ||
        pending.filter(
          (other) =>
            restated(other.observation) === key &&
            !claimed.has(other.occurrenceKey),
        ).length !== 1
      )
        continue;
      const [occurrenceKey, event] = only;
      const [stored, submitted] = [
        eventPlace(event),
        eventPlace(entry.observation),
      ];
      if (stored && submitted && stored !== submitted) continue;
      entry.occurrenceKey = occurrenceKey;
      entry.revisesFromSameCapture = true;
      claimed.add(occurrenceKey);
    }
  }
  return identified;
}

export function evaluateCarrierCorrection(input: {
  row: Pick<ShipmentRow, "id" | "carrierId" | "trackingNumber"> | undefined;
  carrierId: ShipmentRow["carrierId"];
  number: string | null;
  sourceBindingAmbiguous: boolean;
  explicitConflict: boolean;
  historyTruncated: boolean;
  historyConflict: boolean;
  supported: boolean;
  candidates: readonly Pick<IdentityCandidate, "id" | "carrier_conflict">[];
  /** A carrier assignment on the Shipment is in force: its carrier is settled. */
  carrierRuled: boolean;
}) {
  const { row, number } = input;
  const bindingIssue = input.sourceBindingAmbiguous
    ? "The source has multiple package bindings for this reference; review the original source key before alias re-extraction."
    : null;
  // A ruled carrier answers every carrier-claim disagreement; the Shipment
  // reconciler applies it, so this pass neither raises nor corrects one.
  if (row && input.carrierRuled)
    return {
      carrierIssue: bindingIssue,
      correctingCarrier: false,
      carrierConflict: false,
    };
  let carrierIssue: string | null =
    bindingIssue ??
    (input.explicitConflict
      ? "Explicit package-specific carrier claims conflict; retain them for handoff review."
      : null);
  if (input.historyTruncated)
    carrierIssue =
      "Carrier evidence exceeds the bounded history scan; review before correction.";
  else if (input.historyConflict)
    carrierIssue =
      "Conflicting explicit carrier evidence may describe a handoff; review before association or correction.";
  let correctingCarrier = false;
  if (
    row &&
    input.carrierId &&
    row.carrierId &&
    row.carrierId !== input.carrierId &&
    (!row.trackingNumber ||
      trackingIdentityNumber(row.trackingNumber) ===
        trackingIdentityNumber(number ?? ""))
  ) {
    if (input.supported) correctingCarrier = !carrierIssue;
    else
      carrierIssue ??=
        "Carrier claims disagree; inspect the retained source before replacing the stored carrier.";
  }
  if (
    row &&
    input.candidates.some(
      (candidate) => candidate.id === row.id && candidate.carrier_conflict,
    ) &&
    !correctingCarrier
  )
    carrierIssue ??=
      "Nearby tracking evidence has conflicting carrier identity; review before association.";
  return {
    carrierIssue,
    correctingCarrier,
    carrierConflict: carrierIssue !== null && carrierIssue !== bindingIssue,
  };
}

/** A carrier-identity conflict on a stored Shipment: answered by a carrier decision. */
export const SHIPMENT_CARRIER_CONFLICT_CAUSE = "shipment.carrier-conflict";
/** Any other capture ambiguity: answered through the Shipment evidence tools. */
export const SHIPMENT_CAPTURE_AMBIGUITY_CAUSE = "shipment.capture-ambiguity";

const SHIPMENT_PACKET_SCOPE = "shipmentPacket";
const CARRIER_FIELD = "carrierId";

/** Whether a carrier assignment (set or none) on the Shipment is in force. */
async function carrierRuled(db: Database, shipmentId: string) {
  const [newest] = z.array(z.object({ kind: z.string() })).parse(
    await getDb(db).execute(
      sql`SELECT d.kind FROM "Decision" d
          WHERE d.channel = ${decisionChannel.enum.assignment} AND d.subject = ${`shipment:${shipmentId}`}
            AND d.slot = ${CARRIER_FIELD}
          ORDER BY d.at DESC, d.id DESC LIMIT 1`,
      "objects",
    ),
  );
  return !!newest && newest.kind !== "release";
}

/**
 * The carrier answers a conflict offers: keep the stored carrier, use one
 * that a claim names, or (with none stored) leave it unrecorded. Each is an
 * assignment on the Shipment's `carrierId`, which the Shipment reconciler
 * applies and this intake honors on its next pass.
 */
async function carrierConflictActions(
  db: Database,
  row: Pick<ShipmentRow, "id" | "carrierId">,
  claimed: readonly (string | null)[],
): Promise<KernelGapAction[]> {
  const subject = `shipment:${row.id}`;
  const ids = [
    ...new Set([row.carrierId, ...claimed].filter((id): id is string => !!id)),
  ];
  const names = new Map<string, string>(
    ids.length
      ? (
          await getDb(db)
            .select({ id: vendor.id, name: vendor.name })
            .from(vendor)
            .where(
              and(
                inArray(
                  vendor.id,
                  ids.map((id) => parseEntityId("vendor", id)),
                ),
                notDeleted(vendor),
              ),
            )
        ).map((carrier) => [carrier.id, carrier.name])
      : [],
  );
  const actions: KernelGapAction[] = ids.flatMap((id) => {
    const name = names.get(id);
    if (!name) return [];
    return [
      {
        channel: "assignment" as const,
        kind: "set" as const,
        subject,
        field: CARRIER_FIELD,
        value: id,
        label: id === row.carrierId ? `Keep ${name}` : `Use ${name}`,
      },
    ];
  });
  if (!row.carrierId)
    actions.push({
      channel: "assignment",
      kind: "none",
      subject,
      field: CARRIER_FIELD,
      label: "Leave the carrier unrecorded",
    });
  return actions;
}

const LEGACY_CARRIER_CONFLICT_INPUTS = [
  "Explicit package-specific carrier claims conflict; retain them for handoff review.",
  "Carrier evidence exceeds the bounded history scan; review before correction.",
  "Conflicting explicit carrier evidence may describe a handoff; review before association or correction.",
  "Carrier claims disagree; inspect the retained source before replacing the stored carrier.",
  "Nearby tracking evidence has conflicting carrier identity; review before association.",
] as const;

/**
 * Retire every source's carrier-conflict gap on a Shipment whose carrier is
 * settled: by this intake pass, or by a member's or Pi's carrier ruling.
 */
export async function retireCarrierConflicts(db: Database, shipmentId: string) {
  const retired = await getDb(db).execute<{ scopeKey: string }>(sql`
    DELETE FROM "ScopeState"
    WHERE "scopeKind" = ${SHIPMENT_PACKET_SCOPE} AND rules = 'work-publication'
      AND starts_with("scopeKey", 'work:shipment-packet:')
      AND split_part("scopeKey", ':', 5) = ${entitySchema.enum.shipment}
      AND split_part("scopeKey", ':', 6) = ${shipmentId}
      AND (
        gaps @> ${JSON.stringify([{ cause: SHIPMENT_CARRIER_CONFLICT_CAUSE }])}::jsonb
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(gaps) AS gap
          WHERE gap->>'cause' = ${SHIPMENT_CAPTURE_AMBIGUITY_CAUSE}
            AND gap->>'input' = ANY(${textArrayParam(LEGACY_CARRIER_CONFLICT_INPUTS)})
        )
      )
    RETURNING "scopeKey"`);
  if (retired.rows.length)
    await syncWorkItemsForScopes(
      db,
      retired.rows.map((row) => ({
        kind: SHIPMENT_PACKET_SCOPE,
        key: row.scopeKey,
      })),
    );
}

function evaluatePacketAdmission(input: {
  row: ShipmentRow | undefined;
  identity: { window: IdentityWindow; candidates: IdentityCandidate[] };
  references: readonly { number: string; carrier: string | null }[];
  distinctPackageEvidence: ShipmentEvidence["distinctPackageEvidence"];
  purchaseId: ShipmentRow["purchaseId"];
  existingDates: IdentityWindow | null;
  carrierIssue: string | null;
  retainedPackageAmbiguous: boolean;
  correctingCarrier: boolean;
  projectedCollision: boolean;
}) {
  const {
    row,
    identity,
    references,
    distinctPackageEvidence,
    purchaseId,
    existingDates,
    carrierIssue,
    retainedPackageAmbiguous,
    correctingCarrier,
    projectedCollision,
  } = input;
  const possible = identity.candidates.filter(
    (candidate) =>
      candidate.id !== row?.id && (!row || !candidate.carrier_conflict),
  );
  const candidate = !row && possible.length === 1 ? possible[0] : undefined;
  let ambiguity: string | null =
    carrierIssue ??
    (retainedPackageAmbiguous
      ? "Retained sources cannot prove which nearby Shipment is this linked parcel; review them before associating it."
      : null);
  if (
    !row &&
    possible.length > 0 &&
    references.length &&
    distinctPackageEvidence
  )
    ambiguity =
      "A separate-package claim under a tracking reference requires member review; the source is retained without creating another Shipment.";
  else if (
    references.length &&
    (!identity.window.first ||
      !withinIdentityPeriod([identity.window.first, identity.window.last]))
  )
    ambiguity =
      "Tracking identity needs non-estimated source-event dates within one 60-day period.";
  else if (
    references.length &&
    existingDates &&
    (!existingDates.first ||
      !withinIdentityPeriod([
        identity.window.first,
        identity.window.last,
        existingDates.first,
        existingDates.last,
      ]))
  )
    ambiguity =
      "The proposed evidence spans separate shipping periods; review its source-package association.";
  else if (possible.length > (row ? 0 : 1))
    ambiguity =
      "Multiple nearby Shipments share this tracking reference; review and merge the retained evidence.";
  else if (
    candidate &&
    (candidate.carrier_conflict ||
      !candidate.first_day ||
      !withinIdentityPeriod([
        identity.window.first,
        identity.window.last,
        candidate.first_day,
        candidate.last_day,
      ]) ||
      (purchaseId &&
        candidate.purchase_id &&
        candidate.purchase_id !== purchaseId))
  )
    ambiguity =
      "Nearby tracking evidence has conflicting carrier, Purchase, or shipping-period identity; review it before association.";
  if (correctingCarrier && (possible.length || projectedCollision))
    ambiguity =
      "Carrier correction collides with another Shipment identity; review without automatic merging.";
  return { candidate, ambiguity };
}

async function projectCarrierReferences(
  db: Database,
  input: {
    row: ShipmentRow;
    carrier: Awaited<ReturnType<typeof carrierReference>>;
    number: string | null;
    carrierName: string | null;
    extraTrackingNumbers: ShipmentRow["extraTrackingNumbers"];
    correctingCarrier: boolean;
  },
) {
  const { row, carrier, number, extraTrackingNumbers, correctingCarrier } =
    input;
  const [previousCarrier] =
    correctingCarrier && row.carrierId
      ? await getDb(db)
          .select({ shortcode: vendor.shortcode })
          .from(vendor)
          .where(eq(vendor.id, row.carrierId))
      : [];
  const refs = [
    ...row.extraTrackingNumbers.filter(
      (ref) =>
        !correctingCarrier ||
        !(
          ref.carrierId === previousCarrier?.shortcode &&
          trackingIdentityNumber(ref.trackingNumber) ===
            trackingIdentityNumber(number ?? "")
        ),
    ),
    ...extraTrackingNumbers,
  ];
  const adoptedCarrier = correctingCarrier
    ? carrier.id
    : !row.trackingNumber
      ? (carrier.id ?? row.carrierId)
      : (row.carrierId ??
        (trackingIdentityNumber(row.trackingNumber) ===
        trackingIdentityNumber(number ?? "")
          ? carrier.id
          : null));
  if (
    number &&
    row.trackingNumber &&
    (trackingIdentityNumber(row.trackingNumber) !==
      trackingIdentityNumber(number) ||
      (adoptedCarrier && carrier.id && adoptedCarrier !== carrier.id))
  )
    refs.push({
      carrierId: carrier.code,
      carrierName: input.carrierName,
      trackingNumber: number,
    });
  const trackingNumber = row.trackingNumber ?? number;
  return {
    carrierId: adoptedCarrier,
    trackingNumber,
    extraTrackingNumbers: await deduplicateShipmentTrackingReferences(db, {
      trackingNumber,
      carrierId: adoptedCarrier,
      extraTrackingNumbers: refs,
    }),
  };
}

async function resolveSourceBinding(
  db: Database,
  sourceKey: string,
  packageKey: string,
  sourceShipmentKey: string | null,
  number: string | null,
) {
  const database = getDb(db);
  const sourcePackages = await database
    .select()
    .from(shipmentSourcePackage)
    .where(eq(shipmentSourcePackage.sourceKey, sourceKey));
  const respelled = sourcePackages.filter(
    (known) =>
      sourcePackageSpelling(known.packageKey) ===
      sourcePackageSpelling(packageKey),
  );
  let binding: SourcePackageRow | undefined =
    sourcePackages.find((known) => known.packageKey === packageKey) ??
    (respelled.length === 1 ? respelled[0] : undefined);
  let ambiguous = !binding && respelled.length > 1;
  if (!binding && !sourceShipmentKey && number) {
    const prior = await database
      .select({ binding: shipmentSourcePackage })
      .from(shipmentSourcePackage)
      .innerJoin(
        shipmentObservation,
        eq(shipmentObservation.sourcePackageId, shipmentSourcePackage.id),
      )
      .where(
        and(
          eq(shipmentSourcePackage.sourceKey, sourceKey),
          sql`shipment_tracking_key(${shipmentObservation.event}->>'trackingNumber') = shipment_tracking_key(${number})`,
        ),
      );
    const packets = await database
      .select({ binding: shipmentSourcePackage })
      .from(shipmentSourcePackage)
      .innerJoin(shipment, eq(shipment.id, shipmentSourcePackage.shipmentId))
      .where(
        and(
          eq(shipmentSourcePackage.sourceKey, sourceKey),
          sql`(shipment_tracking_key(${shipment.trackingNumber}) = shipment_tracking_key(${number}) OR EXISTS (SELECT 1 FROM jsonb_array_elements(${shipment.extraTrackingNumbers}) ref WHERE shipment_tracking_key(ref->>'trackingNumber') = shipment_tracking_key(${number})))`,
        ),
      );
    const unique = [
      ...new Map(
        [...prior, ...packets].map(({ binding: row }) => [row.id, row]),
      ).values(),
    ];
    binding = unique.length === 1 ? unique[0] : undefined;
    ambiguous ||= unique.length > 1;
  }
  return { sourcePackages, binding, ambiguous };
}

export type PacketState = {
  shipmentIds: ShortcodeFor<"shipment">[];
  unresolvedPackages: { sourceShipmentKey: string | null; reason: string }[];
  insertedObservations: number;
  repeatedObservations: number;
};

export type PacketContext = {
  input: ShipmentWriterInput;
  actor: ActorContext;
  capture: typeof shipmentSourceCapture.$inferSelect;
  sourceKey: string;
  ownerId: string | null;
  notificationDate: string | null;
  purchaseId: PurchaseId | null;
  observedAt: Date;
  sourceEvidence: ReturnType<typeof carrierCaptureEvidence>;
  deliveryCodes: ReturnType<typeof deliveryFieldCodes>;
  submitted: SubmittedPacket;
};

async function resolveExtraTrackingNumbers(
  tdb: Database,
  input: {
    packet: SubmittedPacket;
    suggestion: Awaited<ReturnType<typeof assessCarrierPacket>>;
    row: ShipmentRow | undefined;
    bound: boolean;
    boundCarrier: { code: string; name: string } | undefined;
  },
): Promise<ShipmentRow["extraTrackingNumbers"]> {
  const { packet, suggestion, row, bound, boundCarrier } = input;
  const extraTrackingNumbers: ShipmentRow["extraTrackingNumbers"] = [];
  for (const extra of packet.extraTrackingNumbers) {
    const extraNumber = normalizeTrackingNumber(extra.trackingNumber);
    const supported = suggestion.forReference(extraNumber).carrier;
    const retained =
      bound && row
        ? [
            ...(row.trackingNumber &&
            trackingIdentityNumber(row.trackingNumber) ===
              trackingIdentityNumber(extraNumber) &&
            boundCarrier
              ? [
                  {
                    carrierId: parseShortcodeFor("vendor", boundCarrier.code),
                    carrierName: boundCarrier.name,
                  },
                ]
              : []),
            ...row.extraTrackingNumbers.filter(
              (ref) =>
                trackingIdentityNumber(ref.trackingNumber) ===
                  trackingIdentityNumber(extraNumber) && ref.carrierId,
            ),
          ]
        : [];
    const known = [...new Set(retained.map((ref) => ref.carrierId))];
    const intermediary = packet.carrierClaims?.some(
      (claim) =>
        claim.role === "intermediary" &&
        normalizeTrackingNumber(claim.trackingNumber) === extraNumber,
    );
    const carrierCode = supported
      ? (await carrierReference(tdb, supported.code, null)).code
      : retained.length
        ? known.length === 1
          ? (known[0] ?? null)
          : null
        : intermediary
          ? null
          : (await carrierReference(tdb, extra.carrierId, extra.carrierName))
              .code;
    extraTrackingNumbers.push({
      carrierId: carrierCode,
      carrierName:
        supported?.name ?? retained[0]?.carrierName ?? extra.carrierName,
      trackingNumber: extraNumber,
    });
  }
  return extraTrackingNumbers;
}

async function prepareShipmentPacket(
  tdb: Database,
  context: PacketContext,
  state: PacketState,
) {
  const {
    capture,
    sourceKey,
    purchaseId,
    observedAt,
    sourceEvidence,
    deliveryCodes,
    submitted,
  } = context;
  const database = getDb(tdb);
  // Keys, fingerprints and observation identities keep the submitted hints, so
  // retained extractions replay onto their existing bindings and revisions.
  const extraHints: typeof submitted.extraTrackingNumbers = [];
  for (const extra of submitted.extraTrackingNumbers)
    extraHints.push(
      await withoutDeliveryFieldCarrier(tdb, extra, deliveryCodes),
    );
  const packet = {
    ...submitted,
    ...(await withoutDeliveryFieldCarrier(
      tdb,
      {
        carrierId: submitted.carrierId,
        carrierName: submitted.carrierName,
      },
      deliveryCodes,
    )),
    extraTrackingNumbers: extraHints,
  };
  if (packet.carrierId)
    await carrierReference(tdb, packet.carrierId, packet.carrierName);
  const suggestion = await assessCarrierPacket(
    tdb,
    packet,
    sourceEvidence,
    deliveryCodes,
  );
  // Explicit source attribution wins over extraction; normal extracted Vendor names
  // still populate a new/missing carrier without a separate proof ledger.
  const number = packet.trackingNumber
    ? normalizeTrackingNumber(packet.trackingNumber)
    : null;
  const primaryIntermediary = packet.carrierClaims?.some(
    (claim) =>
      claim.role === "intermediary" &&
      normalizeTrackingNumber(claim.trackingNumber) ===
        normalizeTrackingNumber(packet.trackingNumber ?? ""),
  );
  let carrier = suggestion.primary.carrier
    ? await carrierReference(tdb, suggestion.primary.carrier.code, null)
    : primaryIntermediary ||
        // A USPS name on a FedEx-only number is last-mile handoff, not the carrier.
        (!packet.carrierId &&
          number !== null &&
          carrierFormatExcludes([packet.carrierName], number))
      ? { id: null, code: null }
      : await carrierReference(tdb, packet.carrierId, packet.carrierName);
  const packageKey =
    packet.sourceShipmentKey ??
    packet.shipmentId ??
    `${submitted.carrierId ?? submitted.carrierName ?? "unknown"}:${number}`;
  let row = packet.shipmentId
    ? await canonicalShipment(tdb, packet.shipmentId)
    : undefined;
  const {
    sourcePackages,
    binding,
    ambiguous: sourceBindingAmbiguous,
  } = await resolveSourceBinding(
    tdb,
    sourceKey,
    packageKey,
    packet.sourceShipmentKey,
    number,
  );
  // Re-extraction can rename a retired template to any key. Tracked siblings still
  // apply; an unbound trackingless packet in this source stays visible instead.
  if (!binding && !row && !number && sourcePackages.length) {
    const ids = requested(
      sourcePackages.map((known) => ({
        entity: "shipment",
        id: known.shipmentId,
      })),
    );
    const [retired] = await database
      .select({ id: shipment.id })
      .from(shipment)
      .where(
        and(
          ids.match({ entity: "shipment", id: sql`${shipment.id}` }),
          isNotNull(shipment.deletedAt),
        ),
      )
      .limit(1);
    if (retired) {
      state.unresolvedPackages.push({
        sourceShipmentKey: packet.sourceShipmentKey,
        reason:
          "This source has a retired package; review this trackingless packet before creating another Shipment.",
      });
      return;
    }
  }
  if (binding) {
    const [bound] = await database
      .select()
      .from(shipment)
      .where(eq(shipment.id, binding.shipmentId));
    if (!bound)
      return constraintViolation("The source package reference is missing.");
    // Merges and reassignment move bindings, so a deleted target is a member's
    // retirement. The capture stays; sibling packets in this source still apply.
    if (bound.deletedAt && !row) {
      state.unresolvedPackages.push({
        sourceShipmentKey: packet.sourceShipmentKey,
        reason:
          "This source package was retired; its original source remains retained and no Shipment was restored.",
      });
      return;
    }
    const resolved = await canonicalShipment(tdb, bound.shortcode);
    if (row && row.id !== resolved.id)
      return constraintViolation(
        "This source package already belongs to another Shipment; explicitly reassign it.",
      );
    row = resolved;
  }
  if (row && purchaseId)
    await assertShipmentAssociation(tdb, row.id, purchaseId);
  const [boundCarrier] =
    row?.carrierId && binding
      ? await database
          .select({ code: vendor.shortcode, name: vendor.name })
          .from(vendor)
          .where(eq(vendor.id, row.carrierId))
      : [];
  // Replay follows the existing package assignment; an unsubstantiated re-extraction
  // cannot restore an old guess or invent an additional handoff.
  if (boundCarrier && row && !suggestion.primary.carrier)
    carrier = {
      id: row.carrierId,
      code: parseShortcodeFor("vendor", boundCarrier.code),
    };
  const extraTrackingNumbers = await resolveExtraTrackingNumbers(tdb, {
    packet,
    suggestion,
    row,
    bound: Boolean(binding),
    boundCarrier,
  });
  const primaryCarrierCode =
    carrier.code ??
    (row?.trackingNumber &&
    trackingIdentityNumber(row.trackingNumber) ===
      trackingIdentityNumber(number ?? "")
      ? (boundCarrier?.code ?? null)
      : null);
  const references = [
    ...(number ? [{ number, carrier: primaryCarrierCode }] : []),
    ...extraTrackingNumbers.map((ref) => ({
      number: ref.trackingNumber,
      carrier: ref.carrierId,
    })),
  ];
  const history = binding
    ? await database
        .select()
        .from(shipmentObservation)
        .where(eq(shipmentObservation.sourcePackageId, binding.id))
    : [];
  // Restatement only considers unreviewed source versions; skip the read when none exist.
  let supported = new Set<string>();
  if (
    history.some(
      (version) => version.sourceEventKey === null && !version.memberReviewed,
    )
  ) {
    const ids = requested(
      history.map((entry) => ({ entity: "shipmentObservation", id: entry.id })),
    );
    const captureRows = await database
      .select({ id: shipmentObservationCapture.observationId })
      .from(shipmentObservationCapture)
      .where(
        and(
          eq(shipmentObservationCapture.captureId, capture.id),
          ids.match({
            entity: "shipmentObservation",
            id: sql`${shipmentObservationCapture.observationId}`,
          }),
        ),
      );
    supported = new Set(captureRows.map((entry) => entry.id));
  }
  const identified = await resolveObservationIdentities(
    supported,
    packet.observations,
    history,
  );
  // Period admission uses the revision replay will retain.
  const effectiveObservations = identified.map((key) => {
    const versions = history
      .filter((version) => version.occurrenceKey === key.occurrenceKey)
      .sort((a, b) => b.firstSeenAt.getTime() - a.firstSeenAt.getTime());
    const current = versions.find((version) => !version.supersededById);
    const { keepCurrent } = selectObservationRevision({
      versions,
      current,
      fingerprint: key.fingerprint,
      literalFingerprint: key.literalFingerprint,
      observedAt,
      revisesFromSameCapture: key.revisesFromSameCapture,
    });
    return keepCurrent && current ? current.event : key.observation;
  });
  return {
    packet,
    suggestion,
    carrier,
    number,
    packageKey,
    row,
    binding,
    sourceBindingAmbiguous,
    extraTrackingNumbers,
    references,
    identified,
    effectiveObservations,
  };
}

// oxlint-disable-next-line complexity -- Candidate locks, evidence revalidation, and write admission follow the shipment transaction order.
async function admitAndWriteShipment(
  tdb: Database,
  context: PacketContext,
  prepared: NonNullable<Awaited<ReturnType<typeof prepareShipmentPacket>>>,
  state: PacketState,
) {
  const {
    input,
    actor,
    capture,
    sourceKey,
    ownerId,
    notificationDate,
    purchaseId,
    submitted,
  } = context;
  const database = getDb(tdb);
  const {
    packet,
    suggestion,
    carrier,
    number,
    packageKey,
    binding,
    sourceBindingAmbiguous,
    extraTrackingNumbers,
    references,
    effectiveObservations,
  } = prepared;
  let { row } = prepared;
  const identity = await loadIdentityCandidates(
    tdb,
    references,
    effectiveObservations,
    notificationDate,
  );
  // Resolve the final candidate before source and complete-period checks, including additional references.
  if (
    !row &&
    !packet.distinctPackageEvidence &&
    identity.candidates.length === 1 &&
    identity.candidates[0]
  ) {
    const proposed = await canonicalShipment(
      tdb,
      identity.candidates[0].shortcode,
    );
    if (
      !purchaseId ||
      !proposed.purchaseId ||
      proposed.purchaseId === purchaseId
    )
      row = proposed;
  }
  let retainedPackageAmbiguous = false;
  if (!row && !number && packet.sourceShipmentKey) {
    const retained = await retainedPackageShipment(tdb, {
      capture,
      ownerId,
      packageKey: packet.sourceShipmentKey,
      purpose: packet.purpose,
      purchaseId,
      window: identity.window,
    });
    retainedPackageAmbiguous = retained === "ambiguous";
    if (retained !== "ambiguous") row = retained;
  }
  // An untracked status notice for a Purchase that already has live Shipments
  // updates the sole matching Shipment or routes to review when multiple tracked
  // packages exist, rather than minting a phantom tracking-less "Package" row.
  if (
    !row &&
    !number &&
    !retainedPackageAmbiguous &&
    !packet.distinctPackageEvidence &&
    purchaseId
  ) {
    const existingOnPurchase = (
      await database
        .select()
        .from(shipment)
        .where(and(eq(shipment.purchaseId, purchaseId), notDeleted(shipment)))
    ).filter(
      (candidateRow) =>
        !shipmentPurposesDisagree(candidateRow.purpose, packet.purpose),
    );
    if (existingOnPurchase.length === 1 && existingOnPurchase[0]) {
      row = existingOnPurchase[0];
    } else if (
      existingOnPurchase.length > 1 &&
      existingOnPurchase.some((candidateRow) => candidateRow.trackingNumber)
    ) {
      retainedPackageAmbiguous = true;
    }
  }
  const existingDates = row
    ? identityWindowSchema.parse(
        (
          await database.execute(
            sql`SELECT first_day::text AS first, last_day::text AS last FROM shipment_identity_window(${row.id}::uuid)`,
            "objects",
          )
        )[0],
      )
    : null;
  const carrierHistory =
    row || references.length
      ? await loadCarrierHistory(tdb, {
          ...(row ? { shipmentId: row.id } : { window: identity.window }),
          references: references.map((ref) => ref.number),
        })
      : null;
  const { carrierIssue, correctingCarrier, carrierConflict } =
    evaluateCarrierCorrection({
      row,
      carrierId: carrier.id,
      number,
      sourceBindingAmbiguous,
      explicitConflict: carrierClaimsConflict(suggestion.explicit),
      historyTruncated: carrierHistory?.truncated ?? false,
      historyConflict: carrierHistory
        ? carrierClaimsConflict([
            ...suggestion.explicit,
            ...carrierHistory.claims,
          ])
        : false,
      supported: Boolean(suggestion.primary.carrier),
      candidates: identity.candidates,
      carrierRuled: row ? await carrierRuled(tdb, row.id) : false,
    });
  const currentRowId = row?.id;
  const projection = row
    ? await projectCarrierReferences(tdb, {
        row,
        carrier,
        number,
        extraTrackingNumbers,
        correctingCarrier,
        carrierName: suggestion.primary.carrier?.name ?? null,
      })
    : null;
  let projectedCollision = false;
  if (row && projection && correctingCarrier) {
    const [primaryCarrier] = projection.carrierId
      ? await database
          .select({ code: vendor.shortcode })
          .from(vendor)
          .where(eq(vendor.id, projection.carrierId))
      : [];
    const completeReferences = [
      ...(projection.trackingNumber
        ? [
            {
              number: normalizeTrackingNumber(projection.trackingNumber),
              carrier: primaryCarrier?.code ?? null,
            },
          ]
        : []),
      ...projection.extraTrackingNumbers.map((ref) => ({
        number: normalizeTrackingNumber(ref.trackingNumber),
        carrier: ref.carrierId,
      })),
    ];
    const complete = await loadIdentityCandidates(
      tdb,
      completeReferences,
      effectiveObservations,
      notificationDate,
    );
    projectedCollision = complete.candidates.some(
      (candidate) =>
        candidate.id !== currentRowId && !candidate.carrier_conflict,
    );
  }
  const { candidate, ambiguity } = evaluatePacketAdmission({
    row,
    identity,
    references,
    distinctPackageEvidence: packet.distinctPackageEvidence,
    purchaseId,
    existingDates,
    carrierIssue,
    retainedPackageAmbiguous,
    correctingCarrier,
    projectedCollision,
  });
  const scopePrefix = `work:shipment-packet:${await canonicalDigest({ sourceKey, packageKey })}:`;
  const scopeKind = SHIPMENT_PACKET_SCOPE;
  const clearOtherScopes = async (current: string | null) => {
    const deleted = await database.execute<{
      scopeKey: string;
    }>(sql`DELETE FROM "ScopeState"
      WHERE "scopeKind" = ${scopeKind} AND rules = 'work-publication'
        AND starts_with("scopeKey", ${scopePrefix})
        AND "scopeKey" IS DISTINCT FROM ${current}
      RETURNING "scopeKey"`);
    if (deleted.rows.length) {
      await syncWorkItemsForScopes(
        database,
        deleted.rows.map((row) => ({ kind: scopeKind, key: row.scopeKey })),
      );
    }
  };
  if (ambiguity) {
    state.unresolvedPackages.push({
      sourceShipmentKey: packet.sourceShipmentKey,
      reason: ambiguity,
    });
    const namedCarrier =
      suggestion.primary.carrier ??
      (await resolveCarrierName(tdb, packet.carrierName));
    const format = number
      ? carrierFormatEvidence(
          number,
          namedCarrier ? [namedCarrier.name, ...namedCarrier.aliases] : [],
        )
      : null;
    const advisory =
      format?.outcome === "ambiguous_match"
        ? " The number format matches multiple carriers; use the retained source."
        : format?.outcome === "unsupported_format" &&
            format.sources.length &&
            namedCarrier
          ? ` This reference is outside the limited published ${namedCarrier.name} format checks; that does not exclude the carrier.`
          : "";
    const [member] = ownerId
      ? [{ id: parseEntityId("ledgerParty", ownerId) }]
      : await database
          .select({ id: ledgerParty.id })
          .from(ledgerParty)
          .where(
            and(
              eq(ledgerParty.userId, actor.userId),
              eq(ledgerParty.kind, "member"),
              notDeleted(ledgerParty),
            ),
          );
    if (member) {
      const ref = row
        ? `shipment:${row.id}`
        : capture.emailId
          ? `email:${capture.emailId}`
          : actor.runId
            ? `run:${actor.runId}`
            : `ledgerParty:${member.id}`;
      const key = `${scopePrefix}${member.id}:${ref}`;
      // Only a carrier-identity conflict on a stored Shipment is a decision on
      // that Shipment; the other questions are answered by the Shipment
      // evidence tools (associate, merge, reassign), which republish this scope.
      const carrierActions =
        row && carrierConflict && ambiguity === carrierIssue
          ? await carrierConflictActions(tdb, row, [
              carrier.id,
              ...suggestion.explicit.map((claim) => claim.carrier?.id ?? null),
              ...(carrierHistory?.claims ?? []).map(
                (claim) => claim.carrier?.id ?? null,
              ),
            ])
          : [];
      await clearOtherScopes(key);
      await publishWorkGap(
        tdb,
        { kind: scopeKind, key },
        {
          kind: "decision",
          input: `${ambiguity}${advisory}`,
          actor: "agent",
          workClass: "agent_work",
          holdKind: null,
          cause: carrierActions.length
            ? SHIPMENT_CARRIER_CONFLICT_CAUSE
            : SHIPMENT_CAPTURE_AMBIGUITY_CAUSE,
          roster: carrierActions.length ? "candidates" : "stable",
          since: capture.createdAt.toISOString(),
          until: null,
          inputHash: null,
          actions: carrierActions,
        },
      );
    }
    return;
  }
  if (candidate)
    return constraintViolation(
      "The final Shipment candidate must pass source and identity checks before association.",
    );
  if (
    row &&
    !row.purchaseAssociationReviewed &&
    purchaseId &&
    row.purchaseId &&
    row.purchaseId !== purchaseId
  )
    return constraintViolation(
      "The Shipment belongs to another Purchase; explicitly reassign it.",
    );
  if (row) await assertPurchaseSourceOwner(tdb, row.purchaseId, ownerId);
  let acceptedPurchaseId = purchaseId;
  if (row) {
    if (row.purchaseAssociationReviewed || row.purchaseId || !purchaseId) {
      acceptedPurchaseId = row.purchaseId;
    } else {
      await assertShipmentAssociation(tdb, row.id, purchaseId);
      acceptedPurchaseId = purchaseId;
    }
  }
  await clearOtherScopes(null);
  // This pass checked the Shipment's whole carrier history (or a ruling
  // settles it), so carrier conflicts other sources raised on it are stale.
  if (row) await retireCarrierConflicts(tdb, row.id);
  if (ownerId)
    await closePacketReview(
      tdb,
      ownerId,
      await canonicalDigest({ sourceKey, packageKey, packet: submitted }),
    );
  const written = await appendShipmentHeader(
    tdb,
    {
      sourceKey,
      packageKey,
      ...(row
        ? {
            shipmentId: row.id,
            values: { purchaseId: acceptedPurchaseId, ...projection },
          }
        : {
            values: {
              name:
                [suggestion.primary.carrier?.name ?? "Package", number]
                  .filter(Boolean)
                  .join(" · ") || "Package",
              purchaseId,
              carrierId: carrier.id,
              trackingNumber: number,
              extraTrackingNumbers: await deduplicateShipmentTrackingReferences(
                tdb,
                {
                  trackingNumber: number,
                  carrierId: carrier.id,
                  extraTrackingNumbers,
                },
              ),
              purpose:
                packet.purpose === "unknown" &&
                input.source.kind === "sms_export"
                  ? ("incoming" as const)
                  : packet.purpose,
            },
          }),
    },
    actor,
  );
  const sourcePackage =
    binding ??
    (
      await database
        .insert(shipmentSourcePackage)
        .values({ shipmentId: written.id, sourceKey, packageKey })
        .returning()
    )[0];
  if (!sourcePackage)
    throw new Error("Source package identity was not retained.");
  return { row: written, sourcePackage };
}

async function writePacketObservations(
  tdb: Database,
  context: Pick<
    PacketContext,
    "capture" | "sourceKey" | "observedAt" | "deliveryCodes"
  >,
  input: {
    identified: Awaited<ReturnType<typeof resolveObservationIdentities>>;
    row: ShipmentRow;
    sourcePackage: SourcePackageRow;
  },
  state: PacketState,
) {
  const { capture, sourceKey, observedAt, deliveryCodes } = context;
  const { identified, row, sourcePackage } = input;
  const database = getDb(tdb);
  for (const {
    observation,
    fingerprint,
    literalFingerprint,
    occurrenceKey,
    revisesFromSameCapture,
  } of identified) {
    const eventHint = await withoutDeliveryFieldCarrier(
      tdb,
      {
        carrierId: observation.carrierId,
        carrierName: observation.carrierName,
      },
      deliveryCodes,
    );
    const eventCarrier = await carrierReference(
      tdb,
      eventHint.carrierId,
      eventHint.carrierName,
    );
    const event = {
      ...observation,
      ...eventHint,
      carrierId: eventCarrier.code,
    };
    const versions = await database
      .select()
      .from(shipmentObservation)
      .where(
        and(
          eq(shipmentObservation.sourcePackageId, sourcePackage.id),
          eq(shipmentObservation.occurrenceKey, occurrenceKey),
        ),
      )
      .orderBy(desc(shipmentObservation.firstSeenAt));
    const current = versions
      .filter((version) => version.supersededById === null)
      .reduce<ObservationRow | undefined>(
        (latest, version) =>
          !latest || version.lastSeenAt > latest.lastSeenAt ? version : latest,
        undefined,
      );
    const { prior, restored, canSupersede } = selectObservationRevision({
      versions,
      current,
      fingerprint,
      literalFingerprint,
      observedAt,
      revisesFromSameCapture,
    });
    const isRepeat = Boolean(prior && !restored);
    let retainedId: string;
    if (prior && !restored) {
      await database
        .update(shipmentObservation)
        .set({
          firstSeenAt: new Date(
            Math.min(prior.firstSeenAt.getTime(), observedAt.getTime()),
          ),
          lastSeenAt: new Date(
            Math.max(prior.lastSeenAt.getTime(), observedAt.getTime()),
          ),
        })
        .where(eq(shipmentObservation.id, prior.id));
      retainedId = prior.id;
    } else {
      const [created] = await database
        .insert(shipmentObservation)
        .values({
          shipmentId: row.id,
          sourceCaptureId: capture.id,
          sourceKey,
          sourcePackageId: sourcePackage.id,
          sourceEventKey: event.sourceEventKey,
          occurrenceKey,
          fingerprint,
          event,
          firstSeenAt: observedAt,
          lastSeenAt: observedAt,
          supersededById: canSupersede ? null : (current?.id ?? null),
        })
        .returning();
      if (!created) throw new Error("Shipment observation was not retained.");
      if (canSupersede)
        await database
          .update(shipmentObservation)
          .set({ supersededById: created.id })
          .where(
            and(
              eq(shipmentObservation.sourcePackageId, sourcePackage.id),
              eq(shipmentObservation.occurrenceKey, occurrenceKey),
              isNull(shipmentObservation.supersededById),
              ne(shipmentObservation.id, created.id),
            ),
          );
      retainedId = created.id;
    }
    await database
      .insert(shipmentObservationCapture)
      .values({
        observationId: retainedId,
        captureId: capture.id,
        firstSeenAt: observedAt,
        lastSeenAt: observedAt,
      })
      .onConflictDoUpdate({
        target: [
          shipmentObservationCapture.observationId,
          shipmentObservationCapture.captureId,
        ],
        set: {
          firstSeenAt: sql`least(${shipmentObservationCapture.firstSeenAt}, ${observedAt})`,
          lastSeenAt: sql`greatest(${shipmentObservationCapture.lastSeenAt}, ${observedAt})`,
        },
      });
    if (isRepeat) state.repeatedObservations++;
    else state.insertedObservations++;
  }
}

async function readEmailOrderKeysForCapture(
  tdb: Database,
  emailId: EmailId,
): Promise<string[]> {
  const [message] = await getDb(tdb)
    .select({
      orderMailId: email.orderMailId,
      ledgerPartyId: email.ledgerPartyId,
      orderKeys: email.orderKeys,
    })
    .from(email)
    .where(and(eq(email.id, emailId), notDeleted(email)))
    .limit(1);
  if (!message) return [];
  const stored = Array.isArray(message.orderKeys)
    ? message.orderKeys.filter(
        (key): key is string => typeof key === "string" && key.length > 0,
      )
    : [];
  if (stored.length > 0) return stored.length === 1 ? stored : [];
  if (!message.orderMailId) return [];
  const [original] = await readRetainedMail(tdb, {
    ledgerPartyIds: [message.ledgerPartyId],
    orderMailIds: [message.orderMailId],
  });
  if (!original) return [];
  const keys = (await readEmailMailKeys(tdb, original)).orderKeys;
  return keys.length === 1 ? keys : [];
}

async function convergeShipmentAfterObservations(
  tdb: Database,
  row: ShipmentRow,
  context: PacketContext,
) {
  let currentPurchaseId = row.purchaseId;
  let purchaseLinkedNow = false;

  if (!currentPurchaseId && !row.purchaseAssociationReviewed) {
    const extraOrderIds = context.capture.emailId
      ? await readEmailOrderKeysForCapture(tdb, context.capture.emailId)
      : [];
    const resolved = await resolveShipmentPurchaseFromSources(tdb, row.id, {
      extraOrderIds,
    });
    if (resolved) {
      const updated = await updateShipmentWhere(
        tdb,
        {
          purchaseId: resolved.purchaseId,
          ...(row.orderId === null && resolved.orderId
            ? { orderId: resolved.orderId }
            : {}),
        },
        and(
          eq(shipment.id, row.id),
          isNull(shipment.purchaseId),
          eq(shipment.purchaseAssociationReviewed, false),
          notDeleted(shipment),
        ),
      );
      if (updated.length > 0) {
        currentPurchaseId = resolved.purchaseId;
        purchaseLinkedNow = true;
      }
    }
  }

  if (currentPurchaseId) {
    const { linkedShopOrderIds } = await propagateShipmentPurchaseToShopOrders(
      tdb,
      row.id,
    );
    if (
      linkedShopOrderIds.length === 0 &&
      (purchaseLinkedNow ||
        context.purchaseId !== null ||
        context.capture.emailId !== null)
    ) {
      await dirtyEmailStatesForFulfillmentLink(tdb, {
        shipmentIds: [row.id],
      });
    }
  }
}

export async function processShipmentPacket(
  tdb: Database,
  context: PacketContext,
  state: PacketState,
) {
  const prepared = await prepareShipmentPacket(tdb, context, state);
  if (!prepared) return;
  const written = await admitAndWriteShipment(tdb, context, prepared, state);
  if (!written) return;
  state.shipmentIds.push(parseShortcodeFor("shipment", written.row.shortcode));
  await writePacketObservations(
    tdb,
    context,
    { identified: prepared.identified, ...written },
    state,
  );
  await convergeShipmentAfterObservations(tdb, written.row, context);
  await recordChange(tdb, { kind: "source", categories: ["shipment"] });
}
