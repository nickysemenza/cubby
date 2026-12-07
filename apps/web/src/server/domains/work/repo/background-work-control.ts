import { createHash } from "node:crypto";

import type { ActorContext } from "@cubby/schemas/context";
import { runStatus } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { workflowRunControlledBy } from "~/server/domains/run/repo/control-scope";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { withHouseholdWriteDatabase } from "~/server/kernel/household-write";
import { wakeAfterCommit } from "~/server/kernel/wake";
import { retryDoCall } from "~/server/lib/do-retry";
import {
  getHouseholdMachineryStub,
  getRunStub,
} from "~/server/machinery/client";
import type { ScheduledPassEntry } from "~/server/machinery/household/rpc";

import {
  scheduledPassCanRunNow,
  scopeCanRunNow,
} from "./background-work-admission";

const md5 = (value: string) => createHash("md5").update(value).digest("hex");

/** Promote just the observed queue row. The normal runner or DO actor owns claims and execution. */
export async function runBackgroundWorkNow(
  db: Database,
  actor: ActorContext,
  itemId: string,
) {
  const refused = { started: false };
  const page = await readBackgroundWork(db, actor, { itemId, limit: 2 });
  const [item] = page.items;
  if (page.items.length !== 1 || !item?.canRunNow || item.id !== itemId) {
    return refused;
  }

  if (item.kind === "scope" && item.record && item.record.entity !== "run") {
    return withHouseholdWriteDatabase(db, async (tx) => {
      const q = repositoryQueries(tx);
      const promoted = await q.execute<{ promoted: number }>(sql`
        WITH candidate AS MATERIALIZED (
          SELECT "scopeKind", "scopeKey" FROM "ScopeDirty"
          WHERE md5('scope:' || "scopeKind" || ':' || "scopeKey") = ${itemId} LIMIT 2
        )
        UPDATE "ScopeDirty" d SET "admittedAt" = now() FROM candidate c
        WHERE (SELECT count(*) FROM candidate) = 1 AND d."scopeKind" = c."scopeKind" AND d."scopeKey" = c."scopeKey"
          AND ${scopeCanRunNow(sql`d`, sql`now()`)}
        RETURNING 1 AS promoted`);
      if (!promoted.rows.length) return refused;
      await wakeAfterCommit(tx);
      return { started: true };
    });
  }

  if (item.kind === "pass") {
    const machinery = getHouseholdMachineryStub();
    if (!machinery) return refused;
    const passes = await retryDoCall<ScheduledPassEntry[]>(
      () => machinery.listScheduledPasses(),
      {
        maxAttempts: 2,
      },
    );
    const nowMs = Date.now();
    const matches = passes.filter(
      (pass) => md5(`pass:${pass.name}:${pass.key}`) === itemId,
    );
    const [target] = matches;
    if (
      matches.length !== 1 ||
      !target ||
      !scheduledPassCanRunNow(target, nowMs)
    ) {
      return refused;
    }
    const { promoted } = await retryDoCall<{ promoted: boolean }>(
      () => machinery.promotePass(target.name, target.key),
      { maxAttempts: 2 },
    );
    return { started: promoted };
  }

  if (item.kind === "run" && item.run) {
    const q = repositoryQueries(db);
    const { rows } = await q.execute<{ id: string }>(sql`
      SELECT r.id::text AS id
      FROM "Run" r
      LEFT JOIN "LedgerParty" party ON party.id = r."ledgerPartyId" AND ${notDeleted("party")}
      WHERE r.shortcode = ${item.run.id}
        AND r.status = ${runStatus.enum.running}
        AND r."retiredAt" IS NULL
        AND r."failureCode" IS NULL
        AND ${notDeleted("r")}
        AND ${workflowRunControlledBy(sql`r."actorUserId"`, sql`party."userId"`, actor.userId)}
      LIMIT 1`);
    const target = rows[0];
    if (!target) return refused;
    const stub = getRunStub(target.id);
    if (!stub) return refused;
    await retryDoCall(() => stub.promote(), { maxAttempts: 2 });
    return { started: true };
  }

  return refused;
}
