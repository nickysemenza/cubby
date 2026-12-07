import { sql } from "drizzle-orm";

import { manualEntry } from "~/server/db/kernel-schema";
import { defineEvidence } from "~/server/kernel/declare";

export const manualTransactionEvidence = defineEvidence({
  kind: "manualEntry",
  table: manualEntry,
  keys: (row) => [
    `manual:${row.id}`,
    ...(row.payload &&
    typeof row.payload === "object" &&
    !Array.isArray(row.payload) &&
    typeof row.payload.transferPair === "string"
      ? [`transferPair:${row.payload.transferPair}`]
      : []),
    ...(row.payload &&
    typeof row.payload === "object" &&
    !Array.isArray(row.payload) &&
    typeof row.payload.purchaseEvent === "string"
      ? [`purchaseEvent:${row.payload.purchaseEvent}`]
      : []),
  ],
  discovers: (row) =>
    row.payload &&
    typeof row.payload === "object" &&
    !Array.isArray(row.payload) &&
    typeof row.payload.transferPair === "string"
      ? [{ kind: "transferPair", key: row.payload.transferPair }]
      : row.payload &&
          typeof row.payload === "object" &&
          !Array.isArray(row.payload) &&
          typeof row.payload.purchaseEvent === "string"
        ? [{ kind: "purchaseEvent", key: row.payload.purchaseEvent }]
        : [{ kind: "bankEvent", key: `manual:${row.id}` }],
  ownership: {
    key: sql`${manualEntry.userId}`,
    userId: sql`${manualEntry.userId}`,
  },
});
