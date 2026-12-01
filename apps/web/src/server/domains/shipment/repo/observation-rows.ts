import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { SelectResultFields } from "drizzle-orm/query-builders/select.types";

import { shipmentObservation as rows } from "~/server/db/retained-tables";

export const support = alias(rows, "support");

// The kind-shape check guarantees these fields on the selected role. Use the
// column decoder for timestamps and JSON, including when the query returns text.
export const eventFields = {
  storageId: rows.id,
  id: rows.receiptId,
  sourceEventKey: rows.sourceEventKey,
  memberReviewed: rows.memberReviewed,
  supersededById: rows.supersededById,
  sourceKey: sql`${rows.sourceKey}`.mapWith(rows.sourceKey),
  shipmentId: sql`${rows.shipmentId}`.mapWith(rows.shipmentId),
  sourceCaptureId: sql`${rows.sourceCaptureId}`.mapWith(rows.sourceCaptureId),
  sourcePackageId: sql`${rows.sourcePackageId}`.mapWith(rows.sourcePackageId),
  occurrenceKey: sql`${rows.occurrenceKey}`.mapWith(rows.occurrenceKey),
  fingerprint: sql`${rows.fingerprint}`.mapWith(rows.fingerprint),
  event: sql`${rows.event}`.mapWith(rows.event),
  firstSeenAt: sql`${rows.firstSeenAt}`.mapWith(rows.firstSeenAt),
  lastSeenAt: sql`${rows.lastSeenAt}`.mapWith(rows.lastSeenAt),
};
export type EventVersion = SelectResultFields<typeof eventFields>;

export const packageFields = {
  id: rows.receiptId,
  shipmentId: sql`${rows.packageShipmentId}`.mapWith(rows.packageShipmentId),
  sourceKey: sql`${rows.sourceKey}`.mapWith(rows.sourceKey),
  packageKey: sql`${rows.packageKey}`.mapWith(rows.packageKey),
};
export type SourcePackage = SelectResultFields<typeof packageFields>;
