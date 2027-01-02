import { emailClassificationObservationInput } from "@cubby/schemas/email-observations";
import { desc, eq, inArray, type SQL } from "drizzle-orm";

import { emailStateColumns } from "~/domains/email/server/repo/email-evidence";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { recordEmailClassificationApplication } from "~/domains/purchase-import/server/repo/gmail/observations";
import {
  deferEmailStateReconcile,
  gmailPublicationTransaction,
} from "~/domains/purchase-import/server/repo/gmail/publication-context";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  isTransaction,
} from "~/server/db/helpers/core";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { email, emailClassificationObservation } from "~/server/db/schema";

type Changes = Partial<{
  [K in keyof typeof email.$inferInsert]: (typeof email.$inferInsert)[K] | SQL;
}>;

/** Directly updates Email state, records predictions, and reconciles via `reconcileEmail` (ADR 0036). */
export async function updateEmailStateWhere(
  db: Database | DrizzleTransaction,
  values: Changes,
  where: SQL | undefined,
) {
  return writeEmailState(db, values, where, "readBack");
}

/** {@link updateEmailStateWhere} for a writer that does not read the rows back. */
export async function writeEmailStateWhere(
  db: Database | DrizzleTransaction,
  values: Changes,
  where: SQL | undefined,
): Promise<void> {
  await writeEmailState(db, values, where, "write");
}

/**
 * {@link updateEmailStateWhere} for a writer that reconciles the returned
 * Emails itself later in the same transaction. Their derived columns are
 * still the pre-write values.
 */
export async function writeUnreconciledEmailStateWhere(
  db: DrizzleTransaction,
  values: Changes,
  where: SQL | undefined,
): Promise<string[]> {
  return (await writeEmailState(db, values, where, "caller")).map(
    (row) => row.id,
  );
}

async function writeEmailState(
  db: Database | DrizzleTransaction,
  values: Changes,
  where: SQL | undefined,
  settle: "readBack" | "write" | "caller",
) {
  if (!where) {
    throw new Error("Refusing unfiltered UPDATE");
  }
  const source = isTransaction(db) ? databaseForTransaction(db) : db;
  // Inside a Gmail publication the write joins it (see `joinGmailPublication`).
  const write = (
    work: (database: Database) => Promise<(typeof email.$inferSelect)[]>,
  ) =>
    gmailPublicationTransaction(source)
      ? work(source)
      : repositoryTransactionDatabase(source, work);
  return write(async (database) => {
    const q = repositoryQueries(database);
    const authored = Object.fromEntries(
      Object.entries(values).filter(
        ([field, value]) =>
          value !== undefined &&
          !emailStateColumns.some((owned) => owned === field),
      ),
    );
    const requested = Object.entries(values).filter(
      ([field, value]) =>
        value !== undefined &&
        emailStateColumns.some((owned) => owned === field),
    );
    const rows = Object.keys(authored).length
      ? await q.update(email).set(authored).where(where).returning()
      : await q.select().from(email).where(where);
    if (requested.length) {
      for (const row of rows) {
        const input = emailClassificationObservationInput.parse({
          emailId: row.id,
          checksum: row.checksum,
          classification: row.classification,
          stage: row.classificationStage,
          reason: row.classificationReason,
          classificationVersion: row.classificationVersion,
          ...Object.fromEntries(
            requested.map(([field, value]) => [
              field === "classificationStage"
                ? "stage"
                : field === "classificationReason"
                  ? "reason"
                  : field,
              value,
            ]),
          ),
        });
        const [previous] = await q
          .select()
          .from(emailClassificationObservation)
          .where(eq(emailClassificationObservation.emailId, row.id))
          .orderBy(
            desc(emailClassificationObservation.createdAt),
            desc(emailClassificationObservation.id),
          )
          .limit(1);
        if (
          previous &&
          previous.checksum === input.checksum &&
          previous.classification === input.classification &&
          previous.stage === input.stage &&
          previous.reason === input.reason &&
          previous.classificationVersion === input.classificationVersion
        ) {
          // Reconciled with the written rows below.
          await recordEmailClassificationApplication(database, previous.id, {
            reconcile: false,
          });
        } else {
          await q.insert(emailClassificationObservation).values({
            ...input,
            application: "applied",
            createdAt: new Date(
              Math.max(Date.now(), (previous?.createdAt.getTime() ?? 0) + 1),
            ),
          });
        }
      }
    }
    if (settle === "caller") return rows;
    if (settle === "readBack" || !deferEmailStateReconcile(source)) {
      for (const row of rows) {
        await reconcileEmail(database, row.id);
      }
    }
    return settle === "readBack" && rows.length
      ? q
          .select()
          .from(email)
          .where(
            inArray(
              email.id,
              rows.map((row) => row.id),
            ),
          )
      : [];
  });
}
