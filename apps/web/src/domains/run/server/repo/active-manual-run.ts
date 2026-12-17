import {
  parseShortcodeFor,
  type UserId,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import type { RunInput } from "@cubby/schemas/run-fields";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { DrizzleTransaction, DrizzleClient } from "~/server/db";
import { run as runTable } from "~/server/db/schema";

// Call inside the creation transaction, after checking current authority.
// Serialize starts per member and purpose. JSONB equality compares the complete
// request, including its grant and scope, without depending on object key order.
export async function joinActiveManualRun(
  tx: DrizzleTransaction | DrizzleClient,
  member: { userId: UserId; ledgerPartyId: LedgerPartyId },
  input: RunInput & { kind: "purchase_repair" | "sweep" },
) {
  const payload = JSON.stringify(input);
  const key = [
    "cubby:manual",
    member.userId,
    member.ledgerPartyId,
    input.kind,
  ].join(":");
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`,
  );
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
