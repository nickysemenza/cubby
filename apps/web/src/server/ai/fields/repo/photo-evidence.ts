import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { photoInventoryEvidence } from "~/server/db/retained-tables";

type PhotoInventoryObservation = Pick<
  typeof photoInventoryEvidence.$inferInsert,
  "locationId" | "fingerprint" | "sourceSnapshot" | "result"
> & { runId?: string | null };

/** A photo pass reports what it saw once per fingerprint; later passes append their own. */
export async function appendPhotoInventoryObservation(
  db: Database,
  input: PhotoInventoryObservation,
): Promise<void> {
  await repositoryQueries(db)
    .insert(photoInventoryEvidence)
    .values({ ...input, runId: input.runId ?? null })
    .onConflictDoNothing({ target: photoInventoryEvidence.fingerprint });
}
