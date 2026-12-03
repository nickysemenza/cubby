import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  expectedPaidOffer,
  paidSendOfferPrefix,
} from "@cubby/schemas/mail-import-settings";
import { MAIL_HISTORY_FALLBACK_LIMIT } from "@cubby/schemas/mailbox-research";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { pricedCohort } from "~/server/ai/policy/priced-cohort";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { ask } from "~/server/db/kernel-schema";
import { run, runOperation } from "~/server/db/schema";
import { findActivePurchaseAgentGrant } from "~/server/domains/run/repo/agent-auth";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { createAppError } from "~/server/errors/app-error";
import { settledWithoutAnswerSql } from "~/server/kernel/ask-rejection";
import { householdWrite } from "~/server/kernel/gate";

import { readAutomaticAiStop } from "./automatic-ai-stop";
import { assertExecutableRun } from "./execution-context";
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
  batch: z
    .object({
      requests: z.array(z.string()),
      remaining: z.array(z.string()),
      maxCostPerRequestUsd: z.number().nonnegative(),
      model: z.string(),
      automaticWindow: z.iso.datetime().optional(),
      fallbackScope: z.string().optional(),
      allowance: z
        .object({ usd: z.number().positive(), approvedAt: z.iso.datetime() })
        .optional(),
    })
    .optional(),
});
const offerKind = "paid_send_offer";
const fallbackInput = z.object({
  fallback: z.literal(true),
  mailboxId: z.string().min(1),
});

/** Close a finished Run's classification offer while retaining the unused
 * hashes, so only tickets actually consumed remain charged to its window. */
export async function completeFinishedMailOffers(
  db: Database,
  askIds: readonly string[],
) {
  if (!askIds.length) return;
  await getDb(db).execute(sql`
    WITH finished AS MATERIALIZED (
      SELECT r.id FROM "Run" r
      WHERE (r.status IN (${"completed"}, ${"failed"}, ${"dispatch_failed"})
        OR r."deletedAt" IS NOT NULL OR r."retiredAt" IS NOT NULL)
        AND EXISTS (SELECT 1 FROM "AskScope" s WHERE s."runId" = r.id
          AND s."askId" = ANY(${uuidArrayParam(askIds)}))
      ORDER BY r.id FOR SHARE OF r NOWAIT
    )
    UPDATE ${runOperation} o SET state = ${"completed"}, "completedAt" = now(), "updatedAt" = now()
    FROM finished WHERE o."runId" = finished.id AND o.kind = ${offerKind}
      AND o.state = ${"started"} AND o.result ? 'batch'`);
}

const lockMailFunding = (db: Database) =>
  advisoryXactLock(getDb(db), "mail-classification-funding", "household");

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
  paidOverBudgetUsd?: number,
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
  if (state.batch) await lockMailFunding(db);
  await setOperationResult(getDb(db), offer, {
    ...state,
    approvedBy: actor.agentId ?? actor.userId,
    ...(state.batch && paidOverBudgetUsd !== undefined
      ? {
          batch: {
            ...state.batch,
            allowance: {
              usd: paidOverBudgetUsd,
              approvedAt: new Date().toISOString(),
            },
          },
        }
      : {}),
  });
}

/** A member confirms the exact offer the Run showed them, under the Run lock. */
export async function confirmOfferedPrice(
  db: Database,
  runId: RunId,
  dispatchError: string | null,
  input: {
    action: string;
    expectedPaidOffer?: string;
    paidOverBudgetUsd?: number;
  },
  actor: ActorContext,
) {
  if (
    input.action === "run_now_paid" &&
    (input.expectedPaidOffer ||
      expectedPaidOffer.safeParse(dispatchError).success)
  ) {
    if (input.expectedPaidOffer !== dispatchError)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Read the current paid offer and confirm its quoted price.",
      );
    await approvePaidSend(
      db,
      actor,
      runId,
      input.expectedPaidOffer!,
      input.paidOverBudgetUsd,
    );
    return true;
  }
  return false;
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
    if (!session && (await readAutomaticAiStop(tx, true)))
      throw new Error("A member stopped automatic AI work.");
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
      sql`${eq(runOperation.state, "started")} AND NOT (${runOperation.result} ? 'batch')`,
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

async function lockMailClassifierRun(db: Database, runId: RunId) {
  const [owner] = await getDb(db)
    .select()
    .from(run)
    .where(eq(run.id, runId))
    .for("no key update");
  if (
    !owner ||
    (owner.purpose !== "mail_discovery" &&
      owner.purpose !== "mail_reclassify") ||
    owner.deletedAt
  )
    throw new Error("The mail classification Run is unavailable.");
  return assertExecutableRun(owner);
}

type PaidAskQuote = { maxCostUsd: number; model: string };

/** Record one price decision for a frozen batch. Each physical send spends one ticket. */
export async function authorizeMailClassificationBatch(
  db: Database,
  runId: RunId,
  requests: readonly string[],
  quote: PaidAskQuote,
  policy: {
    automaticLimitCents: number;
    window: string;
    retryOnly?: boolean;
    fence(db: Database): Promise<void>;
    hasFunding(db: Database, maxCostUsd: number): Promise<boolean>;
  },
) {
  const hashes = [...new Set(requests)].sort();
  return withTransactionDatabase(db, async (tx) => {
    const owner = await lockMailClassifierRun(tx, runId);
    const selection = fallbackInput.safeParse(owner.input).data;
    if (
      selection &&
      (owner.purpose !== "mail_reclassify" || !owner.ledgerPartyId)
    )
      throw new Error(
        "A history fallback must own its mailbox's member scope.",
      );
    const fallbackScope =
      owner.purpose === "mail_reclassify" &&
      owner.ledgerPartyId &&
      selection?.fallback
        ? JSON.stringify([owner.ledgerPartyId, selection.mailboxId])
        : null;
    if (
      !hashes.length ||
      hashes.length > (fallbackScope ? MAIL_HISTORY_FALLBACK_LIMIT : 32)
    )
      throw new Error(
        "The paid classification batch is outside its size bound.",
      );
    if (fallbackScope && policy.retryOnly)
      return "Waiting for the fallback selection's paid offer.";
    await policy.fence(tx);
    await lockMailFunding(tx);
    const q = getDb(tx);
    const offers = await q
      .select({
        result: runOperation.result,
        runId: runOperation.runId,
        status: runOperation.state,
      })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.kind, offerKind),
          sql`${runOperation.result} -> 'batch' -> 'requests' ?| ${textArrayParam(hashes)}`,
        ),
      );
    const previous = offers.flatMap(({ result, runId: offerRunId, status }) => {
      const offer = offerState.safeParse(result).data;
      return offer?.batch
        ? [{ state: offer, batch: offer.batch, offerRunId, status }]
        : [];
    });
    const pending = previous.find(
      ({ state, offerRunId, status }) =>
        status === "started" && !state.approvedBy && offerRunId === runId,
    )?.state.message;
    if (pending) {
      await parkMailClassificationOffer(tx, runId, pending);
      return pending;
    }
    const [eligibility] = await q
      .execute<{ retryable: string[]; unavailable: string[] }>(sql`
      SELECT coalesce(array_agg(a."inputHash") FILTER (
        WHERE a.state = ${"queued"} AND a."cancelledAt" IS NULL AND NOT ${settledWithoutAnswerSql(sql`a`)}), '{}') AS retryable,
        coalesce(array_agg(a."inputHash") FILTER (
        WHERE a.state <> ${"queued"} OR a."cancelledAt" IS NOT NULL OR ${settledWithoutAnswerSql(sql`a`)}), '{}') AS unavailable
      FROM ${ask} a WHERE a."inputHash" = ANY(${textArrayParam(hashes)})
    `)
      .then(({ rows }) => rows);
    const remaining = hashes.filter((hash) => {
      if (eligibility?.unavailable.includes(hash)) return false;
      const related = previous.filter(({ batch }) =>
        batch.requests.includes(hash),
      );
      const spent = related.filter(
        ({ state, batch }) =>
          state.approvedBy && !batch.remaining.includes(hash),
      );
      const live = related.some(
        ({ state, batch, offerRunId, status }) =>
          status === "started" &&
          offerRunId === runId &&
          state.approvedBy &&
          batch.remaining.includes(hash) &&
          (state.approvedBy !== "system" ||
            batch.automaticWindow === policy.window),
      );
      if (live || spent.length > 1) return false;
      if (spent.length === 1) return eligibility?.retryable.includes(hash);
      return !policy.retryOnly;
    });
    if (!remaining.length) return null;
    if (await readAutomaticAiStop(tx))
      return "Automatic mail classification is stopped.";
    const cents = Math.ceil(quote.maxCostUsd * remaining.length * 100);
    const maxCostUsd = cents / 100;
    const [prior] = fallbackScope
      ? (
          await q.execute<{ cents: number }>(sql`
      SELECT coalesce(sum(CASE
        WHEN o.state = ${"completed"} OR r.status NOT IN (${"running"}, ${"paused"}, ${"paused_auth"})
          OR (o.result->>'approvedBy' = ${"system"} AND o.result->'batch'->>'automaticWindow' IS DISTINCT FROM ${policy.window})
          THEN ceil((jsonb_array_length(o.result->'batch'->'requests') - jsonb_array_length(o.result->'batch'->'remaining')) *
            (o.result->'batch'->>'maxCostPerRequestUsd')::numeric * 100)
        ELSE (o.result->>'maxCostUsd')::numeric * 100 END), 0)::float8 AS cents
      FROM ${runOperation} o JOIN ${run} r ON r.id=o."runId"
      WHERE o.kind = ${offerKind} AND o.result->>'approvedBy' IS NOT NULL
        AND o.result->'batch'->>'fallbackScope' = ${fallbackScope}`)
        ).rows
      : [];
    const automatic = (prior?.cents ?? 0) + cents < policy.automaticLimitCents;
    if (automatic) {
      const {
        rows: [reserved],
      } = await q.execute<{ usd: number }>(sql`
        SELECT coalesce(sum(CASE
          WHEN o.result->'batch'->>'automaticWindow' = ${policy.window}
            THEN CASE WHEN o.state = ${"completed"} AND jsonb_array_length(o.result->'batch'->'remaining') > 0
              THEN ceil((jsonb_array_length(o.result->'batch'->'requests') - jsonb_array_length(o.result->'batch'->'remaining')) *
                (o.result->'batch'->>'maxCostPerRequestUsd')::numeric * 100) / 100
              ELSE (o.result->>'maxCostUsd')::float8 END
          WHEN o.result->>'approvedBy' <> ${"system"} AND r.status = ${"running"} AND o.state = ${"started"}
            THEN jsonb_array_length(o.result->'batch'->'remaining') *
              (o.result->'batch'->>'maxCostPerRequestUsd')::float8
          ELSE 0 END), 0)::float8 AS usd
        FROM ${runOperation} o JOIN ${run} r ON r.id=o."runId"
        WHERE o.kind = ${offerKind} AND o.result ? 'batch'
          AND o.result->>'approvedBy' IS NOT NULL`);
      if (!(await policy.hasFunding(tx, maxCostUsd + (reserved?.usd ?? 0))))
        return "Waiting for funding for the mail classification batch.";
    }
    const operationId = crypto.randomUUID();
    const price = formatCurrency(maxCostUsd);
    const message = `${paidSendOfferPrefix}for ${remaining.length} mail classifications to ${quote.model} for up to ${price} on ${owner.shortcode}. Offer ${operationId}.`;
    await insertOperation(q, {
      runId,
      operationId,
      kind: offerKind,
      inputFingerprint: JSON.stringify(remaining),
      result: {
        message,
        maxCostUsd,
        approvedBy: automatic ? "system" : null,
        batch: {
          requests: remaining,
          remaining,
          model: quote.model,
          maxCostPerRequestUsd: quote.maxCostUsd,
          ...(fallbackScope && { fallbackScope }),
          ...(automatic && { automaticWindow: policy.window }),
        },
      },
    });
    if (automatic) return null;
    await parkMailClassificationOffer(tx, runId, message);
    return message;
  });
}

async function parkMailClassificationOffer(
  db: Database,
  runId: RunId,
  message: string,
) {
  await getDb(db)
    .update(run)
    .set({
      status: "paused_auth",
      failureCode: "execution_limit",
      dispatchError: message,
      updatedAt: new Date(),
    })
    .where(eq(run.id, runId));
}

async function findMailClassificationTicket(
  db: Database,
  runId: RunId,
  hash: string,
  window: string,
) {
  const offer = await latestOffer(
    db,
    runId,
    and(
      eq(runOperation.state, "started"),
      sql`${runOperation.result} ->> 'approvedBy' IS NOT NULL
        AND (${runOperation.result} ->> 'approvedBy' <> ${"system"} OR ${runOperation.result} -> 'batch' ->> 'automaticWindow' = ${window})
        AND ${runOperation.result} -> 'batch' -> 'remaining' ? ${hash}`,
    )!,
  );
  const state = offerState.safeParse(offer?.result).data;
  return offer && state?.batch ? { offer, state, batch: state.batch } : null;
}

export async function hasMailClassificationTicket(
  db: Database,
  runId: RunId,
  hash: string,
  window: string,
) {
  return (await findMailClassificationTicket(db, runId, hash, window)) !== null;
}

/** Commit the ticket before transmission. An unknown provider outcome spends it too. */
export async function consumeMailClassificationTicket(
  db: Database,
  runId: RunId,
  hash: string,
  quote: PaidAskQuote,
  policy: {
    window: string;
    fence(db: Database): Promise<void>;
    checkFunding(
      db: Database,
      allowance: { usd: number; approvedAt: string } | undefined,
    ): Promise<void>;
  },
) {
  return withTransactionDatabase(db, async (tx) => {
    await lockMailClassifierRun(tx, runId);
    await policy.fence(tx);
    await lockMailFunding(tx);
    const ticket = await findMailClassificationTicket(
      tx,
      runId,
      hash,
      policy.window,
    );
    if (
      !ticket ||
      ticket.batch.model !== quote.model ||
      ticket.batch.maxCostPerRequestUsd < quote.maxCostUsd ||
      (ticket.state.approvedBy === "system" && (await readAutomaticAiStop(tx)))
    )
      return false;
    await policy.checkFunding(tx, ticket.batch.allowance);
    const remaining = ticket.batch.remaining.filter(
      (request) => request !== hash,
    );
    const state = { ...ticket.state, batch: { ...ticket.batch, remaining } };
    const q = getDb(tx);
    if (remaining.length) await setOperationResult(q, ticket.offer, state);
    else await completeOperation(q, ticket.offer, state);
    return true;
  });
}
