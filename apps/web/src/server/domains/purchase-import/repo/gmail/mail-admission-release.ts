import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  repositoryAfterCommit,
  repositoryQueries as getDb,
} from "~/server/db/repository-access.boundary";
import {
  lockMailDiscoveryRunAdmission,
  mailDiscoveryWaitersToRelease,
} from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import {
  scheduleMachineryPass,
  withPassPageTransaction,
} from "~/server/kernel/api";
import { definePass } from "~/server/kernel/declare";
import { retryDoCall } from "~/server/lib/do-retry";
import { getRunStub } from "~/server/machinery/client";

/**
 * Bring forward the admission waiters a vacancy on this mailbox admits.
 *
 * Call only holding the mailbox admission lock, after the releasing Run's
 * status write is committed or made earlier in the same transaction. Waiters
 * check and park under the same lock and read committed status, so either the
 * waiter's check sees the vacancy or this scan sees its committed wait. The
 * transaction never takes the household gate: the gate must be a
 * transaction's first lock, and a gated transition announces through
 * `announceMailDiscoveryVacancy` instead.
 */
export async function releaseMailDiscoveryAdmission(
  tx: Database,
  mailbox: { ledgerPartyId: string; mailboxId: string; except?: RunId },
): Promise<void> {
  const waiters = await mailDiscoveryWaitersToRelease(tx, mailbox);
  if (!waiters.length) return;
  const hostedWaiters = await getDb(tx).execute<{
    id: string;
    trigger: string;
    commitSeq: number;
    attempt: number | null;
    memberRequested: boolean;
    actorUserId: string;
    ledgerPartyId: string | null;
    channel: string;
    input: unknown;
  }>(sql`
    SELECT
      id,
      trigger,
      "commitSeq",
      (progress->>'attempt')::int AS attempt,
      (progress->>'memberRequestedAt') IS NOT NULL AS "memberRequested",
      "actorUserId",
      "ledgerPartyId",
      channel,
      input
    FROM "Run"
    WHERE id = ANY(${textArrayParam(waiters)}::uuid[])
      AND "commitSeq" IS NOT NULL`);
  const hostedRows = hostedWaiters.rows;
  if (hostedRows.length) {
    await repositoryAfterCommit(tx, async () => {
      await Promise.all(
        hostedRows.map(async (waiter) => {
          const stub = getRunStub(waiter.id);
          if (!stub) return;
          try {
            const state = await retryDoCall(() => stub.wake("mail_admission"), {
              maxAttempts: 2,
            });
            if (
              state &&
              typeof state === "object" &&
              "status" in state &&
              state.status === "empty"
            ) {
              const rawInput =
                waiter.input &&
                typeof waiter.input === "object" &&
                !Array.isArray(waiter.input)
                  ? { ...waiter.input }
                  : {};
              const trigger =
                waiter.trigger === "scheduled" ||
                waiter.trigger === "event" ||
                waiter.trigger === "backfill"
                  ? waiter.trigger
                  : "manual";
              await retryDoCall(
                () =>
                  stub.start({
                    runId: waiter.id,
                    purpose: "mail_discovery",
                    generation: waiter.attempt ?? 1,
                    trigger,
                    memberRequested: Boolean(waiter.memberRequested),
                    commitSeqBase: waiter.commitSeq,
                    neonRowConfirmed: true,
                    input: {
                      ...rawInput,
                      kind: "mail_discovery",
                      actorUserId: waiter.actorUserId,
                      channel: waiter.channel,
                      ...(waiter.ledgerPartyId
                        ? { ledgerPartyId: waiter.ledgerPartyId }
                        : {}),
                    },
                  }),
                { maxAttempts: 2 },
              );
            }
          } catch {
            // SILENT: mail.admission-release pass and backstop alarm cover delivery.
          }
        }),
      );
    });
  }
}

/** A durable announcement only exists after an occupancy-changing write. */
export const mailAdmissionReleasePass = definePass({
  continuation: true,
  ephemeral: true,
  name: "mail.admission-release",
  activeStart: "restart",
  async run(db, cursor, claim) {
    const { runId } = z.object({ runId: runEntityId }).parse(cursor);
    await withPassPageTransaction(
      db,
      async (tx) => {
        const mailbox = await lockMailDiscoveryRunAdmission(tx, runId);
        if (mailbox) await releaseMailDiscoveryAdmission(tx, mailbox);
      },
      claim,
    );
    return { cursor, done: true };
  },
});

/** The caller has changed a Mail Run's occupancy in this transaction. */
export async function queueMailAdmissionRelease(
  db: Database,
  runId: RunId,
): Promise<void> {
  await scheduleMachineryPass(db, mailAdmissionReleasePass, {
    key: runId,
    cursor: { runId },
    // The source Run can be funded, stopped or retired while its vacancy
    // still needs delivery; its execution controls must not park this Pass.
    revive: true,
  });
}
