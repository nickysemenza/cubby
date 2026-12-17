import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { email as emailTable, run } from "~/server/db/schema";

/** The Email a Run's coordinator worked on, for attributing its usage. */
export async function readRunEmailId(
  db: Database,
  input: { runId: string; mailboxId: string; messageId: string },
) {
  const [row] = await getDb(db)
    .select({ id: emailTable.id })
    .from(emailTable)
    .innerJoin(run, eq(run.ledgerPartyId, emailTable.ledgerPartyId))
    .where(
      and(
        eq(run.id, parseEntityId("run", input.runId)),
        eq(emailTable.provider, "gmail"),
        eq(emailTable.mailboxId, input.mailboxId),
        eq(emailTable.messageId, input.messageId),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}
