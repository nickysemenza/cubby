import type { LocationId, RunId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db";
import { recordChange } from "~/server/generic/changes/repo/change";
import { publishInBackground } from "~/server/workflows/background-tasks/publish";

/** Call only for authoritative image changes, inside their save transaction. */
export async function registerLocationImageChange(
  db: Database,
  change: { locationId: LocationId; runId?: RunId },
): Promise<void> {
  await recordChange(db, { kind: "source", categories: ["location"] });
  const requestedAt = new Date().toISOString();
  await publishInBackground(
    db,
    [{ kind: "location-ai.inventory.refresh", requestedAt, ...change }],
    { source: "location.images" },
  );
}
