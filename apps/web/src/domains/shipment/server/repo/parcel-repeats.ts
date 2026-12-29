import type { ShipmentId } from "@cubby/schemas/identifiers";
import {
  type RecordShipmentEvidenceInput,
  recordShipmentEvidenceInput,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, inArray, sql, type SQL } from "drizzle-orm";
import { chunk, groupBy } from "es-toolkit";
import { z } from "zod";

import { observationTrackingConflict } from "~/domains/shipment/server/policy/observation-tracking";
import type { NormalizedParcelDelivery } from "~/domains/shipment/server/service/parcel/normalize";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import { withMoneyScope } from "~/server/db/money-lock";
import {
  purchase,
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
  vendor,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { recordChange } from "~/server/generic/changes/repo/change";

import {
  assessCarrierPacket,
  carrierCaptureEvidence,
  carrierClaimsConflict,
  carrierNameResolver,
  deliveryFieldCodes,
  loadShipmentCarrierHistories,
} from "./carrier-evidence";
import { trackingIdentityNumber } from "./carrier-recognition";
import { distinctTrackingReferences } from "./carrier-references";
import {
  canonical,
  carrierApiSourceKey,
  lockShipmentWrites,
  resolveObservationIdentities,
  retainObservationCaptures,
  selectObservationRevision,
  ShipmentLockSetChangedError,
  withinIdentityPeriod,
} from "./evidence-intake";
import { settledShipmentHeaders } from "./reconcile-shipment";
import { shipmentIdentityWindowSql } from "./shipment-identity-sql";
import { touchShipmentObservationsSeenAt } from "./shipment-identity-writer";
import { refreshShipmentSellers } from "./shipment-vendor";
import {
  amazonShipmentPatch,
  recordTrackingProviderSyncs,
} from "./tracking-registrations";

/** Deliveries proven under one lock hold. */
const REPEAT_CHUNK = 50;

type Packet = RecordShipmentEvidenceInput["shipments"][number];
type ShipmentRow = typeof shipment.$inferSelect;
type ObservationRow = typeof shipmentObservation.$inferSelect;

/** One delivery whose exact content this account already retained. */
type Candidate = {
  delivery: NormalizedParcelDelivery;
  packet: Packet;
  sourceKey: string;
  packageKey: string;
  /** The carrier number's identity; null for an Amazon order box. */
  tracking: string | null;
  lockKey: string;
  capture: typeof shipmentSourceCapture.$inferSelect;
};

/** A candidate whose one package binding points at a live, unchanged Shipment. */
type Bound = Candidate & {
  row: ShipmentRow;
  repeated: ObservationRow["id"][];
};

export type RepeatedParcelDeliveries = {
  recorded: ReadonlySet<NormalizedParcelDelivery>;
  shipmentIds: ShipmentId[];
};

/** The items whose key no other item shares. */
function unshared<T>(items: readonly T[], key: (item: T) => string): T[] {
  return Object.values(groupBy(items, key)).flatMap((group) =>
    group.length === 1 ? group : [],
  );
}

/**
 * Deliveries whose content this account retained before. Only a cheap filter:
 * retained content says nothing about whether its evidence still stands.
 * Two deliveries that name one parcel are left to the ordered path.
 */
async function retainedCandidates(
  db: Database,
  deliveries: readonly NormalizedParcelDelivery[],
): Promise<Candidate[]> {
  const parsed = await Promise.all(
    deliveries.map(async (delivery) => {
      const input = delivery.packet
        ? recordShipmentEvidenceInput.safeParse({
            source: delivery.source,
            purchaseId: null,
            shipments: [delivery.packet],
          }).data
        : undefined;
      const packet = input?.shipments[0];
      const tracking = delivery.trackingNumber
        ? trackingIdentityNumber(delivery.trackingNumber)
        : null;
      const lockKey = trackingIdentityNumber(delivery.providerTrackingNumber);
      if (
        !packet?.sourceShipmentKey ||
        !lockKey ||
        tracking === "" ||
        packet.observations.some((event) => event.sourceEventKey === null)
      )
        return [];
      return [
        {
          delivery,
          packet,
          sourceKey: carrierApiSourceKey(delivery.source),
          packageKey: packet.sourceShipmentKey,
          tracking,
          lockKey,
          checksum: await sha256Hex(delivery.source.content),
        },
      ];
    }),
  );
  const wanted = unshared(
    parsed.flat(),
    (item) => item.tracking ?? item.packageKey,
  );
  if (!wanted.length) return [];
  const pairs = requestedRows(
    wanted.map(({ sourceKey, checksum }) => ({ sourceKey, checksum })),
    { sourceKey: "text", checksum: "text" },
    "wanted_capture",
  );
  const captures = new Map(
    (
      await getDb(db)
        .select({ capture: shipmentSourceCapture })
        .from(shipmentSourceCapture)
        .innerJoin(
          pairs.from,
          sql`${shipmentSourceCapture.sourceKey} = ${pairs.col("sourceKey")} AND ${shipmentSourceCapture.checksum} = ${pairs.col("checksum")}`,
        )
    ).map(({ capture }) => [
      `${capture.sourceKey}\n${capture.checksum}`,
      capture,
    ]),
  );
  return wanted.flatMap(({ checksum, ...item }) => {
    const capture = captures.get(`${item.sourceKey}\n${checksum}`);
    return capture ? [{ ...item, capture }] : [];
  });
}

/**
 * The one live Shipment each delivery matches today, by the same evidence
 * `parcel-sync` matches on: a carrier number on exactly one Shipment, Parcel's
 * exact Amazon box key, or an order-level Amazon row's only open Shipment.
 */
async function matchedShipments(
  db: Database,
  candidates: readonly Candidate[],
): Promise<Map<Candidate, string>> {
  const matches = z.array(z.object({ key: z.string(), id: z.string() }));
  const numbers = candidates.flatMap(({ tracking }) => tracking ?? []);
  const boxes = candidates.flatMap(({ delivery, packageKey }) =>
    delivery.amazon?.shipmentId ? [packageKey] : [],
  );
  const orders = candidates.flatMap(({ delivery }) =>
    delivery.amazon && !delivery.amazon.shipmentId
      ? [delivery.amazon.orderId]
      : [],
  );
  const read = async (keys: readonly string[], query: () => SQL) =>
    groupBy(
      keys.length
        ? matches.parse(await getDb(db).execute(query(), "objects"))
        : [],
      (row) => row.key,
    );
  const byNumber = await read(
    numbers,
    () => sql`SELECT DISTINCT k."trackingKey" AS key, s.id::text AS id
      FROM "ShipmentTrackingKey" k
      JOIN "Shipment" s ON s.id = k."shipmentId" AND ${notDeleted("s")}
      WHERE k."trackingKey" = ANY(${textArrayParam(numbers)})`,
  );
  const byBox = await read(
    boxes,
    () => sql`SELECT DISTINCT sp."packageKey" AS key, s.id::text AS id
      FROM "ShipmentSourcePackage" sp
      JOIN "Shipment" s ON s.id = sp."shipmentId" AND ${notDeleted("s")}
      WHERE sp."packageKey" = ANY(${textArrayParam(boxes)})
        AND starts_with(sp."sourceKey", 'carrier_api:parcel:')`,
  );
  const byOrder = await read(
    orders,
    () => sql`SELECT DISTINCT o.key, s.id::text AS id
      FROM unnest(${textArrayParam(orders)}) AS o(key)
      JOIN "Shipment" s ON ${notDeleted("s")}
        AND s.purpose = ${sqlEnumConstant(shipmentPurpose, "incoming")}
      LEFT JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
      WHERE s."orderId" = o.key OR p."orderId" = o.key`,
  );
  return new Map(
    candidates.flatMap((candidate) => {
      const { amazon } = candidate.delivery;
      const found = candidate.tracking
        ? byNumber[candidate.tracking]
        : amazon?.shipmentId
          ? byBox[candidate.packageKey]
          : byOrder[amazon?.orderId ?? ""];
      return found?.length === 1 ? [[candidate, found[0]!.id] as const] : [];
    }),
  );
}

/**
 * Candidates whose package still binds the Shipment they match, whose every
 * scan is still a retained revision there, and whose header holds everything
 * the delivery could add. Deleted, merged, reassigned or renumbered Shipments,
 * missing scans and ones only another revision holds all fall out here.
 */
async function boundCandidates(
  db: Database,
  candidates: readonly Candidate[],
  at: Date,
): Promise<Bound[]> {
  const database = getDb(db);
  const matched = await matchedShipments(db, candidates);
  const packages = await database
    .select()
    .from(shipmentSourcePackage)
    .where(
      inArray(shipmentSourcePackage.sourceKey, [
        ...new Set(candidates.map(({ sourceKey }) => sourceKey)),
      ]),
    );
  const paired = unshared(
    candidates.flatMap((candidate) => {
      const binding = packages.find(
        (known) =>
          known.sourceKey === candidate.sourceKey &&
          known.packageKey === candidate.packageKey,
      );
      return binding && matched.get(candidate) === binding.shipmentId
        ? [{ candidate, binding }]
        : [];
    }),
    ({ binding }) => binding.shipmentId,
  );
  if (!paired.length) return [];
  const ids = paired.map(({ binding }) => binding.shipmentId);
  const rows = new Map(
    (
      await database
        .select({
          row: shipment,
          carrierCode: vendor.shortcode,
          purchaseLive: sql<boolean>`${purchase.id} IS NOT NULL AND ${notDeleted(purchase)}`,
        })
        .from(shipment)
        .leftJoin(vendor, eq(vendor.id, shipment.carrierId))
        .leftJoin(purchase, eq(purchase.id, shipment.purchaseId))
        .where(inArray(shipment.id, ids))
    ).map((found) => [found.row.id, found]),
  );
  const history = groupBy(
    await database
      .select()
      .from(shipmentObservation)
      .where(inArray(shipmentObservation.shipmentId, ids)),
    (version) => version.sourcePackageId,
  );
  const bound: Bound[] = [];
  for (const { candidate, binding } of paired) {
    const found = rows.get(binding.shipmentId);
    if (!found || found.row.deletedAt) continue;
    const { row } = found;
    const { delivery, packet, tracking } = candidate;
    if (
      (row.purchaseId && !found.purchaseLive) ||
      (tracking &&
        trackingIdentityNumber(row.trackingNumber ?? "") !== tracking) ||
      canonical(
        distinctTrackingReferences(row, found.carrierCode ?? undefined),
      ) !== canonical(row.extraTrackingNumbers) ||
      observationTrackingConflict(row, packet.observations) ||
      (delivery.amazon &&
        (row.orderId !== delivery.amazon.orderId ||
          Object.keys(
            amazonShipmentPatch(row, {
              orderId: delivery.amazon.orderId,
              description: delivery.description,
            }),
          ).length > 0))
    )
      continue;
    const repeated = await repeatedObservations(
      packet,
      history[binding.id] ?? [],
      at,
    );
    if (!repeated) continue;
    // A numbered parcel is only admitted on a dated scan, never an estimate alone.
    if (tracking && !repeated.dated) continue;
    bound.push({ ...candidate, row, repeated: repeated.ids });
  }
  return bound;
}

/** The retained revision each scan repeats, or null when any scan would be written. */
async function repeatedObservations(
  packet: Packet,
  history: readonly ObservationRow[],
  at: Date,
): Promise<{ ids: string[]; dated: boolean } | null> {
  const ids: string[] = [];
  let dated = false;
  for (const identity of await resolveObservationIdentities(
    new Set(),
    packet.observations,
    history,
  )) {
    const versions = history.filter(
      (version) => version.occurrenceKey === identity.occurrenceKey,
    );
    const live = versions.filter((version) => version.supersededById === null);
    const [current] = live;
    if (!current || live.length > 1) return null;
    const { prior, restored } = selectObservationRevision({
      ...identity,
      versions,
      current,
      observedAt: at,
    });
    if (!prior || restored) return null;
    ids.push(prior.id);
    dated ||=
      current.event.timeBasis !== "estimate" &&
      current.event.time.kind !== "unknown";
  }
  return { ids, dated };
}

/**
 * Bound candidates the admission rules still accept: the carrier the evidence
 * names is the Shipment's own, no retained source disputes it, the scans stay
 * within one shipping period, no attached Shop order waits for its Purchase,
 * and no Decision or observation would move the header.
 */
async function admittedCandidates(
  db: Database,
  bound: readonly Bound[],
): Promise<Bound[]> {
  if (!bound.length) return [];
  const database = getDb(db);
  const resolveName = carrierNameResolver(db);
  const ids = bound.map(({ row }) => row.id);
  const settled = await settledShipmentHeaders(
    db,
    bound.map(({ row }) => row),
  );
  const waiting = new Set(
    z
      .array(z.object({ id: z.string() }))
      .parse(
        await database.execute(
          sql`SELECT DISTINCT o."shipmentId"::text AS id
        FROM "ShipmentObservation" o
        LEFT JOIN "ShipmentObservationCapture" oc ON oc."observationId" = o.id
        JOIN "ShipmentSourceCapture" c ON c.id IN (o."sourceCaptureId", oc."captureId")
        JOIN "ShopOrder" so ON so.id = c."shopOrderId" AND ${notDeleted("so")} AND so."linkedPurchaseId" IS NULL
        JOIN "Shipment" s ON s.id = o."shipmentId" AND s."purchaseId" IS NOT NULL
        WHERE o."shipmentId" = ANY(${uuidArrayParam(ids)})`,
          "objects",
        ),
      )
      .map(({ id }) => id),
  );
  const open = bound.filter(
    ({ row }) => settled.has(row.id) && !waiting.has(row.id),
  );
  const numbered = open.flatMap((item) =>
    item.tracking ? [{ ...item, tracking: item.tracking }] : [],
  );
  const shipments = requestedRows(
    numbered.map(({ row }) => ({ id: row.id })),
    { id: "uuid" },
    "numbered",
  );
  const windows = new Map(
    numbered.length
      ? z
          .array(
            z.object({
              id: z.string(),
              first: z.string().nullable(),
              last: z.string().nullable(),
            }),
          )
          .parse(
            await database.execute(
              sql`SELECT ${shipments.col("id")}::text AS id, w.first_day::text AS first, w.last_day::text AS last
              FROM ${shipments.from} CROSS JOIN LATERAL ${shipmentIdentityWindowSql(shipments.col("id"))} w`,
              "objects",
            ),
          )
          .map((window) => [window.id, window])
      : [],
  );
  const inPeriod = numbered.flatMap((item) => {
    const window = windows.get(item.row.id);
    return window?.first && withinIdentityPeriod([window.first, window.last])
      ? [{ shipmentId: item.row.id, reference: item.tracking, window }]
      : [];
  });
  const histories = await loadShipmentCarrierHistories(
    db,
    inPeriod,
    resolveName,
  );
  const admitted: Bound[] = [];
  for (const item of open) {
    const evidence = carrierCaptureEvidence(item.capture);
    // A delivery-field code can rewrite the carrier hint; let intake decide.
    if (deliveryFieldCodes(evidence).size) continue;
    const { explicit, primary } = await assessCarrierPacket(
      db,
      item.packet,
      evidence,
      undefined,
      resolveName,
    );
    const named = primary.carrier;
    const carrierSettled = named
      ? named.id === item.row.carrierId
      : item.row.carrierId !== null ||
        (await resolveName(item.packet.carrierName)) === null;
    if (!carrierSettled) continue;
    if (item.tracking) {
      const history = histories.get(item.row.id);
      if (
        !history ||
        history.truncated ||
        carrierClaimsConflict([...explicit, ...history.claims])
      )
        continue;
    }
    admitted.push(item);
  }
  return admitted;
}

/**
 * Records the deliveries of one Parcel pull that only repeat what Cubby
 * already holds, in one transaction per chunk instead of one evidence write
 * each. Under the intake's own locks it proves, from current rows, that
 * `recordShipmentEvidence` would accept the delivery onto the Shipment it
 * matches and change nothing; then it advances the seen times and provider
 * sync state that write would have advanced. Every delivery it cannot prove
 * (new or corrected scans, edits, merges, deletions, ambiguity, a carrier
 * dispute, an unknown case) is left out of `recorded` for the full write.
 */
export async function recordRepeatedParcelDeliveries(
  db: Database,
  account: { ledgerPartyId: string; connectionGeneration: number; at: Date },
  deliveries: readonly NormalizedParcelDelivery[],
): Promise<RepeatedParcelDeliveries> {
  const { at } = account;
  const recorded = new Set<NormalizedParcelDelivery>();
  const shipmentIds: ShipmentId[] = [];
  const candidates = await retainedCandidates(db, deliveries);
  for (const page of chunk(candidates, REPEAT_CHUNK)) {
    let repeats: Bound[];
    try {
      repeats = await withMoneyScope(
        db,
        [],
        async (tx) => {
          await lockShipmentWrites(
            tx,
            page.map(({ lockKey }) => lockKey),
          );
          const proven = await admittedCandidates(
            tx,
            await boundCandidates(tx, page, at),
          );
          if (!proven.length) return [];
          await touchShipmentObservationsSeenAt(
            tx,
            proven.flatMap(({ repeated }) => repeated),
            at,
          );
          await retainObservationCaptures(
            tx,
            proven.flatMap(({ repeated, capture }) =>
              repeated.map((observationId) => ({
                observationId,
                captureId: capture.id,
              })),
            ),
            at,
          );
          await refreshShipmentSellers(
            tx,
            proven.map(({ row }) => row.id),
          );
          await recordTrackingProviderSyncs(
            tx,
            { ...account, provider: "parcel" },
            proven.map(({ row, delivery }) => ({
              shipmentId: row.id,
              carrierCode: delivery.carrierCode,
              trackingNumber: delivery.providerTrackingNumber,
              statusCode: delivery.statusCode,
              emptyDeliveredWarning: delivery.emptyDeliveredWarning,
            })),
          );
          await recordChange(tx, { kind: "source", categories: ["shipment"] });
          return proven;
        },
        { label: "shipment.parcel_repeats" },
      );
    } catch (error) {
      // A tracking number joined another Shipment while this waited for its locks.
      if (error instanceof ShipmentLockSetChangedError) continue;
      throw error;
    }
    for (const { delivery, row } of repeats) {
      recorded.add(delivery);
      shipmentIds.push(row.id);
    }
  }
  return { recorded, shipmentIds };
}
