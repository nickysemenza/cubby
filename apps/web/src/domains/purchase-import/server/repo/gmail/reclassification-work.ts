import type { EmailId, RunId } from "@cubby/schemas/identifiers";
import { and, desc, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { email, emailClassificationObservation } from "~/server/db/schema";

export async function readReclassifiedEmail(db: Database, emailId: EmailId) {
  const [after] = await getDb(db)
    .select()
    .from(email)
    .where(eq(email.id, emailId));
  return after;
}

export async function readLatestReclassificationObservation(
  db: Database,
  runId: RunId,
  emailId: EmailId,
) {
  const [observed] = await getDb(db)
    .select({
      classification: emailClassificationObservation.classification,
      stage: emailClassificationObservation.stage,
      conflict: emailClassificationObservation.conflict,
    })
    .from(emailClassificationObservation)
    .where(
      and(
        eq(emailClassificationObservation.runId, runId),
        eq(emailClassificationObservation.emailId, emailId),
      ),
    )
    .orderBy(
      desc(emailClassificationObservation.createdAt),
      desc(emailClassificationObservation.id),
    )
    .limit(1);
  return observed;
}
