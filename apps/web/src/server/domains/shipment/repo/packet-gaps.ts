import { entitySchema } from "@cubby/schemas/entity";
import { decisionChannel, decisionKind } from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { syncWorkItemsForScopes } from "~/server/kernel/work-item-projection";

/** A carrier-identity conflict on a stored Shipment: answered by a carrier decision. */
export const SHIPMENT_CARRIER_CONFLICT_CAUSE = "shipment.carrier-conflict";
/** Any other capture ambiguity: answered through the Shipment evidence tools. */
export const SHIPMENT_CAPTURE_AMBIGUITY_CAUSE = "shipment.capture-ambiguity";

export const SHIPMENT_PACKET_SCOPE = "shipmentPacket";
export const CARRIER_FIELD = "carrierId";

export const SOURCE_BINDING_AMBIGUITY_INPUT =
  "The source has multiple package bindings for this reference; review the original source key before alias re-extraction.";

export const LEGACY_CARRIER_CONFLICT_INPUTS = [
  "Explicit package-specific carrier claims conflict; retain them for handoff review.",
  "Carrier evidence exceeds the bounded history scan; review before correction.",
  "Conflicting explicit carrier evidence may describe a handoff; review before association or correction.",
  "Carrier claims disagree; inspect the retained source before replacing the stored carrier.",
  "Nearby tracking evidence has conflicting carrier identity; review before association.",
] as const;

/**
 * Retire up to `limit` `work:shipment-packet:<digest>:<member>:<entity>:<id>`
 * publications no intake pass will revisit, because their question no longer
 * stands:
 *
 * - the Shipment or Email they target is removed;
 * - a carrier conflict on a Shipment whose carrier a ruling now settles;
 * - a source-binding ambiguity on a Shipment where no source bound to it
 *   still binds another live Shipment sharing one of its tracking references
 *   or a respelling of one of its package keys;
 * - a legacy carrier conflict on an Email with no retained capture to review,
 *   or whose bound Shipments all carry a ruled carrier.
 *
 * A carrier conflict on an Email whose capture binds no Shipment stays: intake
 * still raises that question before association. Returns how many it retired.
 */
export async function retireObsoleteShipmentPacketGaps(
  db: Database,
  { limit }: { limit: number },
): Promise<number> {
  // Every stored gap satisfies `predicate`; intake may append an advisory.
  const gapIs = (predicate: SQL) => sql`NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(s.gaps) gap WHERE NOT (${predicate}))`;
  const legacyCarrierGap = sql`gap->>'cause' = ${SHIPMENT_CAPTURE_AMBIGUITY_CAUSE}
    AND EXISTS (SELECT 1 FROM unnest(${textArrayParam(LEGACY_CARRIER_CONFLICT_INPUTS)}) legacy(input)
      WHERE starts_with(gap->>'input', legacy.input))`;
  const carrierGap = sql`gap->>'cause' = ${SHIPMENT_CARRIER_CONFLICT_CAUSE}
    OR (${legacyCarrierGap})`;
  const bindingGap = sql`gap->>'cause' = ${SHIPMENT_CAPTURE_AMBIGUITY_CAUSE}
    AND starts_with(gap->>'input', ${SOURCE_BINDING_AMBIGUITY_INPUT})`;
  const ruled = (shipmentId: SQL) => sql`coalesce((
    SELECT d.kind <> ${decisionKind.enum.release} FROM "Decision" d
    WHERE d.channel = ${decisionChannel.enum.assignment}
      AND d.subject = ${`${entitySchema.enum.shipment}:`} || ${shipmentId}::text
      AND d.slot = ${CARRIER_FIELD}
    ORDER BY d.at DESC, d.id DESC LIMIT 1), false)`;
  // Every tracking reference a source binding names: its Shipment's numbers
  // and the tracking numbers its own observations carried.
  const bindingKeys = (binding: string, owner: string) => sql`
    SELECT k FROM (
      SELECT shipment_tracking_key(${sql.raw(owner)}."trackingNumber")
      UNION SELECT shipment_tracking_key(ref->>'trackingNumber')
        FROM jsonb_array_elements(${sql.raw(owner)}."extraTrackingNumbers") ref
      UNION SELECT shipment_tracking_key(o.event->>'trackingNumber')
        FROM "ShipmentObservation" o WHERE o."sourcePackageId" = ${sql.raw(binding)}.id
    ) keys(k) WHERE k IS NOT NULL AND k <> ''`;
  // `sourcePackageSpelling`: letters and digits only, lowercased.
  const spelling = (key: string) =>
    sql`coalesce(nullif(regexp_replace(lower(${sql.raw(key)}), '[^[:alnum:]]', '', 'g'), ''), ${sql.raw(key)})`;
  const boundShipments = sql`"ShipmentSourceCapture" c
    JOIN "ShipmentSourcePackage" p ON p."sourceKey" = c."sourceKey"
    JOIN "Shipment" bound ON bound.id = p."shipmentId" AND ${notDeleted("bound")}
    WHERE c."emailId" = e.id`;
  const { rows } = await getDb(db).execute<{ scopeKey: string }>(sql`
    WITH candidate AS (
      SELECT s."scopeKey", s.gaps,
        split_part(s."scopeKey", ':', 5) AS entity,
        CASE WHEN pg_input_is_valid(split_part(s."scopeKey", ':', 6), 'uuid')
          THEN split_part(s."scopeKey", ':', 6)::uuid END AS target
      FROM "ScopeState" s
      WHERE s."scopeKind" = ${SHIPMENT_PACKET_SCOPE} AND s.rules = 'work-publication'
        AND starts_with(s."scopeKey", 'work:shipment-packet:')
        AND split_part(s."scopeKey", ':', 5) IN (${entitySchema.enum.shipment}, ${entitySchema.enum.email})
        AND pg_input_is_valid(split_part(s."scopeKey", ':', 6), 'uuid')
        AND jsonb_array_length(s.gaps) > 0
    ), obsolete AS (
      SELECT s."scopeKey" FROM candidate s
      LEFT JOIN "Shipment" sh ON s.entity = ${entitySchema.enum.shipment}
        AND sh.id = s.target AND ${notDeleted("sh")}
      LEFT JOIN "Email" e ON s.entity = ${entitySchema.enum.email}
        AND e.id = s.target AND ${notDeleted("e")}
      WHERE (s.entity = ${entitySchema.enum.shipment} AND sh.id IS NULL)
        OR (s.entity = ${entitySchema.enum.email} AND e.id IS NULL)
        OR (sh.id IS NOT NULL AND ${gapIs(carrierGap)} AND ${ruled(sql`sh.id`)})
        OR (sh.id IS NOT NULL AND ${gapIs(bindingGap)} AND NOT EXISTS (
          SELECT 1
          FROM "ShipmentSourcePackage" mine
          JOIN "ShipmentSourcePackage" other
            ON other."sourceKey" = mine."sourceKey" AND other."shipmentId" <> mine."shipmentId"
          JOIN "Shipment" theirs ON theirs.id = other."shipmentId" AND ${notDeleted("theirs")}
          WHERE mine."shipmentId" = sh.id
            AND (${spelling(`mine."packageKey"`)} = ${spelling(`other."packageKey"`)}
              OR EXISTS (${bindingKeys("mine", "sh")} INTERSECT ${bindingKeys("other", "theirs")}))))
        OR (e.id IS NOT NULL AND ${gapIs(legacyCarrierGap)} AND (
          NOT EXISTS (SELECT 1 FROM "ShipmentSourceCapture" c WHERE c."emailId" = e.id)
          OR (EXISTS (SELECT 1 FROM ${boundShipments})
            AND NOT EXISTS (SELECT 1 FROM ${boundShipments} AND NOT ${ruled(sql`bound.id`)}))))
      ORDER BY s."scopeKey"
      LIMIT ${limit}
    )
    DELETE FROM "ScopeState" s USING obsolete
    WHERE s."scopeKind" = ${SHIPMENT_PACKET_SCOPE} AND s."scopeKey" = obsolete."scopeKey"
      AND s.rules = 'work-publication'
    RETURNING s."scopeKey"`);
  if (rows.length)
    await syncWorkItemsForScopes(
      db,
      rows.map((row) => ({ kind: SHIPMENT_PACKET_SCOPE, key: row.scopeKey })),
    );
  return rows.length;
}
