import { runEntityId } from "@cubby/schemas/identifiers";
import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { UnparsedError } from "~/lib/error-utils";
import { askResponseClaims } from "~/server/ai/response-cache";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { answer } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
  repositoryWritableDatabase,
} from "~/server/db/repository-access.boundary";
import { askFundingRun } from "~/server/domains/run/repo/execution-read";
import { hostedTurnRetired } from "~/server/domains/run/repo/hosted-turn-predicates";
import {
  askRunCanProduce,
  askRunFinished,
  askRunPaused,
  settledWithoutAnswer,
  storedContentRejection,
} from "~/server/kernel/ask-rejection";
import {
  HostedAnswerPublicationWait,
  WorkDeferredError,
} from "~/server/kernel/work-errors";
import { call, leased, runEffect } from "~/server/lib/effect-runtime";

import {
  AskAbandonedError,
  AskExhaustedError,
  AskRejectedError,
  AskUnknownError,
  commitAnswer,
  deferAnswerRecovery,
  ensureAsk,
  fileAsk,
  gateRefused,
  inFlight,
  invalidAnswerPublication,
  publishAnswer,
  readAnswerOutput,
  recordAnswerReceipts,
  recordWaiters,
  RENEW_EVERY_MS,
  retireHostedWaiters,
  runInAskDbGate,
  runInBatchGate,
  runnerOwned,
  settleSent,
  settleUnavailableRoute,
  storedProduced,
  waitingScopes,
  withBatchGateLimiter,
  type AskRow,
  type AskWaiters,
} from "./ask-publish";
import { expireAsks } from "./ask-recovery";
import {
  CLAIM_LEASE_MS,
  claimAsk,
  claimAsks,
  ClaimLapsedError,
  rawError,
  renewClaim,
  runnerAskKinds,
  settleFailure,
  type ClaimedAsk,
} from "./claim";
import { routineGate } from "./context";
import type { AskKind, IncludedAskRoute, Produced } from "./define";
import { markDirty } from "./dirty";
import { askEnvelope, inputHashOf } from "./envelope";
import type { FairShareState } from "./fair-share";
import { enterHouseholdGate } from "./gate";
import { answerKey } from "./keys";
import { rejectsContent, runProduce } from "./produce-ledger";
import { KernelContractError } from "./reads";
import { askGateLane, type KernelRegistry } from "./registry";
import { ASK, noCostAskRoute } from "./vocab";
import { wakeAfterCommit, wakeAtDeadline } from "./wake";

type AskResult<O> =
  | { status: "answered"; output: O }
  | { status: "failed"; error: UnparsedError; uncertain?: boolean };

type ClaimedEntry = {
  kind: AskKind;
  input: unknown;
  ask: ClaimedAsk & { maxAttempts: number };
};

function includedRouteOf({ kind, input }: ClaimedEntry) {
  if (!kind.includedRoute) return null;
  const parsed = kind.input.safeParse(input);
  return parsed.success
    ? noCostAskRoute(kind.includedRoute(parsed.data))
    : null;
}

/** A Run that lost authority before the handoff never consumes an attempt. */
async function releaseRunOwnedClaim(db: Database, ask: ClaimedAsk) {
  const { rows } = await repositoryQueries(db).execute<{
    finished: boolean;
  }>(sql`
    UPDATE "Ask" a SET "claimToken" = NULL, "claimDeadline" = NULL
    WHERE a.id = ${ask.id}::uuid AND a."claimToken" = ${ask.token}::uuid AND a.state = ${ASK.queued}
    RETURNING ${askRunFinished(sql`a`)} AS finished`);
  if (rows[0]?.finished) await wakeAfterCommit(db);
  return inFlight("The answer waits for its requesting Run.");
}

/**
 * Run claimed asks: admission, the response cache's in-flight claims, one
 * `sent` statement for the batch, the calls, then each Answer committed. A
 * hosted Ask whose try failed and left it queued retires its waiters.
 */
async function executeClaimed(
  db: Database,
  registry: KernelRegistry,
  entries: readonly ClaimedEntry[],
  runId: string | null,
  background = false,
): Promise<AskResult<unknown>[]> {
  const results = await executeClaimedCalls(
    db,
    registry,
    entries,
    runId,
    background,
  );
  await retireHostedWaiters(
    repositoryQueries(db),
    entries
      .filter(
        (entry, index) =>
          entry.kind.hosted && results[index]!.status === "failed",
      )
      .map((entry) => ({ id: entry.ask.id, token: entry.ask.token })),
  );
  return results;
}

async function executeClaimedCalls(
  db: Database,
  registry: KernelRegistry,
  entries: readonly ClaimedEntry[],
  runId: string | null,
  background: boolean,
): Promise<AskResult<unknown>[]> {
  const q = repositoryQueries(db);
  const results: AskResult<unknown>[] = entries.map(() => ({
    status: "failed",
    error: new Error("Ask not run"),
  }));
  const ready: {
    index: number;
    cacheToken: string;
    route: IncludedAskRoute | null;
  }[] = [];
  const requesters = new Map<string, string | null>();
  const fundingRuns = new Map<string, string | null>();
  const sent = await runInAskDbGate(async () => {
    for (const [index, entry] of entries.entries()) {
      const target = { table: "Ask" as const, id: entry.ask.id };
      try {
        if (!entry.kind.produce)
          throw new Error(`Ask ${entry.kind.feature} declares no producer`);
        const {
          rows: [owner],
        } = await q.execute<{ runId: string | null }>(sql`
          SELECT coalesce(${runId}::uuid, (
            SELECT s."runId" FROM "AskScope" s JOIN "Run" r ON r.id=s."runId"
            WHERE s."askId"=${entry.ask.id}::uuid AND s."cancelledAt" IS NULL
              AND ${askRunCanProduce("r", sql`${entry.kind.runOwner ?? "running"}`)}
            ORDER BY (r.status=${"running"}) DESC, s."createdAt", s."runId" LIMIT 1
          )) AS "runId"`);
        const requester = owner?.runId ?? null;
        requesters.set(entry.ask.id, requester);
        const fundingRun =
          !entry.kind.runOwner &&
          (entry.kind.admit || entry.kind.admitRoute) &&
          requester
            ? await askFundingRun(db, runEntityId.parse(requester))
            : requester;
        fundingRuns.set(entry.ask.id, fundingRun);
        if (entry.kind.runOwner && !fundingRun) {
          results[index] = {
            status: "failed",
            error: await releaseRunOwnedClaim(db, entry.ask),
          };
          continue;
        }
        await entry.kind.admit?.(db, {
          runId: fundingRun,
          askId: entry.ask.id,
        });
        const route = entry.kind.admitRoute
          ? await entry.kind.admitRoute(db, entry.input, {
              runId: fundingRun,
              inputHash: entry.ask.inputHash,
            })
          : includedRouteOf(entry);
        const claim = await askResponseClaims.claim(entry.ask.inputHash);
        if (claim.kind === "hit") {
          const output = await (async () => {
            const replay = storedProduced.parse(JSON.parse(claim.value));
            return publishAnswer(
              db,
              registry,
              entry.kind,
              entry.ask,
              replay,
              requesters.get(entry.ask.id) ?? null,
              background || routineGate() ? "background" : "member",
            );
          })().catch(async (error: UnparsedError) => {
            if (!entry.kind.hosted) throw error;
            const contention = gateRefused(error);
            const deferred = await deferAnswerRecovery(
              db,
              entry.ask,
              error,
              !contention && invalidAnswerPublication(error)
                ? "invalid"
                : "cached",
            );
            results[index] = {
              status: "failed",
              error: contention ? (deferred ?? error) : error,
            };
          });
          if (output === undefined) continue;
          results[index] = {
            status: "answered",
            output: entry.kind.output.parse(output),
          };
          continue;
        }
        if (claim.kind === "busy")
          throw inFlight(
            "Another request holds this answer's call; no duplicate call was placed.",
            entry.kind.hosted ? Date.now() + CLAIM_LEASE_MS : 0,
          );
        ready.push({ index, cacheToken: claim.token, route });
      } catch (error) {
        if (entry.kind.runOwner) {
          const { rows } = await q.execute<{ waiting: boolean }>(sql`
            SELECT (${askRunPaused(sql`a`, sql`${entry.kind.runOwner}`)} OR ${askRunFinished(sql`a`)}) AS waiting
            FROM "Ask" a WHERE a.id = ${entry.ask.id}::uuid`);
          if (rows[0]?.waiting) {
            results[index] = {
              status: "failed",
              error: await releaseRunOwnedClaim(db, entry.ask),
            };
            continue;
          }
        }
        await settleFailure(
          q,
          target,
          entry.ask.token,
          entry.ask.attempts,
          error,
          entry.ask.wakeVersion,
        );
        results[index] = { status: "failed", error };
      }
    }
    if (!ready.length) return null;
    // One statement marks the batch sent before any request leaves.
    const marked = await q.execute<{ id: string }>(sql`
      UPDATE "Ask" a SET state = ${ASK.sent}, "sentAt" = now(), "includedRoute" = r.route, "waitCause" = NULL, executor = NULL
      FROM jsonb_to_recordset(${JSON.stringify(
        ready.map(({ index, route }) => ({
          id: entries[index]!.ask.id,
          token: entries[index]!.ask.token,
          route: noCostAskRoute(route),
          owner: fundingRuns.get(entries[index]!.ask.id) ?? null,
          run_mode: entries[index]!.kind.runOwner ?? null,
        })),
      )}::jsonb) AS r(id uuid, token uuid, route text, owner uuid, run_mode text)
      WHERE a.id = r.id AND a."claimToken" = r.token AND a.state = ${ASK.queued}
        AND a."claimDeadline" > now() AND a."cancelledAt" IS NULL
        AND (a."includedRoute" IS NULL OR a."includedRoute" = r.route)
        AND (r.run_mode IS NULL OR EXISTS (
          SELECT 1 FROM "Run" owner JOIN "AskScope" s ON s."runId"=owner.id
          WHERE owner.id = r.owner AND s."askId"=a.id AND s."cancelledAt" IS NULL
            AND ${notDeleted("owner")}
            AND ${askRunCanProduce("owner", sql`r.run_mode`)}
        ))
      RETURNING a.id`);
    return new Set(marked.rows.map((row) => row.id));
  });
  if (!sent) return results;
  // Producers can run concurrently. Their completed answers share the same
  // write gate, so start only one publication transaction from this batch at a time.
  await withBatchGateLimiter(() =>
    Promise.all(
      ready.map(async (sending) => {
        const { index, cacheToken, route } = sending;
        const entry = entries[index]!;
        const { ask, kind } = entry;
        if (!sent.has(ask.id)) {
          await askResponseClaims.release(ask.inputHash, cacheToken);
          if (kind.runOwner) {
            results[index] = {
              status: "failed",
              error: await releaseRunOwnedClaim(db, ask),
            };
            return;
          }
          // A declaration can change while an included replay is in backoff.
          // Its original uncertain send becomes unknown before any transport.
          const unavailable = await settleUnavailableRoute(
            db,
            ask,
            noCostAskRoute(route),
            registry,
          );
          if (unavailable) {
            results[index] = { status: "failed", error: unavailable };
            return;
          }
          results[index] = {
            status: "failed",
            error: inFlight("The ask's claim lapsed before it was sent."),
          };
          return;
        }
        const lapsed = new AbortController();
        /** Send the request and publish its answer; returns a failed request. */
        const send = async () => {
          const outcome = await runProduce(() =>
            kind.produce!(entry.input, {
              db,
              signal: lapsed.signal,
              ask: {
                id: ask.id,
                inputHash: ask.inputHash,
                promptVersion: kind.promptVersion,
              },
              runId: fundingRuns.get(ask.id) ?? null,
              attributedRunId: requesters.get(ask.id) ?? null,
              includedRoute: route,
            }),
          );
          let produced: Produced<unknown>;
          try {
            if (outcome.status === "failed") throw outcome.error;
            produced = {
              ...outcome.value,
              output: kind.output.parse(outcome.value.output),
              costMicros:
                outcome.value.costMicros === undefined
                  ? outcome.costMicros
                  : outcome.value.costMicros,
            };
          } catch (error) {
            return { error, outcome };
          }
          // Store the completed response before attempting database publication. A
          // database failure must never cause another paid request for this hash.
          const receipt = JSON.stringify(produced);
          const cacheAnswer = (token: string) =>
            askResponseClaims
              .publish(ask.inputHash, token, receipt)
              .catch(() => false);
          let cached = await cacheAnswer(cacheToken);
          try {
            const output = await runInBatchGate(() =>
              publishAnswer(
                db,
                registry,
                kind,
                ask,
                produced,
                requesters.get(ask.id) ?? null,
                background || routineGate() ? "background" : "member",
              ),
            );
            results[index] = { status: "answered", output };
          } catch (error) {
            if (kind.hosted) {
              const contention = gateRefused(error);
              const invalid = !contention && invalidAnswerPublication(error);
              if (contention && !cached) {
                // The original cache write may have timed out after committing or
                // lost its lease. Try to retain these same bytes before yielding.
                const receiptClaim = await askResponseClaims
                  .claim(ask.inputHash)
                  .catch(() => null);
                cached =
                  receiptClaim?.kind === "hit" ||
                  (await cacheAnswer(
                    receiptClaim?.kind === "claimed"
                      ? receiptClaim.token
                      : cacheToken,
                  ));
              }
              const deferred = await deferAnswerRecovery(
                db,
                ask,
                error,
                invalid ? "invalid" : cached ? "cached" : "unknown",
              );
              results[index] = {
                status: "failed",
                error: contention && cached ? (deferred ?? error) : error,
                uncertain: !cached && !invalid,
              };
              return null;
            }
            if (!cached) {
              await settleSent(
                db,
                registry,
                ask,
                error,
                { unsent: null, rejected: null },
                kind.hosted ?? false,
              );
            } else {
              await q.execute(sql`
          UPDATE "Ask" SET state = ${ASK.queued},
            "sentAt" = NULL,
            "claimToken" = NULL, "claimDeadline" = NULL,
            "availableAt" = now() + interval '1 second', "lastError" = ${rawError(error)}
          WHERE id = ${ask.id}::uuid AND "claimToken" = ${ask.token}::uuid`);
              await wakeAtDeadline(
                db,
                new Date(Date.now() + 1_000),
                "kernel.ask-requeue",
              );
            }
            results[index] = {
              status: "failed",
              error,
              uncertain: !cached,
            };
          }
          return null;
        };
        // Both leases are held while the request is sent and its answer is
        // published. A failed request leaves them before it is settled. Once
        // both renewals have settled, one that returned false aborts the signal
        // with ClaimLapsedError, as a Pass claim's does; a rejected one does not.
        // Nothing aborts the request, which is still billed.
        const renew = call(async () => {
          const leases = await Promise.allSettled([
            renewClaim(q, { table: "Ask", id: ask.id }, ask.token),
            askResponseClaims.renew(ask.inputHash, cacheToken),
          ]);
          if (
            leases.some((lease) => lease.status === "fulfilled" && !lease.value)
          )
            lapsed.abort(new ClaimLapsedError());
        });
        const failed = await runEffect(
          leased(RENEW_EVERY_MS, renew, call(send)),
        );
        if (!failed) return;
        const { error, outcome } = failed;
        await askResponseClaims
          .release(ask.inputHash, cacheToken)
          // SILENT: an unreleased cache claim lapses on its own lease.
          .catch(() => undefined);
        await runInBatchGate(() =>
          settleSent(
            db,
            registry,
            ask,
            error,
            outcome.status === "failed"
              ? outcome
              : { unsent: null, rejected: null },
            kind.hosted ?? false,
          ),
        );
        const rejected =
          outcome.status === "failed" &&
          !kind.hosted &&
          rejectsContent(outcome.rejected)
            ? outcome.rejected
            : null;
        results[index] = {
          status: "failed",
          error:
            rejected instanceof Error
              ? new AskRejectedError(
                  `The ${kind.feature} request is not sent again: ${rejected.message}`,
                  { cause: error },
                )
              : error,
          uncertain: !(
            outcome.status === "failed" &&
            (outcome.unsent || outcome.rejected)
          ),
        };
      }),
    ),
  );
  return results;
}

/**
 * The execution wrapper for a producer call made in line: returns the
 * committed Answer's output, or places the call once under the kernel's
 * claims. Throws a wait (`WorkDeferredError`) while another worker holds the
 * call or funding refuses it, and {@link AskUnknownError} for an ask whose
 * outcome is unknown.
 */
export async function withAsk<I, O>(
  db: Database,
  registry: KernelRegistry,
  kind: AskKind<I, O>,
  input: I,
  options: AskWaiters = {},
): Promise<O> {
  if (kind.hosted && !options.pass && !options.runId)
    throw new KernelContractError(
      "A hosted Ask must name its waiting Pass or Run",
    );
  const writableDb = await repositoryWritableDatabase(db);
  const untyped: AskKind = kind;
  const q = repositoryQueries(writableDb);
  const envelope = askEnvelope(untyped, input);
  const inputHash = await inputHashOf(envelope);
  const prepared = await runInAskDbGate(async () => {
    let row: AskRow | undefined;
    try {
      row = await fileAsk(writableDb, untyped, envelope, inputHash, options);
      const known = await readAnswerOutput(q, inputHash);
      if (known !== undefined)
        return { kind: "answered" as const, value: kind.output.parse(known) };
      if (row.cancelled)
        throw new AskAbandonedError(
          kind.hosted && hostedTurnRetired(row.lastError)
            ? "The Run's model turn was retired before its answer could publish."
            : `A member gave up on the ${kind.feature} answer for ${inputHash}.`,
        );
      if (settledWithoutAnswer(row.lastError))
        throw new AskExhaustedError(
          `The ${kind.feature} answer could not be obtained.`,
        );
      if (row.state === "answered") {
        const settled = await readAnswerOutput(q, inputHash);
        if (settled !== undefined)
          return {
            kind: "answered" as const,
            value: kind.output.parse(settled),
          };
      }
      if (row.state === "sent" && row.lapsed) {
        await expireAsks(writableDb, registry);
        row = await fileAsk(writableDb, untyped, envelope, inputHash, options);
        const settled = await readAnswerOutput(q, inputHash);
        if (settled !== undefined)
          return {
            kind: "answered" as const,
            value: kind.output.parse(settled),
          };
      }
      if (row.state === "unknown" || (row.state === "sent" && row.lapsed))
        throw new AskUnknownError(
          `The ${kind.feature} call for ${inputHash} went out and its outcome is unknown.`,
          inputHash,
        );
      if (
        kind.hosted &&
        row.state === "sent" &&
        row.waitCause === kernelWaitCause.enum.in_flight &&
        row.claimDeadline
      )
        throw new HostedAnswerPublicationWait(new Date(row.claimDeadline));
      if (row.state === "sent")
        throw inFlight(
          "Another worker is placing this call; no duplicate call was placed.",
          kind.hosted && row.claimDeadline ? Date.parse(row.claimDeadline) : 0,
        );
      const rejection =
        row.attempts >= row.maxAttempts && !kind.hosted
          ? storedContentRejection(row.lastError)
          : null;
      if (rejection)
        throw new AskRejectedError(
          `The ${kind.feature} request is not sent again: ${rejection}`,
        );
      if (row.attempts >= row.maxAttempts)
        throw new AskExhaustedError(
          `The ${kind.feature} call for ${inputHash} spent its ${row.maxAttempts} attempts.${row.lastError ? ` Last error: ${row.lastError}` : ""}`,
        );
      if (row.waitCause === "funding" && new Date(row.availableAt) > new Date())
        throw new WorkDeferredError(
          "The model Ask waits for funding",
          new Date(row.availableAt),
          "ai_funding_window",
        );
      const held = await claimAsk(
        writableDb,
        row.id,
        kind.claimLimit,
        kind.runOwner,
        { allowUndeclaredWait: kind.hosted },
      );
      if (!held) {
        const waiting = new Date(row.availableAt) > new Date();
        const message = waiting
          ? `The ${kind.feature} call waits until ${row.availableAt}${row.waitCause ? ` for ${row.waitCause}` : " before its next try"}; no call was placed.`
          : `Another request holds this ask${kind.claimLimit ? " or its claim partition is full" : ""}; no duplicate call was placed.`;
        // Preserve a declared wait's exact deadline instead of inflating it to a full claim lease.
        if (waiting && row.waitCause && !row.claimDeadline) {
          throw new WorkDeferredError(
            message,
            new Date(row.availableAt),
            kind.hosted
              ? "provider_capacity"
              : row.waitCause === "rate_limit"
                ? "rate_limit"
                : "provider_capacity",
          );
        }
        throw inFlight(
          message,
          kind.hosted
            ? Math.max(
                row.claimDeadline
                  ? Date.parse(row.claimDeadline)
                  : Date.now() + CLAIM_LEASE_MS,
                Date.parse(row.availableAt) || 0,
              )
            : 0,
        );
      }
      // Another caller's failed try may have retired the waiters this call
      // restored before its claim; holding the claim now, restore them again so
      // an outcome of this send reaches its Run and Pass.
      if (kind.hosted) await recordWaiters(q, untyped, row.id, options);
      return { kind: "claimed" as const, row, claimed: held };
    } catch (error) {
      // On a pool handle `ensureAsk` may already have committed a queued Ask
      // and its waiter, which the runner claims; a failure before this call's
      // own claim leaves it to the runner.
      if (runnerOwned(untyped, options)) await wakeAfterCommit(writableDb);
      if (kind.hosted && row && !(error instanceof WorkDeferredError))
        await retireHostedWaiters(q, [{ id: row.id, token: null }])
          // SILENT: a Run that finishes retires its hosted Asks; the caller's error wins.
          .catch(() => undefined);
      throw error;
    }
  });
  if (prepared.kind === "answered") {
    options.onStoredAnswer?.();
    return prepared.value;
  }
  const { row, claimed } = prepared;
  const [result] = await executeClaimed(
    writableDb,
    registry,
    [
      {
        kind: untyped,
        input: envelope.input,
        ask: {
          id: row.id,
          inputHash,
          feature: kind.feature,
          input: envelope,
          attempts: claimed.attempts,
          wakeVersion: claimed.wakeVersion,
          deadline: claimed.deadline,
          token: claimed.token,
          maxAttempts: row.maxAttempts,
        },
      },
    ],
    options.runId ?? null,
  );
  if (result!.status === "answered") return kind.output.parse(result!.output);
  if (options.waitForUnknown && result!.uncertain)
    throw new AskUnknownError(
      `The ${kind.feature} call for ${inputHash} went out and its outcome is unknown.`,
      inputHash,
      { cause: result!.error },
    );
  throw result!.error;
}

/** Queued asks with a waiting scope, run by the background runner. */
export async function runQueuedAsks(
  db: Database,
  registry: KernelRegistry,
  limit: number,
  fairState?: FairShareState,
): Promise<number> {
  const claimed = await claimAsks(db, runnerAskKinds(registry), limit, {
    fairState,
  });
  if (!claimed.length) return 0;
  const entries: ClaimedEntry[] = [];
  const claimedProducers: (() => Promise<void>)[] = [];
  for (const ask of claimed) {
    const kind = registry.asks.get(ask.feature)!;
    const envelope = z
      .object({ input: z.unknown(), promptVersion: z.string() })
      .parse(ask.input);
    if (kind.executeClaim) {
      claimedProducers.push(async () => {
        try {
          await kind.executeClaim!(db, kind.input.parse(envelope.input), ask);
        } catch (error) {
          const q = repositoryQueries(db);
          // Sent attempts keep their transport fence for the expiry owner.
          const sent = await q.execute<{ id: string }>(sql`
            UPDATE "Ask" SET "claimDeadline" = now()
            WHERE id = ${ask.id}::uuid AND "claimToken" = ${ask.token}::uuid
              AND state = ${ASK.sent} AND "cancelledAt" IS NULL RETURNING id`);
          if (sent.rows.length) {
            await wakeAfterCommit(db);
            return;
          }
          await repositoryTransactionDatabase(db, async (tx) => {
            const query = repositoryQueries(tx);
            const failure = await settleFailure(
              query,
              { table: "Ask", id: ask.id },
              ask.token,
              ask.attempts,
              error,
              ask.wakeVersion,
            );
            if (
              kind.exhausted &&
              ask.attempts + 1 >= kind.maxAttempts &&
              (failure.kind === "isolated" || failure.kind === "failed")
            ) {
              const { rows } = await query.execute<{ id: string }>(sql`
                SELECT id FROM "Ask" WHERE id = ${ask.id}::uuid
                  AND "cancelledAt" IS NULL AND attempts >= "maxAttempts"`);
              if (rows.length) await kind.exhausted(tx, ask.id);
            }
          });
        }
      });
      continue;
    }
    if (envelope.promptVersion !== kind.promptVersion) {
      const originalKind = { ...kind, promptVersion: envelope.promptVersion };
      const q = repositoryQueries(db);
      const [retained] = await q
        .select({ output: answer.output })
        .from(answer)
        .where(sql`${answer.inputHash} = ${ask.inputHash}`);
      if (retained) {
        await commitAnswer(
          db,
          registry,
          originalKind,
          ask,
          retained,
          null,
          "background",
          ask.token,
        );
        continue;
      }
      const cached = await askResponseClaims.claim(ask.inputHash);
      if (cached.kind === "hit") {
        await commitAnswer(
          db,
          registry,
          originalKind,
          ask,
          storedProduced.parse(JSON.parse(cached.value)),
          null,
          "background",
          ask.token,
        );
        continue;
      }
      if (cached.kind === "busy") {
        await settleFailure(
          q,
          { table: "Ask", id: ask.id },
          ask.token,
          ask.attempts,
          inFlight("Another request holds this answer's call."),
          ask.wakeVersion,
        );
        continue;
      }
      await askResponseClaims.release(ask.inputHash, cached.token);
      const moved = await repositoryTransactionDatabase(db, async (tx) => {
        const lane = askGateLane(registry, kind);
        await enterHouseholdGate(tx, "member", undefined, lane);
        const q = repositoryQueries(tx);
        const retired = await q.execute<{ id: string }>(sql`
          UPDATE "Ask" SET "cancelledAt" = now(), "claimToken" = NULL, "claimDeadline" = NULL,
            "lastError" = ${`Prompt version changed from ${envelope.promptVersion} to ${kind.promptVersion}; request re-keyed`}
          WHERE id = ${ask.id}::uuid AND "claimToken" = ${ask.token}::uuid
            AND "claimDeadline" > now() AND "cancelledAt" IS NULL
            AND state = ${ASK.queued} AND attempts = 0 AND "sentAt" IS NULL
          RETURNING id`);
        if (!retired.rows.length) return false;
        const nextEnvelope = askEnvelope(kind, envelope.input);
        const nextHash = await inputHashOf(nextEnvelope);
        const next = await ensureAsk(q, kind, nextEnvelope, nextHash, {});
        await q.execute(sql`INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId", receipt, sequence, "cancelledAt")
          SELECT ${next.id}::uuid, "scopeKind", "scopeKey", "runId", receipt, sequence, "cancelledAt" FROM "AskScope" WHERE "askId" = ${ask.id}::uuid
          ON CONFLICT ("askId", "scopeKind", "scopeKey") DO UPDATE
          SET "runId" = excluded."runId", receipt = excluded.receipt,
            sequence = excluded.sequence, "cancelledAt" = excluded."cancelledAt"
          WHERE coalesce(excluded.sequence, 0) > coalesce("AskScope".sequence, 0)`);
        await recordAnswerReceipts(q, next.id, nextHash);
        // Fence a scope that loaded the old obligation while its waiters move.
        const dirtied = await markDirty(q, registry, {
          keys: [answerKey(ask.inputHash)],
          discovers: await waitingScopes(q, next.id),
          reason: "ask-rekeyed",
        });
        if (dirtied.count) await wakeAfterCommit(tx, dirtied);
        return true;
      });
      if (!moved)
        entries.push({
          kind: originalKind,
          input: envelope.input,
          ask: { ...ask, maxAttempts: kind.maxAttempts },
        });
      continue;
    }
    entries.push({
      kind,
      input: envelope.input,
      ask: { ...ask, maxAttempts: kind.maxAttempts },
    });
  }
  await withBatchGateLimiter(() =>
    Promise.all([
      executeClaimed(db, registry, entries, null, true),
      ...claimedProducers.map((execute) => execute()),
    ]),
  );
  return claimed.length;
}
