import { auditLogActionSchema } from "@cubby/schemas/audit";
import { entityRefKey, type Entity } from "@cubby/schemas/entity";
import {
  parseShortcodeFor,
  type LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import type { RunPurpose } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { loadRecordPartyHooks } from "~/server/entity-kernel/plugins";

import { runLineageSql } from "./admission";

const MEMBER_BOUND_RUN_PURPOSES: readonly RunPurpose[] = [
  "shop_sync",
  "mail_discovery",
  "mail_import",
];

type AlertTarget = {
  entityKind: Entity;
  entityId: string;
  /** `AuditLog.runId` when already loaded; omit to look up the creation AuditLog row. */
  runId?: string | null;
};

function addOwner(
  ownersByKey: Map<string, Set<LedgerPartyShortcode>>,
  key: string,
  shortcode: string,
) {
  const owners = ownersByKey.get(key) ?? new Set<LedgerPartyShortcode>();
  owners.add(parseShortcodeFor("ledgerParty", shortcode));
  ownersByKey.set(key, owners);
}

/**
 * Alert-only ownership resolver (leaves general Mine in `record-party.ts` unchanged):
 * known record/purchase party -> shipment Shop/Gmail evidence (including no-scan bindings
 * and email tracking links) -> member-bound Shop/Gmail Run ancestry. Empty set means shared.
 */
export async function resolveAlertOwners(
  db: Database,
  targets: readonly AlertTarget[],
): Promise<Map<string, Set<LedgerPartyShortcode>>> {
  const owners = new Map<string, Set<LedgerPartyShortcode>>();
  if (targets.length === 0) return owners;

  const { loadRecordParties } = await loadRecordPartyHooks();
  const known = await loadRecordParties(db, targets);
  for (const target of targets) {
    const key = entityRefKey(target.entityKind, target.entityId);
    const party = known.get(key);
    if (party) owners.set(key, new Set([party]));
  }

  const unresolvedShipments = [
    ...new Set(
      targets.flatMap((t) =>
        t.entityKind === "shipment" &&
        !owners.has(entityRefKey("shipment", t.entityId))
          ? [t.entityId]
          : [],
      ),
    ),
  ];
  if (unresolvedShipments.length > 0) {
    // includes-deleted: retired Email/ShopOrder rows still retain originating member attribution.
    const evidence = await getDb(db).execute<{
      shipmentId: string;
      shortcode: string;
    }>(sql`
      WITH shipment_ids AS (
        SELECT id FROM unnest(${uuidArrayParam(unresolvedShipments)}) AS t(id)
      ),
      captures AS (
        SELECT ob."shipmentId", ob."sourceCaptureId" AS "captureId"
        FROM "ShipmentObservation" ob JOIN shipment_ids s ON s.id = ob."shipmentId"
        UNION
        SELECT ob."shipmentId", soc."captureId" AS "captureId"
        FROM "ShipmentObservation" ob JOIN shipment_ids s ON s.id = ob."shipmentId"
        JOIN "ShipmentObservationCapture" soc ON soc."observationId" = ob.id
        UNION
        SELECT ssp."shipmentId", ssc.id AS "captureId"
        FROM "ShipmentSourcePackage" ssp JOIN shipment_ids s ON s.id = ssp."shipmentId"
        JOIN "ShipmentSourceCapture" ssc ON ssc."sourceKey" = ssp."sourceKey"
      ),
      raw_owners AS (
        SELECT c."shipmentId", coalesce(e."ledgerPartyId", so."ledgerPartyId") AS "ownerId"
        FROM captures c
        JOIN "ShipmentSourceCapture" ssc ON ssc.id = c."captureId"
        LEFT JOIN "Email" e ON e.id = ssc."emailId"
        LEFT JOIN "ShopOrder" so ON so.id = ssc."shopOrderId"
        WHERE ssc."emailId" IS NOT NULL OR ssc."shopOrderId" IS NOT NULL
        UNION
        SELECT stl."shipmentId", e."ledgerPartyId" AS "ownerId"
        FROM "ShipmentTrackingLink" stl JOIN shipment_ids s ON s.id = stl."shipmentId"
        JOIN "Email" e ON e.id = stl."emailId"
        WHERE stl."emailId" IS NOT NULL
      )
      SELECT DISTINCT ro."shipmentId"::text AS "shipmentId", lp.shortcode
      FROM raw_owners ro
      JOIN "LedgerParty" lp ON lp.id = ro."ownerId"
        AND ${notDeleted("lp")} AND lp.kind = ${ledgerPartyKind.enum.member}`);
    for (const row of evidence.rows)
      addOwner(owners, entityRefKey("shipment", row.shipmentId), row.shortcode);
  }

  const remaining = targets.filter(
    (t) => !owners.has(entityRefKey(t.entityKind, t.entityId)),
  );
  const withRun = remaining.filter((t): t is AlertTarget & { runId: string } =>
    Boolean(t.runId),
  );
  const lookup = remaining.filter((t) => t.runId === undefined);
  if (withRun.length > 0 || lookup.length > 0) {
    // includes-deleted: Run ancestry retains attribution after retirement.
    const provenance = await getDb(db).execute<{
      rootKey: string;
      shortcode: string;
    }>(sql`
      ${runLineageSql(sql`
        SELECT u.k AS "rootKey", u.r AS "runId"
        FROM unnest(${textArrayParam(withRun.map((t) => entityRefKey(t.entityKind, t.entityId)))}, ${uuidArrayParam(withRun.map((t) => t.runId))}) AS u(k, r)
        UNION ALL
        SELECT u.k AS "rootKey", a."runId"
        FROM unnest(${textArrayParam(lookup.map((t) => entityRefKey(t.entityKind, t.entityId)))}, ${textArrayParam(lookup.map((t) => t.entityKind))}, ${uuidArrayParam(lookup.map((t) => t.entityId))}) AS u(k, kind, id)
        JOIN "AuditLog" a ON a."entityKind" = u.kind AND a."entityId" = u.id
          AND a.action = ${auditLogActionSchema.enum.create} AND a."runId" IS NOT NULL
      `)}
      SELECT DISTINCT l."rootKey", lp.shortcode
      FROM lineage l
      JOIN "LedgerParty" lp ON lp.id = l."ledgerPartyId"
        AND ${notDeleted("lp")} AND lp.kind = ${ledgerPartyKind.enum.member}
      WHERE l.purpose = ANY(${textArrayParam(MEMBER_BOUND_RUN_PURPOSES)})`);
    for (const row of provenance.rows)
      addOwner(owners, row.rootKey, row.shortcode);
  }

  return owners;
}

export const isAlertForMember = (
  owners: ReadonlySet<LedgerPartyShortcode> | undefined,
  member: LedgerPartyShortcode,
): boolean => !owners || owners.size === 0 || owners.has(member);
