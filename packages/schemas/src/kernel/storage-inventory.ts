import { z } from "zod";

import { entitySchema } from "../entity";

/**
 * The storage page's reads: what each data store holds, measured live with
 * nothing persisted. Postgres numbers come from the catalog and cumulative
 * statistics; Durable Object numbers from each instance's own SQLite file;
 * R2 and Queue numbers from Cloudflare account analytics.
 */
const bytes = z.number().nonnegative();
const count = z.number().int().nonnegative();
const timestamp = z.string().nullable();

const postgresTableStorage = z.object({
  /** Schema-qualified only outside `public`. */
  table: z.string(),
  /** The entity whose primary table this is. */
  entity: entitySchema.nullable(),
  /** Planner estimate (`reltuples`, else live tuples); not an exact count. */
  estimatedRows: count,
  totalBytes: bytes,
  tableBytes: bytes,
  indexBytes: bytes,
  toastBytes: bytes,
  deadRows: count,
  seqScans: count,
  indexScans: count,
  lastVacuum: timestamp,
  lastAnalyze: timestamp,
});

const unusedIndex = z.object({
  table: z.string(),
  index: z.string(),
  bytes,
});

const slowQuery = z.object({
  query: z.string(),
  calls: count,
  totalMs: z.number().nonnegative(),
  meanMs: z.number().nonnegative(),
  rows: count,
});

export const postgresStorage = z.object({
  databaseBytes: bytes,
  /** Scan, vacuum and query counters accumulate from this compute start. */
  countersSince: timestamp,
  tables: z.array(postgresTableStorage),
  unusedIndexes: z.array(unusedIndex),
  slowQueries: z.array(slowQuery),
  /** Raw reason the slow-query view could not be read. */
  slowQueriesError: z.string().nullable(),
});

const durableObjectInstanceStorage = z.object({
  name: z.string(),
  /** The import Run a purchase coordinator belongs to. */
  run: z
    .object({
      id: z.string(),
      status: z.string(),
      /** Settled and waiting for coordinator retirement to delete its storage. */
      awaitingRetirement: z.boolean(),
    })
    .nullable(),
  databaseBytes: bytes,
  /** `bytes` includes the table's indexes; null where SQLite hides `dbstat`. */
  tables: z.array(
    z.object({ name: z.string(), rows: count, bytes: bytes.nullable() }),
  ),
  kvKeys: count.nullable(),
  error: z.string().nullable(),
});

const durableObjectClassStorage = z.object({
  className: z.string(),
  binding: z.string(),
  instances: z.array(durableObjectInstanceStorage),
  /** Retired instances hold no storage and are not opened. */
  retiredInstances: count,
  /** Unretired instances beyond the newest the census opens. */
  unmeasuredInstances: count,
});

export const durableObjectStorage = z.object({
  classes: z.array(durableObjectClassStorage),
});

const cloudStoreStorage = z.object({
  kind: z.enum(["vectorize", "r2", "queue"]),
  name: z.string(),
  bytes: bytes.nullable(),
  /** Vectors, objects, or queued messages. */
  items: count.nullable(),
  error: z.string().nullable(),
});

export const cloudStorage = z.object({
  stores: z.array(cloudStoreStorage),
});

export type PostgresStorage = z.infer<typeof postgresStorage>;
export type DurableObjectStorageInventory = z.infer<
  typeof durableObjectStorage
>;
export type DurableObjectClassStorage = z.infer<
  typeof durableObjectClassStorage
>;
export type CloudStorage = z.infer<typeof cloudStorage>;
