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
  purchaseAgentEvent,
  runShortcode,
  runPurpose,
  runScope,
} from "@cubby/schemas/purchase-import";
import {
  runControlAction as memberAction,
  isExecutedRunPurpose,
  isMemberStartedRun,
} from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/shared/client-constants";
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

import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { oauthRefreshToken, session } from "~/server/db/auth.schema";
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
import {
  loadRunController,
  loadRunControlScopeByShortcode,
} from "~/server/domains/run/repo/control-scope";
import { UNRESOLVED_TARGET_STATES } from "~/server/domains/run/repo/purpose-lifecycle";
import {
  readRunPurpose,
  runPurposePolicy,
} from "~/server/domains/run/repo/purpose-policy";
import { failOperationsForRun } from "~/server/domains/run/repo/run-operation";
import { recordRunProgress } from "~/server/domains/run/repo/run-progress";
import {
  requestHostedTurnRetirement,
  stopRunExecution,
} from "~/server/domains/run/repo/run-work-retirement";
import { runControlRefusal } from "~/server/domains/run/run-control-rules";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { admitRunSlices } from "~/server/kernel/requesters";
import { retryDoCall } from "~/server/lib/do-retry";
import {
  getRunStub,
  hasRunActorBinding,
  isRunActorHostedPurpose,
} from "~/server/machinery/client";
import { runPurposeLifecycle } from "~/server/workflows/runs/run-purposes";

const initialCoordinatorCommitSeq = () => (hasRunActorBinding() ? 0 : null);
const coordinatorCommitSeqUpdate = () =>
  hasRunActorBinding()
    ? { commitSeq: sql`coalesce(${runTable.commitSeq}, 0)` }
    : {};

/**
 * Schedule a coordinator Run (`mail_import` / `photo_inventory`) on `RunDurableObject`
 * when the `RUN` binding is available, falling back to a coordinator `run.execute` Pass
 * when running without Durable Object bindings.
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
  },
): Promise<void> {
  if (!hasRunActorBinding()) {
    const { startRunPass } = await import("~/server/workflows/runs/run-pass");
    await startRunPass(db, {
      runId: input.runId,
      coordinator: { eventId: input.eventId, purpose: input.purpose },
      memberRequested: input.memberRequested,
    });
    return;
  }
  const parsedPurpose = agentImportRunPurpose.parse(input.purpose);
  const event = purchaseAgentEvent.parse({
    version: 1,
    runId: input.runId,
    purpose: parsedPurpose,
    eventId: input.eventId,
    generation: input.eventId,
    type: "start_or_resume",
  });
  const memberRequested = Boolean(input.memberRequested);
  const commitSeqBase = Math.max(0, input.commitSeqBase ?? 0);
  const actorTrigger =
    input.trigger === "manual" ||
    input.trigger === "scheduled" ||
    input.trigger === "backfill"
      ? input.trigger
      : input.trigger === "foreground"
        ? "manual"
        : "event";
  await runAfterCommit(db, async () => {
    const stub = getRunStub(input.runId);
    if (!stub) return;
    await retryDoCall(
      async () => {
        if (input.isNewRun) {
          await stub.start({
            runId: input.runId,
            purpose: parsedPurpose,
            generation: 1,
            trigger: actorTrigger,
            memberRequested,
            commitSeqBase,
            neonRowConfirmed: true,
            input: { kind: parsedPurpose },
            initialCursor: { pendingEvent: event },
          });
          return;
        }
        const enqueued = await stub.enqueueEvent(event, {
          memberRequested,
        });
        if (
          enqueued.status === "empty" ||
          enqueued.status === "completed" ||
          enqueued.status === "failed" ||
          enqueued.status === "cancelled"
        ) {
          const nextGen =
            enqueued.status === "empty" ? 1 : enqueued.generation + 1;
          await stub.start({
            runId: input.runId,
            purpose: parsedPurpose,
            generation: nextGen,
            trigger: actorTrigger,
            memberRequested,
            commitSeqBase,
            neonRowConfirmed: true,
            input: { kind: parsedPurpose },
            initialCursor: { pendingEvent: event },
          });
        }
      },
      { maxAttempts: 3 },
    );
  });
}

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
      commitSeq: runTable.commitSeq,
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
    throw new Error("Import run ownership is unavailable");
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
    ledgerPartyId: row.ledgerPartyId,
    vendorId: row.vendorId,
    actorUserId: row.actorUserId,
    commitSeq: row.commitSeq,
    deletedAt: row.deletedAt,
    retiredAt: row.retiredAt,
    runUpdatedAt: row.runUpdatedAt,
    startedAt: row.startedAt,
  };
}

export async function loadRunScopeByShortcode(db: Database, publicId: string) {
  const parsedPublicId = runShortcode.parse(publicId);
  const [row] = await getDb(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.shortcode, parsedPublicId))
    .limit(1);
  if (!row) throw new Error("Purchase import run was not found");
  return loadRunScope(db, row.id);
}

/**
 * Single-query authorization snapshot for an in-process coordinator MCP call:
 * verifies the Run's live LedgerParty ownership, the actor's active OAuth
 * delegation grant, and the actor's member LedgerParty without Vendor joins.
 */
export async function loadAgentMcpAuth(
  db: Database,
  runId: RunId,
  clientId: string,
) {
  const parsedRunId = runEntityId.parse(runId);
  const now = new Date();
  const [row] = await getDb(db)
    .select({
      runId: runTable.id,
      agentId: runTable.agentSessionId,
      purpose: runTable.purpose,
      status: runTable.status,
      dispatchEventId: runTable.dispatchEventId,
      commitSeq: runTable.commitSeq,
      deletedAt: runTable.deletedAt,
      retiredAt: runTable.retiredAt,
      ledgerPartyId: runTable.ledgerPartyId,
      actorUserId: runTable.actorUserId,
      grantId: sql<string | null>`(
        SELECT ${oauthRefreshToken.id}
        FROM ${oauthRefreshToken}
        INNER JOIN ${session}
          ON ${session.id} = ${oauthRefreshToken.sessionId}
          AND ${session.expiresAt} > ${now}
        WHERE ${oauthRefreshToken.clientId} = ${clientId}
          AND ${oauthRefreshToken.userId} = ${outer(runTable.actorUserId)}
          AND ${oauthRefreshToken.revoked} IS NULL
          AND (${oauthRefreshToken.expiresAt} IS NULL OR ${oauthRefreshToken.expiresAt} > ${now})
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
  // Only runs that group AI work lack a party, and they have no import scope.
  if (!row || !row.agentId || !row.actorUserId || !row.ledgerPartyId)
    throw new Error("Import run ownership is unavailable");
  return {
    runId: row.runId,
    agentId: row.agentId,
    purpose: row.purpose,
    status: row.status,
    dispatchEventId: row.dispatchEventId,
    commitSeq: row.commitSeq,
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
    .set({ status: "paused_auth", updatedAt: new Date() })
    .where(
      and(
        eq(runTable.id, runEntityId.parse(runId)),
        eq(runTable.status, "running"),
      ),
    )
    .returning({ publicId: runTable.shortcode, commitSeq: runTable.commitSeq });
  if (run && run.commitSeq !== null && hasRunActorBinding()) {
    await runAfterCommit(db, async () => {
      const stub = getRunStub(runId);
      if (!stub) return;
      await retryDoCall(() => stub.pause("paused_auth"), {
        maxAttempts: 2,
      }).catch(() => {
        // SILENT: Best-effort pause; paused_auth status in Neon fences future turns.
      });
    });
  }
  return run ? { publicId: run.publicId } : null;
}

export async function resumeAuthorizedRuns(
  db: Database,
  actorUserId: string,
  now = new Date(),
) {
  const owner = userId.parse(actorUserId);
  const repairCutoff = new Date(now.getTime() - 60_000);
  const useRunActor = hasRunActorBinding();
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
        ...(useRunActor
          ? { commitSeq: sql`coalesce(${runTable.commitSeq}, 0)` }
          : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(runTable.actorUserId, owner),
          eq(runTable.status, "paused_auth"),
          inArray(runTable.purpose, [...agentImportRunPurpose.options]),
          notDeleted(runTable),
          isNull(runTable.retiredAt),
        ),
      )
      .returning({
        id: runTable.id,
        publicId: runTable.shortcode,
        purpose: runTable.purpose,
        trigger: runTable.trigger,
        commitSeq: runTable.commitSeq,
        eventId: runTable.dispatchEventId,
      });
    const interrupted = await tx
      .select({
        id: runTable.id,
        publicId: runTable.shortcode,
        purpose: runTable.purpose,
        trigger: runTable.trigger,
        commitSeq: runTable.commitSeq,
        eventId: runTable.dispatchEventId,
      })
      .from(runTable)
      .where(
        and(
          eq(runTable.actorUserId, owner),
          eq(runTable.status, "running"),
          inArray(runTable.purpose, [...agentImportRunPurpose.options]),
          notDeleted(runTable),
          isNull(runTable.retiredAt),
          isNull(runTable.coordinatorStartedAt),
          isNotNull(runTable.dispatchEventId),
          lt(runTable.updatedAt, repairCutoff),
        ),
      );
    if (useRunActor) {
      const unhostedIds = interrupted
        .filter((item) => item.commitSeq === null)
        .map((item) => item.id);
      if (unhostedIds.length > 0) {
        await tx
          .update(runTable)
          .set({ commitSeq: sql`coalesce(${runTable.commitSeq}, 0)` })
          .where(inArray(runTable.id, unhostedIds));
      }
    }
    const txDb = databaseForTransaction(tx);
    for (const item of [...resumed, ...interrupted])
      if (item.eventId)
        await scheduleCoordinatorExecution(txDb, {
          runId: item.id,
          purpose: item.purpose,
          eventId: item.eventId,
          trigger: item.trigger,
          commitSeqBase: item.commitSeq,
        });
    if (resumed.length) await requestHostedTurnRetirement(txDb);
    return [...resumed, ...interrupted];
  });
}

/** Resume only funding-paused imports; manual and authorization pauses stay stopped. */

const fundingStoppedImports = (now: Date) =>
  and(
    inArray(runTable.status, ["paused_auth", "needs_review"]),
    eq(runTable.failureCode, "execution_limit"),
    inArray(runTable.purpose, [...agentImportRunPurpose.options]),
    lt(runTable.updatedAt, now),
    notDeleted(runTable),
    isNull(runTable.retiredAt),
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
) {
  const useRunActor = hasRunActorBinding();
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
        ...(useRunActor
          ? { commitSeq: sql`coalesce(${runTable.commitSeq}, 0)` }
          : {}),
        updatedAt: now,
      })
      .where(fundingStoppedImports(now))
      .returning({
        id: runTable.id,
        purpose: runTable.purpose,
        trigger: runTable.trigger,
        commitSeq: runTable.commitSeq,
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
          commitSeqBase: item.commitSeq,
        });
    if (resumed.length) await requestHostedTurnRetirement(txDb);
    return resumed.length;
  });
}

export async function pauseAuthorizedRuns(db: Database, actorUserId: string) {
  const paused = await getDb(db)
    .update(runTable)
    .set({ status: "paused_auth", updatedAt: new Date() })
    .where(
      and(
        eq(runTable.actorUserId, userId.parse(actorUserId)),
        eq(runTable.status, "running"),
      ),
    )
    .returning({ id: runTable.id, commitSeq: runTable.commitSeq });
  if (hasRunActorBinding()) {
    const hostedIds = paused
      .filter((row) => row.commitSeq !== null)
      .map((row) => row.id);
    if (hostedIds.length > 0) {
      await runAfterCommit(db, async () => {
        await Promise.allSettled(
          hostedIds.map(async (id) => {
            const stub = getRunStub(id);
            if (!stub) return;
            await retryDoCall(() => stub.pause("paused_auth"), {
              maxAttempts: 2,
            });
          }),
        );
      });
    }
  }
  return paused.map(({ id }) => ({ id }));
}

export const STALE_RUN_MS = 2 * 60 * 60_000;

export const assertRunActive = (status: string) => {
  if (status !== "running")
    throw new Error(`Import run is fenced in status ${status}`);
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
    const kernel = await import("~/server/kernel/api");
    const write = {
      table: runTable,
      entity: "run",
      ids: [runId],
      columns: ["status", "endedAt", "failureCode"],
    };
    // Revisions before the Run row, the order a kernel apply takes.
    await kernel.lockWrites(databaseForTransaction(tx), write);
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
    await kernel.emitWrites(databaseForTransaction(tx), write);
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
) {
  const input = runControlInput.parse(rawInput);
  const scope = await loadRunControlScopeByShortcode(db, input.runPublicId);
  const controller = await loadRunController(db, actor);
  if (!controller)
    throw new Error("Purchase import run is not owned by this member");
  if (scope.purpose === "agent_work")
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "This Run is retained as history.",
    );
  const policy = runPurposePolicy(runPurpose.parse(scope.purpose));
  if (
    !isExecutedRunPurpose(scope.purpose) &&
    policy.control === "owner" &&
    scope.ledgerPartyId !== controller.ledgerPartyId
  )
    throw new Error("Only the member this Run belongs to can control it");
  return withTransaction(db, async (tx) => {
    const kernel = await import("~/server/kernel/api");
    // Every action ends or creates a Run, which dirties kernel scopes: the
    // gate before the vendor-account and Run locks below.
    await kernel.enterHouseholdGate(databaseForTransaction(tx));
    if (scope.vendorAccountId)
      await advisoryXactLock(tx, "run-vendor-account", scope.vendorAccountId);
    const ended = {
      table: runTable,
      entity: "run",
      ids: [scope.runId],
      columns: ["status", "endedAt", "failureCode"],
    };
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
        commitSeq: runTable.commitSeq,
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
    if (input.action === "restart") {
      const refusal = runControlRefusal("restart", {
        ...locked,
        hasSuccessor: false,
      });
      if (refusal) throw createAppError("RUN_CONTROL_REFUSED", refusal);
      const lifecycle = await runPurposeLifecycle(locked.purpose);
      if (!lifecycle)
        throw new Error("Only agent import runs can be started again");
      const sourceTargets = await lifecycle.targets(tx, scope.runId);
      if (sourceTargets.length === 0)
        throw new Error("This run has no inputs to start again");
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
        commitSeq: initialCoordinatorCommitSeq(),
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
      if (locked.status !== "running" || locked.retiredAt)
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "This Run is no longer active",
        );
      const txDb = databaseForTransaction(tx);
      const isRunActorHosted =
        hasRunActorBinding() &&
        (locked.commitSeq !== null || isRunActorHostedPurpose(locked.purpose));
      if (isRunActorHosted) {
        if (input.action === "wake_now") {
          await admitRunSlices(txDb, scope.runId, "wake_now");
        } else {
          await admitRunSlices(txDb, scope.runId, "retry_failed_slice").catch(
            () => {
              // SILENT: RunDO-hosted Runs retry their slice in the RunDO even when no Pass/Ask slice failed.
            },
          );
        }
        const action = input.action;
        await runAfterCommit(txDb, async () => {
          const stub = getRunStub(scope.runId);
          if (!stub) return;
          await retryDoCall(
            () =>
              action === "wake_now"
                ? stub.wake("member_wake")
                : stub.retrySlice(),
            { maxAttempts: 2 },
          );
        });
      } else {
        await admitRunSlices(txDb, scope.runId, input.action);
      }
      return { publicId: input.runPublicId, status: locked.status };
    }
    if (input.action === "retry_dispatch") {
      if (
        !new Set(["running", "dispatch_failed"]).has(locked.status) ||
        locked.coordinatorStartedAt
      ) {
        throw new Error("Only an unacknowledged dispatch can be retried");
      }
      const dispatchEventId = crypto.randomUUID();
      await tx
        .update(runTable)
        .set({
          status: "running",
          failureCode: null,
          endedAt: null,
          dispatchEventId,
          dispatchError: null,
          ...coordinatorCommitSeqUpdate(),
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
        commitSeqBase: locked.commitSeq,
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
    if (input.action === "retry" || input.action === "escalate_sol") {
      const [existingSuccessor] = await tx
        .select({
          id: runTable.id,
          publicId: runTable.shortcode,
          status: runTable.status,
        })
        .from(runTable)
        .where(eq(runTable.predecessorRunId, scope.runId))
        .orderBy(desc(runTable.startedAt))
        .limit(1);
      const refusal = runControlRefusal("retry", {
        ...locked,
        hasSuccessor: existingSuccessor !== undefined,
      });
      if (refusal) throw createAppError("RUN_CONTROL_REFUSED", refusal);
      if (existingSuccessor) {
        return {
          publicId: input.runPublicId,
          status: locked.status,
          successorRunId: existingSuccessor.id,
          successorRunPublicId: existingSuccessor.publicId,
          successorStatus: existingSuccessor.status,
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
      ).filter((target) => UNRESOLVED_TARGET_STATES.has(target.state));
      if (!unresolvedTargets.length)
        throw new Error("This Run has no unresolved targets to retry");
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
        commitSeq: initialCoordinatorCommitSeq(),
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
    if (input.action === "cancel" || input.action === "abort") {
      const dispatchAbort = input.action === "abort";
      if (
        dispatchAbort
          ? !new Set(["running", "dispatch_failed"]).has(locked.status) ||
            locked.coordinatorStartedAt !== null
          : !ACTIVE_RUN_STATUSES.some((status) => status === locked.status)
      )
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          `Purchase import run is immutable in ${locked.status}`,
        );
      await tx
        .update(runTable)
        .set({
          status: "failed",
          failureCode: dispatchAbort ? "dispatch_aborted" : "user_cancelled",
          endedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(runTable.id, scope.runId));
      await stopRunExecution(databaseForTransaction(tx), scope.runId, "ended");
      await kernel.emitWrites(databaseForTransaction(tx), ended);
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
      return { publicId: input.runPublicId, status: "failed" as const };
    }
    if (input.action === "pause") {
      const refusal = runControlRefusal("pause", {
        ...locked,
        hasSuccessor: false,
      });
      if (refusal) throw createAppError("RUN_CONTROL_REFUSED", refusal);
      await tx
        .update(runTable)
        .set({ status: "paused", updatedAt: new Date() })
        .where(eq(runTable.id, scope.runId));
      await stopRunExecution(databaseForTransaction(tx), scope.runId, "pause");
      // Email state reads a held Email's outcome from its Run's status.
      await kernel.emitWrites(databaseForTransaction(tx), {
        ...ended,
        columns: ["status"],
      });
      return {
        publicId: input.runPublicId,
        status: "paused" as const,
      };
    }
    if (input.action === "resume") {
      const fenced = {
        ...locked,
        hasSuccessor:
          (
            await tx
              .select({ id: runTable.id })
              .from(runTable)
              .where(eq(runTable.predecessorRunId, scope.runId))
              .limit(1)
          ).length > 0,
      };
      const refusal = runControlRefusal("resume", fenced);
      if (refusal) throw createAppError("RUN_CONTROL_REFUSED", refusal);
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
          ...coordinatorCommitSeqUpdate(),
          updatedAt: new Date(),
        })
        .where(eq(runTable.id, scope.runId));
      await kernel.emitWrites(databaseForTransaction(tx), ended);
      await scheduleCoordinatorExecution(databaseForTransaction(tx), {
        runId: scope.runId,
        purpose: locked.purpose,
        eventId: dispatchEventId,
        trigger: locked.trigger,
        memberRequested: true,
        commitSeqBase: locked.commitSeq,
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

    throw new Error(`Unsupported Run control: ${input.action}`);
  });
}
