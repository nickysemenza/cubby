import {
  parseShortcodeFor,
  type UserId,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import type { RunInput } from "@cubby/schemas/run-fields";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { DrizzleTransaction, DrizzleClient } from "~/server/db";
import { run as runTable } from "~/server/db/schema";

type Starter = { userId: UserId; ledgerPartyId: LedgerPartyId };

/** Serialize starts per member and purpose. Take it before the lock on a Run. */
export const lockManualStarts = (
  tx: Pick<DrizzleTransaction, "execute">,
  member: Starter,
  purpose: "purchase_repair" | "sweep",
) =>
  tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${[
      "cubby:manual",
      member.userId,
      member.ledgerPartyId,
      purpose,
    ].join(":")},0))`,
  );

// Call inside the creation transaction, after checking current authority.
// JSONB equality compares the complete request, including its grant and scope,
// without depending on object key order.
export async function joinActiveManualRun(
  tx: DrizzleTransaction | DrizzleClient,
  member: Starter,
  input: RunInput & { kind: "purchase_repair" | "sweep" },
) {
  const payload = JSON.stringify(input);
  await lockManualStarts(tx, member, input.kind);
  const [active] = await tx
    .select({ id: runTable.id, shortcode: runTable.shortcode })
    .from(runTable)
    .where(
      and(
        eq(runTable.purpose, input.kind),
        eq(runTable.trigger, "manual"),
        eq(runTable.actorUserId, member.userId),
        eq(runTable.ledgerPartyId, member.ledgerPartyId),
        isNull(runTable.deletedAt),
        isNull(runTable.retiredAt),
        isNull(runTable.endedAt),
        inArray(runTable.status, [
          "running",
          "paused",
          "paused_auth",
          "paused_offline",
          "needs_review",
        ]),
        sql`${runTable.input} = ${payload}::jsonb`,
      ),
    )
    .orderBy(desc(runTable.createdAt), desc(runTable.id))
    .limit(1)
    .for("share");
  return active
    ? {
        runId: active.id,
        runShortcode: parseShortcodeFor("run", active.shortcode),
        created: false,
      }
    : null;
}
