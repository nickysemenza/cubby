import { emailReclassifyResult } from "@cubby/schemas/email-actions";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { type Database } from "~/server/db/database";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  email,
  emailClassificationObservation,
  mailHandlingReceipt,
} from "~/server/db/retained-tables";

export type ReclassificationPublicationSummary = {
  kind: string;
  reason?: "resolution_kept" | "awaiting_acceptance";
};

/** Read inside the publication transaction: an observation alone is never a receipt. */
export async function reclassificationReceipt(
  db: Database,
  before: typeof email.$inferSelect,
  observationId: string | null,
  publication?: ReclassificationPublicationSummary,
  removed = false,
) {
  const [[observed], [after]] = await Promise.all([
    getDb(db)
      .select()
      .from(emailClassificationObservation)
      .where(
        eq(
          emailClassificationObservation.id,
          observationId ?? "00000000-0000-0000-0000-000000000000",
        ),
      )
      .limit(1),
    getDb(db).select().from(email).where(eq(email.id, before.id)).limit(1),
  ]);
  const outcome = removed
    ? "removed"
    : publication?.kind === "kept"
      ? (publication.reason ?? "resolution_kept")
      : publication?.kind === "skipped"
        ? !after || after.deletedAt || after.status === "deleted"
          ? "removed"
          : "frozen"
        : (observed?.classification ?? after?.classification) ===
            before.classification
          ? "confirmed"
          : "replaced";
  return {
    result: emailReclassifyResult.parse({
      id: before.shortcode,
      outcome,
      classification: observed?.classification ?? null,
      stage: observed?.stage ?? null,
      conflict: observed?.conflict?.kind === "member_review",
      error: null,
    }),
    observationId: observed?.id ?? null,
    sourceChecksum: after?.checksum ?? before.checksum,
  };
}

export const reclassificationReceiptKey = (
  runId: string,
  emailId: string,
  checksum: string,
) => `${runId}:reclassification:${emailId}:${checksum}`;

const parsedReceiptRow = (row: typeof mailHandlingReceipt.$inferSelect) => {
  const parsed = z
    .object({ result: emailReclassifyResult })
    .safeParse(row.receipt);
  return parsed.success
    ? { emailId: row.emailId, key: row.key, result: parsed.data.result }
    : null;
};

/** The publication receipt commits with the source write, ahead of the Run checkpoint. */
export async function saveReclassificationReceipt(
  db: Database,
  runId: string,
  before: typeof email.$inferSelect,
  receipt: Awaited<ReturnType<typeof reclassificationReceipt>>,
) {
  await getDb(db)
    .insert(mailHandlingReceipt)
    .values({
      runId,
      emailId: before.id,
      key: reclassificationReceiptKey(runId, before.id, before.checksum),
      receipt: z.json().parse(receipt),
    })
    .onConflictDoNothing();
  await getDb(db)
    .execute(sql`UPDATE "AskScope" s SET receipt=${JSON.stringify(receipt)}::jsonb
    WHERE s."runId"=${runId}::uuid AND EXISTS (SELECT 1 FROM "AskScope" record
      WHERE record."askId"=s."askId" AND record."scopeKind"=${"record"} AND record."scopeKey"=${`email:${before.id}`})`);
}

/** Point lookup for one Email's durable receipt via the unique `key` index. */
export async function readReclassificationReceiptByKey(
  db: Database,
  runId: string,
  emailId: string,
  checksum: string,
) {
  const key = reclassificationReceiptKey(runId, emailId, checksum);
  const [row] = await getDb(db)
    .select()
    .from(mailHandlingReceipt)
    .where(
      and(
        eq(mailHandlingReceipt.key, key),
        eq(mailHandlingReceipt.runId, runId),
        eq(mailHandlingReceipt.emailId, emailId),
      ),
    )
    .limit(1);
  return row ? parsedReceiptRow(row) : null;
}

/** Targeted batch lookup for specific receipt keys via the unique `key` index. */
export async function readReclassificationReceiptsByKeys(
  db: Database,
  runId: string,
  keys: readonly string[],
) {
  const byKey = new Map<
    string,
    NonNullable<ReturnType<typeof parsedReceiptRow>>
  >();
  if (!keys.length) return byKey;
  const rows = await getDb(db)
    .select()
    .from(mailHandlingReceipt)
    .where(
      and(
        eq(mailHandlingReceipt.runId, runId),
        inArray(mailHandlingReceipt.key, [...keys]),
      ),
    );
  for (const row of rows) {
    const parsed = parsedReceiptRow(row);
    if (parsed) byKey.set(parsed.key, parsed);
  }
  return byKey;
}

/** Durable per-source publication receipts, independent of a Run checkpoint. */
export async function readReclassificationReceipts(
  db: Database,
  runId: string,
) {
  const rows = await getDb(db)
    .select()
    .from(mailHandlingReceipt)
    .where(eq(mailHandlingReceipt.runId, runId));
  return rows.flatMap((row) => {
    if (!row.key.startsWith(`${runId}:reclassification:`)) return [];
    const parsed = parsedReceiptRow(row);
    return parsed ? [parsed] : [];
  });
}
