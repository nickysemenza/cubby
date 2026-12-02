import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import { paidSendOfferPrefix } from "@cubby/schemas/mail-import-settings";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { pricedCohort } from "~/server/ai/policy/priced-cohort";
import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { run, runOperation } from "~/server/db/schema";
import { findActivePurchaseAgentGrant } from "~/server/domains/run/repo/agent-auth";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { householdWrite } from "~/server/kernel/gate";

import { assertExecutableRun } from "./execution-context";
import { readOperation } from "./run-operation";
import {
  completeOperation,
  failOperation,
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
  reserveQuote: (
    tx: Database,
    basis: string,
    ceiling: number,
    approved?: { runId: RunId },
  ) => Promise<"reserved" | "consumed" | "budget">,
  sessionActor?: ActorContext,
) {
  const refusal = await householdWrite(db, async (tx) => {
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
    // A nested paid tool can reach admission after its model turn began at 22:59.
    // Leave the Run executable so its ordinary daytime dispatch can continue.
    if (
      !session &&
      (owner.trigger === "scheduled" || owner.trigger === "discovery") &&
      quietHoursEnd()
    )
      return "Routine paid requests wait until 07:00 Pacific.";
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
    if (!quote || pricedCohort(quote.maxCostUsd).kind === "unknown") {
      const message = "Paid request has no verified maximum price.";
      await park(message);
      return message;
    }
    const offer = await latestOffer(
      tx,
      runId,
      eq(runOperation.state, "started"),
    );
    const state = offerState.safeParse(offer?.result).data;
    if (offer && state && offer.inputFingerprint !== basis) {
      // A different provider request must never consume the displayed request's
      // authorization or replace its one outstanding question.
      return state.approvedBy
        ? "Waiting for the exact provider request the member authorized."
        : state.message;
    }
    if (
      offer?.state === "started" &&
      state &&
      quote.maxCostUsd <= state.maxCostUsd
    ) {
      if (state.approvedBy) {
        const fundingBasis = `member-offer:${runId}:${offer.operationId}`;
        const result = await reserveQuote(tx, fundingBasis, quote.maxCostUsd, {
          runId,
        });
        if (result !== "reserved") {
          const message =
            "Waiting for household funding for the approved maximum.";
          if (!session)
            await (
              await import("./execution-context")
            ).pauseExecutionRun(tx, runId, message);
          else await park(message);
          return message;
        }
        await completeOperation(q, offer, state);
        return { fundingBasis };
      }
      await park(state.message);
      return state.message;
    }
    if (offer && state)
      await failOperation(
        q,
        offer,
        "The request's enforceable maximum increased.",
      );
    if (pricedCohort(quote.maxCostUsd).kind === "automatic") {
      // Rephrasing a request cannot buy another automatic send for this cohort.
      const cohort =
        owner.purpose === "agent_work"
          ? await readOperation(q, { runId, operationId: "cohort" })
          : null;
      if (
        !session &&
        (await (
          await import("./automatic-ai-stop")
        ).readAutomaticAiStop(tx, true))
      )
        throw new Error("A member stopped automatic AI work.");
      if (owner.purpose === "agent_work" && !cohort)
        throw new Error("The Run has no priced cohort.");
      const fundingBasis = cohort?.inputFingerprint ?? `run:${runId}`;
      const consumed = await reserveQuote(tx, fundingBasis, quote.maxCostUsd);
      if (consumed === "reserved") {
        await insertOperation(q, {
          runId,
          operationId: crypto.randomUUID(),
          kind: offerKind,
          state: "completed",
          inputFingerprint: basis,
          result: { maxCostUsd: quote.maxCostUsd, authorization: "automatic" },
        });
        return { fundingBasis };
      }
      const message =
        consumed === "budget"
          ? "Waiting for the next household funding window to reserve the priced batch."
          : "Waiting for the provider outcome after the automatic authorization for this cohort.";
      if (consumed === "budget" && !session) {
        const { pauseExecutionRun } = await import("./execution-context");
        await pauseExecutionRun(tx, runId, message);
      } else await park(message);
      return message;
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
  if (typeof refusal === "string") throw new Error(refusal);
  return refusal?.fundingBasis;
}
