import { dataCheckMessage } from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import type { WorkLedgerPlaceGroup } from "@cubby/schemas/work-ledger";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  inventoryEntry,
  location,
  product,
  qualitySnapshot,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";
import {
  qualityPublicationRead,
  recordScope,
  selectWorkGapCandidates,
} from "~/server/generic/work-queue/repo/work-declarations";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

export const inventoryLocationWorkSource = recordWorkSource({
  id: "inventory-unknown-location",
  entity: "inventory",
  family: "execution",
  executor: "human",
  inputLabel: "Inventory parked in Unknown",
  reason: "Confirm where this stock belongs and move its inventory entry.",
  read: () => ({
    from: sql`${inventoryEntry}
      JOIN ${location} ON ${location.id} = ${inventoryEntry.locationId} AND ${notDeleted(location)}
      JOIN ${product} ON ${product.id} = ${inventoryEntry.productId} AND ${notDeleted(product)}`,
    eligible: and(
      notDeleted(inventoryEntry),
      eq(inventoryEntry.placement, "stock"),
      eq(location.name, "Unknown"),
    ),
    columns: {
      id: sql`${inventoryEntry.shortcode}`,
      name: sql`${product.name}`,
      shared: true,
    },
  }),
});

const inventoryRecordNameSql = sql`coalesce(
  (SELECT ${product.name} FROM ${product}
   WHERE ${product.id} = ${inventoryEntry.productId} AND ${notDeleted(product)}),
  'Inventory'
)`;

/**
 * Stock "verified in person" (`inventory_verified`) stays in the checklist,
 * ranks below daily work (`tier: 3`), and groups by place (`Location`) in the
 * Work queue ledger so the initial wave of unverified stock never crowds out
 * purchases, parcels, repairs, or normal completeness work.
 */
export const inventoryVerifiedWorkSource: WorkSource = {
  id: "inventory-verified-by-place",
  entity: "inventory",
  family: "execution",
  executor: "human",
  link: { kind: "record" },
  carriesGaps: true,
  preserveReason: true,
  setBased: true,
  inputLabel: "Stock verified in person",
  assessmentChecks: ["inventory_verified"],
  reasons: [
    {
      key: "inventory_verified",
      check: "inventory_verified",
      label: dataCheckMessage.inventory_verified,
    },
  ],
  candidates: async (db, scope) => {
    const readGap = qualityPublicationRead(
      scope,
      "inventory",
      ["inventory_verified"],
      ["inventory_verified"],
    );
    if (scope.ledger && !scope.record) {
      const grouped = selectWorkCandidates(db, inventoryVerifiedWorkSource, {
        entity: "location",
        id: sql`${location.shortcode}`,
        name: sql`${location.name}`,
        key: sql`'inventory-verified-by-place:' || ${location.shortcode}`,
        reason: sql`count(*)::text || CASE WHEN count(*) = 1 THEN ' stock item to verify in person' ELSE ' stock items to verify in person' END`,
        reasonKeys: ["inventory_verified"],
        owners: sql`ARRAY[]::uuid[]`,
        shared: true,
      })
        .from(inventoryEntry)
        .innerJoin(
          location,
          and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
        )
        .leftJoin(readGap.publication, readGap.match)
        .where(and(liveQualityRow(inventoryEntry), readGap.admission))
        .groupBy(location.id, location.shortcode, location.name);
      const missingInputs = selectWorkCandidates(
        db,
        inventoryVerifiedWorkSource,
        {
          entity: "location",
          id: sql`${location.shortcode}`,
          name: sql`${location.name}`,
          key: sql`'inventory-verified-by-place:' || ${location.shortcode}`,
          reason: dataCheckMessage.inventory_verified,
          reasonKeys: ["inventory_verified"],
          owners: sql`ARRAY[]::uuid[]`,
          shared: true,
        },
      )
        .from(inventoryEntry)
        .innerJoin(
          location,
          and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
        )
        .leftJoin(readGap.publication, readGap.match)
        .where(and(liveQualityRow(inventoryEntry), readGap.missingInputs))
        .groupBy(location.id, location.shortcode, location.name);
      return { query: grouped, missingInputs };
    }
    return selectWorkGapCandidates(db, inventoryVerifiedWorkSource, {
      table: inventoryEntry,
      readGap,
      where: and(
        liveQualityRow(inventoryEntry),
        recordScope(scope, sql`${inventoryEntry.shortcode}`),
      ),
      columns: {
        entity: "inventory",
        id: sql`${inventoryEntry.shortcode}`,
        name: inventoryRecordNameSql,
        owners: sql`ARRAY[]::uuid[]`,
        shared: true,
      },
    });
  },
};

const PLACE_GROUP_ITEM_LIMIT = 25;

/**
 * Hydrate unverified stock entries grouped by place for Work ledger rows.
 * One bounded query covers every location-grouped row on the current page.
 */
export async function loadUnverifiedStockByLocationShortcodes(
  db: Database,
  locationShortcodes: readonly string[],
  limitPerLocation = PLACE_GROUP_ITEM_LIMIT,
): Promise<Map<string, WorkLedgerPlaceGroup>> {
  const uniqueCodes = [...new Set(locationShortcodes)];
  if (uniqueCodes.length === 0) return new Map();
  const rulesVersion = storedEntryFor("inventory").rulesVersion;
  const rows = await getDb(db)
    .select({
      locationShortcode: location.shortcode,
      locationName: location.name,
      inventoryShortcode: inventoryEntry.shortcode,
      productName: product.name,
    })
    .from(inventoryEntry)
    .innerJoin(
      location,
      and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
    )
    .innerJoin(
      qualitySnapshot,
      and(
        eq(qualitySnapshot.entityId, inventoryEntry.id),
        eq(qualitySnapshot.kind, "inventory"),
        eq(qualitySnapshot.rulesVersion, rulesVersion),
        sql`${qualitySnapshot.checks}->>'inventory_verified' = ${entityQualityCheckState.enum.gap}`,
      ),
    )
    .leftJoin(
      product,
      and(eq(product.id, inventoryEntry.productId), notDeleted(product)),
    )
    .where(
      and(
        liveQualityRow(inventoryEntry),
        inArray(location.shortcode, uniqueCodes),
      ),
    )
    .orderBy(
      asc(location.shortcode),
      asc(sql`coalesce(${product.name}, ${inventoryEntry.shortcode})`),
      asc(inventoryEntry.shortcode),
    );

  const grouped = new Map<string, WorkLedgerPlaceGroup>();
  for (const row of rows) {
    const existing = grouped.get(row.locationShortcode);
    const item = {
      id: row.inventoryShortcode,
      name: row.productName ?? row.inventoryShortcode,
    };
    if (!existing) {
      grouped.set(row.locationShortcode, {
        location: {
          id: row.locationShortcode,
          name: row.locationName,
        },
        itemCount: 1,
        items: [item],
      });
    } else {
      existing.itemCount += 1;
      if (existing.items.length < limitPerLocation) {
        existing.items.push(item);
      }
    }
  }
  return grouped;
}
