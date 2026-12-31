import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  type RecordShipmentEvidenceInput,
  recordShipmentEvidenceInput,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, inArray, sql, type SQL } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import {
  resolveShipmentPurchaseFromSources,
  resolveShipmentsPurchasesFromSources,
  type ResolveShipmentPurchaseOptions,
} from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { observationTrackingConflict } from "~/domains/shipment/server/policy/observation-tracking";
import type { NormalizedParcelDelivery } from "~/domains/shipment/server/service/parcel/normalize";
import type { Database } from "~/server/db";
import { boundTransaction, getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  purchase,
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { recordChange } from "~/server/generic/changes/repo/change";
import { createLogger } from "~/server/observability/log";

import {
  assessCarrierPacket,
  carrierCaptureEvidence,
  carrierClaimsConflict,
  carrierNameResolver,
  deliveryFieldCodes,
  loadCarrierHistories,
} from "./carrier-evidence";
import {
  normalizeTrackingNumber,
  trackingIdentityNumber,
} from "./carrier-recognition";
import { pendingDeliveredOrderMail } from "./delivered-mail";
import {
  assertCarrierApiCaptureTime,
  assertObservedTimesPast,
  carrierApiSourceKey,
  resolveObservationIdentities,
  retainObservationCaptures,
  selectObservationRevision,
  withinIdentityPeriod,
} from "./evidence-intake";
import { shipmentIdentityWindowSql } from "./shipment-identity-sql";
import {
  lockShipmentWrites,
  touchShipmentObservationsSeenAt,
  withSharedShipmentWrites,
} from "./shipment-identity-writer";
import { shipmentRulings } from "./shipment-mutations";
import { refreshShipmentSellers } from "./shipment-vendor";
import {
  amazonShipmentPatch,
  recordTrackingProviderSyncs,
} from "./tracking-registrations";

/** Deliveries proven under one lock hold. */
const REPEAT_CHUNK = 50;
const log = createLogger("parcel.sync");

type Packet = RecordShipmentEvidenceInput["shipments"][number];
type ShipmentRow = typeof shipment.$inferSelect;
type ObservationRow = typeof shipmentObservation.$inferSelect;

/** One delivery whose exact content this account already retained. */
type Candidate = {
  delivery: NormalizedParcelDelivery;
  packet: Packet;
  sourceKey: string;
  packageKey: string;
  /** Printed reference for carrier evidence, canonical tracking key for identity. */
  reference: string | null;
  trackingKey: string | null;
  capture: typeof shipmentSourceCapture.$inferSelect;
};

/** A candidate whose one package binding points at a live, unchanged Shipment. */
type Bound = Candidate & {
  row: ShipmentRow;
  repeated: ObservationRow["id"][];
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
 */
async function retainedCandidates(
  db: Database,
  deliveries: readonly NormalizedParcelDelivery[],
): Promise<Map<NormalizedParcelDelivery, Candidate>> {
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
      const reference = packet?.trackingNumber
        ? normalizeTrackingNumber(packet.trackingNumber)
        : null;
      const trackingKey =
        reference === null ? null : trackingIdentityNumber(reference);
      if (
        !packet?.sourceShipmentKey ||
        trackingKey === "" ||
        (delivery.amazon?.shipmentId &&
          !/^[a-z0-9]+$/i.test(delivery.amazon.shipmentId)) ||
        packet.observations.some((event) => event.sourceEventKey === null)
      )
        return [];
      try {
        assertCarrierApiCaptureTime(delivery.source);
        assertObservedTimesPast({ shipments: [packet] });
      } catch {
        // SILENT: the ordered writer reports invalid or future timestamps.
        return [];
      }
      return [
        {
          delivery,
          packet,
          sourceKey: carrierApiSourceKey(delivery.source),
          packageKey: packet.sourceShipmentKey,
          reference,
          trackingKey,
          checksum: await sha256Hex(delivery.source.content),
        },
      ];
    }),
  );
  const wanted = parsed.flat();
  if (!wanted.length) return new Map();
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
  return new Map(
    wanted.flatMap(({ checksum, ...item }) => {
      const capture = captures.get(`${item.sourceKey}\n${checksum}`);
      return capture ? [[item.delivery, { ...item, capture }] as const] : [];
    }),
  );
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
  const numbers = candidates.flatMap(({ trackingKey }) => trackingKey ?? []);
  const boxes = requestedRows(
    candidates.flatMap(({ delivery, packageKey }) =>
      delivery.amazon?.shipmentId
        ? [{ key: packageKey, token: delivery.amazon.shipmentId.toLowerCase() }]
        : [],
    ),
    { key: "text", token: "text" },
    "box",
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
    candidates.flatMap(({ delivery }) => delivery.amazon?.shipmentId ?? []),
    () => sql`SELECT DISTINCT box.key, s.id::text AS id
      FROM ${boxes.from}
      JOIN LATERAL (
        SELECT sp."packageKey", sp."sourceKey", sp."shipmentId", count(*) OVER () AS matches
        FROM "ShipmentSourcePackage" sp
        JOIN "Shipment" live ON live.id = sp."shipmentId" AND ${notDeleted("live")}
        WHERE regexp_split_to_array(lower(sp."packageKey"), '[^[:alnum:]]+') @> ARRAY[box.token]::text[]
      ) found ON found.matches <= 50
      JOIN "Shipment" s ON s.id = found."shipmentId"
      WHERE found."packageKey" = box.key AND starts_with(found."sourceKey", 'carrier_api:parcel:')`,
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
      const found = candidate.trackingKey
        ? byNumber[candidate.trackingKey]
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
          purchaseLive: sql<boolean>`${purchase.id} IS NOT NULL AND ${notDeleted(purchase)}`,
        })
        .from(shipment)
        .leftJoin(purchase, eq(purchase.id, shipment.purchaseId))
        .where(inArray(shipment.id, ids))
    ).map((found) => [found.row.id, found]),
  );
  const history = groupBy(
    await database
      .select()
      .from(shipmentObservation)
      .where(
        inArray(
          shipmentObservation.sourcePackageId,
          paired.map(({ binding }) => binding.id),
        ),
      ),
    (version) => version.sourcePackageId,
  );
  const bound: Bound[] = [];
  for (const { candidate, binding } of paired) {
    const found = rows.get(binding.shipmentId);
    if (!found || found.row.deletedAt) continue;
    const { row } = found;
    const { delivery, packet, trackingKey } = candidate;
    if (
      (row.purchaseId && !found.purchaseLive) ||
      row.extraTrackingNumbers.length > 0 ||
      (row.trackingNumber
        ? trackingIdentityNumber(row.trackingNumber)
        : null) !== trackingKey ||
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
    if (trackingKey && !repeated.dated) continue;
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
  if (history.some((row) => row.sourceEventKey === null && !row.memberReviewed))
    return null;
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

/** Only settled, exactly bound packages can use the cheaper repeat write. */
async function admittedCandidates(
  db: Database,
  bound: readonly Bound[],
): Promise<Bound[]> {
  if (!bound.length) return [];
  const { rejected } = await shipmentRulings(
    db,
    bound.map(({ row }) => row.id),
  );
  const open = bound.filter(({ row }) => !rejected.has(row.id));
  const numbered = open.filter((item) => item.reference !== null);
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
            await getDb(db).execute(
              sql`SELECT id::text, w.first_day::text AS first, w.last_day::text AS last
              FROM unnest(${uuidArrayParam(numbered.map(({ row }) => row.id))}) AS numbered(id)
              CROSS JOIN LATERAL ${shipmentIdentityWindowSql(sql`numbered.id`)} w`,
              "objects",
            ),
          )
          .map((window) => [window.id, window])
      : [],
  );
  const emptyWindow = { first: null, last: null };
  const inPeriod = open.filter(({ row, reference }) => {
    if (!reference) return true;
    const window = windows.get(row.id);
    // The effective scans are current, so their dates already lie in this window.
    return window?.first && withinIdentityPeriod([window.first, window.last]);
  });
  const resolveName = carrierNameResolver(db);
  const histories = await loadCarrierHistories(
    db,
    inPeriod.map(({ row, reference }) => ({
      shipmentId: row.id,
      references: reference ? [reference] : [],
      window: windows.get(row.id) ?? emptyWindow,
    })),
    resolveName,
  );
  const admitted: Bound[] = [];
  for (const [index, item] of inPeriod.entries()) {
    const history = histories[index]!;
    if (history.truncated) continue;
    const evidence = carrierCaptureEvidence(item.capture);
    if (deliveryFieldCodes(evidence).size) continue;
    const { explicit, primary } = await assessCarrierPacket(
      db,
      item.packet,
      evidence,
      undefined,
      resolveName,
    );
    const carrierId =
      primary.carrier?.id ??
      item.row.carrierId ??
      (await resolveName(item.packet.carrierName))?.id ??
      null;
    if (
      carrierId !== item.row.carrierId ||
      carrierClaimsConflict([...explicit, ...history.claims])
    )
      continue;
    admitted.push(item);
  }
  return admitted;
}

/** Late links or mail must run through the ordered writer, with its own per-Purchase budget. */
async function withoutPendingConvergence(
  db: Database,
  bound: readonly Bound[],
) {
  const linked = bound.filter(({ row }) => row.purchaseId !== null);
  const waiting = linked.length
    ? new Set(
        (
          await getDb(db).execute<{ id: string }>(
            sql`SELECT DISTINCT o."shipmentId"::text AS id
        FROM "ShipmentObservation" o
        LEFT JOIN "ShipmentObservationCapture" oc ON oc."observationId" = o.id
        JOIN "ShipmentSourceCapture" c ON c.id IN (o."sourceCaptureId", oc."captureId")
        JOIN "ShopOrder" so ON so.id = c."shopOrderId" AND ${notDeleted("so")} AND so."linkedPurchaseId" IS NULL
        WHERE o."shipmentId" = ANY(${uuidArrayParam(linked.map(({ row }) => row.id))})`,
            "objects",
          )
        ).map(({ id }) => id),
      )
    : new Set<string>();
  // This bounded query proves absence. A nonempty result cannot prove which
  // other Purchases lack waiting mail, so give each linked delivery its full write.
  const pendingMail = await pendingDeliveredOrderMail(db, {
    purchaseIds: linked.flatMap(({ row }) => row.purchaseId ?? []),
  });
  const unlinkedOptions = new Map<
    (typeof bound)[number]["row"]["id"],
    ResolveShipmentPurchaseOptions
  >();
  const conflictingUnlinked = new Set<(typeof bound)[number]["row"]["id"]>();
  for (const { row, delivery } of bound) {
    if (row.purchaseId || row.purchaseAssociationReviewed) continue;
    const nextOrderId = delivery.amazon?.orderId ?? null;
    const prev = unlinkedOptions.get(row.id);
    if (!prev) {
      unlinkedOptions.set(
        row.id,
        nextOrderId ? { extraOrderIds: [nextOrderId] } : {},
      );
      continue;
    }
    const prevOrderId = prev.extraOrderIds?.[0] ?? null;
    if (prevOrderId !== nextOrderId) conflictingUnlinked.add(row.id);
  }
  for (const id of conflictingUnlinked) unlinkedOptions.delete(id);
  const resolvableUnlinked = unlinkedOptions.size
    ? await resolveShipmentsPurchasesFromSources(
        db,
        [...unlinkedOptions.keys()],
        unlinkedOptions,
      )
    : new Map();
  const settled: Bound[] = [];
  for (const item of bound) {
    const { row, delivery } = item;
    if (row.purchaseId) {
      if (waiting.has(row.id) || pendingMail.length) continue;
    } else if (!row.purchaseAssociationReviewed) {
      const resolvable = conflictingUnlinked.has(row.id)
        ? Boolean(
            await resolveShipmentPurchaseFromSources(db, row.id, {
              extraOrderIds: delivery.amazon ? [delivery.amazon.orderId] : [],
            }),
          )
        : resolvableUnlinked.has(
            parseEntityId("shipment", row.id.toLowerCase()),
          );
      if (resolvable) continue;
    }
    settled.push(item);
  }
  return settled;
}

type RepeatScope = {
  ledgerPartyId: string;
  connectionGeneration: number;
  at: Date;
};

async function recordRepeatPrefix(
  db: Database,
  account: RepeatScope,
  page: readonly Candidate[],
) {
  const trackingKeys = page.flatMap(({ trackingKey }) => trackingKey ?? []);
  const write = async (tx: Database) => {
    const settled = await withoutPendingConvergence(
      tx,
      await admittedCandidates(tx, await boundCandidates(tx, page, account.at)),
    );
    const byDelivery = new Map(settled.map((item) => [item.delivery, item]));
    const firstFull = page.findIndex(
      ({ delivery }) => !byDelivery.has(delivery),
    );
    const prefix = (firstFull < 0 ? page : page.slice(0, firstFull)).map(
      ({ delivery }) => byDelivery.get(delivery)!,
    );
    if (prefix.length) {
      await touchShipmentObservationsSeenAt(
        tx,
        prefix.flatMap(({ repeated }) => repeated),
        account.at,
      );
      await retainObservationCaptures(
        tx,
        prefix.flatMap(({ repeated, capture }) =>
          repeated.map((observationId) => ({
            observationId,
            captureId: capture.id,
          })),
        ),
        account.at,
      );
      await refreshShipmentSellers(
        tx,
        prefix.map(({ row }) => row.id),
      );
      await recordTrackingProviderSyncs(
        tx,
        { ...account, provider: "parcel" },
        prefix.map(({ row, delivery }) => ({
          shipmentId: row.id,
          carrierCode: delivery.carrierCode,
          trackingNumber: delivery.providerTrackingNumber,
          statusCode: delivery.statusCode,
          emptyDeliveredWarning: delivery.emptyDeliveredWarning,
        })),
      );
      await recordChange(tx, { kind: "source", categories: ["shipment"] });
    }
    return {
      count: prefix.length,
      nextRepeat: page.findIndex(
        ({ delivery }, index) =>
          index >= prefix.length && byDelivery.has(delivery),
      ),
    };
  };
  const options = { label: "shipment.parcel_repeats" };
  return trackingKeys.length
    ? withSharedShipmentWrites(db, write, options)
    : withMoneyLock(
        db,
        async (tx) => {
          await lockShipmentWrites(tx);
          return write(tx);
        },
        options,
      );
}

/**
 * Keep the normalized page's write order. A full write is a barrier: it can
 * change the registration, matching or links for every row still to come.
 * Only a transaction's committed prefix counts as repeated.
 */
export async function recordRepeatedParcelDeliveries(
  db: Database,
  account: RepeatScope,
  deliveries: readonly NormalizedParcelDelivery[],
  writeFull: (delivery: NormalizedParcelDelivery) => Promise<void>,
): Promise<ReadonlySet<NormalizedParcelDelivery>> {
  const recorded = new Set<NormalizedParcelDelivery>();
  if (boundTransaction(db)) {
    // Batch fallback needs independent transactions to recover from a write failure.
    for (const delivery of deliveries) await writeFull(delivery);
    return recorded;
  }
  let candidates = new Map<NormalizedParcelDelivery, Candidate>();
  try {
    candidates = await retainedCandidates(db, deliveries);
  } catch (error) {
    logRepeatFailure(error);
  }
  let index = 0;
  while (index < deliveries.length) {
    const page: Candidate[] = [];
    for (
      let offset = index;
      offset < deliveries.length && page.length < REPEAT_CHUNK;
      offset++
    ) {
      const candidate = candidates.get(deliveries[offset]!);
      if (
        !candidate ||
        (page.length &&
          Boolean(page[0]!.trackingKey) !== Boolean(candidate.trackingKey))
      )
        break;
      page.push(candidate);
    }
    if (!page.length) {
      await writeFull(deliveries[index++]!);
      continue;
    }
    let result;
    try {
      result = await recordRepeatPrefix(db, account, page);
    } catch (error) {
      logRepeatFailure(error);
    }
    const count = result?.count ?? 0;
    for (const item of page.slice(0, count)) recorded.add(item.delivery);
    const next = result?.nextRepeat ?? -1;
    const through = index + (next < 0 ? page.length : next);
    index += count;
    while (index < through) await writeFull(deliveries[index++]!);
  }
  return recorded;
}

function logRepeatFailure(error: unknown) {
  // Only the error kind is safe to log, as failed SQL can include parameters.
  log.warn("parcel_repeats_failed", {
    kind: error instanceof Error ? error.name : "unknown",
  });
}
