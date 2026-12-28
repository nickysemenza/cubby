import {
  productRepairKind,
  purchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  userId,
  runEntityId,
  vendorAccountId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  AGENT_AUTHORIZATION_REQUIRED,
  AGENT_AUTHORIZATION_WAIT,
  agentImportRunPurpose,
  coordinatorModelFor,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import {
  type AgentFailureCode,
  type AgentProgressEvent,
  agentProgressEvent,
} from "@cubby/schemas/purchase-agent-services";
import {
  runShortcode,
  runPurpose,
  runScope,
} from "@cubby/schemas/purchase-import";
import {
  runControlAction as memberAction,
  isExecutedRunPurpose,
  isMemberStartedRun,
  mailResearchRunInput,
  runWorkClass,
} from "@cubby/schemas/run-fields";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  not,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { activePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import {
  loadRunController,
  loadRunControlScopeByShortcode,
} from "~/domains/run/server/repo/control-scope";
import { UNRESOLVED_TARGET_STATES } from "~/domains/run/server/repo/purpose-lifecycle";
import {
  readRunPurpose,
  runPurposePolicy,
} from "~/domains/run/server/repo/purpose-policy";
import { failOperationsForRun } from "~/domains/run/server/repo/run-operation";
import { recordRunProgress } from "~/domains/run/server/repo/run-progress";
import {
  type FailedStepSignature,
  reopenFailedRunSteps,
} from "~/domains/run/server/repo/run-step";
import { queueRunSummary } from "~/domains/run/server/repo/run-summary-job";
import {
  requestHostedTurnRetirement,
  stopRunExecution,
} from "~/domains/run/server/repo/run-work-retirement";
import { runControlRefusal } from "~/domains/run/server/run-control-rules";
import {
  getExecutionCtx,
  getPurchaseImportRunAgentNamespace,
  runCoordinator,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { oauthRefreshToken } from "~/server/db/auth.schema";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import {
  databaseForTransaction,
  getDb,
  runAfterCommit,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer, related } from "~/server/db/helpers/related";
import {
  ledgerParty,
  run as runTable,
  runControlEvent,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  hostedRunStepPurposeSchema,
} from "~/server/worker/background-jobs";
import { runPurposeLifecycle } from "~/server/workflows/runs/run-purposes";

const log = createLogger("run-control");

/**
 * Schedule a coordinator Run after commit and send fresh member repairs
 * directly once their queued backup is in place.
 */
export async function scheduleCoordinatorExecution(
  db: Database,
  input: {
    runId: RunId;
    purpose: string;
    eventId: string;
    trigger?: string;
    memberRequested?: boolean;
    commitSeqBase?: number | null;
    isNewRun?: boolean;
    /** Backoff before the coordinator starts, e.g. after a transient end. */
    delaySeconds?: number;
  },
): Promise<void> {
  const parsedPurpose = agentImportRunPurpose.parse(input.purpose);
  await runAfterCommit(db, async () => {
    const queued = await enqueueBackgroundJob(
      {
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "run_step",
        runId: input.runId,
        purpose: parsedPurpose,
        reason: input.isNewRun ? "start" : "resume",
      },
      input.delaySeconds ? { delaySeconds: input.delaySeconds } : undefined,
    );
    if (
      queued &&
      parsedPurpose === "purchase_repair" &&
      input.isNewRun &&
      input.memberRequested &&
      runWorkClass(input) === "immediate" &&
      input.delaySeconds === undefined
    ) {
      const namespace = getPurchaseImportRunAgentNamespace();
      const ctx = getExecutionCtx();
      if (namespace && ctx)
        ctx.waitUntil(
          Promise.resolve()
            .then(() =>
              runCoordinator(
                namespace,
                importRunAgentIdentity(input.runId, parsedPurpose),
              ).startNow(),
            )
            .catch((error: unknown) => {
              log.warn("repair start wake failed", {
                runId: input.runId,
                error,
              });
            }),
        );
    }
  });
}

const runsOwnCoordinator = sql`NOT (
  ${runTable.purpose} = 'mail_import'
  AND coalesce(${runTable.input} ? 'receiptRepair', false)
)`;

/**
 * Consumer-side fence: only the active event generation may admit the agent.
 */
export async function acknowledgeRunCoordinator(
  db: Database,
  input: { runId: RunId; eventId: string },
) {
  const [run] = await getDb(db)
    .update(runTable)
    .set({
      coordinatorStartedAt: new Date(),
      dispatchError: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(runTable.id, runEntityId.parse(input.runId)),
        eq(runTable.dispatchEventId, input.eventId),
        eq(runTable.status, "running"),
        isNull(runTable.coordinatorStartedAt),
        runsOwnCoordinator,
      ),
    )
    .returning({ id: runTable.id });
  return Boolean(run);
}

/**
 * Run purpose preflight and generation fence before coordinator admission.
 */
export async function canDispatchRunCoordinator(
  db: Database,
  input: { runId: RunId; eventId: string },
) {
  const runId = runEntityId.parse(input.runId);
  await (
    await runPurposeLifecycle(await readRunPurpose(db, runId))
  )?.beforeCoordinatorAdmission?.(db, runId, input.eventId);
  const [run] = await getDb(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(
      and(
        eq(runTable.id, runEntityId.parse(input.runId)),
        eq(runTable.dispatchEventId, input.eventId),
        eq(runTable.status, "running"),
        isNull(runTable.coordinatorStartedAt),
        runsOwnCoordinator,
      ),
    )
    .limit(1);
  return Boolean(run);
}

export async function loadRunScope(db: Database, runId: RunId) {
  const parsedRunId = runEntityId.parse(runId);
  const [row] = await getDb(db)
    .select({
      runId: runTable.id,
      publicId: runTable.shortcode,
      agentId: runTable.agentSessionId,
      trigger: runTable.trigger,
      repairInput: sql`CASE WHEN ${runTable.purpose} = ${runPurpose.enum.purchase_repair} THEN ${runTable.input} END`,
      purpose: runTable.purpose,
      status: runTable.status,
      vendorAccountId: runTable.vendorAccountId,
      vendorId: sql<VendorId | null>`coalesce(${runTable.vendorId}, ${vendor.id})`,
      vendorLabel: sql<string | null>`${vendorAccountLabelSql}`,
      allowedHosts: vendor.browserDomains,
      navigationHints: vendor.agentHints,
      website: vendor.website,
      ledgerPartyId: runTable.ledgerPartyId,
      actorUserId: runTable.actorUserId,
      coordinatorModel: runTable.coordinatorModel,
      skillRevision: runTable.skillRevision,
      runtimeRevision: runTable.runtimeRevision,
      dispatchEventId: runTable.dispatchEventId,
      dispatchError: runTable.dispatchError,
      coordinatorStartedAt: runTable.coordinatorStartedAt,
      deletedAt: runTable.deletedAt,
      retiredAt: runTable.retiredAt,
      runUpdatedAt: runTable.updatedAt,
      startedAt: runTable.startedAt,
    })
    .from(runTable)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, runTable.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .leftJoin(
      vendor,
      and(
        or(
          eq(vendor.id, runTable.vendorId),
          eq(vendor.id, vendorAccount.vendorId),
        ),
        notDeleted(vendor),
      ),
    )
    .innerJoin(
      ledgerParty,
      and(eq(ledgerParty.id, runTable.ledgerPartyId), notDeleted(ledgerParty)),
    )
    .where(eq(runTable.id, parsedRunId))
    .limit(1);
  // Only runs that group AI work lack a party, and they have no import scope.
  if (!row || !row.agentId || !row.actorUserId || !row.ledgerPartyId)
    throw createAppError(
      "RUN_CONTROL_UNSUPPORTED",
      "Import run ownership is unavailable",
    );
  return {
    public: runScope.parse({
      runId: row.runId,
      shortcode: row.publicId,
      agentId: row.agentId,
      trigger: row.trigger,
      purpose: row.purpose,
      status: row.status,
      vendorAccountId: row.vendorAccountId,
      vendorLabel: row.vendorLabel,
      allowedHosts: row.allowedHosts ?? [],
      navigationHints: row.navigationHints,
      coordinatorModel: row.coordinatorModel,
      skillRevision: row.skillRevision,
      runtimeRevision: row.runtimeRevision,
      dispatchEventId: row.dispatchEventId,
      dispatchError: row.dispatchError,
      coordinatorStartedAt: row.coordinatorStartedAt?.toISOString() ?? null,
    }),
    website: row.website,
    repairInput: row.repairInput,
    ledgerPartyId: row.ledgerPartyId,
    vendorId: row.vendorId,
    actorUserId: row.actorUserId,
    deletedAt: row.deletedAt,
    retiredAt: row.retiredAt,
    runUpdatedAt: row.runUpdatedAt,
    startedAt: row.startedAt,
  };
}

export async function findRunScopeByShortcode(db: Database, publicId: string) {
  const parsedPublicId = runShortcode.parse(publicId);
  const [row] = await getDb(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.shortcode, parsedPublicId))
    .limit(1);
  return row ? loadRunScope(db, row.id) : null;
}

export async function loadRunScopeByShortcode(db: Database, publicId: string) {
  const scope = await findRunScopeByShortcode(db, publicId);
  if (!scope) throw new Error("Purchase import run was not found");
  return scope;
}

/**
 * Single-query authorization snapshot for an in-process coordinator MCP call:
 * verifies the Run's live LedgerParty ownership, the actor's active OAuth
 * delegation grant, and the actor's member LedgerParty without Vendor joins.
 */
export async function loadAgentMcpAuth(
  db: Database,
  runId: RunId,
  lockRun: boolean | "no key update" = false,
) {
  const parsedRunId = runEntityId.parse(runId);
  const query = getDb(db)
    .select({
      runId: runTable.id,
      agentId: runTable.agentSessionId,
      purpose: runTable.purpose,
      repairInput: sql`CASE WHEN ${runTable.purpose} = ${runPurpose.enum.purchase_repair} THEN ${runTable.input} END`,
      status: runTable.status,
      trigger: runTable.trigger,
      dispatchEventId: runTable.dispatchEventId,
      deletedAt: runTable.deletedAt,
      retiredAt: runTable.retiredAt,
      ledgerPartyId: runTable.ledgerPartyId,
      actorUserId: runTable.actorUserId,
      grantId: sql<string | null>`(
        SELECT ${oauthRefreshToken.id}
        FROM ${oauthRefreshToken}
        WHERE ${activePurchaseAgentGrant(outer(runTable.actorUserId))}
        ORDER BY ${oauthRefreshToken.createdAt} DESC
        LIMIT 1
      )`,
      party: sql<{ id: string; shortcode: string; name: string } | null>`(
        SELECT jsonb_build_object('id', mp.id, 'shortcode', mp.shortcode, 'name', mp.name)
        FROM "LedgerParty" mp
        WHERE mp."userId" = ${outer(runTable.actorUserId)}
          AND mp.kind = ${ledgerPartyKind.enum.member}
          AND ${notDeleted("mp")}
        LIMIT 1
      )`,
    })
    .from(runTable)
    .innerJoin(
      ledgerParty,
      and(eq(ledgerParty.id, runTable.ledgerPartyId), notDeleted(ledgerParty)),
    )
    .where(eq(runTable.id, parsedRunId))
    .limit(1);
  const [row] = lockRun
    ? await query.for(lockRun === true ? "share" : lockRun, { of: runTable })
    : await query;
  // Only runs that group AI work lack a party, and they have no import scope.
  if (!row || !row.agentId || !row.actorUserId || !row.ledgerPartyId)
    throw createAppError(
      "RUN_CONTROL_UNSUPPORTED",
      "Import run ownership is unavailable",
    );
  const repairInput = purchaseRepairRunInput.safeParse(row.repairInput).data;
  return {
    runId: row.runId,
    agentId: row.agentId,
    purpose: row.purpose,
    privatePurchaseRepair:
      row.purpose === "purchase_repair" &&
      z
        .object({
          kind: z.literal("purchase_repair"),
          publicResearch: z.undefined().optional(),
        })
        .safeParse(row.repairInput).success &&
      repairInput !== undefined,
    status: row.status,
    trigger: row.trigger,
    savedPage: repairInput?.targetKind === "saved_page",
    dispatchEventId: row.dispatchEventId,
    deletedAt: row.deletedAt,
    retiredAt: row.retiredAt,
    ledgerPartyId: row.ledgerPartyId,
    actorUserId: userId.parse(row.actorUserId),
    grantId: row.grantId,
    party: row.party
      ? {
          id: parseEntityId("ledgerParty", row.party.id),
          shortcode: parseShortcodeFor("ledgerParty", row.party.shortcode),
          name: row.party.name,
        }
      : null,
  };
}

export function ownsPrivatePurchaseRepair(
  auth: Awaited<ReturnType<typeof loadAgentMcpAuth>>,
  actorUserId: string,
) {
  return (
    auth.privatePurchaseRepair &&
    auth.actorUserId === actorUserId &&
    auth.party?.id === auth.ledgerPartyId
  );
}

export async function updateAgentProgress(
  db: Database,
  rawInput: AgentProgressEvent,
  options?: { fence?: (tx: Database) => Promise<void> },
) {
  const input = agentProgressEvent.parse(rawInput);
  return recordRunProgress(db, input, undefined, options);
}

export async function pauseRunForAuthorization(db: Database, runId: RunId) {
  const [run] = await getDb(db)
    .update(runTable)
    .set({
      status: "paused_auth",
      failureCode: AGENT_AUTHORIZATION_REQUIRED,
      dispatchError: AGENT_AUTHORIZATION_WAIT,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(runTable.id, runEntityId.parse(runId)),
        eq(runTable.status, "running"),
      ),
    )
    .returning({ publicId: runTable.shortcode });
  return run ? { publicId: run.publicId } : null;
}

export async function resumeAuthorizedRuns(
  db: Database,
  actorUserId: string,
  now = new Date(),
) {
  const owner = userId.parse(actorUserId);
  const repairCutoff = new Date(now.getTime() - 60_000);
  return withTransaction(db, async (tx) => {
    const resumed = await tx
      .update(runTable)
      .set({
        status: "running",
        dispatchEventId: sql`gen_random_uuid()`,
        dispatchError: null,
        failureCode: null,
        endedAt: null,
        coordinatorStartedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(runTable.actorUserId, owner),
          eq(runTable.status, "paused_auth"),
          inArray(runTable.purpose, [...agentImportRunPurpose.options]),
          runsOwnCoordinator,
          notDeleted(runTable),
          isNull(runTable.retiredAt),
        ),
      )
      .returning({
        id: runTable.id,
        publicId: runTable.shortcode,
        purpose: runTable.purpose,
        trigger: runTable.trigger,
        eventId: runTable.dispatchEventId,
      });
    const interrupted = await tx
      .select({
        id: runTable.id,
        publicId: runTable.shortcode,
        purpose: runTable.purpose,
        trigger: runTable.trigger,
        eventId: runTable.dispatchEventId,
      })
      .from(runTable)
      .where(
        and(
          eq(runTable.actorUserId, owner),
          eq(runTable.status, "running"),
          inArray(runTable.purpose, [...agentImportRunPurpose.options]),
          runsOwnCoordinator,
          notDeleted(runTable),
          isNull(runTable.retiredAt),
          isNull(runTable.coordinatorStartedAt),
          isNotNull(runTable.dispatchEventId),
          lt(runTable.updatedAt, repairCutoff),
        ),
      );
    const txDb = databaseForTransaction(tx);
    for (const item of [...resumed, ...interrupted])
      if (item.eventId)
        await scheduleCoordinatorExecution(txDb, {
          runId: item.id,
          purpose: item.purpose,
          eventId: item.eventId,
          trigger: item.trigger,
        });
    if (resumed.length) await requestHostedTurnRetirement(txDb);
    return [...resumed, ...interrupted];
  });
}

const includedOnlyPurchaseRepairRun = sql`
  ${runTable.purpose} = ${runPurpose.enum.purchase_repair}
  AND (
    ${runTable.input}->>'kind' = ${productRepairKind.enum.included_product_research}
    OR ${runTable.input}->'includedOnly' = 'true'::jsonb
  )
`;

/** Manual and authorization pauses stay stopped. */
const fundingStoppedImports = (
  now: Date,
  options?: { includedAvailable?: boolean },
) =>
  and(
    inArray(runTable.status, ["paused_auth", "needs_review"]),
    eq(runTable.failureCode, "execution_limit"),
    inArray(runTable.purpose, [...agentImportRunPurpose.options]),
    runsOwnCoordinator,
    lt(runTable.updatedAt, now),
    notDeleted(runTable),
    isNull(runTable.retiredAt),
    options?.includedAvailable === false
      ? sql`(${includedOnlyPurchaseRepairRun}) IS NOT TRUE`
      : undefined,
    // The work moved even if the successor was deleted.
    not(
      related(
        runTable,
        (successor) => eq(successor.predecessorRunId, outer(runTable.id)),
        { includeDeleted: true },
      ).exists(),
    ),
  );

export async function countFundingStoppedImports(db: Database, now: Date) {
  const [row] = await getDb(db)
    .select({ n: count() })
    .from(runTable)
    .where(fundingStoppedImports(now));
  return row?.n ?? 0;
}

export async function redispatchFundingPausedImports(
  db: Database,
  now = new Date(),
  options?: { includedAvailable?: boolean },
) {
  return withTransaction(db, async (tx) => {
    const resumed = await tx
      .update(runTable)
      .set({
        status: "running",
        dispatchEventId: sql`gen_random_uuid()`,
        dispatchError: null,
        failureCode: null,
        endedAt: null,
        coordinatorStartedAt: null,
        progress: sql`CASE WHEN ${runTable.progress} IS NOT NULL THEN ${runTable.progress} - 'fundingWaitUntil' ELSE NULL END`,
        updatedAt: now,
      })
      .where(fundingStoppedImports(now, options))
      .returning({
        id: runTable.id,
        purpose: runTable.purpose,
        trigger: runTable.trigger,
        eventId: runTable.dispatchEventId,
      });
    const txDb = databaseForTransaction(tx);
    for (const item of resumed)
      if (item.eventId)
        await scheduleCoordinatorExecution(txDb, {
          runId: item.id,
          purpose: item.purpose,
          eventId: item.eventId,
          trigger: item.trigger,
        });
    if (resumed.length) await requestHostedTurnRetirement(txDb);
    return resumed.length;
  });
}

export async function pauseAuthorizedRuns(db: Database, actorUserId: string) {
  // Only agent imports resume on authorization. Mail discovery reads a pause
  // without a code as stopped by its member.
  const agentRun = inArray(runTable.purpose, [
    ...agentImportRunPurpose.options,
  ]);
  const paused = await getDb(db)
    .update(runTable)
    .set({
      status: "paused_auth",
      failureCode: sql`CASE WHEN ${agentRun} THEN ${AGENT_AUTHORIZATION_REQUIRED} ELSE ${runTable.failureCode} END`,
      dispatchError: sql`CASE WHEN ${agentRun} THEN ${AGENT_AUTHORIZATION_WAIT} ELSE ${runTable.dispatchError} END`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(runTable.actorUserId, userId.parse(actorUserId)),
        eq(runTable.status, "running"),
      ),
    )
    .returning({ id: runTable.id });
  return paused.map(({ id }) => ({ id }));
}

export const STALE_RUN_MS = 2 * 60 * 60_000;

export const assertRunActive = (status: string) => {
  if (status !== "running")
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      `Import run is fenced in status ${status}`,
    );
};

/**
 * Called through the `PurchaseImportService` RPC namespace in cf-server.ts.
 * The purpose's lifecycle decides what a failure leaves behind.
 */
export async function markRunFailed(
  db: Database,
  input: {
    runId: RunId;
    failureCode: AgentFailureCode;
    detail?: string;
    dispatchEventId?: string | null;
  },
) {
  const runId = runEntityId.parse(input.runId);
  const run = await withTransaction(db, async (tx) => {
    const [failed] = await tx
      .update(runTable)
      .set({
        status: "failed",
        failureCode: input.failureCode,
        // The Run page's raw failure text, as `failWorkflowRun` records it.
        ...(input.detail !== undefined && { dispatchError: input.detail }),
        endedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(runTable.id, runId),
          eq(runTable.status, "running"),
          input.dispatchEventId === undefined
            ? undefined
            : input.dispatchEventId === null
              ? isNull(runTable.dispatchEventId)
              : eq(runTable.dispatchEventId, input.dispatchEventId),
        ),
      )
      .returning({
        purpose: runTable.purpose,
        trigger: runTable.trigger,
        ledgerPartyId: runTable.ledgerPartyId,
      });
    if (!failed) return failed;
    await requestHostedTurnRetirement(databaseForTransaction(tx));
    await queueRunSummary(databaseForTransaction(tx), runId);
    await recordChange(tx, {
      kind: "source",
      categories: ["run"],
      ringFromBackground: isMemberStartedRun(failed),
    });
    await (
      await runPurposeLifecycle(failed.purpose)
    )?.failed?.(tx, {
      runId,
      ledgerPartyId: failed.ledgerPartyId,
      failureCode: input.failureCode,
      detail: input.detail,
    });
    return true;
  });
  return { failed: Boolean(run), detail: input.detail ?? null };
}

const runControlInput = z.object({
  runPublicId: runShortcode,
  action: memberAction,
});

const runControlAction = z.enum(["prompt", ...memberAction.options]);

export async function recordRunControlEvent(
  db: Database,
  actor: ActorContext,
  rawInput: {
    runPublicId: string;
    action: z.input<typeof runControlAction>;
  },
) {
  const input = z
    .object({ runPublicId: runShortcode, action: runControlAction })
    .parse(rawInput);
  const scope = await loadRunControlScopeByShortcode(db, input.runPublicId);
  const controller = await loadRunController(db, actor);
  if (!controller)
    throw new Error("Purchase import run is not owned by this member");
  const [event] = await getDb(db)
    .insert(runControlEvent)
    .values({
      runId: scope.runId,
      action: input.action,
      controllerUserId: userId.parse(controller.userId),
      controllerName: controller.name,
      controllerEmail: controller.email,
      controllerLedgerPartyId: controller.ledgerPartyId,
      controllerLedgerPartyShortcode: controller.ledgerPartyShortcode,
      controllerLedgerPartyName: controller.ledgerPartyName,
      controllerLedgerPartyKind: controller.ledgerPartyKind,
    })
    .returning({
      id: runControlEvent.id,
      createdAt: runControlEvent.createdAt,
    });
  if (!event) throw new Error("Import run control event was not recorded");
  return event;
}

export async function controlRun(
  db: Database,
  actor: ActorContext,
  rawInput: z.input<typeof runControlInput>,
  /** The failed steps the member confirmed; `retry_failed_slice` needs them. */
  confirmedSteps: readonly FailedStepSignature[] = [],
) {
  const input = runControlInput.parse(rawInput);
  const scope = await loadRunControlScopeByShortcode(db, input.runPublicId);
  const controller = await loadRunController(db, actor);
  if (!controller)
    throw new Error("Purchase import run is not owned by this member");
  const policy = runPurposePolicy(runPurpose.parse(scope.purpose));
  if (
    !isExecutedRunPurpose(scope.purpose) &&
    policy.control === "owner" &&
    scope.ledgerPartyId !== controller.ledgerPartyId
  )
    throw new Error("Only the member this Run belongs to can control it");
  return withTransaction(db, async (tx) => {
    if (scope.vendorAccountId)
      await advisoryXactLock(tx, "run-vendor-account", scope.vendorAccountId);
    const [locked] = await tx
      .select({
        status: runTable.status,
        failureCode: runTable.failureCode,
        ledgerPartyId: runTable.ledgerPartyId,
        actorUserId: runTable.actorUserId,
        actorName: runTable.actorName,
        actorEmail: runTable.actorEmail,
        actorLedgerPartyShortcode: runTable.actorLedgerPartyShortcode,
        actorLedgerPartyName: runTable.actorLedgerPartyName,
        actorLedgerPartyKind: runTable.actorLedgerPartyKind,
        vendorAccountId: runTable.vendorAccountId,
        vendorId: runTable.vendorId,
        purpose: runTable.purpose,
        trigger: runTable.trigger,
        parentRunId: runTable.parentRunId,
        notes: runTable.notes,
        clientKey: runTable.clientKey,
        input: runTable.input,
        skillRevision: runTable.skillRevision,
        runtimeRevision: runTable.runtimeRevision,
        dispatchEventId: runTable.dispatchEventId,
        coordinatorStartedAt: runTable.coordinatorStartedAt,
        decisionRevision: runTable.decisionRevision,
        retiredAt: runTable.retiredAt,
      })
      .from(runTable)
      .where(eq(runTable.id, scope.runId))
      .limit(1)
      // A key-preserving lock: this transaction also touches child rows
      // whose foreign keys share-lock the Run, so a full lock could deadlock.
      .for("no key update");
    if (!locked) throw new Error("Purchase import run was not found");
    if (locked.vendorAccountId !== scope.vendorAccountId)
      throw new Error("Purchase import control account changed.");
    if (locked.ledgerPartyId !== scope.ledgerPartyId)
      throw new Error("Purchase import control owner changed.");
    const [existingSuccessor] = await tx
      .select({
        id: runTable.id,
        publicId: runTable.shortcode,
        status: runTable.status,
        deletedAt: runTable.deletedAt,
      })
      .from(runTable)
      .where(eq(runTable.predecessorRunId, scope.runId))
      .orderBy(desc(runTable.startedAt))
      .limit(1);
    const [liveSuccessor] =
      existingSuccessor && existingSuccessor.deletedAt === null
        ? [existingSuccessor]
        : await tx
            .select({
              id: runTable.id,
              publicId: runTable.shortcode,
              status: runTable.status,
            })
            .from(runTable)
            .where(
              and(
                eq(runTable.predecessorRunId, scope.runId),
                notDeleted(runTable),
              ),
            )
            .orderBy(desc(runTable.startedAt))
            .limit(1);
    const row = {
      ...locked,
      hasSuccessor: existingSuccessor !== undefined,
      hasLiveSuccessor: liveSuccessor !== undefined,
      receiptRepair:
        locked.purpose === "mail_import" &&
        Boolean(
          mailResearchRunInput.safeParse(locked.input).data?.receiptRepair,
        ),
      coordinatorStarted: locked.coordinatorStartedAt !== null,
      retired: locked.retiredAt !== null,
    };
    const refusal = runControlRefusal(input.action, row);
    if (refusal) throw createAppError("RUN_CONTROL_REFUSED", refusal);
    if (input.action === "restart") {
      const lifecycle = await runPurposeLifecycle(locked.purpose);
      if (!lifecycle)
        throw new Error("Only agent import runs can be started again");
      const sourceTargets = (await lifecycle.targets(tx, scope.runId)).filter(
        (target) => target.transferable !== false,
      );
      const ownershipRefusal = runControlRefusal("restart", {
        ...row,
        hasOwnedInputs: sourceTargets.length > 0,
      });
      if (ownershipRefusal)
        throw createAppError("RUN_CONTROL_REFUSED", ownershipRefusal);
      const successorId = runEntityId.parse(crypto.randomUUID());
      const dispatchEventId = crypto.randomUUID();
      const successor = await insertWithShortcode(tx, "run", {
        id: successorId,
        ledgerPartyId: locked.ledgerPartyId,
        actorUserId: userId.parse(controller.userId),
        actorName: controller.name,
        actorEmail: controller.email,
        actorLedgerPartyShortcode: controller.ledgerPartyShortcode,
        actorLedgerPartyName: controller.ledgerPartyName,
        actorLedgerPartyKind: controller.ledgerPartyKind,
        vendorAccountId: locked.vendorAccountId,
        vendorId: locked.vendorId,
        predecessorRunId: scope.runId,
        // Earlier-attempt detection orders Runs by startedAt; admission stamps
        // it from this clock too, never the database default.
        startedAt: new Date(),
        parentRunId: policy.successorKeepsParent ? locked.parentRunId : null,
        purpose: locked.purpose,
        trigger: "manual",
        notes: locked.notes,
        input: locked.input,
        coordinatorModel: coordinatorModelFor(
          agentImportRunPurpose.parse(locked.purpose),
        ),
        skillRevision: locked.skillRevision,
        runtimeRevision: locked.runtimeRevision,
        dispatchEventId,
        agentSessionId: importRunAgentIdentity(
          successorId,
          agentImportRunPurpose.parse(locked.purpose),
        ),
      });
      await lifecycle.handOff(tx, {
        from: scope.runId,
        to: successorId,
        carried: sourceTargets,
        restart: true,
      });
      await scheduleCoordinatorExecution(databaseForTransaction(tx), {
        runId: successorId,
        purpose: locked.purpose,
        eventId: dispatchEventId,
        trigger: "manual",
        memberRequested: true,
        isNewRun: true,
      });
      return {
        publicId: input.runPublicId,
        status: locked.status,
        successorRunId: successorId,
        successorRunPublicId: successor.shortcode,
        successorStatus: successor.status,
        created: true,
        dispatchRunId: successorId,
        dispatchPublicId: successor.shortcode,
        dispatchPurpose: locked.purpose,
        dispatchEventId,
      };
    }
    await tx.insert(runControlEvent).values({
      runId: scope.runId,
      action: input.action,
      controllerUserId: userId.parse(controller.userId),
      controllerName: controller.name,
      controllerEmail: controller.email,
      controllerLedgerPartyId: controller.ledgerPartyId,
      controllerLedgerPartyShortcode: controller.ledgerPartyShortcode,
      controllerLedgerPartyName: controller.ledgerPartyName,
      controllerLedgerPartyKind: controller.ledgerPartyKind,
    });
    await recordChange(tx, { kind: "source", categories: ["run"] });
    if (input.action === "wake_now" || input.action === "retry_failed_slice") {
      if (
        isExecutedRunPurpose(locked.purpose) &&
        locked.actorUserId !== systemActor().userId &&
        locked.actorUserId !== actor.userId &&
        locked.ledgerPartyId !== controller.ledgerPartyId
      )
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Only the member this Run belongs to can control it",
        );
      const txDb = databaseForTransaction(tx);
      const action = input.action;
      const parsedPurpose = hostedRunStepPurposeSchema.safeParse(
        locked.purpose,
      );
      if (action === "retry_failed_slice") {
        const reopened = await reopenFailedRunSteps(
          txDb,
          scope.runId,
          confirmedSteps,
        );
        if (reopened.length === 0)
          throw createAppError(
            "RUN_CONTROL_REFUSED",
            "This Run has no failed steps to retry.",
          );
      }
      if (parsedPurpose.success) {
        const targetPurpose = parsedPurpose.data;
        await runAfterCommit(txDb, async () => {
          await enqueueBackgroundJob({
            version: BACKGROUND_JOB_MESSAGE_VERSION,
            kind: "run_step",
            runId: scope.runId,
            purpose: targetPurpose,
            reason:
              action === "wake_now" ? "member_wake" : "retry_failed_slice",
          });
        });
      }
      return { publicId: input.runPublicId, status: locked.status };
    }
    if (input.action === "retry_dispatch") {
      const dispatchEventId = crypto.randomUUID();
      await tx
        .update(runTable)
        .set({
          status: "running",
          failureCode: null,
          endedAt: null,
          dispatchEventId,
          dispatchError: null,
          coordinatorModel: coordinatorModelFor(
            agentImportRunPurpose.parse(locked.purpose),
          ),
          updatedAt: new Date(),
        })
        .where(eq(runTable.id, scope.runId));
      await scheduleCoordinatorExecution(databaseForTransaction(tx), {
        runId: scope.runId,
        purpose: locked.purpose,
        eventId: dispatchEventId,
        trigger: locked.trigger,
        memberRequested: true,
      });
      await requestHostedTurnRetirement(databaseForTransaction(tx), true);
      return {
        publicId: input.runPublicId,
        status: "running" as const,
        dispatchRunId: scope.runId,
        dispatchPublicId: input.runPublicId,
        dispatchPurpose: locked.purpose,
        dispatchEventId,
      };
    }
    if (input.action === "retry") {
      if (liveSuccessor) {
        return {
          publicId: input.runPublicId,
          status: locked.status,
          successorRunId: liveSuccessor.id,
          successorRunPublicId: liveSuccessor.publicId,
          successorStatus: liveSuccessor.status,
          created: false,
        };
      }
      const successorVendorAccountId = locked.vendorAccountId
        ? vendorAccountId.parse(locked.vendorAccountId)
        : null;
      const successorId = runEntityId.parse(crypto.randomUUID());
      const dispatchEventId = crypto.randomUUID();
      const lifecycle = await runPurposeLifecycle(locked.purpose);
      if (!lifecycle) throw new Error("Only agent import runs can be retried");
      const unresolvedTargets = (
        await lifecycle.targets(tx, scope.runId)
      ).filter(
        (target) =>
          target.transferable !== false &&
          UNRESOLVED_TARGET_STATES.has(target.state),
      );
      const targetRefusal = runControlRefusal("retry", {
        ...row,
        unresolvedTargets: unresolvedTargets.length,
      });
      if (targetRefusal)
        throw createAppError("RUN_CONTROL_REFUSED", targetRefusal);
      const successorInput =
        lifecycle.retryInput?.(locked.input, unresolvedTargets) ?? locked.input;
      const successor = await insertWithShortcode(tx, "run", {
        id: successorId,
        ledgerPartyId: locked.ledgerPartyId,
        actorUserId: locked.actorUserId,
        actorName: locked.actorName,
        actorEmail: locked.actorEmail,
        actorLedgerPartyShortcode: locked.actorLedgerPartyShortcode,
        actorLedgerPartyName: locked.actorLedgerPartyName,
        actorLedgerPartyKind: locked.actorLedgerPartyKind,
        vendorAccountId: successorVendorAccountId,
        vendorId: locked.vendorId,
        predecessorRunId: scope.runId,
        startedAt: new Date(),
        parentRunId: policy.successorKeepsParent ? locked.parentRunId : null,
        purpose: locked.purpose,
        trigger: locked.trigger,
        input: successorInput,
        dispatchEventId,
        coordinatorModel: coordinatorModelFor(
          agentImportRunPurpose.parse(locked.purpose),
        ),
        skillRevision: locked.skillRevision,
        runtimeRevision: locked.runtimeRevision,
        decisionRevision: locked.decisionRevision + 1,
        agentSessionId: importRunAgentIdentity(
          successorId,
          agentImportRunPurpose.parse(locked.purpose),
        ),
      });
      await lifecycle.handOff(tx, {
        from: scope.runId,
        to: successorId,
        carried: unresolvedTargets,
        restart: false,
      });
      await scheduleCoordinatorExecution(databaseForTransaction(tx), {
        runId: successorId,
        purpose: locked.purpose,
        eventId: dispatchEventId,
        trigger: locked.trigger,
        memberRequested: true,
        isNewRun: true,
      });
      return {
        publicId: input.runPublicId,
        status: locked.status,
        successorRunId: successorId,
        successorRunPublicId: successor.shortcode,
        successorStatus: successor.status,
        created: true,
        dispatchRunId: successorId,
        dispatchPublicId: successor.shortcode,
        dispatchPurpose: locked.purpose,
        dispatchEventId,
      };
    }
    if (input.action === "cancel") {
      const dispatchAbort =
        locked.status === "dispatch_failed" &&
        locked.coordinatorStartedAt === null;
      await tx
        .update(runTable)
        .set({
          status: "cancelled",
          failureCode: dispatchAbort ? "dispatch_aborted" : "user_cancelled",
          endedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(runTable.id, scope.runId));
      await stopRunExecution(databaseForTransaction(tx), scope.runId, "ended");
      await queueRunSummary(databaseForTransaction(tx), scope.runId);
      await failOperationsForRun(
        tx,
        scope.runId,
        dispatchAbort
          ? "Dispatch aborted by its owner"
          : "Run cancelled by its owner",
      );
      await (
        await runPurposeLifecycle(locked.purpose)
      )?.cancelled?.(tx, { runId: scope.runId, input: locked.input });
      return { publicId: input.runPublicId, status: "cancelled" as const };
    }
    if (input.action === "pause") {
      await tx
        .update(runTable)
        .set({ status: "paused", updatedAt: new Date() })
        .where(eq(runTable.id, scope.runId));
      await stopRunExecution(databaseForTransaction(tx), scope.runId, "pause");
      return {
        publicId: input.runPublicId,
        status: "paused" as const,
      };
    }
    if (input.action === "resume") {
      const dispatchEventId = crypto.randomUUID();
      await tx
        .update(runTable)
        .set({
          status: "running",
          failureCode: null,
          dispatchEventId,
          dispatchError: null,
          coordinatorStartedAt: null,
          endedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(runTable.id, scope.runId));
      await scheduleCoordinatorExecution(databaseForTransaction(tx), {
        runId: scope.runId,
        purpose: locked.purpose,
        eventId: dispatchEventId,
        trigger: locked.trigger,
        memberRequested: true,
      });
      await requestHostedTurnRetirement(databaseForTransaction(tx), true);
      return {
        publicId: input.runPublicId,
        status: "running" as const,
        dispatchRunId: scope.runId,
        dispatchPublicId: input.runPublicId,
        dispatchPurpose: locked.purpose,
        dispatchEventId,
      };
    }

    const exhaustive: never = input.action;
    throw new Error(`Unsupported Run control: ${String(exhaustive)}`);
  });
}
