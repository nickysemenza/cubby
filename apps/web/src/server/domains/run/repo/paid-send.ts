import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import { paidSendOfferPrefix } from "@cubby/schemas/mail-import-settings";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db/database";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run, runOperation } from "~/server/db/schema";
import { findActivePurchaseAgentGrant } from "~/server/domains/run/repo/agent-auth";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";

import { assertExecutableRun } from "./execution-context";
import {
  completeOperation,
  insertOperation,
  setOperationResult,
} from "./run-operation";

const offerState = z.object({
  message: z.string(),
  maxCostUsd: z.number().nonnegative(),
  approvedBy: z.string().nullable(),
});
const offerKind = "paid_send_offer";

async function latestOffer(db: Database, runId: RunId, matches: SQL) {
  const [offer] = await getDb(db)
    .select()
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        eq(runOperation.kind, offerKind),
        matches,
      ),
    )
    .orderBy(desc(runOperation.startedAt), desc(runOperation.id))
    .limit(1);
  return offer;
}

/** Called with the Run locked by its control writer. */
export async function approvePaidSend(
  db: Database,
  actor: ActorContext,
  runId: RunId,
  message: string,
) {
  requireMemberControl(actor);
  const offer = await latestOffer(
    db,
    runId,
    sql`${runOperation.result} ->> 'message' = ${message}`,
  );
  const state = offerState.safeParse(offer?.result).data;
  if (
    !offer ||
    offer.state !== "started" ||
    !state ||
    state.message !== message ||
    state.approvedBy
  )
    throw new Error("This paid offer has expired or was already answered.");
  await setOperationResult(getDb(db), offer, {
    ...state,
    approvedBy: actor.agentId ?? actor.userId,
  });
}

/** Reserve one quoted physical send. A transport failure still consumes the approval. */
export async function reserveAgentPaidSend(
  db: Database,
  runId: RunId,
  basis: string,
  quote: { maxCostUsd: number; model: string } | null,
  checkBudget: (db: Database) => Promise<void>,
  sessionActor?: ActorContext,
) {
  const refusal = await withTransactionDatabase(db, async (tx) => {
    const q = getDb(tx);
    const [owner] = await q
      .select()
      .from(run)
      .where(eq(run.id, runId))
      .for("no key update");
    if (!owner || owner.deletedAt || owner.retiredAt)
      throw new Error("The Run is unavailable.");
    const session =
      owner.purpose === "member_session" &&
      (owner.status === "completed" ||
        (owner.status === "paused" &&
          owner.failureCode === "execution_limit")) &&
      sessionActor !== undefined &&
      sessionActor.userId === owner.actorUserId &&
      sessionActor.agentId?.startsWith("member-session:") &&
      owner.clientKey ===
        `session-receipts:${sessionActor.userId}:${sessionActor.agentId}`;
    if (!session) {
      assertExecutableRun(owner);
      if (
        (owner.purpose !== "agent_work" &&
          owner.purpose !== "mail_import" &&
          owner.purpose !== "photo_inventory") ||
        !owner.actorUserId ||
        !(await findActivePurchaseAgentGrant(tx, owner.actorUserId))
      )
        throw new Error("The coordinator grant is no longer active.");
    }
    const park = (message: string) =>
      q
        .update(run)
        .set({
          status: "paused",
          failureCode: "execution_limit",
          dispatchError: message,
          updatedAt: new Date(),
        })
        .where(eq(run.id, runId));
    if (!quote) {
      const message = "Paid request has no verified maximum price.";
      await park(message);
      return message;
    }
    const offer = await latestOffer(
      tx,
      runId,
      eq(runOperation.inputFingerprint, basis),
    );
    const state = offerState.safeParse(offer?.result).data;
    if (
      offer?.state === "started" &&
      state &&
      quote.maxCostUsd <= state.maxCostUsd
    ) {
      if (state.approvedBy) {
        await checkBudget(tx);
        await completeOperation(q, offer, state);
        return null;
      }
      await park(state.message);
      return state.message;
    }
    const operationId = crypto.randomUUID();
    const price = formatCurrency(Math.ceil(quote.maxCostUsd * 100) / 100);
    const message = `${paidSendOfferPrefix}to ${quote.model} for up to ${price} on ${owner.shortcode}. Offer ${operationId}.`;
    await insertOperation(q, {
      runId,
      operationId,
      kind: offerKind,
      inputFingerprint: basis,
      result: { message, maxCostUsd: quote.maxCostUsd, approvedBy: null },
    });
    await park(message);
    return message;
  });
  if (refusal) throw new Error(refusal);
}
