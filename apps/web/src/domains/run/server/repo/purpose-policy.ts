import { runEntityId } from "@cubby/schemas/identifiers";
import { runPurpose } from "@cubby/schemas/run-fields";
import { eq } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/retained-tables";

export { assertRunCapability, runPurposePolicy } from "./purpose-policy-rules";

export async function readRunPurpose(db: Database, runId: string) {
  const [run] = await getDb(db)
    .select({ purpose: runTable.purpose })
    .from(runTable)
    .where(eq(runTable.id, runEntityId.parse(runId)))
    .limit(1);
  if (!run) throw new Error("Import run was not found");
  return runPurpose.parse(run.purpose);
}
