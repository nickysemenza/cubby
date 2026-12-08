import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { createLogger } from "@cubby/worker-tracing";
import { sql } from "drizzle-orm";
import type { z } from "zod";

import { mapConcurrently } from "~/lib/concurrency-limiter";
import type { UnparsedError } from "~/lib/error-utils";
import { askResponseClaims } from "~/server/ai/response-cache";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  CLOUD_IMAGE_ATTEMPT_STARTED_EVENT,
  CLOUD_IMAGE_PROVIDER_REQUESTED_EVENT,
  CLOUD_IMAGE_UNSENT_RELEASE_FEATURES,
  IMAGE_PROCESS_ASK_FEATURE,
} from "~/server/domains/image-processing/repo/processor-policy";
import { isHouseholdGateRefusal } from "~/server/errors/db-errors";
import {
  askRecoveryPolicies,
  askStuckSql,
  finalAskRetry,
  settledWithoutAnswer,
  terminalAskError,
  terminalAskRecovery,
  terminalAskRecoveryAt,
} from "~/server/kernel/ask-rejection";
import { claimWork } from "~/server/kernel/work-state";

import {
  commitAnswer,
  deferAnswerRecovery,
  IN_FLIGHT_WAIT_MS,
  invalidAnswerPublication,
  settleUncertainSends,
  storedProduced,
  wakeWaitingRunActorsAndPasses,
} from "./ask-publish";
import {
  publishUnknownAsks,
  unknownAskScope,
  withdrawUnknownAsks,
} from "./ask-retry-publication";
import { CLAIM_LEASE_MS, rawError } from "./claim";
import { kernelSliceExpired, touchDrainWork } from "./context";
import type { ScopeRef } from "./define";
import { scopesReadingSql } from "./dependents";
import { markDirty } from "./dirty";
import {
  enterHouseholdGate,
  enterWriteTransaction,
  type GateLane,
} from "./gate";
import { answerKey } from "./keys";
import { askGateLane, type KernelRegistry } from "./registry";
import { ASK } from "./vocab";
import { wakeAfterCommit, wakeAtDeadline } from "./wake";

const log = createLogger("kernel.ask");

/**
 * A lapsed send's own cause. It replaces an earlier attempt's error (a
 * pre-send refusal that requeued the Ask), which did not make it unknown.
 */
const LAPSED_SEND_ERROR = rawError(
  new Error(
    "The worker's claim lapsed while the call was sent; whether its request left is unknown",
  ),
);

type TerminalAsk = {
  id: string;
  inputHash: string;
  feature: string;
  state: string;
  promptVersion: string;
  lastError: string | null;
  token: string | null;
};

/**
 * Recover the retained answer before ending an owed call. The response cache
 * lease fences the recovery read, then the household gate and Ask row fence
 * each settlement against newer sends. This path never places a provider call.
 */
async function recoverTerminalAsks(
  db: Database,
  registry: KernelRegistry,
  rows: readonly TerminalAsk[],
) {
  if (!rows.length) return false;
  const recovery = askRecoveryPolicies(registry.asks.values());

  let settled = false;
  let cacheWake = Infinity;
  let checked = 0;
  const limit = Math.min(rows.length, 64);
  while (checked < limit && !kernelSliceExpired()) {
    // Finish publishing each bounded group of cache reads before taking more.
    const batch = (
      await mapConcurrently(
        rows.slice(checked, Math.min(checked + 8, limit)),
        4,
        async (row) => {
          if (kernelSliceExpired()) return null;
          try {
            return { row, claim: await askResponseClaims.claim(row.inputHash) };
          } catch {
            // Preserve the question if cache recovery was unavailable.
            return { row, claim: { kind: "busy" as const } };
          }
        },
      )
    ).filter((entry) => entry !== null);
    if (!batch.length) break;
    checked += batch.length;
    try {
      const published = await repositoryTransactionDatabase(db, async (tx) => {
        const out = repositoryQueries(tx);
        await enterWriteTransaction(out, {
          lane: "money",
          mode: "background",
          nonblockingGate: true,
        });
        const ready = batch.filter(({ claim }) => claim.kind !== "busy");
        const waiting = batch.filter(({ claim }) => claim.kind === "busy");
        const { rows: locked } = await out.execute<{
          id: string;
          answered: boolean;
          providerOutcome: boolean;
        }>(sql`
        SELECT a.id, (a.state = ${ASK.unknown} OR ${finalAskRetry(sql`a`, recovery)}) AS "providerOutcome", EXISTS (SELECT FROM "Answer" ans WHERE ans."inputHash" = a."inputHash") AS answered
        FROM "Ask" a
        JOIN jsonb_to_recordset(${JSON.stringify(batch.map(({ row }) => ({ id: row.id, token: row.token })))}::jsonb)
          AS chosen(id uuid, token uuid) ON a.id = chosen.id
        WHERE ${terminalAskRecovery(sql`a`, recovery)} AND ${terminalAskRecoveryAt(sql`a`)} <= now() AND a."claimToken" IS NOT DISTINCT FROM chosen.token
        ORDER BY a.id FOR UPDATE OF a`);
        const eligible = new Set(locked.map(({ id }) => id));
        const unknownOutcomes = new Set(
          locked.filter((row) => row.providerOutcome).map((row) => row.id),
        );
        const retained = locked
          .filter(({ answered }) => answered)
          .map(({ id }) => id);
        if (retained.length) {
          await out.execute(sql`
          UPDATE "Ask" SET state = ${ASK.answered}, "answeredAt" = now(),
            "claimToken" = NULL, "claimDeadline" = NULL, "waitCause" = NULL, "lastError" = NULL
          WHERE id = ANY(${uuidArrayParam(retained)})
        `);
          await withdrawUnknownAsks(tx, retained);
          await wakeWaitingRunActorsAndPasses(tx, retained);
          for (const id of retained) eligible.delete(id);
        }
        if (waiting.length) {
          const { rows } = await out.execute<{ wakeMs: string }>(sql`
          UPDATE "Ask" SET "waitCause" = ${"in_flight"},
            "updatedAt" = now(), "availableAt" = now() + make_interval(secs => CASE
              WHEN "waitCause" = ${"in_flight"} AND isfinite("availableAt")
                THEN least(1800, greatest(15, 2 * extract(epoch FROM "availableAt" - "updatedAt")))
              ELSE 15 END)
          WHERE id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(waiting.filter(({ row }) => eligible.has(row.id)).map(({ row }) => row.id))}::jsonb))
          RETURNING extract(epoch FROM "availableAt" AT TIME ZONE 'UTC') * 1000 AS "wakeMs"`);
          cacheWake = Math.min(
            cacheWake,
            ...rows.map(({ wakeMs }) => Number(wakeMs)),
          );
        }
        const failures: {
          id: string;
          error: string;
          providerOutcome: boolean;
        }[] = [];
        for (const { row, claim } of ready) {
          if (!eligible.has(row.id)) continue;
          const kind = registry.asks.get(row.feature);
          let cached: z.infer<typeof storedProduced> | undefined;
          if (kind && claim.kind === "hit") {
            try {
              const value = storedProduced.parse(JSON.parse(claim.value));
              if (kind.output.safeParse(value.output).success) cached = value;
            } catch {
              // SILENT: A corrupt cache entry falls through to terminal settlement with the Ask's recorded error.
            }
          }
          if (kind && cached) {
            const token = crypto.randomUUID();
            await out.execute(sql`
            UPDATE "Ask" SET "claimToken" = ${token}::uuid,
              "claimDeadline" = now() + make_interval(secs => ${CLAIM_LEASE_MS / 1000})
            WHERE id = ${row.id}::uuid`);
            await commitAnswer(
              tx,
              registry,
              { ...kind, promptVersion: row.promptVersion },
              row,
              cached,
              null,
              "background",
              token,
            );
            continue;
          }
          failures.push({
            id: row.id,
            providerOutcome: unknownOutcomes.has(row.id),
            error: terminalAskError(
              row.state === askState.enum.sent
                ? LAPSED_SEND_ERROR
                : (row.lastError ??
                    rawError(
                      new Error(
                        "The Ask ended before its answer could be obtained.",
                      ),
                    )),
            ),
          });
        }
        if (failures.length) {
          const { rows: ended } = await out.execute<{
            id: string;
            inputHash: string;
            feature: string;
            providerOutcome: boolean;
          }>(sql`
          UPDATE "Ask" a SET state = ${ASK.queued}, "lastError" = failed.error,
            "claimToken" = NULL, "claimDeadline" = NULL, "waitCause" = NULL,
            "availableAt" = 'infinity', "includedRoute" = NULL, executor = NULL
          FROM jsonb_to_recordset(${JSON.stringify(failures)}::jsonb) AS failed(id uuid, error text, "providerOutcome" boolean)
          WHERE a.id = failed.id RETURNING a.id, a."inputHash", a.feature, failed."providerOutcome"`);
          const ids = ended.map(({ id }) => id);
          for (const row of ended)
            await registry.asks
              .get(row.feature)
              ?.exhausted?.(
                tx,
                row.id,
                row.providerOutcome ? "provider_outcome_unknown" : undefined,
              );
          await withdrawUnknownAsks(tx, ids);
          const keys = ended.map(({ inputHash }) => answerKey(inputHash));
          const { rows: settledScopes } = !ended.length
            ? { rows: [] }
            : await out.execute<ScopeRef>(sql`
          SELECT DISTINCT s."scopeKind" AS kind, s."scopeKey" AS key
          FROM (${sql.join(
            ended.map(
              ({ inputHash }) => sql`
            SELECT reader.kind, reader.key, ${inputHash}::text AS hash
            FROM (${scopesReadingSql(registry.reconcilers.values(), [answerKey(inputHash)])}) reader`,
            ),
            sql` UNION ALL `,
          )}) reader
          JOIN "ScopeState" s ON (s."scopeKind", s."scopeKey") = (reader.kind, reader.key)
          WHERE s."mergedIntoKey" IS NOT NULL OR NOT s.gaps @> jsonb_build_array(
            jsonb_build_object('inputHash', reader.hash))
        `);
          // Dirty the readers to fence in-flight loads. Wake only scopes whose
          // published question still depends on the terminal outcome.
          const dirtied = await markDirty(out, registry, {
            keys,
            excludes: settledScopes,
            reason: "ask-producer-settled",
            routine: true,
          });
          if (dirtied.count) await wakeAfterCommit(tx, dirtied);
          await wakeWaitingRunActorsAndPasses(tx, ids);
        }
        return locked.length > 0;
      });
      settled ||= published;
    } finally {
      await mapConcurrently(batch, 4, async ({ row, claim }) => {
        if (claim.kind === "claimed")
          await askResponseClaims
            .release(row.inputHash, claim.token)
            .catch((error: unknown) =>
              log.error("Ask recovery cache release deferred to lease expiry", {
                error: rawError(error),
              }),
            );
      });
    }
  }
  const remaining = rows[checked];
  if (remaining && (settled || kernelSliceExpired()))
    touchDrainWork("ask", "", remaining.id);
  if (Number.isFinite(cacheWake))
    await wakeAtDeadline(
      db,
      new Date(cacheWake),
      "kernel.ask-terminal-recovery",
    );
  return settled;
}

/**
 * Claim expiry for asks: a `sent` ask whose claim lapsed becomes `answered`
 * when its Answer committed, retries a pinned included route, or becomes
 * `unknown`. Its waiting scopes rerun. The existing expiry scan also tells
 * the runner whether a stuck Ask may need its automatic retry.
 */
export async function expireAsks(
  db: Database,
  registry: KernelRegistry,
): Promise<boolean> {
  const recovery = askRecoveryPolicies(registry.asks.values());
  const expiredPinned = sql`a.state = ${ASK.unknown} AND a."includedRoute" IS NOT NULL
    AND ${claimWork.unleased.sql(sql`a`)}`;
  const [work] = (
    await repositoryQueries(db).execute<{
      lapsed: {
        id: string;
        inputHash: string;
        feature: string;
        promptVersion: string;
        hosted: boolean;
        token: string | null;
        waitCause: string | null;
        lastError: string | null;
      }[];
      terminal: TerminalAsk[];
      expiredPinned: boolean;
      retryCandidates: boolean;
    }>(sql`
    SELECT coalesce((SELECT jsonb_agg(to_jsonb(lapsed)) FROM (
      SELECT id, "inputHash", feature, "promptVersion", hosted, "claimToken" AS token, "waitCause", "lastError" FROM "Ask"
      WHERE state = ${ASK.sent} AND "claimDeadline" <= now() AND "cancelledAt" IS NULL
        AND NOT (${terminalAskRecovery(sql`"Ask"`, recovery)})
      ORDER BY "claimDeadline", id LIMIT 64
    ) lapsed), '[]'::jsonb) AS lapsed,
    coalesce((SELECT jsonb_agg(to_jsonb(terminal) ORDER BY terminal.id) FROM (
      SELECT a.id, a."inputHash", a.feature, a.state, a."promptVersion", a."lastError", a."claimToken" AS token
      FROM "Ask" a WHERE ${terminalAskRecovery(sql`a`, recovery)}
        AND ${terminalAskRecoveryAt(sql`a`)} <= now()
      ORDER BY a.id LIMIT 65
    ) terminal), '[]'::jsonb) AS terminal,
    EXISTS (SELECT FROM "Ask" a WHERE a."cancelledAt" IS NULL
      AND NOT (${terminalAskRecovery(sql`a`, recovery)}) AND ${expiredPinned}) AS "expiredPinned",
    EXISTS (SELECT FROM "Ask" a WHERE (${askStuckSql(sql`a`)})
      AND a."includedRoute" IS NULL
      AND NOT (${terminalAskRecovery(sql`a`, recovery)} AND ${terminalAskRecoveryAt(sql`a`)} <= now())
      AND ${claimWork.unleased.sql(sql`a`)}) AS "retryCandidates"`)
  ).rows;
  const retired = await recoverTerminalAsks(
    db,
    registry,
    work?.terminal ?? [],
  ).catch(async (error: unknown) => {
    log.error("Ask terminal settlement deferred", { error: rawError(error) });
    await wakeAtDeadline(
      db,
      new Date(Date.now() + IN_FLIGHT_WAIT_MS),
      "kernel.ask-terminal-recovery",
    );
    return false;
  });
  const inspected: NonNullable<typeof work>["lapsed"] = [];
  let publishedCached = false;
  for (const row of work?.lapsed ?? []) {
    if (kernelSliceExpired()) {
      touchDrainWork("ask", "", row.id);
      break;
    }
    inspected.push(row);
    const kind = registry.asks.get(row.feature);
    if (!kind || kind.executeClaim || settledWithoutAnswer(row.lastError))
      continue;
    let cached = false;
    try {
      const receipt = await askResponseClaims.claim(row.inputHash);
      cached = receipt.kind === "hit";
      if (receipt.kind === "hit") {
        const committed = await commitAnswer(
          db,
          registry,
          { ...kind, promptVersion: row.promptVersion },
          row,
          storedProduced.parse(JSON.parse(receipt.value)),
          null,
          "background",
        );
        if (committed) publishedCached = true;
      } else if (receipt.kind === "claimed")
        await askResponseClaims.release(row.inputHash, receipt.token);
    } catch (error) {
      const outcome =
        cached && invalidAnswerPublication(error)
          ? "invalid"
          : cached || row.waitCause === kernelWaitCause.enum.in_flight
            ? "cached"
            : "unknown";
      // A failed cache or publication read belongs to this row. Other
      // expired Asks can still settle even if this row cannot advance.
      await deferAnswerRecovery(db, row, error, outcome, true).catch(
        (failure: UnparsedError) => {
          log.error("Ask recovery could not record its retry", {
            error: rawError(failure),
          });
        },
      );
    }
  }
  const inspectedByLane = new Map<GateLane, typeof inspected>();
  for (const row of inspected) {
    const kind = registry.asks.get(row.feature);
    const lane: GateLane = kind ? askGateLane(registry, kind) : "money";
    const group = inspectedByLane.get(lane) ?? [];
    group.push(row);
    inspectedByLane.set(lane, group);
  }
  if (work?.expiredPinned && !inspectedByLane.has("money")) {
    inspectedByLane.set("money", []);
  }
  let expired = false;
  for (const [lane, laneRows] of inspectedByLane) {
    const includePinned = lane === "money" && Boolean(work?.expiredPinned);
    if (!laneRows.length && !includePinned) continue;
    const laneSettled = await repositoryTransactionDatabase(db, async (tx) => {
      await enterHouseholdGate(tx, "background", undefined, lane);
      const releasedUnsent =
        lane === "media" && laneRows.length
          ? await releaseUnsentCloudImageAsks(
              tx,
              laneRows.map(({ id }) => id),
              recovery,
            )
          : false;
      const uncertainSettled = await settleUncertainSends(
        tx,
        registry,
        sql`NOT (${terminalAskRecovery(sql`a`, recovery)}) AND (
          ${
            laneRows.length
              ? sql`(a.id = ANY(${uuidArrayParam(laneRows.map(({ id }) => id))})
                  AND a.state = ${ASK.sent} AND a."claimDeadline" <= now())`
              : sql`false`
          }
          ${includePinned ? sql`OR (${expiredPinned})` : sql``}
        )`,
        LAPSED_SEND_ERROR,
      );
      return releasedUnsent || uncertainSettled;
    }).catch(async (error: UnparsedError) => {
      if (!isHouseholdGateRefusal(error)) throw error;
      const hosted = laneRows.filter((row) => row.hosted);
      if (!hosted.length) return false;
      await mapConcurrently(hosted, 4, async (row) => {
        await deferAnswerRecovery(
          db,
          row,
          error,
          row.waitCause === kernelWaitCause.enum.in_flight
            ? "cached"
            : "unknown",
          true,
        ).catch((failure: UnparsedError) => {
          log.error("Ask recovery could not record its retry", {
            error: rawError(failure),
          });
        });
      });
      return false;
    });
    expired ||= laneSettled;
  }
  if (work?.retryCandidates)
    await publishUnknownAsks(
      db,
      sql`NOT EXISTS (
    SELECT 1 FROM "ScopeState" s WHERE s."scopeKind" = ${unknownAskScope} AND s."scopeKey" = a.id::text
  )`,
    );
  return (
    retired || publishedCached || expired || work?.retryCandidates === true
  );
}

/**
 * Release lapsed cloud image claims only when positive, per-attempt-token
 * evidence proves no provider request left: a start record, no request record,
 * and no AiUsage row for that attempt token. Pre-protocol claims (no start
 * record) and device image Asks are explicitly excluded and stay on the
 * existing uncertain-send path. Locks Ask before ImageProcessingJob.
 */
async function releaseUnsentCloudImageAsks(
  tx: Database,
  askIds: readonly string[],
  recovery: ReturnType<typeof askRecoveryPolicies>,
): Promise<boolean> {
  if (!askIds.length) return false;
  const q = repositoryQueries(tx);
  const receiptIdExpr = sql`CASE WHEN a.feature = ANY(${textArrayParam(CLOUD_IMAGE_UNSENT_RELEASE_FEATURES)})
    AND (a.input->'input'->>'receiptId') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    THEN (a.input->'input'->>'receiptId')::uuid END`;
  const released = await q.execute<{
    id: string;
    token: string;
    receiptId: string;
  }>(sql`
    WITH locked_asks AS (
      SELECT a.id, a."claimToken" AS token, ${receiptIdExpr} AS "receiptId"
      FROM "Ask" a
      WHERE a.id = ANY(${uuidArrayParam(askIds)})
        AND a.feature = ANY(${textArrayParam(CLOUD_IMAGE_UNSENT_RELEASE_FEATURES)})
        AND a.state = ${ASK.sent}
        AND a."claimDeadline" <= now()
        AND a."cancelledAt" IS NULL
        AND a."claimToken" IS NOT NULL
        AND NOT (${terminalAskRecovery(sql`a`, recovery)})
        AND NOT EXISTS (SELECT 1 FROM "Answer" ans WHERE ans."inputHash" = a."inputHash")
        AND (${receiptIdExpr}) IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "ImageProcessingEvent" started
          WHERE started."jobId" = ${receiptIdExpr}
            AND started.event = ${CLOUD_IMAGE_ATTEMPT_STARTED_EVENT}
            AND started."eventKey" = a."claimToken"::text || ':cloud-attempt-started'
        )
        AND NOT EXISTS (
          SELECT 1 FROM "ImageProcessingEvent" requested
          WHERE requested."jobId" = ${receiptIdExpr}
            AND requested.event = ${CLOUD_IMAGE_PROVIDER_REQUESTED_EVENT}
            AND requested."eventKey" = a."claimToken"::text || ':cloud-provider-requested'
        )
        AND NOT EXISTS (
          SELECT 1 FROM "AiUsage" u
          WHERE u."jobKind" = 'image_processing_attempt'
            AND u."jobId" = a."claimToken"::text
        )
      ORDER BY a.id
      FOR UPDATE OF a
    ), updated_asks AS (
      UPDATE "Ask" a SET
        state = ${ASK.queued},
        "sentAt" = NULL,
        "claimToken" = NULL,
        "claimDeadline" = NULL,
        "waitCause" = NULL,
        "availableAt" = now(),
        executor = CASE WHEN a.feature = ${IMAGE_PROCESS_ASK_FEATURE} THEN NULL ELSE a.executor END,
        "updatedAt" = now()
      FROM locked_asks l
      WHERE a.id = l.id
      RETURNING a.id, l.token, l."receiptId"
    )
    SELECT id, token, "receiptId" FROM updated_asks`);
  if (!released.rows.length) return false;
  await q.execute(sql`
    WITH targets AS (
      SELECT r."receiptId", r.token
      FROM jsonb_to_recordset(${JSON.stringify(
        released.rows.map((row) => ({
          receiptId: row.receiptId,
          token: row.token,
        })),
      )}::jsonb) AS r("receiptId" uuid, token uuid)
    ), locked_jobs AS (
      SELECT j.id, t.token
      FROM "ImageProcessingJob" j
      JOIN targets t ON j.id = t."receiptId" AND j."attemptId" = t.token
      WHERE j.state = ${imageProcessingJobState.enum.pending}
      ORDER BY j.id
      FOR UPDATE OF j
    ), updated_jobs AS (
      UPDATE "ImageProcessingJob" j SET
        "leaseUntil" = NULL,
        "waitReason" = NULL,
        "runAt" = least(j."runAt", now())
      FROM locked_jobs l
      WHERE j.id = l.id
      RETURNING j.id, l.token
    )
    INSERT INTO "ImageProcessingEvent" ("jobId", "eventKey", event, level, source, details)
    SELECT u.id, u.token::text || ':unsent-released', 'dispatch.released', ${"info"}, ${"server"},
      jsonb_build_object(
        'reason', 'Cloud image claim lapsed before any provider request left',
        'attemptId', u.token::text
      )
    FROM updated_jobs u
    ON CONFLICT ("jobId", "eventKey") DO NOTHING`);
  await wakeAfterCommit(tx);
  return true;
}
