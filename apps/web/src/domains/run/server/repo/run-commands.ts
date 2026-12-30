import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import {
  RUN_ROW_COMMANDS,
  runCommandId,
  type RunCommand,
  type RunCommandId,
  type RunCommandRefusals,
} from "@cubby/schemas/run-commands";
import {
  isExecutedRunPurpose,
  isStepRunPurpose,
  mailResearchRunInput,
  runPurpose,
} from "@cubby/schemas/run-fields";
import { runStepState } from "@cubby/schemas/run-step";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { historicalMailDiscoverySql } from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import { historicalMailImportEnabledSql } from "~/domains/purchase-import/server/repo/mail-import-settings-sql";
import { readMailRunTargetsForRuns } from "~/domains/purchase-import/server/repo/mail-run-lifecycle";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import {
  image as imageTable,
  ledgerParty,
  photoRunImage,
  runControlEvent,
  runStep,
  run as runTable,
} from "~/server/db/schema";
import { hostedRunStepPurposeSchema } from "~/server/worker/background-jobs";

import { SHOP_RATE_LIMIT_WAIT } from "../../shop-rate-limit-wait";
import {
  runCommandCopy,
  runCommandRefusal,
  runStepRetryRefusal,
  type RunCommandFacts,
} from "../run-control-rules";
import { workflowRunControlledBy } from "./control-scope";
import { UNRESOLVED_TARGET_STATES } from "./purpose-lifecycle";
import { runPurposePolicy } from "./purpose-policy-rules";
import { runWaitSql } from "./run-health";
import { runStalledSql } from "./run-rollup";
import {
  failedStepSignature,
  isRetryableFailedStep,
  plannedStepKeysForRun,
  type FailedStepSignature,
} from "./run-step";

type Client = DrizzleClient | DrizzleTransaction;

/** What a retry or restart would move, and what the revision watches. */
type TargetFacts = {
  owned: number;
  unresolved: number;
  /** Photos nothing can process: not finished uploading, or deleted. */
  blocked: number;
  blockedUnresolved: number;
  /** Which targets the Run holds. */
  roster: string;
  /** Those targets with their states. */
  states: string;
};
const NO_TARGETS: TargetFacts = {
  owned: 0,
  unresolved: 0,
  blocked: 0,
  blockedUnresolved: 0,
  roster: "",
  states: "",
};

async function photoTargets(client: Client, ids: readonly RunId[]) {
  if (!ids.length) return [];
  const unresolved = sql`${photoRunImage.state} = ANY(${textArrayParam([...UNRESOLVED_TARGET_STATES])})`;
  // `getUploadedImageProcessingSource`, which every carried photo passes.
  const blocked = sql`(${imageTable.status} <> 'UPLOADED' OR ${imageTable.sha256} IS NULL OR ${imageTable.deletedAt} IS NOT NULL)`;
  return client
    .select({
      runId: photoRunImage.runId,
      owned: sql<number>`count(*)::int`,
      unresolved: sql<number>`count(*) FILTER (WHERE ${unresolved})::int`,
      blocked: sql<number>`count(*) FILTER (WHERE ${blocked})::int`,
      blockedUnresolved: sql<number>`count(*) FILTER (WHERE ${blocked} AND ${unresolved})::int`,
      roster: sql<string>`md5(string_agg(${photoRunImage.imageId}::text, ',' ORDER BY ${photoRunImage.imageId}))`,
      states: sql<string>`md5(string_agg(${photoRunImage.imageId}::text || ${photoRunImage.state}, ',' ORDER BY ${photoRunImage.imageId}))`,
    })
    .from(photoRunImage)
    .innerJoin(imageTable, eq(imageTable.id, photoRunImage.imageId))
    .where(inArray(photoRunImage.runId, [...ids]))
    .groupBy(photoRunImage.runId);
}

/**
 * Shared Mail target reading (`readMailRunTargetsForRuns`) projected into
 * eligibility counts and revision signatures: ownership, transfer receipts and
 * outcome receipts come from the same reader that execution uses.
 */
async function mailTargets(
  client: Client,
  ids: readonly RunId[],
): Promise<Map<RunId, TargetFacts>> {
  const facts = new Map<RunId, TargetFacts>();
  if (!ids.length) return facts;
  const targetsByRun = await readMailRunTargetsForRuns(client, ids, {
    omitMissing: true,
  });
  for (const [runId, targets] of targetsByRun) {
    const owned = targets.filter((target) => target.transferable !== false);
    facts.set(runId, {
      owned: owned.length,
      unresolved: owned.filter(({ state }) =>
        UNRESOLVED_TARGET_STATES.has(state),
      ).length,
      blocked: 0,
      blockedUnresolved: 0,
      roster: owned.map(({ workKey }) => workKey).join(),
      states: owned.map(({ workKey, state }) => workKey + state).join(),
    });
  }
  return facts;
}

async function retryableFailedStepsByRun(
  client: Client,
  runs: readonly { id: RunId; purpose: string; stepInput: unknown }[],
): Promise<Map<RunId, FailedStepSignature[]>> {
  const result = new Map<RunId, FailedStepSignature[]>();
  if (!runs.length) return result;
  const rows = await client
    .select({
      runId: runStep.runId,
      key: runStep.key,
      state: runStep.state,
      failed: runStep.failed,
      meta: runStep.meta,
    })
    .from(runStep)
    .where(
      and(
        inArray(
          runStep.runId,
          runs.map((row) => row.id),
        ),
        inArray(runStep.state, [
          runStepState.enum.done,
          runStepState.enum.failed,
        ]),
        sql`(${runStep.failed} > 0 OR ${runStep.state} = ${runStepState.enum.failed})`,
      ),
    )
    .orderBy(asc(runStep.position));
  const plannedByRun = new Map(
    runs.map((row) => [
      row.id,
      plannedStepKeysForRun(row.purpose, row.stepInput),
    ]),
  );
  for (const step of rows) {
    const planned = plannedByRun.get(step.runId);
    if (!planned || !isRetryableFailedStep(step, planned)) continue;
    const entry = failedStepSignature(step);
    const existing = result.get(step.runId);
    if (existing) existing.push(entry);
    else result.set(step.runId, [entry]);
  }
  return result;
}

const readRunRows = (client: Client, ids: readonly RunId[], viewer: string) =>
  client
    .select({
      id: runTable.id,
      purpose: runTable.purpose,
      status: runTable.status,
      failureCode: runTable.failureCode,
      retiredAt: runTable.retiredAt,
      ledgerPartyId: runTable.ledgerPartyId,
      actorUserId: runTable.actorUserId,
      agentSessionId: runTable.agentSessionId,
      coordinatorStartedAt: runTable.coordinatorStartedAt,
      dispatchEventId: runTable.dispatchEventId,
      attempt: runTable.attempt,
      progressAttempt: sql<string | null>`${runTable.progress}->>'attempt'`,
      mailInput: sql<unknown>`CASE WHEN ${runTable.purpose} = ${runPurpose.enum.mail_import} THEN ${runTable.input} END`,
      stepInput: sql<unknown>`CASE WHEN ${runTable.purpose} IN (${runPurpose.enum.maintenance}, ${runPurpose.enum.sweep}) THEN ${runTable.input} END`,
      inputErased: sql<boolean>`${runTable.purpose} = ${runPurpose.enum.mail_discovery} AND ${runTable.input} IS NULL`,
      historyOff: sql<boolean>`coalesce(${runTable.purpose} = ${runPurpose.enum.mail_discovery}
        AND ${historicalMailDiscoverySql()} AND NOT ${historicalMailImportEnabledSql()}, false)`,
      // Its work moved even if the successor was deleted since.
      successorId: sql<string | null>`(
        SELECT s.id FROM "Run" s WHERE s."predecessorRunId" = ${outer(runTable.id)}
        ORDER BY s."startedAt" DESC LIMIT 1)`,
      // Only an undeleted successor can be opened as a page.
      liveSuccessorId: sql<string | null>`(
        SELECT s.id FROM "Run" s WHERE s."predecessorRunId" = ${outer(runTable.id)}
          AND ${notDeleted("s")}
        ORDER BY s."startedAt" DESC LIMIT 1)`,
      wait: sql<{ cause: string | null; until: string | null } | null>`(
        SELECT jsonb_build_object('cause', w.cause, 'until', w.until)
        FROM (${runWaitSql(sql`${outer(runTable.id)}`)}) w)`,
      lastWakeEventId: sql<string | null>`(
        SELECT e.id FROM ${runControlEvent} e
        WHERE e."runId" = ${outer(runTable.id)} AND e.action = ${"wake_now"}
        ORDER BY e."createdAt" DESC, e.id DESC LIMIT 1)`,
      stalled: runStalledSql(),
      controlled: workflowRunControlledBy(
        runTable.actorUserId,
        ledgerParty.userId,
        viewer,
      ),
    })
    .from(runTable)
    .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
    .where(inArray(runTable.id, [...ids]));

type RunCommandState = {
  facts: RunCommandFacts;
  /** The failed steps `retry_failed_slice` covers, as its revision saw them. */
  failedSteps: readonly FailedStepSignature[];
  /** The revision of one command against this state. */
  revision: (id: RunCommandId) => Promise<string>;
};

/**
 * Everything the command rule reads, for a page of Runs and one viewer. The
 * read and `run.command` both load it here, the write after it locked the Run.
 */
export async function loadRunCommandStates(
  db: Database | Client,
  ids: readonly RunId[],
  viewer: ActorContext,
): Promise<Map<RunId, RunCommandState>> {
  if (!ids.length) return new Map();
  const client = "select" in db ? db : unwrapDb(db);
  const [rows, [party]] = await Promise.all([
    readRunRows(client, ids, viewer.userId),
    client
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(
        sql`${ledgerParty.userId} = ${viewer.userId} AND ${ledgerParty.kind} = ${ledgerPartyKind.enum.member} AND ${notDeleted(ledgerParty)}`,
      )
      .limit(1),
  ]);
  const [photos, mail, failedStepsByRun] = await Promise.all([
    photoTargets(
      client,
      rows.flatMap((row) =>
        row.purpose === runPurpose.enum.photo_inventory ? [row.id] : [],
      ),
    ),
    mailTargets(
      client,
      rows.flatMap((row) =>
        row.purpose === runPurpose.enum.mail_import ? [row.id] : [],
      ),
    ),
    retryableFailedStepsByRun(
      client,
      rows.filter((row) => isStepRunPurpose(row.purpose)),
    ),
  ]);
  const photosOf = new Map(photos.map((row) => [row.runId, row]));
  const isPi = viewer.agentId?.startsWith("pi:");
  return new Map(
    rows.map((row) => {
      const targets = photosOf.get(row.id) ?? mail.get(row.id) ?? NO_TARGETS;
      const failedSteps = failedStepsByRun.get(row.id) ?? [];
      const purpose = runPurpose.parse(row.purpose);
      const ownParty = !!party && row.ledgerPartyId === party.id;
      const waitCause = row.wait?.cause ?? null;
      const waitUntil = row.wait?.until ?? null;
      const facts: RunCommandFacts = {
        purpose,
        status: row.status,
        failureCode: row.failureCode,
        hasSuccessor: row.successorId !== null,
        hasLiveSuccessor: row.liveSuccessorId !== null,
        unresolvedTargets: targets.unresolved,
        hasOwnedInputs: targets.owned > 0,
        receiptRepair: Boolean(
          mailResearchRunInput.safeParse(row.mailInput).data?.receiptRepair,
        ),
        coordinatorStarted: row.coordinatorStartedAt !== null,
        retired: row.retiredAt !== null,
        inputErased: row.inputErased,
        historyOff: row.historyOff,
        hosted: hostedRunStepPurposeSchema.safeParse(purpose).success,
        waiting:
          row.stalled ||
          (waitCause !== null && waitCause !== SHOP_RATE_LIMIT_WAIT),
        failedSteps: failedSteps.length,
        blockedTargets: {
          retry: targets.blockedUnresolved,
          restart: targets.blocked,
        },
        access: {
          member: !!party,
          controls: isExecutedRunPurpose(purpose)
            ? row.controlled
            : runPurposePolicy(purpose).control === "household" || ownParty,
          // A photo Run records belongings for either member, so its agent
          // session may work on the other member's party (`delegatedRunHolds`).
          ownsAgent:
            row.agentSessionId !== null &&
            row.actorUserId === viewer.userId &&
            (ownParty || purpose === "photo_inventory"),
          pi: isPi ? (viewer.runId === row.id ? "own" : "other") : null,
        },
      };
      const base = [
        row.id,
        row.status,
        row.failureCode,
        row.attempt,
        row.progressAttempt,
        row.dispatchEventId,
        row.coordinatorStartedAt?.toISOString(),
        row.successorId,
        row.liveSuccessorId,
      ];
      return [
        row.id,
        {
          facts,
          failedSteps,
          // Command-specific targets: retry/restart watch target states,
          // retry_failed_slice watches failed step identities/counts, wake_now
          // watches waiting state and prior wake events. A live Run settling
          // targets one by one must not void an open Stop.
          revision: async (id) =>
            (
              await sha256Hex(
                JSON.stringify([
                  ...base,
                  id === "retry" || id === "restart"
                    ? [targets.states, targets.blocked]
                    : id === "retry_failed_slice"
                      ? failedSteps.map((step) => [
                          step.key,
                          step.state,
                          step.failed,
                          step.retriedFailures,
                        ])
                      : id === "wake_now"
                        ? [
                            row.stalled,
                            waitCause,
                            waitUntil,
                            row.lastWakeEventId,
                          ]
                        : targets.roster,
                ]),
              )
            ).slice(0, 24),
        },
      ];
    }),
  );
}

export type RunCommands = {
  availableCommands: RunCommand[];
  commandRefusals: RunCommandRefusals;
};

/** The commands each Run offers this viewer, in the order a client draws them. */
export async function readRunCommands(
  db: Database | Client,
  ids: readonly RunId[],
  viewer: ActorContext,
): Promise<Map<RunId, RunCommands>> {
  const states = await loadRunCommandStates(db, ids, viewer);
  return new Map(
    await Promise.all(
      [...states].map(async ([runId, { facts, revision }]) => {
        const refusalById = new Map(
          runCommandId.options.map((id) => [id, runCommandRefusal(id, facts)]),
        );
        const offered = runCommandId.options.filter(
          (id) => refusalById.get(id) === null,
        );
        const refusals: RunCommandRefusals = {};
        for (const id of RUN_ROW_COMMANDS) {
          const refusal = refusalById.get(id) ?? null;
          if (refusal !== null) refusals[id] = refusal;
        }
        return [
          runId,
          {
            availableCommands: await Promise.all(
              offered.map(async (id) => ({
                id,
                ...runCommandCopy(id, facts),
                revision: await revision(id),
              })),
            ),
            commandRefusals: refusals,
          },
        ] as const;
      }),
    ),
  );
}

/** Why this viewer cannot retry one of the Run's steps, or null when they can. */
export async function readRunStepRetryRefusal(
  db: Database,
  id: RunId,
  viewer: ActorContext,
): Promise<string | null> {
  const state = (await loadRunCommandStates(db, [id], viewer)).get(id);
  return state ? runStepRetryRefusal(state.facts) : "Run was not found";
}
