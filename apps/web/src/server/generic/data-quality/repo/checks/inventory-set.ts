import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { entityLink, inventorySet } from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadInventorySetQualityRecords = qualityRecords(
  "inventorySet",
  inventorySet,
  {
    hasPieces: related(
      entityLink,
      (link) =>
        sql`${link.fromEntityId} = ${outer(inventorySet.id)} AND ${link.kind} = ${"inventorySetProduct"}`,
    ).exists(),
  },
);

export const inventorySetChecks = defineStoredEntityChecks({
  entity: "inventorySet",
  table: inventorySet,
  rulesVersion: 1,
  load: loadInventorySetQualityRecords,
  facts: { hasPieces: "has linked pieces" },
  checks: {
    inventory_set_pieces: { pass: { hasPieces: true } },
  },
});
