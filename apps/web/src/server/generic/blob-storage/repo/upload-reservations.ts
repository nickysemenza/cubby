import { and, asc, eq, lte, sql } from "drizzle-orm";

import { describeErrorCauses } from "~/lib/error-diagnostics";
import { PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS } from "~/server/clients/s3";
import type { Database, DrizzleTransaction } from "~/server/db";
import { resolveDatabaseRuntime } from "~/server/db/database-runtime";
import {
  getDb,
  isTransaction,
  parentTransactionDatabase,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { imageProcessingOrphan } from "~/server/db/schema";
import type { ObjectBlobStorage } from "~/server/generic/blob-storage/repo/blob-storage";

export interface UploadReservationStore {
  readonly reason: string;
  /** Durable reservation surviving enclosing rollback before bytes reach R2. */
  reserve(
    db: Database,
    input: { key: string; attemptId: string },
  ): Promise<void>;
  /** Serialize publisher and cleaner on this exact reserved upload. */
  lock(db: Database | DrizzleTransaction, key: string): Promise<void>;
  /** Consume inside the transaction that publishes the object pointer. */
  finalize(db: Database | DrizzleTransaction, key: string): Promise<void>;
  /** Discard only an unadopted upload owned by this exact durable reservation. */
  discard(
    db: Database,
    key: string,
    storage: Pick<ObjectBlobStorage, "delete">,
  ): Promise<number>;
  /** Reap expired unadopted reservations; failed deletes retain their receipt. */
  cleanupAbandoned(
    db: Database,
    storage: Pick<ObjectBlobStorage, "delete">,
  ): Promise<number>;
}

/**
 * Factory for two-phase R2 upload reservations backed by `ImageProcessingOrphan`:
 * 1. `reserve` outside the publication tx (escapes enclosing tx onto an independent connection).
 * 2. `lock` during R2 PUT, and again inside the publication tx before adopting + `finalize`.
 * 3. `discard` on error/unused attempt, or `cleanupAbandoned` in maintenance after TTL.
 */
export function createUploadReservationStore(config: {
  reason: string;
  isAdopted: (tx: DrizzleTransaction, key: string) => Promise<boolean>;
}): UploadReservationStore {
  const { reason, isAdopted } = config;

  const finalize = async (
    db: Database | DrizzleTransaction,
    key: string,
  ): Promise<void> => {
    const tx = unwrapDb(db);
    if (!isTransaction(tx))
      throw new Error("Blob upload finalization requires a transaction");
    await tx
      .delete(imageProcessingOrphan)
      .where(
        and(
          eq(imageProcessingOrphan.key, key),
          eq(imageProcessingOrphan.reason, reason),
        ),
      );
  };

  const discardLocked = async (
    tx: DrizzleTransaction,
    key: string,
    storage: Pick<ObjectBlobStorage, "delete">,
  ): Promise<number> => {
    if (await isAdopted(tx, key)) return 0;
    await storage.delete(key);
    await finalize(tx, key);
    return 1;
  };

  return {
    reason,
    async reserve(db, input) {
      let durable = db;
      let escapedTransaction = false;
      while (isTransaction(getDb(durable))) {
        const parent = parentTransactionDatabase(durable);
        if (!parent)
          throw new Error(
            "Blob upload reservation requires a rooted durable database",
          );
        durable = parent;
        escapedTransaction = true;
      }
      if (escapedTransaction) {
        const rootClient = getDb(durable);
        await resolveDatabaseRuntime(durable).withConnection(async (client) => {
          if (client === rootClient)
            throw new Error(
              "Blob upload reservation requires an independent durable connection",
            );
          await client
            .insert(imageProcessingOrphan)
            .values({ ...input, reason });
        });
        return;
      }
      await getDb(durable)
        .insert(imageProcessingOrphan)
        .values({ ...input, reason });
    },
    async lock(db, key) {
      const tx = unwrapDb(db);
      if (!isTransaction(tx))
        throw new Error("Blob upload publication requires a transaction");
      const [reserved] = await tx
        .select({ id: imageProcessingOrphan.id })
        .from(imageProcessingOrphan)
        .where(
          and(
            eq(imageProcessingOrphan.key, key),
            eq(imageProcessingOrphan.reason, reason),
          ),
        )
        .for("update")
        .limit(1);
      if (!reserved)
        throw new Error("Blob upload reservation expired before publication");
    },
    finalize,
    async discard(db, key, storage) {
      return withTransaction(db, async (tx) => {
        const [reserved] = await tx
          .select({ key: imageProcessingOrphan.key })
          .from(imageProcessingOrphan)
          .where(
            and(
              eq(imageProcessingOrphan.key, key),
              eq(imageProcessingOrphan.reason, reason),
            ),
          )
          .for("update")
          .limit(1);
        return reserved ? discardLocked(tx, reserved.key, storage) : 0;
      });
    },
    async cleanupAbandoned(db, storage) {
      const expiredBefore = sql`now() - ${PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS + 60} * interval '1 second'`;
      const expired = await getDb(db)
        .select({ id: imageProcessingOrphan.id })
        .from(imageProcessingOrphan)
        .where(
          and(
            eq(imageProcessingOrphan.reason, reason),
            lte(imageProcessingOrphan.createdAt, expiredBefore),
          ),
        )
        .orderBy(
          asc(imageProcessingOrphan.createdAt),
          asc(imageProcessingOrphan.id),
        );
      let removed = 0;
      const failures: unknown[] = [];
      for (const candidate of expired) {
        try {
          removed += await withTransaction(db, async (tx) => {
            const [reserved] = await tx
              .select()
              .from(imageProcessingOrphan)
              .where(
                and(
                  eq(imageProcessingOrphan.id, candidate.id),
                  eq(imageProcessingOrphan.reason, reason),
                  lte(imageProcessingOrphan.createdAt, expiredBefore),
                ),
              )
              .for("update", { skipLocked: true })
              .limit(1);
            if (!reserved) return 0;
            return discardLocked(tx, reserved.key, storage);
          });
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length)
        throw new AggregateError(
          failures,
          failures
            .flatMap((error) =>
              describeErrorCauses(error).causes.map((cause) => cause.message),
            )
            .join("\n"),
        );
      return removed;
    },
  };
}
