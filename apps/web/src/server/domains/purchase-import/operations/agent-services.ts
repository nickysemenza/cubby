import { type EmailId, runEntityId } from "@cubby/schemas/identifiers";
/**
 * The import agent's only authority over Cubby: one Run's services. Each call
 * opens its own database scope. Domain writes travel through the Run's
 * delegated Cubby MCP actions; these services own lifecycle, progress and
 * accounting. Flow: `server/domains/purchase-import/service/README.md`.
 */
import { agentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import {
  AdmissionDatabaseFault,
  mailAttemptInput,
  agentProgressReport,
  agentUsageEvent,
  markRunFailedInput,
  purchaseAgentEventRef,
  purchaseAgentOperationRef,
  reconcileSettledRunInput,
  stopForReviewInput,
} from "@cubby/schemas/purchase-agent-services";
import { purchaseAgentEvent } from "@cubby/schemas/purchase-import";
import { supportedChatModelSchema } from "@cubby/shared/ai/models";
import { retryWithBackoff } from "@cubby/shared/retry";
import { sha256Uuid } from "@cubby/shared/sha256";
import { z } from "zod";

import { runWithExecutionCtx, withCfEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";
import type {
  PurchaseCoordinatorClaim,
  PurchaseDispatchEnvironment,
  RunServices,
} from "~/server/domains/purchase-agent/service/environment";
import { assertNotInMaintenance } from "~/server/http/maintenance";
import { retryWriteAdmission } from "~/server/kernel/gate";
import { WorkSupersededError } from "~/server/kernel/work-errors";
import { withExternalOAuthMember } from "~/server/lib/external-oauth-member";

/** The MCP endpoint the delegation bearer's audience names. */
const MCP_URL = "https://cubby.internal/api/mcp";

type HostContext = { waitUntil(promise: Promise<unknown>): void };

/** One database scope with this Worker's bindings, routed to the background Hyperdrive pool. */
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
  const connectionString =
    env.HYPERDRIVE_BACKGROUND?.connectionString ??
    env.HYPERDRIVE.connectionString;
  return withCfEnv(env, () =>
    runWithExecutionCtx(ctx, async () => {
      const { db, withInvocationDb } = await import("~/server/db");
      return withInvocationDb(connectionString, async () =>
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
 * pool-slot timeout there failed whole Runs. Retry those. A final database
 * failure throws {@link AdmissionDatabaseFault} naming its cause: unmarked, a
 * pool timeout without a SQLSTATE read as a final refusal and stranded the
 * Run's Emails unsettled.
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
      throw new AdmissionDatabaseFault(error.message, { cause: error });
    const pg = findPgError(error);
    if (!(error instanceof Error)) throw error;
    // A grant, quiet-hours or executability refusal is a plain Error and stays final.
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
    throw new AdmissionDatabaseFault(`${error.message}${cause}`, {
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
    const { hasRunActorBinding, getRunStub } =
      await import("~/server/machinery/client");
    if (hasRunActorBinding()) {
      const { readRun } =
        await import("~/server/domains/run/repo/ai-work-state");
      const current = await readRun(db, runEntityId.parse(rawRunId));
      if (current && current.commitSeq !== null) {
        const stub = getRunStub(rawRunId);
        if (stub) {
          const { retryDoCall } = await import("~/server/lib/do-retry");
          const reason = options.memberRequested
            ? "member_prompt"
            : "agent_alarm";
          await retryDoCall(
            async () => {
              const state = await stub.wake(reason);
              if (
                state.status === "empty" &&
                current.status === "running" &&
                !current.deletedAt &&
                !current.retiredAt
              ) {
                const parsedPurpose = agentImportRunPurpose.safeParse(
                  current.purpose,
                );
                if (parsedPurpose.success) {
                  const {
                    buildRunActorInput,
                    startOrResumeRunActor,
                    toRunActorTrigger,
                  } = await import("~/server/workflows/runs/lifecycle");
                  const initialEvent =
                    current.coordinatorStartedAt === null &&
                    current.dispatchEventId !== null
                      ? purchaseAgentEvent.parse({
                          version: 1,
                          runId: current.id,
                          purpose: parsedPurpose.data,
                          eventId: current.dispatchEventId,
                          generation: current.dispatchEventId,
                          type: "start_or_resume",
                        })
                      : undefined;
                  await startOrResumeRunActor({
                    runId: current.id,
                    purpose: parsedPurpose.data,
                    generation: current.attempt ?? 1,
                    trigger: toRunActorTrigger(current.trigger),
                    memberRequested: Boolean(options.memberRequested),
                    actorInput: buildRunActorInput(current),
                    commitSeqBase: current.commitSeq ?? 0,
                    ...(initialEvent ? { event: initialEvent } : {}),
                    preferStart: true,
                    reason,
                  });
                }
              } else if (options.memberRequested) {
                await stub.promote();
              }
            },
            { maxAttempts: 2 },
          );
          return;
        }
      }
    }
    const { startPass } = await import("~/server/kernel/api");
    const { runExecutePass } = await import("~/server/workflows/runs/run-pass");
    await startPass(db, runExecutePass, {
      key: rawRunId,
      runId: rawRunId,
      cursor: { coordinator: true, runId: rawRunId, events: [] },
      memberRequested: options.memberRequested,
    });
  });
}

/** Fence on an already-open database handle or transaction without opening a second pool. */
export async function fenceDispatchOnDb(
  db: Database,
  runId: string,
  token: string,
  generation?: string | null,
): Promise<void> {
  const [
    { runStatus },
    { sql },
    { notDeleted },
    { repositoryQueries },
    { RUN_EXECUTE_PASS },
    { ClaimLapsedError },
  ] = await Promise.all([
    import("@cubby/schemas/run-fields"),
    import("drizzle-orm"),
    import("~/server/db/helpers/predicates"),
    import("~/server/db/repository-access.boundary"),
    import("~/server/domains/run/repo/run-execution"),
    import("~/server/kernel/claim"),
  ]);
  const parsedRunId = runEntityId.parse(runId);
  const result = await repositoryQueries(db).execute<{
    hosted: boolean;
    hostedLive: boolean;
    passLive: boolean;
  }>(sql`
    SELECT
      (r."commitSeq" IS NOT NULL) AS hosted,
      (
        r."commitSeq" IS NOT NULL
        AND r.status = ${runStatus.enum.running}
        AND ${notDeleted("r")}
        AND r."retiredAt" IS NULL
        AND ${
          generation
            ? sql`r."dispatchEventId"::text = ${generation}`
            : sql`false`
        }
      ) AS "hostedLive",
      coalesce(
        (
          p."claimToken" = CASE WHEN pg_input_is_valid(${token}, ${"uuid"}) THEN ${token}::uuid END
          AND p."claimDeadline" > clock_timestamp()
          AND p."cancelledAt" IS NULL
        ),
        false
      ) AS "passLive"
    FROM "Run" r
    LEFT JOIN "Pass" p
      ON p.name = ${RUN_EXECUTE_PASS}
      AND p.key = r.id::text
      AND r."commitSeq" IS NULL
    WHERE r.id = ${parsedRunId}::uuid
    FOR SHARE OF r`);
  const row = result.rows[0];
  if (!row || (row.hosted ? !row.hostedLive : !row.passLive)) {
    throw new ClaimLapsedError();
  }
}

/** Host RPCs and every scoped effect require the Run's live coordinator claim. */
export function fenceDispatch(
  env: Env,
  ctx: HostContext,
  runId: string,
  token: string,
  generation?: string | null,
): Promise<void> {
  return withHostDatabase(env, ctx, (db) =>
    fenceDispatchOnDb(db, runId, token, generation),
  );
}

/** The committed Answer precedes replaying a complete model response to Pi. */
export function agentModelTurn(
  env: Env,
  ctx: HostContext,
  rawRunId: string,
  input: { generation: string; request: z.JSONType; recovery?: "unknown" },
  send: () => Promise<Response>,
  fence: (db: Database) => Promise<void>,
): Promise<Response> {
  return withHostDatabase(env, ctx, async (db, service) => {
    const scope = await service.loadRunScope(db, runEntityId.parse(rawRunId));
    if (scope.public.dispatchEventId !== input.generation)
      throw new WorkSupersededError();
    const { runAgentTurn } = await import("./agent-turn-ask");
    return withExternalOAuthMember(
      async () => scope.ledgerPartyId,
      () =>
        runAgentTurn(db, { runId: rawRunId, ...input }, send, () => fence(db)),
    );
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
export function coordinatorEnvironment(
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

const MAX_CACHED_EMAIL_IDS = 256;

/** The services of `runId`, executing with this Worker's bindings. */
export function runServicesFor(
  env: Env,
  ctx: HostContext,
  rawRunId: string,
  {
    fence,
    claimToken,
  }: {
    /** pi's services: refuse database work once the coordinator lost its turn, on the RPC's own pool/tx. */
    fence?: (db: Database) => Promise<void>;
    claimToken?: () => string | undefined;
  } = {},
): RunServices {
  const runId = runEntityId.parse(rawRunId);
  const emailIdCache = new Map<string, EmailId>();
  const withDatabase = <T>(
    fn: Parameters<typeof withHostDatabase<T>>[2],
  ): Promise<T> =>
    withHostDatabase(env, ctx, async (db, service, operation) => {
      await fence?.(db);
      return fn(db, service, operation);
    });

  const requireAgentScope = async (
    db: typeof import("~/server/db").db,
    service: typeof import("~/server/domains/run/repo/run-control"),
  ) => {
    const scope = await service.loadRunScope(db, runId);
    if (!agentImportRunPurpose.safeParse(scope.public.purpose).success)
      throw new Error(
        "This host service is available only to Mail import and photo inventory Runs",
      );
    return scope;
  };
  const withAgentDatabase = <T>(
    fn: (
      database: typeof import("~/server/db").db,
      service: typeof import("~/server/domains/run/repo/run-control"),
      operation: typeof import("~/server/domains/run/repo/operation"),
      scope: Awaited<ReturnType<typeof requireAgentScope>>,
    ) => Promise<T>,
  ): Promise<T> =>
    withDatabase(async (db, service, operation) => {
      const scope = await requireAgentScope(db, service);
      return fn(db, service, operation, scope);
    });
  return {
    admitPaidInference: () =>
      admissionRead(() =>
        withDatabase(async (db) => {
          await (
            await import("~/server/domains/purchase-import/service/execution-transport")
          ).assertCoordinatorPaidSend(db, runId);
        }),
      ),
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
      const contextHeaders = new Headers(request.headers);
      contextHeaders.set("origin", target.origin);
      const body =
        request.method === "GET" || request.method === "HEAD"
          ? undefined
          : await request.arrayBuffer();
      return withHostDatabase(env, ctx, async (db, service) => {
        if (fence) await fence(db);
        const [
          { PURCHASE_AGENT_OAUTH_CLIENT_ID },
          { delegatedMcpPrincipal, delegatedRunHolds },
          { createRequestContext, requireActor },
          { memoizeInRequest, withRequestMemo },
          { unauthorizedResponse },
          { handleMcpHttpRequest, serveMcpWithPrincipal },
        ] = await Promise.all([
          import("~/server/domains/run/repo/agent-auth"),
          import("~/server/http/authenticate"),
          import("~/server/http/request-context"),
          import("~/server/http/request-memo"),
          import("~/server/mcp/auth"),
          import("~/server/mcp/http-handler"),
        ]);
        const auth = await service.loadAgentMcpAuth(
          db,
          runId,
          PURCHASE_AGENT_OAUTH_CLIENT_ID,
        );
        if (!agentImportRunPurpose.safeParse(auth.purpose).success)
          throw new Error(
            "This host service is available only to Mail import and photo inventory Runs",
          );
        if (!auth.grantId) {
          await service.pauseRunForAuthorization(db, runId);
          throw new Error("Purchase Agent authorization is required");
        }
        const passToken = claimToken?.();
        if (auth.commitSeq === null && !passToken)
          throw new Error("Coordinator has no active Pass claim.");
        const generation = stampedGeneration(body, auth.dispatchEventId);
        if (
          auth.status !== "running" ||
          auth.deletedAt !== null ||
          auth.retiredAt !== null ||
          !generation ||
          !delegatedRunHolds(
            {
              actorUserId: auth.actorUserId,
              ledgerPartyId: auth.ledgerPartyId,
              public: { purpose: auth.purpose },
            },
            auth.actorUserId,
            auth.party,
          )
        )
          return unauthorizedResponse();
        if (!fence) {
          const { ClaimLapsedError } = await import("~/server/kernel/claim");
          try {
            await fenceDispatchOnDb(
              db,
              runId,
              passToken ?? generation,
              generation,
            );
          } catch (error) {
            if (error instanceof ClaimLapsedError)
              return unauthorizedResponse();
            throw error;
          }
        }
        const grantId = auth.grantId;
        return withRequestMemo(async () => {
          await memoizeInRequest(
            `currentParty:strong:${auth.actorUserId}`,
            () => Promise.resolve(auth.party),
          );
          const context = requireActor(
            await createRequestContext({
              headers: contextHeaders,
              actor: {
                userId: auth.actorUserId,
                sessionId: null,
                channel: "mcp",
                oauthClientId: PURCHASE_AGENT_OAUTH_CLIENT_ID,
                runId,
                agentId: `pi:${runId}:${model}`,
                generation,
              },
            }),
          );
          const principal = delegatedMcpPrincipal(context, contextHeaders, {
            runId,
            grantId,
            passToken,
            generation,
          });
          return handleMcpHttpRequest(
            new Request(target, { method: request.method, headers, body }),
            (req, progress) => {
              progress.authenticated();
              return serveMcpWithPrincipal(req, progress, principal);
            },
          );
        });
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
      return withAgentDatabase(async (db, _service, operation, scope) =>
        operation.executeLeasedOperation(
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
            }
          },
        ),
      );
    },

    recordAgentUsage: (input) => {
      const { source, ...event } = agentUsageEvent.parse(input);
      if (claimToken && !claimToken())
        return Promise.reject(new Error("Coordinator has no Pass claim"));
      return withHostDatabase(env, ctx, async (db, service) => {
        const { recordAiUsage } = await import("~/server/ai/usage");
        let emailId: EmailId | null = null;
        if (source) {
          const cacheKey = `${source.mailboxId}\0${source.messageId}`;
          const cached = emailIdCache.get(cacheKey);
          if (cached !== undefined) {
            emailId = cached;
          } else {
            const { readRunEmailId } =
              await import("~/server/domains/purchase-import/repo/gmail/persistence");
            emailId = await readRunEmailId(db, { runId, ...source });
            if (emailId) {
              if (emailIdCache.size >= MAX_CACHED_EMAIL_IDS)
                emailIdCache.clear();
              emailIdCache.set(cacheKey, emailId);
            }
          }
        }
        const eventId = await sha256Uuid(
          `purchase-agent:${runId}:${event.eventId}`,
        );
        await withExternalOAuthMember(
          async () => (await service.loadRunScope(db, runId)).ledgerPartyId,
          () =>
            recordAiUsage(db, {
              ...event,
              entity: emailId
                ? { entityKind: "email", entityId: emailId }
                : null,
              eventId,
              runId,
              // Prompt-cache traffic is token evidence, not a caller cache.
              cacheStatus: "none",
            }),
        );
      });
    },

    updateAgentProgress: (input) => {
      const report = agentProgressReport.parse(input);
      return withHostDatabase(env, ctx, (db, service) =>
        service.updateAgentProgress(db, { runId, ...report }, { fence }),
      );
    },

    stopForReview: (input) => {
      const payload = { runId, ...stopForReviewInput.parse(input) };
      return withAgentDatabase((db, _service, operation) =>
        operation.executeLeasedOperation(
          db,
          { ...payload, kind: "stop_for_review", payload },
          async () =>
            retryWriteAdmission(async () =>
              (await import("./run-review")).stopRunForReview(db, {
                runId,
                operationId: payload.operationId,
                kind:
                  payload.reason === "navigation_ambiguity"
                    ? "expected_order_not_found"
                    : "other",
                summary: payload.detail ?? payload.reason.replaceAll("_", " "),
              }),
            ),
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
      return retryWriteAdmission(() =>
        withDatabase(async (db) =>
          (await import("./run-review")).reconcileSettledRun(db, payload),
        ),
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
