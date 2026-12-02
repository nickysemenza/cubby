import { runEntityId } from "@cubby/schemas/identifiers";
/**
 * The import agent's only authority over Cubby: one Run's services. Each call
 * opens its own database scope. Domain writes travel through the Run's
 * delegated Cubby MCP actions; these services own lifecycle, progress and
 * accounting. Flow: `server/domains/purchase-import/service/README.md`.
 */
import { agentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import {
  ADMISSION_DATABASE_FAULT,
  mailAttemptInput,
  agentProgressReport,
  agentUsageEvent,
  markRunFailedInput,
  purchaseAgentEventRef,
  purchaseAgentOperationRef,
  reconcileSettledRunInput,
  stopForReviewInput,
} from "@cubby/schemas/purchase-agent-services";
import { supportedChatModelSchema } from "@cubby/shared/ai/models";
import { retryWithBackoff } from "@cubby/shared/retry";
import { sha256Uuid } from "@cubby/shared/sha256";
import { z } from "zod";

import { runWithExecutionCtx, withCfEnv } from "~/server/cf-env";
import type {
  PurchaseCoordinatorClaim,
  PurchaseDispatchEnvironment,
  RunServices,
} from "~/server/domains/purchase-agent/service/environment";
import { assertNotInMaintenance } from "~/server/http/maintenance";
import { WorkSupersededError } from "~/server/kernel/work-errors";
import { getAuthSecret } from "~/server/lib/auth-configuration";

/** The MCP endpoint the delegation bearer's audience names. */
const MCP_URL = "https://cubby.internal/api/mcp";

type HostContext = { waitUntil(promise: Promise<unknown>): void };

/** One database scope with this Worker's bindings. */
function withHostDatabase<T>(
  env: Env,
  ctx: HostContext,
  fn: (
    database: typeof import("~/server/db").db,
    service: typeof import("~/server/domains/run/repo/run-control"),
    operation: typeof import("~/server/domains/run/repo/operation"),
  ) => Promise<T>,
): Promise<T> {
  assertNotInMaintenance(env);
  return withCfEnv(env, () =>
    runWithExecutionCtx(ctx, async () => {
      const { db, withInvocationDb } = await import("~/server/db");
      return withInvocationDb(env.HYPERDRIVE.connectionString, async () =>
        fn(
          db,
          await import("~/server/domains/run/repo/run-control"),
          await import("~/server/domains/run/repo/operation"),
        ),
      );
    }),
  );
}

const ADMISSION_ATTEMPTS = 3;

/**
 * Frontier admission runs before every coordinator model call, so a transient
 * pool-slot timeout there failed whole Runs (2026-10-19). Retry those. A final
 * database failure is marked {@link ADMISSION_DATABASE_FAULT} with its cause
 * in the message, the only part Workers RPC carries back to the coordinator:
 * unmarked, a pool timeout without a SQLSTATE read as a final refusal and
 * stranded the Run's Emails unsettled (2026-11-09).
 */
export async function admissionRead<T>(
  read: () => Promise<T>,
  wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  const [{ findPgError, isTransientConnectionError }, { DrizzleQueryError }] =
    await Promise.all([
      import("~/server/errors/db-errors"),
      import("drizzle-orm"),
    ]);
  try {
    return await retryWithBackoff(read, {
      delayFor: (outcome, attempt) =>
        !outcome.ok &&
        attempt + 1 < ADMISSION_ATTEMPTS &&
        isTransientConnectionError(outcome.error)
          ? 250 * (attempt + 1) ** 2
          : null,
      sleep: async (ms) => {
        await wait(ms);
      },
    });
  } catch (error: unknown) {
    // A lost coordinator turn is a transport fault pi retries, never a
    // final admission refusal.
    if (error instanceof WorkSupersededError)
      throw new Error(`${ADMISSION_DATABASE_FAULT} ${error.message}`, {
        cause: error,
      });
    const pg = findPgError(error);
    if (!(error instanceof Error)) throw error;
    // A budget or executability refusal is a plain Error and stays final.
    if (!pg && !(error instanceof DrizzleQueryError)) throw error;
    const root = pg
      ? `${pg.code} ${pg.message ?? ""}`.trim()
      : error.cause instanceof Error
        ? error.cause.message
        : "";
    // A bare Postgres error already carries its own message.
    const cause =
      root && !error.message.includes(pg?.message ?? root)
        ? `\ncause: ${root}`
        : "";
    throw new Error(`${ADMISSION_DATABASE_FAULT} ${error.message}${cause}`, {
      cause: error,
    });
  }
}

/**
 * Wake the Run's Pass for a durable coordinator alarm or member prompt. A
 * member's prompt or abort promotes it: a routine Run's dispatch runs now.
 */
export function wakeWaitingDispatch(
  env: Env,
  ctx: HostContext,
  rawRunId: string,
  options: { memberRequested?: boolean } = {},
): Promise<void> {
  return withHostDatabase(env, ctx, async (db) => {
    const { startPass } = await import("~/server/kernel/api");
    const { purchaseDispatchPass } =
      await import("~/server/workflows/purchase-dispatch-pass");
    await startPass(db, purchaseDispatchPass, {
      key: rawRunId,
      runId: rawRunId,
      cursor: { runId: rawRunId, events: [] },
      memberRequested: options.memberRequested,
    });
  });
}

/** Host RPCs and every scoped effect require the Run's live Pass token. */
export function fenceDispatch(
  env: Env,
  ctx: HostContext,
  runId: string,
  token: string,
): Promise<void> {
  return withHostDatabase(env, ctx, async (db) => {
    const [{ fenceClaim }, { repositoryQueries }] = await Promise.all([
      import("~/server/kernel/claim"),
      import("~/server/db/repository-access.boundary"),
    ]);
    await fenceClaim(
      repositoryQueries(db),
      { table: "Pass", name: "purchase.dispatch", key: runId },
      token,
    );
  });
}

/** The committed Answer precedes replaying a complete model response to Pi. */
export function agentModelTurn(
  env: Env,
  ctx: HostContext,
  rawRunId: string,
  input: { generation: string; request: z.JSONType; recovery?: "unknown" },
  send: () => Promise<Response>,
  fence: () => Promise<void>,
): Promise<Response> {
  return withHostDatabase(env, ctx, async (db, service) => {
    const scope = await service.loadRunScope(db, runEntityId.parse(rawRunId));
    if (scope.public.dispatchEventId !== input.generation)
      throw new WorkSupersededError();
    const { runAgentTurn } = await import("./agent-turn-ask");
    return runAgentTurn(db, { runId: rawRunId, ...input }, send, fence);
  });
}

/** Retirement of a legacy coordinator, named by its stored session id. */
export function authorizeLegacyRetirement(
  env: Env,
  ctx: HostContext,
  agentSessionId: string,
) {
  return withHostDatabase(env, ctx, async (db) => {
    const { assertRetirableLegacySession } =
      await import("../repo/run-retirement");
    await assertRetirableLegacySession(db, agentSessionId);
  });
}

/**
 * The dispatch handler's environment: any Run's services and coordinator.
 * It lives here, not beside the Durable Object, so the Job handler graph
 * (which the Start transport reaches) never imports `cloudflare:workers`.
 */
export function purchaseDispatchEnvironment(
  env: Env,
  ctx: HostContext,
  claim: PurchaseCoordinatorClaim,
): PurchaseDispatchEnvironment {
  return {
    claim,
    run: (runId) => runServicesFor(env, ctx, runId),
    coordinator: (agentId) => env.PURCHASE_IMPORT_RUN.getByName(agentId),
  };
}

/** The services of `runId`, executing with this Worker's bindings. */
export function runServicesFor(
  env: Env,
  ctx: HostContext,
  rawRunId: string,
  {
    fence,
    claimToken,
  }: {
    /** pi's services: refuse database work once the coordinator lost its turn. */
    fence?: () => Promise<void>;
    claimToken?: () => string | undefined;
  } = {},
): RunServices {
  const runId = runEntityId.parse(rawRunId);
  const withDatabase = async <T>(
    fn: Parameters<typeof withHostDatabase<T>>[2],
  ): Promise<T> => {
    await fence?.();
    return withHostDatabase(env, ctx, fn);
  };

  const requireAgentScope = async (
    db: typeof import("~/server/db").db,
    service: typeof import("~/server/domains/run/repo/run-control"),
  ) => {
    const scope = await service.loadRunScope(db, runId);
    if (!agentImportRunPurpose.safeParse(scope.public.purpose).success)
      throw new Error(
        "This host service is available only to coordinator Runs",
      );
    return scope;
  };
  const withAgentDatabase: typeof withDatabase = (fn) =>
    withDatabase(async (db, service, operation) => {
      await requireAgentScope(db, service);
      return fn(db, service, operation);
    });
  const researchSubject = (record?: string) =>
    withAgentDatabase(async (db) => {
      const { publicResearchSubject } = await import("../repo/public-research");
      return publicResearchSubject(db, runId, record);
    });
  return {
    admitPaidInference: (request) =>
      admissionRead(() =>
        withDatabase(async (db) => {
          await (
            await import("~/server/ai/agent-spend-context")
          ).admitAgentPaidSend(db, runId, request, undefined, (basis, logId) =>
            withHostDatabase(env, ctx, async (ledger) =>
              (await import("~/server/ai/priced-cohort")).linkPricedResponse(
                ledger,
                basis,
                runId,
                logId,
              ),
            ),
          );
        }),
      ),
    admitPlanInference: (request) =>
      admissionRead(() =>
        withDatabase(async (db) => {
          const [{ planRunPreflight }, { runEntityId }] = await Promise.all([
            import("~/server/domains/purchase-import/service/execution-transport"),
            import("@cubby/schemas/identifiers"),
          ]);
          return planRunPreflight(db, runEntityId.parse(runId))(request);
        }),
      ),
    escalationUnavailable: () =>
      admissionRead(() =>
        withDatabase(async (db) => {
          const [{ escalationFundingRefusal }, { runEntityId }] =
            await Promise.all([
              import("~/server/ai/funding"),
              import("@cubby/schemas/identifiers"),
            ]);
          return escalationFundingRefusal(db, runEntityId.parse(runId));
        }),
      ),
    publicResearchSubject: researchSubject,
    recordResearchWait: (record, reason) =>
      withDatabase(async (db) =>
        (await import("../repo/public-research")).recordResearchWait(
          db,
          runId,
          record,
          reason,
        ),
      ),

    readPublicResearchPage: async (record) => {
      const subject = await researchSubject(record);
      if (!subject) return null;
      const { readPublicSellerPage } = await import("../service/public-page");
      return readPublicSellerPage(subject.home);
    },
    latestWorkClaim: () =>
      withDatabase(async (db) => {
        const { getDb } = await import("~/server/db/helpers/core");
        const { latestWorkClaim } =
          await import("~/server/domains/run/repo/run-operation");
        return (await latestWorkClaim(getDb(db), runId))?.id ?? null;
      }),
    coordinatorRetired: () =>
      withDatabase(async (db) => {
        const { coordinatorRetired } = await import("../repo/run-retirement");
        return coordinatorRetired(db, runId);
      }),
    authorizeRetirement: () =>
      withDatabase(async (db) => {
        const { assertRetirableRun } = await import("../repo/run-retirement");
        return assertRetirableRun(db, runId);
      }),
    loadScope: () =>
      withDatabase(async (db, service) => {
        const scope = await service.loadRunScope(db, runId);
        return {
          purpose: agentImportRunPurpose.parse(scope.public.purpose),
          // A retired historical model name keeps the purpose's manifest model.
          coordinatorModel: supportedChatModelSchema.safeParse(
            scope.public.coordinatorModel,
          ).data,
          agentId: scope.public.agentId,
          generation: scope.public.dispatchEventId,
        };
      }),

    canDispatchCoordinator: (eventId) =>
      withDatabase((db, service) =>
        service.canDispatchRunCoordinator(db, {
          runId,
          ...purchaseAgentEventRef.parse({ eventId }),
        }),
      ),

    acknowledgeCoordinator: (eventId) =>
      withDatabase((db, service) =>
        service.acknowledgeRunCoordinator(db, {
          runId,
          ...purchaseAgentEventRef.parse({ eventId }),
        }),
      ),

    authorize: () =>
      withDatabase(async (db, service) => {
        const scope = await service.loadRunScope(db, runId);
        const { findActivePurchaseAgentGrant } =
          await import("~/server/domains/run/repo/agent-auth");
        if (await findActivePurchaseAgentGrant(db, scope.actorUserId)) return;
        await service.pauseRunForAuthorization(db, runId);
        throw new Error("Purchase Agent authorization is required");
      }),

    mcpFetch: async (request, model) => {
      // Read the agent's request before entering the database scope, so no
      // agent-supplied code runs inside it.
      const target = new URL(MCP_URL);
      target.search = new URL(request.url).search;
      const headers = new Headers(request.headers);
      const body =
        request.method === "GET" || request.method === "HEAD"
          ? undefined
          : await request.arrayBuffer();
      return withDatabase(async (db, service) => {
        const scope = await requireAgentScope(db, service);
        const [
          { findActivePurchaseAgentGrant, issuePurchaseAgentDelegation },
          { handleMcpHttpRequest },
        ] = await Promise.all([
          import("~/server/domains/run/repo/agent-auth"),
          import("~/server/mcp/http-handler"),
        ]);
        const grant = await findActivePurchaseAgentGrant(db, scope.actorUserId);
        if (!grant) {
          await service.pauseRunForAuthorization(db, runId);
          throw new Error("Purchase Agent authorization is required");
        }
        const passToken = claimToken?.();
        if (!passToken)
          throw new Error("Coordinator has no active Pass claim.");
        // A fresh run-bound bearer per request; the MCP handler verifies it,
        // the live grant, and LedgerParty ownership exactly as for any client.
        headers.set(
          "authorization",
          `Bearer ${await issuePurchaseAgentDelegation({
            runId,
            userId: scope.actorUserId,
            grantId: grant.id,
            passToken,
            model,
            generation: stampedGeneration(body, scope.public.dispatchEventId),
            secret: getAuthSecret(),
          })}`,
        );
        return handleMcpHttpRequest(
          new Request(target, { method: request.method, headers, body }),
        );
      });
    },

    mailAttempt: (input) => {
      const parsed = mailAttemptInput.parse(input);
      return withAgentDatabase(async (db) =>
        (await import("../repo/mail-attempts")).recordMailAttempt(
          db,
          runId,
          parsed,
        ),
      );
    },
    claimNextWork: (input) => {
      const ref = purchaseAgentOperationRef.parse(input);
      return withAgentDatabase(async (db, service, operation) => {
        const scope = await service.loadRunScope(db, runId);
        return operation.executeLeasedOperation(
          db,
          {
            runId,
            ...ref,
            kind: "claim_next_work",
            payload: { runId, ...ref },
          },
          async () => {
            const purpose = agentImportRunPurpose.parse(scope.public.purpose);
            switch (purpose) {
              case "mail_import":
                return (
                  await import("./mail-import-claim")
                ).claimMailImportWork(db, runId);
              case "photo_inventory":
                return (
                  await import("~/server/domains/photo-import/repo/run/photo-run")
                ).claimPhotoInventoryWork(db, runId);
              case "agent_work": {
                const { readMemberSession, heartbeatMemberSession } =
                  await import("~/server/domains/run/repo/member-session");
                const { buildActorContext } =
                  await import("@cubby/schemas/context");
                const actor = buildActorContext(scope.actorUserId, "system", {
                  runId,
                  agentId: `pi:${scope.public.coordinatorModel}`,
                });
                const session = await readMemberSession(
                  db,
                  actor,
                  scope.public.shortcode,
                );
                const records = session.assignments
                  .filter((row) => row.state === "claimed")
                  .map((row) => row.record);
                if (!records.length) return { kind: "done" };
                await heartbeatMemberSession(db, actor, session.run);
                return { kind: "agent_work", run: session.run, records };
              }
            }
          },
        );
      });
    },

    recordAgentUsage: (input) => {
      const { source, ...event } = agentUsageEvent.parse(input);
      return withDatabase(async (db) => {
        const [{ recordAiUsage }, { runEntityId }, { readRunEmailId }] =
          await Promise.all([
            import("~/server/ai/usage"),
            import("@cubby/schemas/identifiers"),
            import("~/server/domains/purchase-import/repo/gmail/persistence"),
          ]);
        const emailId = source
          ? await readRunEmailId(db, { runId, ...source })
          : null;
        await recordAiUsage(db, {
          ...event,
          entity: emailId ? { entityKind: "email", entityId: emailId } : null,
          eventId: await sha256Uuid(`purchase-agent:${runId}:${event.eventId}`),
          runId: runEntityId.parse(runId),
          // Prompt-cache traffic is token evidence, not a caller cache.
          cacheStatus: "none",
        });
      });
    },

    updateAgentProgress: (input) => {
      const report = agentProgressReport.parse(input);
      return withDatabase((db, service) =>
        service.updateAgentProgress(db, { runId, ...report }),
      );
    },

    stopForReview: (input) => {
      const payload = { runId, ...stopForReviewInput.parse(input) };
      return withAgentDatabase((db, service, operation) =>
        operation.executeLeasedOperation(
          db,
          { ...payload, kind: "stop_for_review", payload },
          async () =>
            (await import("./run-review")).stopRunForReview(db, {
              runId,
              operationId: payload.operationId,
              kind:
                payload.reason === "unreadable_evidence" &&
                payload.detail &&
                (await service.loadRunScope(db, runId)).public.purpose ===
                  "agent_work"
                  ? "unresolved_targets"
                  : payload.reason === "navigation_ambiguity"
                    ? "expected_order_not_found"
                    : "other",
              summary: payload.detail ?? payload.reason.replaceAll("_", " "),
            }),
        ),
      );
    },

    markRunFailed: (input) => {
      const payload = { runId, ...markRunFailedInput.parse(input) };
      return withDatabase((db, service, operation) =>
        operation.executeLeasedOperation(
          db,
          { ...payload, kind: "mark_run_failed", payload },
          () => service.markRunFailed(db, payload),
        ),
      );
    },

    reconcileSettledRun: (input) => {
      const parsed = reconcileSettledRunInput.parse(input);
      const payload = {
        ...parsed,
        runId,
        receivedEventIds: new Set(parsed.receivedEventIds),
      };
      return withDatabase(async (db) =>
        (await import("./run-review")).reconcileSettledRun(db, payload),
      );
    },
  };
}

export async function purchaseAgentMcpTools() {
  const { purchaseAgentToolCatalog } =
    await import("~/server/mcp/agent-tool-catalog");
  return purchaseAgentToolCatalog();
}

/**
 * The coordinator generation the agent host stamped on a `tools/call`
 * envelope (`cubby-mcp`), signed into that request's delegation so the MCP
 * handler can fence writes from a superseded generation.
 */
function stampedGeneration(
  body: ArrayBuffer | undefined,
  liveGeneration: string | null,
): string | undefined {
  if (!body) return liveGeneration ?? undefined;
  const decoded: unknown = JSON.parse(new TextDecoder().decode(body));
  if (z.object({ method: z.string() }).parse(decoded).method !== "tools/call")
    return liveGeneration ?? undefined;
  const call = z
    .object({
      params: z.object({
        arguments: z.looseObject({
          action: z.string(),
          _runExecution: z
            .looseObject({ generation: z.string().min(1) })
            .optional(),
        }),
      }),
    })
    .parse(decoded);
  if (call.params.arguments.action === "describe")
    return liveGeneration ?? undefined;
  const generation = call.params.arguments._runExecution?.generation;
  if (!generation || generation !== liveGeneration)
    throw new Error("Tool call has no live originating request generation.");
  return generation;
}
