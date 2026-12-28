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
  mailResearchRunInput,
  runInputsErased,
  runPurpose,
} from "@cubby/schemas/run-fields";
import { runStepState } from "@cubby/schemas/run-step";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, inArray, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { historicalMailDiscoverySql } from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import { historicalMailImportEnabledSql } from "~/domains/purchase-import/server/repo/mail-import-settings-sql";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import {
  email as emailTable,
  image as imageTable,
  ledgerParty,
  photoRunImage,
  run as runTable,
} from "~/server/db/schema";
import { hostedRunStepPurposeSchema } from "~/server/worker/background-jobs";

import { SHOP_RATE_LIMIT_WAIT } from "../../shop-rate-limit-wait";
import {
  runCommandCopy,
  runCommandRefusal,
  type RunCommandFacts,
} from "../run-control-rules";
import { workflowRunControlledBy } from "./control-scope";
import { UNRESOLVED_TARGET_STATES } from "./purpose-lifecycle";
import { runPurposePolicy } from "./purpose-policy-rules";
import { runWaitSql } from "./run-health";
import { runStalledSql } from "./run-rollup";
import { listRunTargetOutcomes } from "./run-target";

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
 * `mailRunTargets` for a page of Runs, counted rather than projected: a source
 * moves only while this Run still owns its Email, and its newest applicable
 * outcome decides whether it is unresolved.
 */
async function mailTargets(
  client: Client,
  runs: readonly {
    id: RunId;
    mailInput: unknown;
    retirementReason: string | null;
  }[],
): Promise<Map<RunId, TargetFacts>> {
  const facts = new Map<RunId, TargetFacts>();
  if (!runs.length) return facts;
  const ids = runs.map(({ id }) => id);
  const [receipts, emails] = await Promise.all([
    listRunTargetOutcomes(client, ids),
    client
      .select({
        runId: emailTable.runId,
        orderMailId: emailTable.orderMailId,
        status: emailTable.status,
      })
      .from(emailTable)
      .where(inArray(emailTable.runId, ids)),
  ]);
  const receiptsOf = groupBy(receipts, ({ runId }) => runId ?? "");
  const emailsOf = groupBy(emails, ({ runId }) => runId ?? "");
  for (const run of runs) {
    const input = mailResearchRunInput.safeParse(run.mailInput).data;
    if (!input || runInputsErased(run.retirementReason)) continue;
    const statusOf = new Map(
      (emailsOf[run.id] ?? []).map((row) => [row.orderMailId, row.status]),
    );
    const owned = input.sources.flatMap((source) => {
      const status = statusOf.get(source.orderMailId);
      if (status === undefined) return [];
      const outcome = (receiptsOf[run.id] ?? [])
        .filter(
          (item) =>
            item.workKey === source.orderMailId &&
            (item.targetFingerprint === source.checksum ||
              // Migrated hashes include a retired research version.
              (item.operationId.startsWith("migrated-target:") &&
                item.entityKind === "run" &&
                item.entityId === run.id &&
                item.sourceKind === "mail_message" &&
                item.sourceExternalKey === source.orderMailId)),
        )
        .sort((a, b) =>
          (b.completedAt ?? "").localeCompare(a.completedAt ?? ""),
        )[0];
      const state =
        outcome?.state ??
        (status === "completed"
          ? "completed"
          : status === "researching"
            ? "pending"
            : "unresolved");
      return [{ key: source.orderMailId, state }];
    });
    facts.set(run.id, {
      owned: owned.length,
      unresolved: owned.filter(({ state }) =>
        UNRESOLVED_TARGET_STATES.has(state),
      ).length,
      blocked: 0,
      blockedUnresolved: 0,
      roster: owned.map(({ key }) => key).join(),
      states: owned.map(({ key, state }) => key + state).join(),
    });
  }
  return facts;
}

const readRunRows = (client: Client, ids: readonly RunId[], viewer: string) =>
  client
    .select({
      id: runTable.id,
      purpose: runTable.purpose,
      status: runTable.status,
      failureCode: runTable.failureCode,
      retiredAt: runTable.retiredAt,
      retirementReason: runTable.retirementReason,
      ledgerPartyId: runTable.ledgerPartyId,
      actorUserId: runTable.actorUserId,
      agentSessionId: runTable.agentSessionId,
      coordinatorStartedAt: runTable.coordinatorStartedAt,
      dispatchEventId: runTable.dispatchEventId,
      attempt: runTable.attempt,
      progressAttempt: sql<string | null>`${runTable.progress}->>'attempt'`,
      mailInput: sql<unknown>`CASE WHEN ${runTable.purpose} = ${runPurpose.enum.mail_import} THEN ${runTable.input} END`,
      inputErased: sql<boolean>`${runTable.purpose} = ${runPurpose.enum.mail_discovery} AND ${runTable.input} IS NULL`,
      historyOff: sql<boolean>`coalesce(${runTable.purpose} = ${runPurpose.enum.mail_discovery}
        AND ${historicalMailDiscoverySql()} AND NOT ${historicalMailImportEnabledSql()}, false)`,
      // Its work moved even if the successor was deleted since.
      successorId: sql<string | null>`(
        SELECT s.id FROM "Run" s WHERE s."predecessorRunId" = ${outer(runTable.id)}
        ORDER BY s."startedAt" DESC LIMIT 1)`,
      waitCause: sql<string | null>`(
        SELECT w.cause FROM (${runWaitSql(sql`${outer(runTable.id)}`)}) w)`,
      stalled: runStalledSql(),
      failedSteps: sql<number>`(
        SELECT count(*)::int FROM "RunStep" step
        WHERE step."runId" = ${outer(runTable.id)}
          AND (step.failed > 0 OR step.state = ${runStepState.enum.failed}))`,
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
  const [photos, mail] = await Promise.all([
    photoTargets(
      client,
      rows.flatMap((row) =>
        row.purpose === runPurpose.enum.photo_inventory ? [row.id] : [],
      ),
    ),
    mailTargets(
      client,
      rows.filter((row) => row.purpose === runPurpose.enum.mail_import),
    ),
  ]);
  const photosOf = new Map(photos.map((row) => [row.runId, row]));
  const isPi = viewer.agentId?.startsWith("pi:");
  return new Map(
    rows.map((row) => {
      const targets = photosOf.get(row.id) ?? mail.get(row.id) ?? NO_TARGETS;
      const purpose = runPurpose.parse(row.purpose);
      const ownParty = !!party && row.ledgerPartyId === party.id;
      const facts: RunCommandFacts = {
        purpose,
        status: row.status,
        failureCode: row.failureCode,
        hasSuccessor: row.successorId !== null,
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
          (row.waitCause !== null && row.waitCause !== SHOP_RATE_LIMIT_WAIT),
        failedSteps: row.failedSteps,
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
      ];
      return [
        row.id,
        {
          facts,
          // Only retry and restart carry targets by state. A live Run settles
          // its targets one by one, and that must not void an open Stop.
          revision: async (id) =>
            (
              await sha256Hex(
                JSON.stringify([
                  ...base,
                  id === "retry" || id === "restart"
                    ? [targets.states, targets.blocked]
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
        const offered = runCommandId.options.filter(
          (id) => runCommandRefusal(id, facts) === null,
        );
        const refusals: RunCommandRefusals = {};
        for (const id of RUN_ROW_COMMANDS) {
          const refusal = runCommandRefusal(id, facts);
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
