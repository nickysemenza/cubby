import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import {
  importRunAgentIdentity,
  importRunAgentManifest,
} from "@cubby/schemas/import-run-agent";
import { mailResearchRunInput, runCause } from "@cubby/schemas/run-fields";
import { parseShortcodeFor } from "@cubby/schemas/values/shortcode";
import { eq, inArray } from "drizzle-orm";

import { waitForMailImportPermission } from "~/domains/purchase-import/server/repo/controlled-mail-import";
import { reconcileReleasedMail } from "~/domains/purchase-import/server/repo/mail-run-kernel";
import {
  holdCancelledMailRunSources,
  MAIL_TRANSIENT_RETRIES_PER_REVISION,
  mailRunEndedTransiently,
  readMailRunRoster,
  readMailRunRostersForRuns,
  readMailSourceTransfersForRuns,
  releaseUnsettledMailRunSources,
  transferMailRunSources,
  transientImportRetries,
  transientRetryDelaySeconds,
} from "~/domains/purchase-import/server/repo/mail-run-membership";
import { finishEmptyMailRun } from "~/domains/purchase-import/server/repo/mail-run-settlement";
import type {
  RunPurposeLifecycle,
  RunTargetRow,
} from "~/domains/run/server/repo/purpose-lifecycle";
import { scheduleCoordinatorExecution } from "~/domains/run/server/repo/run-control";
import { listRunTargetOutcomes } from "~/domains/run/server/repo/run-target";
import type { DrizzleClient, DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { run as runTable } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

/**
 * Shared Mail import target projection for one or many Runs: used by both
 * lifecycle execution (`mailRunTargets`) and command eligibility/revisions
 * (`run-commands.ts`) so ownership, transfer receipts and outcome receipts
 * never diverge.
 */
export async function readMailRunTargetsForRuns(
  client: DrizzleClient | DrizzleTransaction,
  runIds: readonly RunId[],
  { omitMissing = false }: { omitMissing?: boolean } = {},
): Promise<Map<RunId, RunTargetRow[]>> {
  const targetsByRun = new Map<RunId, RunTargetRow[]>();
  if (!runIds.length) return targetsByRun;
  const [rosters, receipts, transfersByRun] = await Promise.all([
    readMailRunRostersForRuns(client, runIds, omitMissing),
    listRunTargetOutcomes(client, runIds),
    readMailSourceTransfersForRuns(client, runIds),
  ]);
  const receiptsByRun = new Map<RunId, typeof receipts>();
  for (const receipt of receipts) {
    if (!receipt.runId) continue;
    const list = receiptsByRun.get(receipt.runId);
    if (list) list.push(receipt);
    else receiptsByRun.set(receipt.runId, [receipt]);
  }
  const transferOf = (
    runId: RunId,
    orderMailId: string,
    checksum: string,
    owned: boolean,
  ) => {
    const transfer = transfersByRun.get(runId)?.get(orderMailId);
    return !owned && transfer?.checksum === checksum ? transfer : undefined;
  };
  const ownerIds = [
    ...new Set(
      [...rosters].flatMap(([runId, mail]) =>
        mail.flatMap(({ email, orderMailId, checksum, owned }) => {
          const transfer = transferOf(runId, orderMailId, checksum, owned);
          return [
            ...(!owned && email.runId ? [email.runId] : []),
            ...(transfer ? [transfer.toRunId] : []),
          ];
        }),
      ),
    ),
  ];
  const owners = ownerIds.length
    ? await client
        .select({ id: runTable.id, shortcode: runTable.shortcode })
        .from(runTable)
        .where(inArray(runTable.id, ownerIds))
    : [];
  const shortcodeOf = new Map(
    owners.map((owner) => [owner.id, owner.shortcode]),
  );
  for (const runId of runIds) {
    const mail = rosters.get(runId) ?? [];
    const runReceipts = receiptsByRun.get(runId) ?? [];
    targetsByRun.set(
      runId,
      mail.map(({ email, orderMailId, checksum, position, owned }) => {
        const transfer = transferOf(runId, orderMailId, checksum, owned);
        const outcome = runReceipts
          .filter(
            (item) =>
              item.workKey === orderMailId &&
              (item.targetFingerprint === checksum ||
                // Migrated hashes include a retired research version. Their
                // original Run/source identity binds them to this frozen roster.
                (item.operationId.startsWith("migrated-target:") &&
                  item.entityKind === "run" &&
                  item.entityId === runId &&
                  item.sourceKind === "mail_message" &&
                  item.sourceExternalKey === orderMailId)),
          )
          .sort((a, b) =>
            (b.completedAt ?? "").localeCompare(a.completedAt ?? ""),
          )[0];
        return {
          id: email.id,
          entityId: email.id,
          entityKind: "email" as const,
          workKey: orderMailId,
          transferable: owned,
          position,
          vendorAccountId: null,
          vendorAccountCode: null,
          vendorAccountLabel: null,
          sourceKind: "mail_message",
          sourceExternalKey: orderMailId,
          targetFingerprint: checksum,
          entityCode: parseShortcodeFor("email", email.shortcode),
          // The historical outcome stays; the state no longer asks this Run.
          state: transfer
            ? ("skipped" as const)
            : (outcome?.state ??
              (owned && email.status === "completed"
                ? ("completed" as const)
                : owned && email.status === "researching"
                  ? ("pending" as const)
                  : ("unresolved" as const))),
          outcome: outcome
            ? outcome.outcome
            : owned && email.status === "completed"
              ? ("verified" as const)
              : null,
          warning: transfer
            ? `Imported by ${shortcodeOf.get(transfer.toRunId) ?? "another Run"}.`
            : outcome
              ? outcome.warning
              : !owned
                ? email.runId
                  ? `Moved to ${shortcodeOf.get(email.runId) ?? "another Run"}.`
                  : "Returned to Mail discovery after this Run ended."
                : email.classificationReason,
          diff: null,
          completedAt: outcome
            ? outcome.completedAt
              ? new Date(outcome.completedAt)
              : null
            : owned && email.status === "completed"
              ? email.updatedAt
              : null,
        };
      }),
    );
  }
  return targetsByRun;
}

/**
 * A Mail import Run's frozen roster with each source's latest applicable
 * outcome. An erased Run has no targets; its outcome receipts never stand in
 * for the roster.
 */
async function mailRunTargets(
  client: DrizzleClient | DrizzleTransaction,
  runId: RunId,
): Promise<RunTargetRow[]> {
  return (await readMailRunTargetsForRuns(client, [runId])).get(runId) ?? [];
}

/**
 * A transiently failed Mail import retries its unsettled Emails as one
 * successor on the primary coordinator model; stronger models answer only
 * escalated questions (`escalation.ts`). Only Emails this Run still
 * owns with unchanged evidence and a transient retry left at that revision
 * move (`MAIL_TRANSIENT_RETRIES_PER_REVISION`); the retry spends no admission,
 * and it starts after a growing backoff so an outage is not retried hot.
 * Settled ones stay. Null when nothing is left to retry.
 */
async function retryTransientMailImport(tx: DrizzleTransaction, runId: RunId) {
  const [locked] = await tx
    .select()
    .from(runTable)
    .where(eq(runTable.id, runId));
  if (!locked?.input) return null;
  const roster = mailResearchRunInput.parse(locked.input);
  if (roster.receiptRepair) return null;
  const unsettled = (await readMailRunRoster(tx, runId))?.filter(
    (source) =>
      source.owned &&
      source.unchanged &&
      // The successor attempts this Run's revision again.
      transientImportRetries(source.email, roster.evidenceRevision) <
        MAIL_TRANSIENT_RETRIES_PER_REVISION &&
      (source.email.status === "researching" ||
        source.email.status === "unsettled"),
  );
  if (!unsettled?.length) return null;
  const successorId = runEntityId.parse(crypto.randomUUID());
  const dispatchEventId = crypto.randomUUID();
  const manifest = importRunAgentManifest.mail_import;
  await insertWithShortcode(tx, "run", {
    id: successorId,
    ledgerPartyId: locked.ledgerPartyId,
    actorUserId: locked.actorUserId,
    actorName: locked.actorName,
    actorEmail: locked.actorEmail,
    actorLedgerPartyShortcode: locked.actorLedgerPartyShortcode,
    actorLedgerPartyName: locked.actorLedgerPartyName,
    actorLedgerPartyKind: locked.actorLedgerPartyKind,
    vendorAccountId: locked.vendorAccountId,
    vendorId: locked.vendorId,
    predecessorRunId: runId,
    parentRunId: locked.parentRunId,
    purpose: locked.purpose,
    trigger: locked.trigger,
    channel: locked.channel,
    cause: runCause.enum.retry,
    status: "running",
    startedAt: new Date(),
    input: mailResearchRunInput.parse({
      ...roster,
      sources: roster.sources.filter((source) =>
        unsettled.some((held) => held.orderMailId === source.orderMailId),
      ),
    }),
    dispatchEventId,
    coordinatorModel: manifest.model,
    skillRevision: locked.skillRevision,
    runtimeRevision: locked.runtimeRevision,
    decisionRevision: locked.decisionRevision + 1,
    agentSessionId: importRunAgentIdentity(successorId, "mail_import"),
  });
  await transferMailRunSources(
    tx,
    runId,
    successorId,
    unsettled.map((source) => source.orderMailId),
    undefined,
    { transient: true },
  );
  const retry =
    1 +
    Math.max(
      ...unsettled.map((source) =>
        transientImportRetries(source.email, roster.evidenceRevision),
      ),
    );
  await scheduleCoordinatorExecution(databaseForTransaction(tx), {
    runId: successorId,
    purpose: locked.purpose,
    eventId: dispatchEventId,
    trigger: locked.trigger,
    isNewRun: true,
    delaySeconds: transientRetryDelaySeconds(retry),
  });
  return successorId;
}

/**
 * A Mail import hands its sources to successors through membership transfer,
 * holds them when cancelled and releases them when its coordinator never ran.
 */
export const mailRunLifecycle: RunPurposeLifecycle = {
  targets: mailRunTargets,
  handOff: async (tx, { from, to, carried, restart }) => {
    await transferMailRunSources(
      tx,
      from,
      to,
      restart ? undefined : carried.map((target) => target.workKey),
    );
  },
  retryInput: (input, carried) => {
    const roster = mailResearchRunInput.parse(input);
    return {
      ...roster,
      sources: roster.sources.filter((source) =>
        carried.some((target) => target.workKey === source.orderMailId),
      ),
    };
  },
  // A cancelled Run must not keep Emails `researching` with nothing working
  // them, and discovery must not readmit what the member stopped: they stay
  // with this Run as `unsettled` for its retry or restart.
  cancelled: async (tx, { runId, input }) => {
    if (input !== null)
      await reconcileReleasedMail(
        tx,
        runId,
        await holdCancelledMailRunSources(tx, runId),
      );
  },
  /**
   * Transient failures may retry as a successor: the coordinator's own
   * transient settlement, or a failure detail naming a transient write fault
   * its settlement filed as `agent_failed`. The failed Run carries its own detail.
   */
  failed: async (tx, { runId, failureCode, detail }) => {
    if (
      mailRunEndedTransiently({
        status: "failed",
        failureCode,
        dispatchError: detail ?? null,
      })
    )
      await retryTransientMailImport(tx, runId);
    // Changed sources the retry could not carry return through release.
    await reconcileReleasedMail(
      tx,
      runId,
      await releaseUnsettledMailRunSources(tx, runId),
    );
  },
  // Its coordinator never started, so nothing else would ever admit these Emails.
  dispatchFailed: async (tx, runId) => {
    await reconcileReleasedMail(
      tx,
      runId,
      await releaseUnsettledMailRunSources(tx, runId),
    );
  },
  beforeCoordinatorAdmission: async (db, runId, eventId) => {
    await finishEmptyMailRun(db, runId, eventId);
    await waitForMailImportPermission(db, runId);
  },
};
