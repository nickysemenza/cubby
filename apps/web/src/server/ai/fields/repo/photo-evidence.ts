import type { KernelJson } from "@cubby/schemas/kernel/machinery";

import { photoInventoryObservation } from "~/server/ai/fields/repo/photo-evidence-kind";
import type { Database } from "~/server/db";
import { append } from "~/server/kernel/api";
import { evidenceRow } from "~/server/kernel/declare";

export async function appendPhotoInventoryObservation(
  db: Database,
  input: {
    locationId: string;
    runId?: string | null;
    fingerprint: string;
    sourceSnapshot: KernelJson;
    result: KernelJson;
  },
): Promise<void> {
  await append(db, [evidenceRow(photoInventoryObservation, input)], {
    runId: input.runId,
  });
}
