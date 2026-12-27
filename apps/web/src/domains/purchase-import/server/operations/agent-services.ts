import { purchaseRepairRunInput } from "@cubby/schemas/browser-repair";
import { type EmailId, runEntityId } from "@cubby/schemas/identifiers";
/**
 * The import agent's only authority over Cubby: one Run's services. Each call
 * opens its own database scope. Domain writes travel through the Run's
 * delegated Cubby MCP actions; these services own lifecycle, progress and
 * accounting. Flow: `domains/purchase-import/server/service/README.md`.
 */
import {
  type AgentImportRunPurpose,
  agentImportRunPurpose,
} from "@cubby/schemas/import-run-agent";
import {
  AdmissionDatabaseFault,
  enqueueBrowserCommandInput,
  investigationReceiptWorkInput,
  mailAttemptInput,
  agentProgressReport,
  agentUsageEvent,
  markRunFailedInput,
  purchaseAgentEventRef,
  purchaseAgentOperationRef,
  readBrowserCommandInput,
  reconcileSettledRunInput,
  saveBrowserRepairProposalInput,
  stopForReviewInput,
} from "@cubby/schemas/purchase-agent-services";
import { runStatus } from "@cubby/schemas/run-fields";
import { supportedChatModelSchema } from "@cubby/schemas/values/ai/models";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { sha256Uuid } from "@cubby/schemas/values/sha256";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { z } from "zod";

import {
  publicProductResearchHost,
  publicResearchProductId,
  publicResearchScope,
} from "~/domains/product/server/repo/public-product-research";
import { publicProductResearchService } from "~/domains/product/server/service/public-product-research";
import type {
  PurchaseCoordinatorClaim,
  PurchaseDispatchEnvironment,
  RunServices,
} from "~/domains/purchase-agent/server/service/environment";
import { readRunEmailId } from "~/domains/purchase-import/server/repo/gmail/run-email";
import { assertCoordinatorSend } from "~/domains/purchase-import/server/service/execution-transport";
import { isUnattended } from "~/domains/retailer-capture/server/policy/unattended-repair";
import {
  findActivePurchaseAgentGrant,
  PURCHASE_AGENT_OAUTH_CLIENT_ID,
} from "~/domains/run/server/repo/agent-auth";
import { readRun } from "~/domains/run/server/repo/ai-work-state";
import * as runOperationModule from "~/domains/run/server/repo/operation";
import * as runControlModule from "~/domains/run/server/repo/run-control";
import { retryWithBackoff } from "~/lib/retry";
import { recordAiUsage } from "~/server/ai/usage";
import {
  runCoordinator,
  runWithExecutionCtx,
  withCfEnv,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import { db, withInvocationDb } from "~/server/db";
import { warmCaptureCommands } from "~/server/db/freshness/client";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";
import {
  findPgError,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import { WorkSupersededError } from "~/server/errors/work-errors";
import { assertNotInMaintenance } from "~/server/http/maintenance";
import { memoizeInRequest, withRequestMemo } from "~/server/http/request-memo";
import { withExternalOAuthMember } from "~/server/lib/external-oauth-member";
import { purchaseAgentToolCatalog } from "~/server/mcp/agent-tool-catalog";
import { QUEUE_NAMES } from "~/server/worker-identity";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  DIRECT_RUN_STEP_REASON,
} from "~/server/worker/background-jobs";
import { forwardToPlaced } from "~/server/worker/placed";
import { startOrResumeRunActor } from "~/server/workflows/runs/lifecycle";

import { recordMailAttempt } from "../repo/mail-attempts";
import { assertMailRunMembership } from "../repo/mail-run-membership";
import {
  loadReceiptRepairHandoff,
  matchesReceiptRepairRef,
  receiptRepairRefused,
} from "../repo/receipt-repair-handoff";
import {
  assertRetirableLegacySession,
  coordinatorRetired,
  assertRetirableRun,
} from "../repo/run-retirement";
import { runAgentTurn, turnRefused } from "./agent-turn-ask";
import { loadBrowserRepair } from "./browser-repair-loader";

/** The MCP endpoint the delegation bearer's audience names. */
const MCP_URL = "https://cubby.internal/api/mcp";

/**
 * The MCP ingress (its auth, transport and, behind it, the tool registry)
 * loads on the first delegated tool call, not with the coordinator's
 * lifecycle services: a dispatch, admission check or `tool_search` turn never
 * reaches it (#5075).
 */
async function loadMcpIngress() {
  const [
    { unauthorizedResponse },
    { handleMcpHttpRequest, serveMcpWithPrincipal },
  ] = await Promise.all([
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- a Run's coordinator loads MCP only when a tool runs (#5075).
    import("~/server/mcp/auth"),
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- a Run's coordinator loads MCP only when a tool runs (#5075).
    import("~/server/mcp/http-handler"),
  ]);
  return { unauthorizedResponse, handleMcpHttpRequest, serveMcpWithPrincipal };
}

/** Thrown when a coordinator dispatch fence observes a superseded or retired Run. */
export class ClaimLapsedError extends WorkSupersededError {
  override name = "ClaimLapsedError";
}

type HostContext = { waitUntil(promise: Promise<unknown>): void };

/** One database scope with this Worker's bindings, routed to the background Hyperdrive pool. */
function withHostDatabase<T>(
  env: Env,
  ctx: HostContext,
  fn: (
    database: typeof db,
    service: typeof runControlModule,
    operation: typeof runOperationModule,
  ) => Promise<T>,
): Promise<T> {
  assertNotInMaintenance(env);
  const connectionString =
    env.HYPERDRIVE_BACKGROUND?.connectionString ??
    env.HYPERDRIVE.connectionString;
  return withCfEnv(env, () =>
    runWithExecutionCtx(ctx, async () =>
      withInvocationDb(connectionString, async () =>
        fn(db, runControlModule, runOperationModule),
      ),
    ),
  );
}

const ADMISSION_ATTEMPTS = 3;

/** Retry a read-only host DB check on transient Hyperdrive/connection faults. */
export function retryTransientHostRead<T>(
  read: () => Promise<T>,
  wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  return retryWithBackoff(read, {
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
}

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
  try {
    return await retryTransientHostRead(read, wait);
  } catch (error: unknown) {
    // A lost coordinator turn is a transport fault pi retries, never a
    // final admission refusal.
    if (error instanceof WorkSupersededError)
      throw new AdmissionDatabaseFault(error.message, { cause: error });
    const pg = findPgError(error);
    if (!(error instanceof Error)) throw error;
    // A grant, quiet-hours or executability refusal is a plain Error and stays final.
    if (
      !pg &&
      !(error instanceof DrizzleQueryError) &&
      !isTransientConnectionError(error)
    )
      throw error;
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

const ACTIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

type WakeWaitingDispatchOutcome = "woken" | "deferred" | "terminal";

/**
 * Wake the Run actor for a durable coordinator alarm or member prompt. A
 * member's prompt or abort promotes it: a routine Run's dispatch runs now.
 * Returns `"woken"` when running and woken, `"deferred"` when paused/active
 * without an immediate wake, and `"terminal"` when ended, missing, or retired.
 */
export function wakeWaitingDispatch(
  env: Env,
  ctx: HostContext,
  rawRunId: string,
  options: { memberRequested?: boolean } = {},
): Promise<WakeWaitingDispatchOutcome> {
  return withHostDatabase(env, ctx, async (db) => {
    const current = await readRun(db, runEntityId.parse(rawRunId));
    if (!current || current.deletedAt || current.retiredAt) {
      return "terminal";
    }
    const parsedPurpose = agentImportRunPurpose.safeParse(current.purpose);
    if (!parsedPurpose.success) return "terminal";
    if (current.status !== "running") {
      return ACTIVE_STATUSES.has(current.status) ? "deferred" : "terminal";
    }
    const reason = options.memberRequested ? "member_prompt" : "agent_alarm";
    await startOrResumeRunActor({
      runId: current.id,
      purpose: parsedPurpose.data,
      preferStart: true,
      reason,
    });
    // The queue starts no consumer while a batch runs, and a batch can hold
    // whole agent pages. A member's Run need not wait for that. The queued step
    // stays as the backup, and the Run's lease keeps the two apart.
    if (options.memberRequested)
      ctx.waitUntil(
        forwardToPlaced(env, {
          event: "queue",
          queue: QUEUE_NAMES.background,
          messages: [
            {
              body: {
                version: BACKGROUND_JOB_MESSAGE_VERSION,
                kind: "run_step",
                runId: current.id,
                purpose: parsedPurpose.data,
                reason: DIRECT_RUN_STEP_REASON,
              },
            },
          ],
        }).catch(() => undefined), // SILENT: forwardToPlaced reports its failure.
      );
    return "woken";
  });
}

/**
 * Check retirement and fence a coordinator dispatch in one SQL query on `"Run"`.
 * Returns `{ retired: true }` when the Run is missing or retired, throws
 * {@link ClaimLapsedError} when live but no longer fenced to `generation`, and
 * returns `{ retired: false }` when live and fenced.
 */
async function checkCoordinatorAndFenceOnDb(
  db: Database,
  runId: string,
  _token: string,
  generation?: string | null,
): Promise<{ retired: boolean }> {
  const parsedRunId = runEntityId.parse(runId);
  const result = await repositoryQueries(db).execute<{
    retired: boolean;
    hostedLive: boolean;
  }>(sql`
    SELECT
      (r."retiredAt" IS NOT NULL) AS retired,
      (
        r.status = ${runStatus.enum.running}
        AND ${notDeleted("r")}
        AND r."retiredAt" IS NULL
        AND ${
          generation
            ? sql`r."dispatchEventId"::text = ${generation}`
            : sql`false`
        }
      ) AS "hostedLive"
    FROM "Run" r
    WHERE r.id = ${parsedRunId}::uuid
    FOR SHARE OF r`);
  const row = result.rows[0];
  if (!row || row.retired) return { retired: true };
  if (!row.hostedLive) {
    throw new ClaimLapsedError();
  }
  return { retired: false };
}

/** Fence on an already-open database handle or transaction without opening a second pool. */
export async function fenceDispatchOnDb(
  db: Database,
  runId: string,
  token: string,
  generation?: string | null,
): Promise<void> {
  const { retired } = await checkCoordinatorAndFenceOnDb(
    db,
    runId,
    token,
    generation,
  );
  if (retired) {
    throw new ClaimLapsedError();
  }
}

/**
 * Coalesce retirement check and dispatch fence into one background database
 * scope and one SQL query, retrying transient Hyperdrive/connection failures.
 */
export function checkCoordinatorAndFenceDispatch(
  env: Env,
  ctx: HostContext,
  runId: string,
  token: string,
  generation?: string | null,
): Promise<{ retired: boolean }> {
  return retryTransientHostRead(() =>
    withHostDatabase(env, ctx, (db) =>
      checkCoordinatorAndFenceOnDb(db, runId, token, generation),
    ),
  );
}

/** Host RPCs and every scoped effect require the Run's live coordinator claim. */
export function fenceDispatch(
  env: Env,
  ctx: HostContext,
  runId: string,
  token: string,
  generation?: string | null,
): Promise<void> {
  return retryTransientHostRead(() =>
    withHostDatabase(env, ctx, (db) =>
      fenceDispatchOnDb(db, runId, token, generation),
    ),
  );
}

/** The committed Answer precedes replaying a complete model response to Pi. */
export function agentModelTurn(
  env: Env,
  ctx: HostContext,
  rawRunId: string,
  input: { generation: string; request: z.JSONType; recovery?: "unknown" },
  send: (warm: () => boolean) => Promise<Response>,
  fence: (db: Database) => Promise<void>,
): Promise<Response> {
  return withHostDatabase(env, ctx, async (db, service) => {
    const scope = await service.loadRunScope(db, runEntityId.parse(rawRunId));
    if (scope.public.dispatchEventId !== input.generation)
      throw new WorkSupersededError();
    function warmPrivateCapture() {
      if (scope.public.purpose !== "purchase_repair") return false;
      const repair = purchaseRepairRunInput.safeParse(scope.repairInput).data;
      if (!repair?.allowedOrigins.length || publicResearchScope(repair))
        return false;
      ctx.waitUntil(warmCaptureCommands(scope.actorUserId));
      return true;
    }
    return withExternalOAuthMember(
      async () => scope.ledgerPartyId,
      () =>
        runAgentTurn(
          db,
          { runId: rawRunId, ...input },
          () => send(warmPrivateCapture),
          async () => {
            await fence(db);
            // Its request carries the pages the Run already read.
            if (
              isUnattended(scope.public) &&
              scope.public.purpose === "purchase_repair" &&
              !(await (
                await loadBrowserRepair()
              ).loadActivePurchaseRepairRun(db, scope.public.runId))
            )
              throw turnRefused("This repair Run may not continue.");
          },
        ),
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
    coordinator: (agentId) => runCoordinator(env.PURCHASE_IMPORT_RUN, agentId),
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
    service: typeof import("~/domains/run/server/repo/run-control"),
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
      service: typeof import("~/domains/run/server/repo/run-control"),
      operation: typeof import("~/domains/run/server/repo/operation"),
      scope: Awaited<ReturnType<typeof requireAgentScope>>,
    ) => Promise<T>,
  ): Promise<T> =>
    withHostDatabase(env, ctx, async (db, service, operation) => {
      // Retry only the reads before the effect. Recheck ownership on every attempt.
      // The fence passes only on the caller's own dispatch, so fencing after the
      // read proves the scope names that dispatch and not a successor's.
      const scope = await retryTransientHostRead(async () => {
        const read = await requireAgentScope(db, service);
        await fence?.(db);
        return read;
      });
      return fn(db, service, operation, scope);
    });
  const withBrowserDatabase = <T>(
    fn: (
      db: Database,
      repair: Awaited<ReturnType<typeof loadBrowserRepair>>,
      /** Each effect calls this in its own transaction. */
      authorize: (tx: Database) => Promise<void>,
    ) => Promise<T>,
  ) =>
    withAgentDatabase(async (db, _service, _operation, scope) => {
      if (publicResearchProductId(scope.repairInput))
        throw new Error("This Run is scoped to public product research.");
      return withExternalOAuthMember(
        async () => scope.ledgerPartyId,
        async () =>
          fn(db, await loadBrowserRepair(), async (tx) => {
            if (!(await findActivePurchaseAgentGrant(tx, scope.actorUserId)))
              throw createAppError(
                "RUN_CONTROL_REFUSED",
                "Purchase Agent authorization is required",
              );
          }),
      );
    });
  const productResearch = publicProductResearchService({
    async withTarget(generation, operation) {
      try {
        return await withHostDatabase(env, ctx, (db) =>
          publicProductResearchHost(db, runId, (tx, current) =>
            fence
              ? fence(tx)
              : fenceDispatchOnDb(
                  tx,
                  runId,
                  claimToken?.() ?? current,
                  current,
                ),
          ).withTarget(generation, operation),
        );
      } catch (error) {
        if (error instanceof WorkSupersededError) return null;
        throw error;
      }
    },
  });
  // Both transports recheck the live grant, owner and dispatch on the same connection.
  function delegate<T>(
    model: string,
    call:
      | { kind: "repair"; args: unknown }
      | { kind: "http"; body: ArrayBuffer | undefined; headers: Headers },
    refused: () => Promise<T>,
    invoke: (
      principal: import("~/server/http/authenticate").Principal,
    ) => Promise<T>,
  ) {
    return withDatabase(async (db, service) => {
      const auth = await service.loadAgentMcpAuth(db, runId);
      if (!agentImportRunPurpose.safeParse(auth.purpose).success)
        throw new Error(
          "This host service is available only to Mail import and photo inventory Runs",
        );
      const scope =
        auth.purpose === "purchase_repair" ? "purchase_repair" : undefined;
      if (
        call.kind === "repair"
          ? !scope || !auth.privatePurchaseRepair
          : scope !== undefined
      )
        return refused();
      if (!auth.grantId) {
        await service.pauseRunForAuthorization(db, runId);
        throw new Error("Purchase Agent authorization is required");
      }
      const passToken = claimToken?.();
      const generation =
        call.kind === "repair"
          ? callGeneration(call.args, auth.dispatchEventId)
          : stampedGeneration(call.body, auth.dispatchEventId);
      const { delegatedMcpPrincipal, delegatedRunHolds } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- MCP ingress loads only when a Run calls a tool (#5075).
        await import("~/server/http/authenticate");
      const ownsRun = scope
        ? service.ownsPrivatePurchaseRepair(auth, auth.actorUserId)
        : delegatedRunHolds(
            {
              actorUserId: auth.actorUserId,
              ledgerPartyId: auth.ledgerPartyId,
              public: { purpose: auth.purpose },
            },
            auth.actorUserId,
            auth.party,
          );
      if (
        auth.status !== "running" ||
        auth.deletedAt !== null ||
        auth.retiredAt !== null ||
        !generation ||
        !ownsRun
      )
        return refused();
      if (!fence) {
        try {
          await fenceDispatchOnDb(
            db,
            runId,
            passToken ?? generation,
            generation,
          );
        } catch (error) {
          if (error instanceof ClaimLapsedError) return refused();
          throw error;
        }
      }
      const grantId = auth.grantId;
      const contextHeaders = new Headers(
        call.kind === "http" ? call.headers : undefined,
      );
      contextHeaders.set("origin", new URL(MCP_URL).origin);
      const { createRequestContext, requireActor } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- MCP ingress loads only when a Run calls a tool (#5075).
        await import("~/server/http/request-context");
      return withRequestMemo(async () => {
        await memoizeInRequest(`currentParty:strong:${auth.actorUserId}`, () =>
          Promise.resolve(auth.party),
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
          scope,
        });
        return invoke(principal);
      });
    });
  }
  return {
    productResearch: {
      reserve: productResearch.reserve,
      verify: (input) =>
        withCfEnv(env, () =>
          runWithExecutionCtx(ctx, () => productResearch.verify(input)),
        ),
    },
    admitInference: (route) =>
      admissionRead(() =>
        withDatabase(async (db) => {
          await assertCoordinatorSend(db, runId, route);
        }),
      ),
    coordinatorRetired: () =>
      retryTransientHostRead(() =>
        withDatabase(async (db) => {
          return coordinatorRetired(db, runId);
        }),
      ),
    settledRepairSignals: () =>
      retryTransientHostRead(() =>
        withHostDatabase(env, ctx, async (db) =>
          (await loadBrowserRepair()).listSettledPurchaseRepairSignals(
            db,
            runId,
          ),
        ),
      ),
    authorizeRetirement: () =>
      withDatabase(async (db) => {
        return assertRetirableRun(db, runId);
      }),
    loadScope: () =>
      withDatabase(async (db, service) => {
        const scope = await service.loadRunScope(db, runId);
        const repair =
          scope.public.purpose === "purchase_repair"
            ? purchaseRepairRunInput.safeParse(scope.repairInput).data
            : undefined;
        const research = publicResearchScope(repair);
        return {
          purpose: agentImportRunPurpose.parse(scope.public.purpose),
          // A retired historical model name keeps the purpose's manifest model.
          coordinatorModel: supportedChatModelSchema.safeParse(
            scope.public.coordinatorModel,
          ).data,
          agentId: scope.public.agentId,
          generation: scope.public.dispatchEventId,
          ...(research && {
            publicProductResearch: true,
            includedOnly: research.includedOnly,
          }),
          ...(repair &&
            "includedOnly" in repair &&
            repair.includedOnly && { includedOnly: true }),
          ...(repair && isUnattended(scope.public) && { unattended: true }),
          ...(repair?.targetKind === "saved_page" && { savedPage: true }),
          ...(repair &&
            "investigation" in repair &&
            repair.investigation && { investigation: repair.mode }),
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
        if (await findActivePurchaseAgentGrant(db, scope.actorUserId)) return;
        await service.pauseRunForAuthorization(db, runId);
        throw new Error("Purchase Agent authorization is required");
      }),

    readRepair: (args, model, signal) =>
      delegate(
        model,
        { kind: "repair", args },
        async () => {
          throw new Error("Unauthorized repair read");
        },
        async (principal) => {
          const { readRepair } =
            // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- only private repair Runs need the scoped MCP binding.
            await import("~/server/mcp/private-repair-read");
          return readRepair(principal, args, signal);
        },
      ),
    writeRepair: (args, model, signal) =>
      delegate(
        model,
        { kind: "repair", args },
        async () => {
          throw new Error("Unauthorized repair write");
        },
        async (principal) => {
          const { writeRepair } =
            // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- only private repair Runs need the scoped MCP binding.
            await import("~/server/mcp/private-repair-read");
          return writeRepair(principal, args, signal);
        },
      ),
    receiptWork: (input, model, signal) => {
      const request = investigationReceiptWorkInput.parse(input);
      return delegate(
        model,
        {
          kind: "repair",
          args: {
            action: "receipt_work",
            _runExecution: { generation: request.generation },
          },
        },
        async () => {
          throw new Error("Unauthorized receipt repair");
        },
        async (principal) => {
          const { investigationReceiptWork } =
            // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- loads the receipt repair MCP tools only for this private capability.
            await import("./investigation-receipt-work");
          return investigationReceiptWork(
            principal,
            request,
            signal,
            (childId) =>
              runServicesFor(env, ctx, childId, {
                fence:
                  fence ??
                  ((db) =>
                    fenceDispatchOnDb(
                      db,
                      runId,
                      claimToken?.() ?? request.generation,
                      request.generation,
                    )),
              }),
          );
        },
      );
    },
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
      return delegate(
        model,
        { kind: "http", headers, body },
        async () => (await loadMcpIngress()).unauthorizedResponse(),
        async (principal) => {
          const { handleMcpHttpRequest, serveMcpWithPrincipal } =
            await loadMcpIngress();
          return handleMcpHttpRequest(
            new Request(target, { method: request.method, headers, body }),
            (_request, progress) => {
              progress.authenticated();
              return serveMcpWithPrincipal(progress, principal);
            },
          );
        },
      );
    },

    mailAttempt: (input) => {
      const parsed = mailAttemptInput.parse(input);
      return withAgentDatabase(async (db) =>
        recordMailAttempt(db, runId, parsed),
      );
    },
    claimNextWork: (input) => {
      const ref = purchaseAgentOperationRef.parse(input);
      return withAgentDatabase(async (db, service, operation, scope) => {
        const result = await operation.executeLeasedOperation(
          db,
          {
            runId,
            ...ref,
            kind: "claim_next_work",
            payload: { runId, ...ref },
          },
          async () => {
            const purpose = agentImportRunPurpose.parse(scope.public.purpose);
            // Load the claim implementation only for the Run that uses it.
            switch (purpose) {
              case "mail_import": {
                const { claimMailImportWork } =
                  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- each claim implementation loads only for the Run purpose that uses it.
                  await import("./mail-import-claim");
                try {
                  return await claimMailImportWork(db, runId);
                } catch (error) {
                  // PostgreSQL class 42 means invalid SQL or access rules. The
                  // coordinator cannot fix either by spending another turn.
                  const code = findPgError(error)?.code;
                  if (!code?.startsWith("42")) throw error;
                  await service.markRunFailed(db, {
                    runId,
                    dispatchEventId: scope.public.dispatchEventId,
                    failureCode: "agent_failed",
                    detail: `Mail claim failed with PostgreSQL ${code}. Retry after the query is fixed.`,
                  });
                  return { kind: "stopped" as const };
                }
              }
              case "photo_inventory": {
                const { claimPhotoInventoryWork } =
                  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- each claim implementation loads only for the Run purpose that uses it.
                  await import("~/domains/photo-import/server/repo/run/photo-run");
                return claimPhotoInventoryWork(db, runId);
              }
              case "purchase_repair":
                return null;
            }
          },
        );
        // A leased operation can replay a previously disclosed original.
        // Check the current authorization even on that path.
        if (result?.kind === "email")
          await withTransactionDatabase(db, async (tx) => {
            const repair = await loadReceiptRepairHandoff(tx, runId);
            if (!repair) return;
            if (
              !matchesReceiptRepairRef(repair, result.email) ||
              result.email.checksum !== repair.candidate.checksum
            )
              throw receiptRepairRefused(
                "This claim no longer matches the selected receipt.",
              );
            await assertMailRunMembership(
              repositoryQueries(tx),
              runId,
              repair.original.orderMailId,
            );
          });
        return result;
      });
    },

    recordAgentUsage: (input) => {
      const { source, ...event } = agentUsageEvent.parse(input);
      if (claimToken && !claimToken())
        return Promise.reject(new Error("Coordinator has no active claim"));
      return withHostDatabase(env, ctx, async (db, service) => {
        let emailId: EmailId | null = null;
        if (source) {
          const cacheKey = `${source.mailboxId}\0${source.messageId}`;
          const cached = emailIdCache.get(cacheKey);
          if (cached !== undefined) {
            emailId = cached;
          } else {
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
      return withAgentDatabase((db, _service, operation, scope) =>
        operation.executeLeasedOperation(
          db,
          { ...payload, kind: "stop_for_review", payload },
          async () => {
            // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- review loads only when a Run stops or settles.
            const { stopRunForReview } = await import("./run-review");
            return stopRunForReview(db, {
              runId,
              operationId: payload.operationId,
              kind:
                payload.reason === "navigation_ambiguity"
                  ? "expected_order_not_found"
                  : "other",
              summary: payload.detail ?? payload.reason.replaceAll("_", " "),
              dispatchEventId: scope.public.dispatchEventId,
            });
          },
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
      return withDatabase(async (db) => {
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- review loads only when a Run stops or settles.
        const { reconcileSettledRun } = await import("./run-review");
        return reconcileSettledRun(db, payload);
      });
    },

    enqueueBrowserCommand: (input) => {
      const parsed = enqueueBrowserCommandInput.parse(input);
      return withBrowserDatabase((db, repair, authorize) =>
        repair.enqueueBrowserCommand(db, runId, parsed, authorize),
      );
    },

    readBrowserCommand: (input) => {
      const parsed = readBrowserCommandInput.parse(input);
      return withBrowserDatabase((db, repair) =>
        repair.readBrowserCommand(db, runId, parsed),
      );
    },

    saveBrowserRepairProposal: (input) => {
      const parsed = saveBrowserRepairProposalInput.parse(input);
      return withBrowserDatabase((db, repair, authorize) =>
        repair.saveBrowserRepairProposal(db, runId, parsed, authorize),
      );
    },
  };
}

export async function purchaseAgentMcpTools(
  purpose?: AgentImportRunPurpose,
  investigation?: "investigate" | "repair",
) {
  return purchaseAgentToolCatalog(purpose, investigation);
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
  return callGeneration(
    z.object({ params: z.object({ arguments: z.unknown() }) }).parse(decoded)
      .params.arguments,
    liveGeneration,
  );
}

function callGeneration(args: unknown, liveGeneration: string | null) {
  const call = z
    .looseObject({
      action: z.string(),
      _runExecution: z
        .looseObject({ generation: z.string().min(1) })
        .optional(),
    })
    .parse(args);
  if (call.action === "describe") return liveGeneration ?? undefined;
  const generation = call._runExecution?.generation;
  if (!generation || generation !== liveGeneration)
    throw new Error("Tool call has no live originating request generation.");
  return generation;
}
