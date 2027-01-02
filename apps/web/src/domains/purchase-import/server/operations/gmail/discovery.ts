import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  ledgerPartyId,
  runEntityId,
  runShortcode,
  userId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { MAIL_BACKFILL_MAX_QUERIES } from "@cubby/schemas/mail-import-settings";
import {
  mailboxDiscoveryInput,
  mergeMailboxQueries,
  orderedMailSearches,
  mailboxDiscoveryProgress,
  type MailboxDiscoveryProgress,
  type MailboxCoverage,
  type MailboxPage,
  type MailboxDiscoveryScope,
  type MailboxDiscoveryStartOutput,
  MAIL_DISCOVERY_ADMISSION_WAIT,
  MAIL_CLASSIFIER_UNAVAILABLE_REASON,
  HISTORICAL_MAIL_IMPORT_OFF,
  HISTORICAL_MAIL_IMPORT_OFF_LABEL,
} from "@cubby/schemas/mailbox-research";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { chunk } from "es-toolkit";
import { z } from "zod";

import { recordDiscoveryEmailReceipt } from "~/domains/email/server/repo/discovery-email-audit";
import {
  adoptLegacyControlledMailImports,
  launchNextControlledMailImport,
} from "~/domains/purchase-import/server/operations/gmail/controlled-import";
import { settleDiscoveredCarrierNotice } from "~/domains/purchase-import/server/operations/mail-import-claim";
import {
  controlledDeferredMailIds,
  liveControlledQueryKeys,
  retainedControlledMailIds,
  CONTROLLED_MAIL_SOURCE_STATUSES,
} from "~/domains/purchase-import/server/repo/controlled-mail-import";
import { withEmailEvidenceWrite } from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import {
  historicalMailDiscoverySql,
  lockMailDiscoveryAdmission,
  mailDiscoveryAdmission,
  findQueuedDiscoveryScope,
} from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import {
  listGmailSyncTargets,
  listMemberMailboxes,
  readMailboxSearchPriorities,
  type GmailSyncTarget,
} from "~/domains/purchase-import/server/repo/gmail/targets";
import {
  GmailApiError,
  type GmailProvider,
} from "~/domains/purchase-import/server/repo/gmail/types";
import {
  mailImportEnabled,
  readMailImportSettings,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/domains/purchase-import/server/repo/mail-source-identity";
import { readRun } from "~/domains/run/server/repo/ai-work-state";
import { writeRunningAttemptProgress } from "~/domains/run/server/repo/ai-work-state";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  runPassMemberRequested,
  runPassOwed,
  runPassWorking,
} from "~/domains/run/server/repo/run-execution";
import { recordRunProgress } from "~/domains/run/server/repo/run-progress";
import { registerDiscoveredTrackingLinks } from "~/domains/shipment/server/service/tracking-links";
import type { UnparsedError } from "~/lib/error-utils";
import { senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { historyDeferredEmailSql } from "~/server/db/computed/mail-history";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  boundTransaction,
  getDb,
  isTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  mailboxMessage,
  run as runTable,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  WorkDeferredError,
  WorkPausedError,
} from "~/server/errors/work-errors";
import { canonicalJson } from "~/server/lib/canonical-json";
import { wakePurchaseDiscovery } from "~/server/worker/background-jobs";
import type { WorkflowRunParams } from "~/server/workflows/runs/contract";
import {
  assertWorkflowEffect,
  currentRunExecution,
  isWorkflowInterrupted,
} from "~/server/workflows/runs/execution";
import {
  claimWorkflowRun,
  launchWorkflowRun,
  mailDiscoveryBackpressure,
  parkHistoricalMailDiscovery,
  runFailureText,
} from "~/server/workflows/runs/lifecycle";

import type { OrderMailAttachmentStorage } from "../../repo/gmail/attachment-storage";
import { lockMailboxMessagesInCanonicalOrder } from "../../repo/gmail/mailbox-message";
import {
  checkpointMailboxCoverage,
  loadGmailCursor,
  persistGmailEvents,
  readExistingGmailMessageIds,
  updateLockedGmailCoverage,
} from "../../repo/gmail/persistence";
import { gmailProviderForUser } from "../../repo/gmail/provider";
import {
  creditScopedPage,
  initializeMailboxCoverage,
  listGmailPage,
  frozenMailboxPage,
  rebaseMailboxPage,
} from "../../repo/gmail/sync";
import { isGmailAuthorizationFailure } from "../../repo/gmail/tokens";
import type { startMailImport } from "../../repo/mail-import-run";
import {
  hasMailImportRunCapacity,
  startMailImport as startMailImportImported,
} from "../../repo/mail-import-run";
import { ingestGmailMessages } from "../../service/gmail/ingest";
import type { MailRelevance } from "../../service/gmail/relevance";
import type { MailTriage } from "../../service/gmail/triage";
import { isIsolatedClassificationException } from "../../service/gmail/uncertain-mail-decision";

type PassPageTransaction = <T>(
  work: (tx: Database) => Promise<T>,
) => Promise<T>;
type Json = z.infer<ReturnType<typeof z.json>>;

/** A history deletion only handles an identity Cubby already knows. */
export async function recordDeletedHistoryEvent(
  db: Database,
  input: {
    runId: string;
    ledgerPartyId: string;
    mailboxId: string;
    messageId: string;
  },
) {
  const runDeletion = async (txDb: Database) => {
    const now = new Date();
    const tx = getDb(txDb);
    // Level 1: acquire email-reconcile advisory lock before row locks when an
    // Email id is already known (canonical lock order: mail lane -> email-reconcile
    // -> MailboxMessage -> Email).
    const [knownEmail] = await tx
      .select({ id: emailTable.id })
      .from(emailTable)
      .where(
        and(
          eq(
            emailTable.ledgerPartyId,
            parseEntityId("ledgerParty", input.ledgerPartyId),
          ),
          eq(emailTable.provider, "gmail"),
          eq(emailTable.mailboxId, input.mailboxId),
          eq(emailTable.messageId, input.messageId),
        ),
      )
      .limit(1);
    if (knownEmail) {
      await advisoryXactLock(tx, "email-reconcile", knownEmail.id);
    }

    // Level 2: lock MailboxMessage FIRST in canonical key order.
    const [existingIdentity] = await lockMailboxMessagesInCanonicalOrder(
      tx as Parameters<typeof lockMailboxMessagesInCanonicalOrder>[0],
      [
        {
          ledgerPartyId: input.ledgerPartyId,
          provider: "gmail",
          mailboxId: input.mailboxId,
          messageId: input.messageId,
        },
      ],
    );
    if (
      existingIdentity?.emailId &&
      existingIdentity.emailId !== knownEmail?.id
    ) {
      await advisoryXactLock(tx, "email-reconcile", existingIdentity.emailId);
    }

    // Level 3: lock Email SECOND in deterministic id order.
    const [existing] = await tx
      .select()
      .from(emailTable)
      .where(
        and(
          eq(
            emailTable.ledgerPartyId,
            parseEntityId("ledgerParty", input.ledgerPartyId),
          ),
          eq(emailTable.provider, "gmail"),
          eq(emailTable.mailboxId, input.mailboxId),
          eq(emailTable.messageId, input.messageId),
        ),
      )
      .orderBy(asc(emailTable.id))
      .for("update")
      .limit(1);
    if (!existing) {
      if (!existingIdentity) return false;
      await tx
        .update(mailboxMessage)
        .set({
          providerRemovedAt: sql`COALESCE(${mailboxMessage.providerRemovedAt}, ${now})`,
          lastSeenAt: now,
        })
        .where(eq(mailboxMessage.id, existingIdentity.id));
      return true;
    }
    const frozen =
      existing.classificationVersion ===
      HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION;
    if (existingIdentity) {
      await tx
        .update(mailboxMessage)
        .set({
          providerRemovedAt: sql`COALESCE(${mailboxMessage.providerRemovedAt}, ${now})`,
          lastSeenAt: now,
        })
        .where(eq(mailboxMessage.id, existingIdentity.id));
    }
    if (!frozen && existing.status !== "deleted") {
      await tx
        .update(emailTable)
        .set({ status: "deleted" })
        .where(eq(emailTable.id, existing.id));
    }
    await recordDiscoveryEmailReceipt(txDb, {
      ...input,
      expected: existing,
      outcome: frozen ? "frozen" : "removed",
    });
    return true;
  };

  // Level 0: acquire the mail write lane unless already inside a transaction.
  if (boundTransaction(db) || isTransaction(db)) {
    return withTransactionDatabase(db, runDeletion);
  }
  return withEmailEvidenceWrite(db, (txDb) => runDeletion(txDb), "background");
}

type DiscoveryMode = "new_mail" | "targeted";
const broadDiscoveryScope = { kind: "mailbox", mode: "broad" } as const;
/** A paginated new-mail catch-up finishes first; pending searches follow. Planning asks for new mail itself. */
const discoveryMode = (coverage: MailboxCoverage): DiscoveryMode =>
  coverage.history.pageToken ||
  !coverage.scoped.some((query) => !query.completed)
    ? "new_mail"
    : "targeted";
async function latestBroadDiscovery(
  db: Database,
  identity: { ledgerPartyId: string; mailboxId: string },
  lock = false,
) {
  // includes-deleted: a removed Run can still record the member's stop.
  const query = getDb(db)
    .select({
      failureCode: runTable.failureCode,
      status: runTable.status,
      deletedAt: runTable.deletedAt,
      retiredAt: runTable.retiredAt,
      createdAt: runTable.createdAt,
      endedAt: runTable.endedAt,
      passOwed: runPassOwed(sql`${runTable.id}`),
    })
    .from(runTable)
    .where(
      and(
        eq(runTable.purpose, "mail_discovery"),
        eq(runTable.ledgerPartyId, ledgerPartyId.parse(identity.ledgerPartyId)),
        sql`${runTable.input}->>'mailboxId' = ${identity.mailboxId}`,
        sql`${runTable.progress}->'discoveryScope'->>'mode' = ${"broad"}`,
      ),
    )
    .orderBy(desc(runTable.createdAt), desc(runTable.id))
    .limit(1);
  const [latest] = lock ? await query.for("share") : await query;
  return latest;
}

function broadStoppedByMember(
  latest: Awaited<ReturnType<typeof latestBroadDiscovery>>,
) {
  return (
    latest?.failureCode === "user_cancelled" ||
    latest?.failureCode === "run_cancelled" ||
    (latest?.status === "paused_auth" && latest.failureCode === null)
  );
}

function isPendingBroadDiscovery(
  latest: Awaited<ReturnType<typeof latestBroadDiscovery>>,
) {
  return (
    latest &&
    !latest.deletedAt &&
    !latest.retiredAt &&
    !broadStoppedByMember(latest) &&
    (latest.status === "paused_auth" ||
      latest.status === "paused_offline" ||
      (latest.passOwed &&
        (latest.status === "running" || latest.status === "paused")))
  );
}

async function discoveryPassScopes(
  db: Database,
  identity: { ledgerPartyId: string; mailboxId: string },
  input: Pick<
    Parameters<typeof createDiscoveryPasses>[1],
    "broad" | "trigger" | "memberRequested" | "frozen" | "planning"
  >,
  coverage: MailboxCoverage | null,
  broadOwner: () => Promise<RunId | null>,
  historyEnabled: boolean,
): Promise<MailboxDiscoveryScope[]> {
  if (input.broad) return [broadDiscoveryScope];
  const newMail = { kind: "mailbox", mode: "new_mail" } as const;
  const deferHistory =
    !historyEnabled ||
    (!coverage?.broad.completed &&
      input.trigger === "scheduled" &&
      !input.memberRequested &&
      ((await broadOwner()) ||
        isPendingBroadDiscovery(await latestBroadDiscovery(db, identity))));
  if (deferHistory)
    return input.planning ||
      (coverage && discoveryMode(coverage) === "new_mail")
      ? [newMail]
      : [];
  // A bounded selection has its own order and never starts a history pass.
  if (input.frozen.backfillStep) {
    return orderedMailSearches(
      coverage,
      input.frozen.scopedQueries,
      input.frozen.scopedQueries.map((q) => q.key),
    )
      .filter(({ state }) => state !== "done")
      .map(({ query }) => ({ kind: "query", key: query.key }));
  }
  if (!coverage) return [{ kind: "mailbox" }];
  if (input.planning || discoveryMode(coverage) === "new_mail")
    return [newMail];
  const selected = new Map(
    input.frozen.scopedQueries.map((q) => [q.key, q.query]),
  );
  const targets = coverage.scoped.filter(
    (q) => !q.completed && selected.get(q.key) === q.query,
  );
  const priorities = targets.some((q) => !q.pageToken)
    ? await readMailboxSearchPriorities(
        db,
        ledgerPartyId.parse(identity.ledgerPartyId),
        targets,
      )
    : undefined;
  return orderedMailSearches(coverage, targets, undefined, priorities).map(
    ({ query }) => ({ kind: "query", key: query.key }),
  );
}

async function canCreateBroadDiscovery(
  db: Database,
  identity: { ledgerPartyId: string; mailboxId: string },
  input: {
    broad?: boolean;
    scheduledBroad?: boolean;
    mayRestartBroad?: boolean;
  },
  enabledAt: string | null,
) {
  if (!input.broad) return true;
  if (!enabledAt) {
    if (input.scheduledBroad) return false;
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      HISTORICAL_MAIL_IMPORT_OFF_LABEL,
    );
  }
  const previousBroad = await latestBroadDiscovery(db, identity, true);
  if (
    input.scheduledBroad &&
    previousBroad &&
    (isPendingBroadDiscovery(previousBroad) ||
      previousBroad.failureCode === HISTORICAL_MAIL_IMPORT_OFF ||
      (previousBroad.endedAt ?? previousBroad.createdAt).getTime() >=
        Date.parse(enabledAt))
  )
    return false;
  if (
    !input.mayRestartBroad &&
    !input.scheduledBroad &&
    broadStoppedByMember(previousBroad)
  )
    throw new Error(
      "The member stopped this mailbox crawl. Only their own session can start it again.",
    );

  return true;
}

/**
 * A waiting Run checks its mailbox again within 66 minutes, or after a longer
 * provider wait. One untouched this long lost its queue job.
 */
const LOST_ADMISSION_WAIT_MS = 2 * 60 * 60_000;

/**
 * Planning reconciles the mailbox's roster once and checks for new mail
 * before any search. A continuation starts only the searches still pending.
 * Each execution owns only its selected position.
 */
async function createDiscoveryPasses(
  db: Database,
  input: {
    ledgerPartyId: string;
    actor: ActorContext;
    frozen: z.output<typeof mailboxDiscoveryInput>;
    notes: string;
    clientKey?: string;
    planning: boolean;
    broad?: boolean;
    mayRestartBroad?: boolean;
    scheduledBroad?: boolean;
    /** The Run that continues here ran on a member's request; its successors inherit it. */
    memberRequested?: boolean;
    /** `manual` with `member_request` when a member asked; the cron and continuations are `scheduled`. */
    trigger: "manual" | "scheduled";
    cause: "member_request" | "scheduled";
  },
): Promise<RunId[]> {
  return withTransactionDatabase(db, async (tx) => {
    const identity = {
      ledgerPartyId: ledgerPartyId.parse(input.ledgerPartyId),
      mailboxId: input.frozen.mailboxId,
    };
    await lockMailDiscoveryAdmission(tx, identity);
    const automatic =
      input.trigger === "scheduled" &&
      !input.memberRequested &&
      !input.frozen.backfillStep;
    const { enabledMailboxes, historyEnabledAt } = await readMailImportSettings(
      tx,
      automatic,
    );
    const mayStart =
      !automatic || enabledMailboxes.includes(identity.mailboxId);
    if (!mayStart && !input.clientKey) return [];
    if (!(await canCreateBroadDiscovery(tx, identity, input, historyEnabledAt)))
      return [];

    const launch = (runId: RunId) =>
      launchWorkflowRun(tx, {
        runId,
        purpose: "mail_discovery",
        automatic: true,
        memberRequested: input.memberRequested,
      });
    if (input.clientKey) {
      const [existing] = await getDb(tx)
        .select({
          id: runTable.id,
          status: runTable.status,
          progress: runTable.progress,
        })
        .from(runTable)
        .where(eq(runTable.clientKey, input.clientKey));
      if (existing) {
        if (
          existing.status !== "running" ||
          mailboxDiscoveryProgress.parse(existing.progress).attempt !== 0
        )
          return [];
        await launch(existing.id);
        return [existing.id];
      }
    }
    let { coverage } = await loadGmailCursor(tx, { ...identity, lock: true });
    const allowHistoryQueries = Boolean(
      historyEnabledAt || input.frozen.backfillStep,
    );
    if (
      coverage &&
      (input.planning || input.frozen.backfillStep) &&
      allowHistoryQueries
    ) {
      // A roster merge prunes unfinished searches it does not name, which
      // would restart a controlled request already part-way through its pages.
      const controlledKeys = await liveControlledQueryKeys(tx, identity);
      const merged = mergeMailboxQueries(
        coverage,
        [
          ...input.frozen.scopedQueries,
          ...coverage.scoped.flatMap(({ key, query }) =>
            controlledKeys.has(key) ? [{ key, query }] : [],
          ),
        ],
        input.frozen.backfillStep ? "selection" : "roster",
      );
      // Slim catch-up Runs carry no roster. Their successor reads this order.
      if (input.planning && !input.frozen.backfillStep)
        merged.scoped = orderedMailSearches(
          coverage,
          merged.scoped,
          input.frozen.scopedQueries.map((query) => query.key),
        ).map(({ query }) => query);
      if (canonicalJson(merged) !== canonicalJson(coverage)) {
        if (
          !(await checkpointMailboxCoverage(tx, {
            ...identity,
            from: coverage,
            to: merged,
            polled: false,
          }))
        )
          throw new Error("Mailbox query roster changed before admission");
        coverage = merged;
      }
    }
    let queuedBroad: Promise<RunId | null> | undefined;
    const broadOwner = () =>
      (queuedBroad ??= findQueuedDiscoveryScope(tx, {
        ...identity,
        scope: broadDiscoveryScope,
      }));
    if (input.broad && (coverage?.broad.completed || (await broadOwner())))
      return [];
    // A scheduled continuation can finish previously started pages after a
    // pause. Its untouched roster positions need fresh admission.
    const eligibleCoverage =
      !mayStart && coverage
        ? {
            ...coverage,
            scoped: coverage.scoped.filter((q) => q.pageToken !== null),
          }
        : coverage;
    if (
      !mayStart &&
      !eligibleCoverage?.history.pageToken &&
      !eligibleCoverage?.scoped.length
    )
      return [];
    const scopes = await discoveryPassScopes(
      tx,
      identity,
      input,
      eligibleCoverage,
      broadOwner,
      allowHistoryQueries,
    );
    const [scope] = scopes;
    if (!scope) return [];
    // Once MailboxCursor.coverage already holds the merged query roster,
    // individual non-controlled Runs only need their own scope's query (0 or 1),
    // avoiding duplicating the entire vendor query roster onto every Run row.
    const runFrozen: z.output<typeof mailboxDiscoveryInput> =
      coverage && !input.frozen.controlled && !input.frozen.backfillStep
        ? {
            ...input.frozen,
            scopedQueries:
              scope.kind === "query"
                ? input.frozen.scopedQueries.filter((q) => q.key === scope.key)
                : [],
          }
        : input.frozen;
    const decision = await mailDiscoveryAdmission(tx, {
      ...identity,
      scope,
      recovery: false,
      memberRequested: input.memberRequested,
    });
    if (decision !== "available") {
      const canQueue =
        scope.kind === "mailbox"
          ? Boolean(coverage || input.broad)
          : input.frozen.backfillStep || Boolean(await broadOwner());
      const queued = canQueue
        ? await findQueuedDiscoveryScope(tx, { ...identity, scope })
        : null;
      if (canQueue && !queued) {
        const progress = mailboxDiscoveryProgress.parse({
          attempt: 0,
          phase: "paused",
          discoveryScope: scope,
          admissionClass: "automatic",
          admissionRequestedAt: new Date().toISOString(),
        });
        const runId = await ensureRun(tx, input.actor, {
          purpose: "mail_discovery",
          trigger: input.trigger,
          cause: input.cause,
          status: "completed",
          execution: false,
          ledgerPartyId: ledgerPartyId.parse(input.ledgerPartyId),
          clientKey: input.clientKey,
          notes: input.notes,
          input: runFrozen,
          progress,
        });
        await getDb(tx)
          .update(runTable)
          .set({
            status: "paused",
            endedAt: null,
            failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
            dispatchError:
              "Mail discovery is queued for shared search capacity",
            progress,
          })
          .where(eq(runTable.id, runId));
        await launch(runId);
        return [runId];
      } else if (queued) {
        const [lost] = await getDb(tx)
          .select({ id: runTable.id })
          .from(runTable)
          .where(
            and(
              eq(runTable.id, queued),
              lt(
                runTable.updatedAt,
                new Date(Date.now() - LOST_ADMISSION_WAIT_MS),
              ),
            ),
          );
        if (lost) await launch(lost.id);
      }
      return [];
    }
    const runId = await ensureRun(tx, input.actor, {
      purpose: "mail_discovery",
      trigger: input.trigger,
      cause: input.cause,
      status: "running",
      execution: false,
      ledgerPartyId: ledgerPartyId.parse(input.ledgerPartyId),
      ...(input.clientKey ? { clientKey: input.clientKey } : {}),
      notes: input.notes,
      input: runFrozen,
      progress: mailboxDiscoveryProgress.parse({
        attempt: 0,
        phase: "listing",
        discoveryScope: scope,
        admissionClass: "automatic",
      }),
    });
    // Generation and wake intent commit with creation; a concurrent drain
    // must never claim a half-launched discovery.
    await launch(runId);
    // One active discovery Run per mailbox.
    return [runId];
  }).catch((error: unknown) => {
    throw mailDiscoveryBackpressure(error) ?? error;
  });
}
export type DiscoveryPorts = {
  providerForUser?: (userId: string) => Promise<GmailProvider>;
  storage?: OrderMailAttachmentStorage;
  triage?: MailTriage;
  relevance?: MailRelevance;
  research?: typeof startMailImport;
  /** The Pass claim's signal: a lapsed page stops its Gmail reads. */
  signal?: AbortSignal;
};
const attemptIs = (attempt: number) => {
  const execution = currentRunExecution();
  return execution?.generation === attempt ? execution.live : sql`false`;
};
const patchProgress = (
  patch: Partial<MailboxDiscoveryProgress>,
  clear: readonly (keyof MailboxDiscoveryProgress)[] = [],
) =>
  sql`(coalesce(${runTable.progress}, '{}'::jsonb) - ${textArrayParam(clear)}::text[]) || ${JSON.stringify(patch)}::jsonb`;
const claimDiscovery = async (db: Database, params: WorkflowRunParams) => {
  let row;
  try {
    row = await claimWorkflowRun(db, params, "discovery");
  } catch (error) {
    if (isWorkflowInterrupted(error)) return null;
    throw error;
  }
  if (!row?.ledgerPartyId) return null;
  return {
    row,
    ledgerPartyId: row.ledgerPartyId,
    input: mailboxDiscoveryInput.parse(row.input),
    progress: mailboxDiscoveryProgress.parse(row.progress),
  };
};
type ClaimedDiscovery = NonNullable<Awaited<ReturnType<typeof claimDiscovery>>>;
/** The claim fence alone, without reading the Run's frozen query roster. */
const discoveryStillClaimed = async (
  db: Database,
  params: WorkflowRunParams,
) => {
  try {
    return Boolean(await claimWorkflowRun(db, params, "id"));
  } catch (error) {
    if (isWorkflowInterrupted(error)) return false;
    throw error;
  }
};
const eligibleAttempt = (params: WorkflowRunParams) =>
  and(
    eq(runTable.id, runEntityId.parse(params.runId)),
    eq(runTable.status, "running"),
    attemptIs(params.attempt),
  );
const pauseAuthorization = async (
  db: Database,
  params: WorkflowRunParams,
  error: UnparsedError,
): Promise<boolean> => {
  if (!isGmailAuthorizationFailure(error)) return false;
  await getDb(db)
    .update(runTable)
    .set({
      status: "paused_auth",
      failureCode: "gmail_reconnect_required",
      dispatchError: runFailureText(error),
      progress: patchProgress({ phase: "paused" }),
    })
    .where(eligibleAttempt(params));
  return true;
};

function resolveDiscoveryProvider(
  db: Database,
  userId: string,
  mailboxId: string,
  providerForUser?: DiscoveryPorts["providerForUser"],
  signal?: AbortSignal,
) {
  return (
    providerForUser ??
    ((id) =>
      gmailProviderForUser(db, id, mailboxId, signal ? { signal } : undefined))
  )(userId);
}

/**
 * Probe Gmail history delta for a routine `new_mail` check before creating a
 * `Run` row. Returns `true` when the mailbox has no new messages/events (or is
 * rate-limited on its ProviderGate) so hourly checks do not bloat `"Run"`.
 */
async function trySkipZeroWorkNewMail(
  db: Database,
  transaction: PassPageTransaction,
  target: GmailSyncTarget,
  providerForUser?: DiscoveryPorts["providerForUser"],
): Promise<boolean> {
  const identity = {
    ledgerPartyId: target.ledgerPartyId,
    mailboxId: target.mailboxId,
  };
  const precheck = await transaction(async (tx) => {
    const { enabledMailboxes, historyEnabledAt } =
      await readMailImportSettings(tx);
    if (!enabledMailboxes.includes(identity.mailboxId)) return "disabled";
    const { coverage } = await loadGmailCursor(tx, identity);
    if (!coverage || coverage.history.pageToken) return null;
    if (historyEnabledAt) {
      const merged = mergeMailboxQueries(coverage, target.scopedQueries);
      if (canonicalJson(merged) !== canonicalJson(coverage)) return null;
      if (merged.scoped.some((query) => !query.completed)) return null;
    }
    const decision = await mailDiscoveryAdmission(tx, {
      ...identity,
      scope: { kind: "mailbox", mode: "new_mail" },
      recovery: false,
      memberRequested: false,
    });
    if (decision !== "available") return null;
    return coverage;
  });
  if (precheck === "disabled") return true;
  if (!precheck) return false;

  try {
    const provider = await resolveDiscoveryProvider(
      db,
      target.userId,
      target.mailboxId,
      providerForUser,
    );
    const page = await listGmailPage(
      provider,
      target.mailboxId,
      precheck,
      "new_mail",
    );
    if (
      page.messageIds.length > 0 ||
      page.events.length > 0 ||
      page.nextCoverage.history.pageToken
    ) {
      return false;
    }
    // Always checkpoint after a real empty Gmail poll so `lastPolledAt`
    // distinguishes a quiet successful check from a rate-limited skip.
    return await transaction((tx) =>
      checkpointMailboxCoverage(tx, {
        ...identity,
        from: precheck,
        to: page.nextCoverage,
      }),
    );
  } catch (error) {
    if (
      (error instanceof WorkDeferredError && error.reason === "rate_limit") ||
      (error instanceof GmailApiError && error.status === 429)
    ) {
      return true;
    }
    return false;
  }
}

/** Starts discovery for each eligible mailbox. */
export async function startMailDiscovery(
  db: Database,
  options: {
    pageTransaction?: PassPageTransaction;
    target?: Pick<GmailSyncTarget, "ledgerPartyId" | "userId" | "mailboxId">;
    /** The member who asked for this scan; their Runs are member-started. */
    requestedBy?: ActorContext;
    broad?: boolean;
    scheduledBroad?: boolean;
    /** Sender proofs already read for this pass. */
    knownAttributions?: Parameters<typeof listGmailSyncTargets>[1];
    /**
     * When true (scheduled routine discovery), probe Gmail history delta before
     * creating a `new_mail` Run so empty hourly checks advance `historyId` without
     * persisting a zero-work Run row.
     */
    skipZeroWorkNewMail?: boolean;
    /** Optional provider override for tests exercising `skipZeroWorkNewMail`. */
    providerForUser?: DiscoveryPorts["providerForUser"];
  } = {},
): Promise<MailboxDiscoveryStartOutput> {
  const transaction: PassPageTransaction =
    options.pageTransaction ?? ((work) => work(db));
  let started = 0;
  let running = 0;
  const requested = options.target;
  // Until adopted, an older request holds its mailbox's line without a Pass.
  if (!options.broad) await adoptLegacyControlledMailImports(transaction);
  const targets = await transaction(async (tx): Promise<GmailSyncTarget[]> => {
    if (!options.broad) {
      const settings = await readMailImportSettings(tx);
      // A scheduled sweep reads only mailboxes whose member switched Mail
      // import on. Connecting Google alone never starts reading a mailbox.
      const swept = new Set(settings.enabledMailboxes);
      const sweeps = (target: { mailboxId: string }) =>
        requested !== undefined || swept.has(target.mailboxId);
      if (settings.historyEnabledAt)
        return (
          await listGmailSyncTargets(tx, options.knownAttributions)
        ).filter(sweeps);
      return (await listMemberMailboxes(tx)).flatMap((target) =>
        target.userId && sweeps(target)
          ? [{ ...target, userId: target.userId, scopedQueries: [] }]
          : [],
      );
    }
    if (!requested)
      throw new Error("A broad Gmail crawl requires one connected mailbox.");
    const owned = (await listMemberMailboxes(tx)).find(
      (row) =>
        row.ledgerPartyId === requested.ledgerPartyId &&
        row.userId === requested.userId &&
        row.mailboxId === requested.mailboxId,
    );
    return owned ? [{ ...requested, scopedQueries: [] }] : [];
  });
  const selected =
    requested && !options.broad
      ? targets.filter(
          (target) =>
            target.ledgerPartyId === requested.ledgerPartyId &&
            target.userId === requested.userId &&
            target.mailboxId === requested.mailboxId,
        )
      : targets;
  if (requested && selected.length === 0)
    throw new Error(
      "Selected discovery mailbox is not connected to this member.",
    );
  // The mailbox admission lock precedes the Run locks. Each mailbox commits
  // before the next one can take its admission lock.
  for (const target of selected) {
    if (options.skipZeroWorkNewMail && !options.broad && !options.requestedBy) {
      const skipped = await trySkipZeroWorkNewMail(
        db,
        transaction,
        target,
        options.providerForUser,
      );
      if (skipped) continue;
    }
    const count = await transaction(async (db) => {
      const runIds = await createDiscoveryPasses(db, {
        ledgerPartyId: target.ledgerPartyId,
        // An inherited `runId` would make `ensureRun` return the caller's Run,
        // and cross-member starts must run under the mailbox owner's userId
        // while keeping the caller's agent, client, device, and channel.
        actor: options.requestedBy
          ? {
              ...options.requestedBy,
              userId: userId.parse(target.userId),
              runId: null,
            }
          : buildActorContext(userId.parse(target.userId), "system"),
        trigger: options.requestedBy ? "manual" : "scheduled",
        cause: options.requestedBy ? "member_request" : "scheduled",
        notes: options.broad
          ? "Gmail mailbox history crawl"
          : options.requestedBy
            ? "Member-requested Gmail discovery"
            : "Scheduled Gmail discovery",
        planning: !options.broad,
        broad: options.broad,
        scheduledBroad: options.scheduledBroad,
        mayRestartBroad:
          !!options.requestedBy &&
          !options.requestedBy.runId &&
          !options.requestedBy.agentId?.startsWith("pi:") &&
          options.requestedBy.channel !== "system",
        memberRequested: Boolean(
          options.broad && options.requestedBy && !options.scheduledBroad,
        ),
        frozen: {
          ...(!options.broad && { emailAuditVersion: 1 as const }),
          mailboxId: target.mailboxId,
          scopedQueries: orderedMailSearches(
            null,
            target.scopedQueries,
            target.recentChargeKeys,
          ).map(({ query }) => query),
          executionPolicy: (await mailImportEnabled(db, target.mailboxId))
            ? "import"
            : "classification_only",
        },
      });
      return runIds.length;
    });
    if (count) started += count;
    else running += 1;
  }
  return { started, running };
}

/**
 * Advances Gmail historical backfill by up to `maxQueries` pending vendor or
 * charge searches, even when continuous Historical mailbox import is off.
 */
export async function advanceMailBackfill(
  db: Database,
  options: {
    target: Pick<GmailSyncTarget, "ledgerPartyId" | "userId" | "mailboxId">;
    requestedBy: ActorContext;
    maxQueries?: number;
  },
): Promise<MailboxDiscoveryStartOutput & { selectedQueries: string[] }> {
  const limit = Math.max(
    1,
    Math.min(MAIL_BACKFILL_MAX_QUERIES, options.maxQueries ?? 1),
  );
  const target = (await listGmailSyncTargets(db)).find(
    (row) =>
      row.ledgerPartyId === options.target.ledgerPartyId &&
      row.userId === options.target.userId &&
      row.mailboxId === options.target.mailboxId,
  );
  if (!target) {
    throw new Error(
      "Selected backfill mailbox is not connected to this member.",
    );
  }
  const { coverage } = await loadGmailCursor(db, {
    ledgerPartyId: target.ledgerPartyId,
    mailboxId: target.mailboxId,
  });
  const chosen = orderedMailSearches(
    coverage,
    target.scopedQueries,
    target.recentChargeKeys,
    target.searchPriorities,
  )
    .filter(({ state }) => state !== "done")
    .slice(0, limit)
    .map(({ query }) => query);
  if (chosen.length === 0) {
    return { started: 0, running: 0, selectedQueries: [] };
  }
  const runIds = await createDiscoveryPasses(db, {
    ledgerPartyId: target.ledgerPartyId,
    actor: {
      ...options.requestedBy,
      userId: userId.parse(target.userId),
      runId: null,
    },
    trigger: "manual",
    cause: "member_request",
    notes: "Member-requested Gmail backfill step",
    planning: false,
    memberRequested: true,
    frozen: {
      emailAuditVersion: 1 as const,
      mailboxId: target.mailboxId,
      scopedQueries: chosen,
      backfillStep: true,
      executionPolicy: (await mailImportEnabled(db, target.mailboxId))
        ? "import"
        : "classification_only",
    },
  });
  return {
    started: runIds.length,
    running: runIds.length ? 0 : 1,
    selectedQueries: chosen.map((q) => q.query),
  };
}

/** Reconcile policy before the mailbox planner fills the released slots. */
export async function reconcileHistoricalMailDiscovery(
  db: Database,
  transaction: PassPageTransaction,
  options: { after?: RunId; historyEnabled?: boolean } = {},
) {
  const { after } = options;
  const historyEnabled =
    options.historyEnabled ??
    Boolean((await transaction(readMailImportSettings)).historyEnabledAt);
  const rosterSize = 16;
  const owners = await transaction((tx) =>
    getDb(tx)
      .select({
        id: runTable.id,
        trigger: runTable.trigger,
        input: runTable.input,
        progress: runTable.progress,
        broad: sql<boolean>`${runTable.progress} #>> '{discoveryScope,mode}' = ${"broad"}`,
      })
      .from(runTable)
      .where(
        and(
          eq(runTable.purpose, "mail_discovery"),
          notDeleted(runTable),
          isNull(runTable.retiredAt),
          historicalMailDiscoverySql(),
          after ? gt(runTable.id, after) : undefined,
          sql`NOT ${runPassWorking(sql`${runTable.id}`)}`,
          historyEnabled
            ? eq(runTable.failureCode, HISTORICAL_MAIL_IMPORT_OFF)
            : or(
                eq(runTable.status, "running"),
                and(
                  eq(runTable.status, "paused"),
                  eq(runTable.failureCode, MAIL_DISCOVERY_ADMISSION_WAIT),
                ),
                and(
                  eq(runTable.status, "paused_auth"),
                  eq(runTable.failureCode, "execution_limit"),
                ),
              ),
        ),
      )
      .orderBy(runTable.id)
      .limit(rosterSize),
  );
  for (const owner of owners) {
    if (
      !mailboxDiscoveryInput.safeParse(owner.input).success ||
      !mailboxDiscoveryProgress.safeParse(owner.progress).success
    )
      continue;
    await transaction(async (tx) => {
      if (historyEnabled)
        await launchWorkflowRun(tx, {
          runId: owner.id,
          purpose: "mail_discovery",
          automatic: true,
          memberRequested: owner.broad && owner.trigger === "manual",
        });
      else await parkHistoricalMailDiscovery(tx, owner.id);
    });
  }
  const next =
    owners.length === rosterSize ? (owners.at(-1)?.id ?? null) : null;
  if (!historyEnabled || next) return next;
  const mailboxes = await transaction(listMemberMailboxes);
  const { enabledMailboxes } = await transaction(readMailImportSettings);
  for (const mailbox of mailboxes) {
    if (!mailbox.userId || !enabledMailboxes.includes(mailbox.mailboxId))
      continue;
    await startMailDiscovery(db, {
      pageTransaction: transaction,
      target: { ...mailbox, userId: mailbox.userId },
      broad: true,
      scheduledBroad: true,
    });
  }
  return null;
}

/** Freeze only the next provider page; the mailbox baseline is already durable. */
export async function listMailDiscovery(
  db: Database,
  params: WorkflowRunParams,
  ports: DiscoveryPorts = {},
  begun?: ClaimedDiscovery,
): Promise<{ kind: "stopped" | "relist" } | { kind: "listed"; more: boolean }> {
  const claimed = begun ?? (await claimDiscovery(db, params));
  if (!claimed) return { kind: "stopped" };
  const queryKey =
    claimed.progress.discoveryScope?.kind === "query"
      ? claimed.progress.discoveryScope.key
      : undefined;
  const scope = claimed.progress.discoveryScope;
  const broad = scope?.kind === "mailbox" && scope.mode === "broad";
  const frozenQueries = new Set(
    claimed.input.scopedQueries
      .filter(({ key }) => key === queryKey)
      .map(({ query }) => query),
  );
  const isFrozenQuery = (query: MailboxCoverage["scoped"][number]) =>
    query.key === queryKey && frozenQueries.has(query.query);
  // One Run pages through its search, or its new-mail catch-up, to the end.
  // A search the roster revised or retired ends with the page in hand.
  const continuing = (coverage: MailboxCoverage) =>
    broad
      ? !coverage.broad.completed
      : claimed.input.controlled
        ? coverage.scoped.some(
            (query) =>
              !query.completed &&
              claimed.input.scopedQueries.some(
                (selected) => selected.key === query.key,
              ),
          )
        : queryKey !== undefined
          ? coverage.scoped.some(
              (query) => !query.completed && isFrozenQuery(query),
            )
          : Boolean(coverage.history.pageToken);
  if (claimed.progress.page)
    return {
      kind: "listed",
      more:
        claimed.progress.page.more ??
        continuing(claimed.progress.page.nextCoverage),
    };
  try {
    const provider = await resolveDiscoveryProvider(
      db,
      claimed.row.actorUserId,
      claimed.input.mailboxId,
      ports.providerForUser,
      ports.signal,
    );
    let { coverage } = await loadGmailCursor(db, {
      ledgerPartyId: claimed.ledgerPartyId,
      mailboxId: claimed.input.mailboxId,
    });
    if (!coverage) {
      const baseline = await initializeMailboxCoverage(
        provider,
        claimed.input.scopedQueries,
      );
      if (
        !(await checkpointMailboxCoverage(db, {
          ledgerPartyId: claimed.ledgerPartyId,
          mailboxId: claimed.input.mailboxId,
          from: null,
          to: baseline,
        }))
      )
        return { kind: "relist" };
      coverage = baseline;
    }
    // The member's bounded selection must not prune other searches' durable
    // positions or advance the mailbox's history cursor.
    const merged =
      claimed.progress.discoveryScope && !claimed.input.controlled
        ? coverage
        : mergeMailboxQueries(
            coverage,
            claimed.input.scopedQueries,
            claimed.input.controlled || claimed.input.backfillStep
              ? "selection"
              : "roster",
          );
    if (canonicalJson(merged) !== canonicalJson(coverage)) {
      if (
        !(await checkpointMailboxCoverage(db, {
          ledgerPartyId: claimed.ledgerPartyId,
          mailboxId: claimed.input.mailboxId,
          from: coverage,
          to: merged,
          polled: false,
        }))
      )
        return { kind: "relist" };
      coverage = merged;
    }
    const mode: DiscoveryMode | "broad" = broad
      ? "broad"
      : claimed.input.controlled || queryKey !== undefined
        ? "targeted"
        : scope?.kind === "mailbox" && scope.mode === "new_mail"
          ? "new_mail"
          : !(await readMailImportSettings(db)).historyEnabledAt
            ? "new_mail"
            : discoveryMode(coverage);
    let scopedKeys = claimed.input.controlled
      ? claimed.input.scopedQueries.map((query) => query.key)
      : queryKey !== undefined
        ? coverage.scoped.filter(isFrozenQuery).map((query) => query.key)
        : undefined;
    // An admitted scope owns its selected query. The original mailbox pass
    // has no scope selection yet, so choose from its current untouched targets.
    if (
      mode === "targeted" &&
      queryKey === undefined &&
      !claimed.input.controlled &&
      !claimed.input.backfillStep
    ) {
      const targets = coverage.scoped.filter((q) => !q.completed);
      const priorities = targets.some((q) => !q.pageToken)
        ? await readMailboxSearchPriorities(
            db,
            ledgerPartyId.parse(claimed.ledgerPartyId),
            targets,
          )
        : undefined;
      const [pick] = orderedMailSearches(
        coverage,
        targets,
        undefined,
        priorities,
      );
      if (pick) scopedKeys = [pick.query.key];
    }
    const page = await listGmailPage(
      provider,
      claimed.input.mailboxId,
      coverage,
      mode,
      scopedKeys,
    );
    if (broad && page.messageIds.length) {
      const known = await readExistingGmailMessageIds(db, {
        ledgerPartyId: claimed.ledgerPartyId,
        mailboxId: claimed.input.mailboxId,
        messageIds: page.messageIds,
      });
      page.messageIds = page.messageIds.filter((id) => !known.has(id));
    }
    const more = continuing(page.nextCoverage);
    const frozen = await writeRunningAttemptProgress(
      db,
      runEntityId.parse(params.runId),
      params.attempt,
      {
        progress: patchProgress(
          {
            phase: "fetching",
            page: frozenMailboxPage(page, more),
          },
          ["databaseRetry"],
        ),
      },
      // A slower listing never replaces a page another delivery already froze.
      sql`(coalesce((${runTable.progress}->>'pagesDone')::int, 0) = ${claimed.progress.pagesDone}
        AND ${runTable.progress}->'page' IS NULL)`,
    );
    return frozen ? { kind: "listed", more } : { kind: "stopped" };
  } catch (error) {
    if (await pauseAuthorization(db, params, error)) return { kind: "stopped" };
    throw error;
  }
}

/**
 * What a delivery claimed: the listing its page froze and the batch it is on.
 * The rest of the page is what its batches accumulate.
 */
const claimedBatchIdentity = (page: MailboxPage) =>
  canonicalJson({
    ...page,
    messageOffset: page.messageOffset ?? 0,
    retainedOrderMailIds: null,
    unrelatedCount: null,
  });

/**
 * Locks the Run for a write to the batch this delivery claimed. Queue delivery
 * is at least once: a twin of this attempt may have saved the batch, or relisted
 * its page under the same index and offset, while this delivery fetched it.
 */
async function lockClaimedBatch(
  tx: Database,
  params: WorkflowRunParams,
  index: number,
  page: MailboxPage,
) {
  const [locked] = await getDb(tx)
    .select({ id: runTable.id, progress: runTable.progress })
    .from(runTable)
    .where(
      and(
        eligibleAttempt(params),
        isNull(runTable.deletedAt),
        isNull(runTable.retiredAt),
      ),
    )
    .for("update")
    .limit(1);
  if (!locked) return null;
  await assertWorkflowEffect(tx);
  const current = mailboxDiscoveryProgress.parse(locked.progress);
  if (
    current.pagesDone !== index ||
    !current.page ||
    claimedBatchIdentity(current.page) !== claimedBatchIdentity(page)
  )
    return null;
  return { id: locked.id, current, page: current.page };
}

/** Bound acquisition per Pass claim; coverage moves only after the entire frozen page. */
export async function saveMailDiscoveryBatch(
  db: Database,
  params: WorkflowRunParams,
  index: number,
  ports: DiscoveryPorts = {},
  begun?: ClaimedDiscovery,
): Promise<
  { kind: "stopped" } | { kind: "more" } | { kind: "done" } | { kind: "relist" }
> {
  const claimed = begun ?? (await claimDiscovery(db, params));
  if (!claimed) return { kind: "stopped" };
  if (claimed.progress.pagesDone > index) return { kind: "done" };
  const { page } = claimed.progress;
  if (!page || claimed.progress.pagesDone !== index)
    throw new Error(`Discovery page ${index} is not current`);
  // Long provider pages exhausted Worker memory before reaching their checkpoint.
  const offset = page.messageOffset ?? 0;
  const messageIds = page.messageIds.slice(offset, offset + 5);
  const messageOffset = offset + messageIds.length;
  let scheduled = page.messageIds;
  let more = messageOffset < scheduled.length;
  try {
    const provider = await resolveDiscoveryProvider(
      db,
      claimed.row.actorUserId,
      claimed.input.mailboxId,
      ports.providerForUser,
      ports.signal,
    );
    const removed = new Set(
      page.events
        .filter((event) => event.kind === "message_deleted")
        .map((event) => event.messageId),
    );
    const ingested = await ingestGmailMessages(db, provider, {
      ledgerPartyId: claimed.ledgerPartyId,
      mailboxId: claimed.input.mailboxId,
      messageIds: messageIds.filter((id) => !removed.has(id)),
      runId: claimed.row.id,
      isolatedDiscovery: true,
      discoveryBatch: true,
      historyAcquisition: page.broad,
      triage: ports.triage,
      relevance: ports.relevance,
      settleCarrierNotice: settleDiscoveredCarrierNotice,
      // A history page can include recent mail. Registration checks each original's age.
      registerTrackingLinks: registerDiscoveredTrackingLinks,
      storage: ports.storage,
    });
    const scope = claimed.progress.discoveryScope;
    const mailboxEmail = and(
      eq(emailTable.ledgerPartyId, claimed.ledgerPartyId),
      eq(emailTable.mailboxId, claimed.input.mailboxId),
    );
    if (
      !page.broad &&
      !claimed.input.controlled &&
      !page.scopedKey &&
      scope?.kind === "mailbox" &&
      scope.mode === "new_mail" &&
      messageIds.length
    ) {
      const threads = getDb(db)
        .select({ thread: emailTable.threadId })
        .from(emailTable)
        .where(
          and(
            mailboxEmail,
            inArray(emailTable.messageId, messageIds),
            isNotNull(emailTable.threadId),
            notDeleted(emailTable),
          ),
        );
      const linked = await getDb(db)
        .select({ id: emailTable.messageId })
        .from(emailTable)
        .where(
          and(
            mailboxEmail,
            eq(emailTable.provider, "gmail"),
            historyDeferredEmailSql(),
            inArray(emailTable.threadId, threads),
            sql`NOT (${emailTable.messageId} = ANY(${textArrayParam(scheduled)}))`,
          ),
        )
        .orderBy(emailTable.messageId)
        .limit(100);
      scheduled = [...scheduled, ...linked.map(({ id }) => id)];
      more = messageOffset < scheduled.length;
    }
    for (const messageId of more ? [] : removed.keys())
      await recordDeletedHistoryEvent(db, {
        runId: claimed.row.id,
        ledgerPartyId: claimed.ledgerPartyId,
        mailboxId: claimed.input.mailboxId,
        messageId,
      });
    if (!(await discoveryStillClaimed(db, params))) return { kind: "stopped" };
    // Reused classifications still need import admission when automatic
    // import was previously off. Replay only this page's unchanged sources.
    const controlledReplayIds = claimed.input.controlled
      ? messageIds.filter(
          (id) =>
            !ingested.declined.some(
              ({ messageId, reason }) =>
                messageId === id && reason === "changed",
            ),
        )
      : [];
    const pageImportMailIds = controlledReplayIds.length
      ? [
          ...new Set([
            ...ingested.orderMailIds,
            ...(
              await getDb(db)
                .select({ id: emailTable.orderMailId })
                .from(emailTable)
                .where(
                  and(
                    mailboxEmail,
                    inArray(emailTable.messageId, controlledReplayIds),
                    eq(emailTable.classification, "related"),
                    inArray(emailTable.status, CONTROLLED_MAIL_SOURCE_STATUSES),
                    isNotNull(emailTable.orderMailId),
                    or(
                      isNull(emailTable.classificationVersion),
                      ne(
                        emailTable.classificationVersion,
                        HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
                      ),
                    ),
                    notDeleted(emailTable),
                  ),
                )
            ).flatMap((row) => (row.id ? [row.id] : [])),
          ]),
        ]
      : ingested.orderMailIds;
    const retained =
      pageImportMailIds.length || page.retainedOrderMailIds?.length
        ? await withTransactionDatabase(db, async (tx) => {
            const locked = await lockClaimedBatch(tx, params, index, page);
            if (!locked) return null;
            const currentIds = locked.page.retainedOrderMailIds ?? [];
            const ids = [...new Set([...currentIds, ...pageImportMailIds])];
            if (ids.length !== currentIds.length)
              await getDb(tx)
                .update(runTable)
                .set({
                  progress: patchProgress({
                    page: { ...locked.page, retainedOrderMailIds: ids },
                  }),
                })
                .where(eq(runTable.id, locked.id));
            return ids;
          })
        : [];
    if (!retained) return { kind: "stopped" };
    const importing = claimed.input.executionPolicy === "import";
    const selection =
      !page.broad &&
      !page.scopedKey &&
      !claimed.input.controlled &&
      !claimed.input.backfillStep
        ? ("new_mail" as const)
        : undefined;
    if (importing && !more)
      await admitDiscoveryOriginals(
        db,
        params,
        claimed,
        retained,
        ports,
        selection,
      );
    return await withTransactionDatabase(db, async (tx) => {
      const locked = await lockClaimedBatch(tx, params, index, page);
      if (!locked) return { kind: "stopped" as const };
      const { current } = locked;
      const counted = {
        saved: current.saved + ingested.saved.length,
        deleted: current.deleted + ingested.deleted.length,
        excluded: current.excluded + ingested.excluded.length,
      };
      const unrelatedCount =
        (page.unrelatedCount ?? 0) + ingested.unrelated.length;
      if (more) {
        await getDb(tx)
          .update(runTable)
          .set({
            progress: patchProgress(
              {
                ...counted,
                page: {
                  ...page,
                  messageIds: scheduled,
                  messageOffset,
                  unrelatedCount,
                  retainedOrderMailIds: retained,
                },
              },
              ["databaseRetry"],
            ),
          })
          .where(eq(runTable.id, locked.id));
        return { kind: "more" as const };
      }
      const events = await persistGmailEvents(tx, {
        ledgerPartyId: claimed.ledgerPartyId,
        mailboxId: claimed.input.mailboxId,
        events: page.events,
      });
      const checkpointed = await updateLockedGmailCoverage(
        tx,
        {
          ledgerPartyId: claimed.ledgerPartyId,
          mailboxId: claimed.input.mailboxId,
        },
        (coverage) => {
          const rebased = rebaseMailboxPage({
            page,
            coverage,
            restoreScopedQuery: Boolean(claimed.input.controlled),
          });
          return (
            rebased &&
            creditScopedPage(
              rebased,
              retained.length,
              new Date(),
              runShortcode.parse(claimed.row.shortcode),
            )
          );
        },
      );
      const progress = {
        ...counted,
        phase: "listing" as const,
        pagesDone: checkpointed ? index + 1 : index,
        deleted: counted.deleted + (checkpointed ? removed.size : 0),
        unrelated: current.unrelated + (checkpointed ? unrelatedCount : 0),
        events: current.events + (checkpointed ? events.saved : 0),
        droppedEvents:
          current.droppedEvents + (checkpointed ? events.dropped : 0),
      };
      await getDb(tx)
        .update(runTable)
        .set({ progress: patchProgress(progress, ["databaseRetry", "page"]) })
        .where(eq(runTable.id, locked.id));
      if (!checkpointed) return { kind: "relist" as const };
      await recordRunProgress(tx, {
        runId: locked.id,
        eventId: `gmail:${params.attempt}:page:${index}`,
        // Discovery progress is fenced by its universal Job generation.
        generation: `job:${params.attempt}`,
        sequence: index + 1,
        phase: "page_saved",
        detail: page.broadListing
          ? `Processed Gmail page ${index + 1}; ${page.broadListing.listed - page.messageIds.length} already known, ${page.messageIds.length} selected for fetch${page.broadListing.estimate === undefined ? "" : `; Gmail estimated results: ${page.broadListing.estimate}`}`
          : `Processed Gmail page ${index + 1}; ${retained.length} retained originals, ${unrelatedCount} unrelated messages`,
      });
      return { kind: "done" as const };
    });
  } catch (error) {
    if (!(await discoveryStillClaimed(db, params))) return { kind: "stopped" };
    if (await pauseAuthorization(db, params, error)) return { kind: "stopped" };
    throw error;
  }
}

async function admitDiscoveryOriginals(
  db: Database,
  params: WorkflowRunParams,
  claimed: ClaimedDiscovery,
  ids: string[],
  ports: DiscoveryPorts,
  selection?: "new_mail",
) {
  if (!ids.length) return;
  const memberRequested = await runPassMemberRequested(db, claimed.row.id);
  const capAutomatic = !claimed.input.controlled && !memberRequested;
  for (const messageIds of await mailAdmissionBatches(db, claimed, ids)) {
    if (!(await discoveryStillClaimed(db, params))) return;
    if (capAutomatic && !(await hasMailImportRunCapacity(db))) {
      // The singleton sweep admits the rest newest first once slots free up.
      await wakePurchaseDiscovery("discovery_capacity_full");
      return;
    }
    await (ports.research ?? startMailImportImported)(db, {
      ledgerPartyId: claimed.ledgerPartyId,
      userId: claimed.row.actorUserId,
      parentRunId: claimed.row.id,
      automatic: true,
      memberRequested,
      mailboxId: claimed.input.mailboxId,
      messageIds,
      ...(selection ? { selection } : {}),
    });
  }
}

async function mailAdmissionBatches(
  db: Database,
  claimed: ClaimedDiscovery,
  ids: string[],
) {
  const rows = await getDb(db)
    .select({
      id: emailTable.orderMailId,
      sender: emailTable.sender,
      classification: emailTable.classification,
      stage: emailTable.classificationStage,
      reason: emailTable.classificationReason,
    })
    .from(emailTable)
    .where(
      and(
        eq(emailTable.ledgerPartyId, claimed.ledgerPartyId),
        eq(emailTable.mailboxId, claimed.input.mailboxId),
        inArray(emailTable.orderMailId, ids),
        ne(emailTable.status, "completed"),
        notDeleted(emailTable),
      ),
    );
  const order = new Map(ids.map((id, index) => [id, index]));
  const packed = rows
    .flatMap(({ id, sender, classification, stage, reason }) =>
      id &&
      !(
        classification === "uncertain" &&
        reason === MAIL_CLASSIFIER_UNAVAILABLE_REASON
      )
        ? [
            {
              id,
              sender: senderAddress(sender ?? "") ?? "",
              exception:
                classification === "uncertain" &&
                stage === "model" &&
                isIsolatedClassificationException(reason),
            },
          ]
        : [],
    )
    .sort(
      (a, b) =>
        a.sender.localeCompare(b.sender) ||
        (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0),
    );
  const ordinary = packed
    .filter(({ exception }) => !exception)
    .map(({ id }) => id);
  const exceptions = packed
    .filter(({ exception }) => exception)
    .map(({ id }) => id);
  const groups = chunk(ordinary, 50);
  const last = groups.at(-1);
  if (last) last.push(...exceptions.splice(0, 50 - last.length));
  return [...groups, ...chunk(exceptions, 8)];
}

export async function finishMailDiscovery(
  db: Database,
  params: WorkflowRunParams,
  now = new Date(),
): Promise<{ kind: "stopped" } | { kind: "done" }> {
  const claimed = await claimDiscovery(db, params);
  if (!claimed) return { kind: "stopped" };
  if (claimed.progress.page)
    throw new Error("Cannot complete discovery with an unprocessed page");
  await recordRunProgress(
    db,
    {
      runId: claimed.row.id,
      eventId: `gmail:${params.attempt}:completed`,
      generation: `job:${params.attempt}`,
      sequence: claimed.progress.pagesDone + 1,
      phase: "completed",
      detail: "Gmail discovery pass completed",
    },
    now,
  );
  const finished = await withTransactionDatabase(db, async (tx) => {
    const [row] = await getDb(tx)
      .update(runTable)
      .set({
        status: "completed",
        dispatchError: null,
        endedAt: now,
        routine: claimed.progress.saved === 0 && claimed.progress.events === 0,
        progress: patchProgress({ phase: "completed" }),
      })
      .where(eligibleAttempt(params))
      .returning({ id: runTable.id });
    return row;
  });
  return finished ? { kind: "done" } : { kind: "stopped" };
}

/** Admit the next bounded history pass through its durable Job. */
export async function continueMailDiscovery(
  db: Database,
  params: WorkflowRunParams,
): Promise<void> {
  const runId = runEntityId.parse(params.runId);
  const execution = currentRunExecution();
  if (
    !execution ||
    execution.runId !== runId ||
    execution.generation !== params.attempt
  )
    return;
  const [previous] = await getDb(db)
    .select({
      id: runTable.id,
      ledgerPartyId: runTable.ledgerPartyId,
      actorUserId: runTable.actorUserId,
      input: runTable.input,
      progress: runTable.progress,
    })
    .from(runTable)
    .where(
      and(
        eq(runTable.id, runId),
        eq(runTable.status, "completed"),
        isNull(runTable.deletedAt),
        isNull(runTable.retiredAt),
        sql`coalesce((${runTable.progress}->>'attempt')::int, 1) = ${params.attempt}`,
      ),
    )
    .limit(1);
  if (!previous?.ledgerPartyId) return;
  const input = mailboxDiscoveryInput.parse(previous.input);
  if (
    await continueMailDiscoveryFrom(
      db,
      { ...previous, ledgerPartyId: previous.ledgerPartyId },
      input,
    )
  )
    await releaseDiscoveryRoster(db, previous, input);
}

type CompletedDiscovery = Pick<
  typeof runTable.$inferSelect,
  "id" | "ledgerPartyId" | "actorUserId" | "input" | "progress"
>;

/** Returns whether continuation decided this Run's successors from its roster. */
async function continueMailDiscoveryFrom(
  db: Database,
  previous: CompletedDiscovery & { ledgerPartyId: string },
  input: z.output<typeof mailboxDiscoveryInput>,
): Promise<boolean> {
  const target = {
    ledgerPartyId: previous.ledgerPartyId,
    mailboxId: input.mailboxId,
  };
  await launchNextControlledMailImport(db, target);
  // A selected Vendor finishes in this Run; it never fans out to the history lane.
  if (input.controlled) return false;
  const scope = mailboxDiscoveryProgress.parse(
    previous.progress,
  ).discoveryScope;
  if (scope?.kind === "mailbox" && scope.mode === "broad") return true;
  const clientKey = `mailbox-continuation:${previous.id}`;
  const { coverage } = await loadGmailCursor(db, target);
  const { historyEnabledAt } = await readMailImportSettings(db);
  const controlledKeys = await liveControlledQueryKeys(db, target);
  // A bounded step retains at most five exact queries. It never continues
  // into mailbox history or any other saved position, even when history is on.
  const scopedQueries = input.backfillStep
    ? input.scopedQueries.filter((query) =>
        coverage?.scoped.some(
          (current) =>
            !current.completed &&
            current.key === query.key &&
            current.query === query.query,
        ),
      )
    : historyEnabledAt && coverage
      ? coverage.scoped
          .filter((q) => !q.completed && !controlledKeys.has(q.key))
          .map(({ key, query }) => ({ key, query }))
      : [];
  if (
    !scopedQueries.length &&
    (input.backfillStep || !coverage?.history.pageToken)
  )
    return true;
  await createDiscoveryPasses(db, {
    ledgerPartyId: previous.ledgerPartyId,
    actor: buildActorContext(previous.actorUserId, "system"),
    frozen: {
      mailboxId: input.mailboxId,
      executionPolicy: input.executionPolicy,
      scopedQueries,
      ...(input.backfillStep && { backfillStep: true }),
      emailAuditVersion: 1,
    },
    notes: "Continue Gmail history coverage",
    clientKey,
    planning: false,
    memberRequested: await runPassMemberRequested(db, previous.id),
    trigger: "scheduled",
    cause: "scheduled",
  });
  return true;
}

/**
 * An ordinary Run reads its full roster only while it executes and when its
 * continuation fans out. Afterwards it keeps only the search it ran. Only
 * continuation reads a completed Run's roster, including when its current
 * Pass attempt replays the handoff. A member relaunches a
 * completed Run only while it owes queued Asks or steps, so a Run with any
 * Ask scope or step keeps its roster. Controlled Runs are never trimmed:
 * their roster is coverage evidence.
 */
async function releaseDiscoveryRoster(
  db: Database,
  previous: CompletedDiscovery,
  input: z.output<typeof mailboxDiscoveryInput>,
) {
  const scope = mailboxDiscoveryProgress.safeParse(previous.progress).data
    ?.discoveryScope;
  const kept = input.scopedQueries.filter(
    (query) => scope?.kind === "query" && query.key === scope.key,
  );
  if (kept.length === input.scopedQueries.length) return;
  await getDb(db)
    .update(runTable)
    .set({
      input: sql`jsonb_set(${runTable.input}, '{scopedQueries}', ${JSON.stringify(kept)}::jsonb)`,
    })
    .where(
      and(
        eq(runTable.id, previous.id),
        eq(runTable.status, "completed"),
        sql`NOT EXISTS (SELECT 1 FROM "RunStep" s WHERE s."runId" = ${runTable.id})`,
      ),
    );
}

const discoveryCursor = z.object({
  phase: z.enum(["retained", "deferred", "list", "save"]),
  after: z.string().optional(),
  index: z.number().int().nonnegative(),
  more: z.boolean().optional(),
});

/**
 * One `run.execute` quantum: list a provider page or save one batch of it.
 * The Run pages on while its search or new-mail catch-up has more, then
 * finishes and admits the next. The Pass cursor carries the phase.
 */
export async function advanceMailDiscoveryPage(
  db: Database,
  params: WorkflowRunParams,
  claimed: Json | null,
  ports: DiscoveryPorts = {},
): Promise<{ done: boolean; cursor?: Json }> {
  // The page's one read of its Run; the list or save step reuses it.
  const begun = await claimDiscovery(db, params);
  if (!begun) return stopDiscoveryPage(db, params);
  const cursor = discoveryCursor.parse(
    claimed ?? {
      phase:
        begun.input.controlled &&
        begun.progress.pagesDone === 0 &&
        !begun.progress.page
          ? "retained"
          : "list",
      index: begun.progress.pagesDone,
    },
  );
  if (cursor.phase === "retained") {
    const ids = (await retainedControlledMailIds(db, begun.row.id))
      .sort()
      .filter((id) => !cursor.after || id > cursor.after)
      .slice(0, 50);
    await admitDiscoveryOriginals(db, params, begun, ids, ports);
    return {
      done: false,
      cursor:
        ids.length === 50
          ? { ...cursor, after: ids[49]! }
          : { phase: "deferred", index: cursor.index },
    };
  }
  if (cursor.phase === "deferred") {
    const ids = await controlledDeferredMailIds(db, begun.row.id, cursor.after);
    if (!ids.length)
      return { done: false, cursor: { phase: "list", index: cursor.index } };
    try {
      const provider = await resolveDiscoveryProvider(
        db,
        begun.row.actorUserId,
        begun.input.mailboxId,
        ports.providerForUser,
        ports.signal,
      );
      const ingested = await ingestGmailMessages(db, provider, {
        ledgerPartyId: begun.ledgerPartyId,
        mailboxId: begun.input.mailboxId,
        messageIds: ids,
        runId: begun.row.id,
        isolatedDiscovery: true,
        triage: ports.triage,
        relevance: ports.relevance,
        storage: ports.storage,
      });
      await admitDiscoveryOriginals(
        db,
        params,
        begun,
        ingested.orderMailIds,
        ports,
      );
      return { done: false, cursor: { ...cursor, after: ids.at(-1)! } };
    } catch (error) {
      if (await pauseAuthorization(db, params, error))
        return stopDiscoveryPage(db, params);
      throw error;
    }
  }
  if (
    cursor.phase === "list" ||
    (!begun.progress.page && begun.progress.pagesDone === cursor.index)
  ) {
    const page = await listMailDiscovery(db, params, ports, begun);
    if (page.kind !== "listed")
      return page.kind === "relist"
        ? { done: false, cursor: { phase: "list", index: cursor.index } }
        : stopDiscoveryPage(db, params);
    return {
      done: false,
      cursor: { phase: "save", index: cursor.index, more: page.more },
    };
  }
  const saved = await saveMailDiscoveryBatch(
    db,
    params,
    cursor.index,
    ports,
    begun,
  );
  if (saved.kind === "stopped") return stopDiscoveryPage(db, params);
  if (saved.kind === "more") return { done: false, cursor };
  if (saved.kind === "relist")
    return { done: false, cursor: { phase: "list", index: cursor.index } };
  if (!cursor.more) {
    await finishMailDiscovery(db, params);
    await continueMailDiscovery(db, params);
    return { done: true };
  }
  return { done: false, cursor: { phase: "list", index: cursor.index + 1 } };
}

async function stopDiscoveryPage(
  db: Database,
  params: WorkflowRunParams,
): Promise<{ done: boolean; cursor?: Json }> {
  const owner = await readRun(db, runEntityId.parse(params.runId));
  // Completion and launch use separate transactions. A replay after a
  // committed completion still owes the continuation and roster release.
  if (owner?.status === "completed") await continueMailDiscovery(db, params);
  if (owner?.status === "paused_auth")
    throw new WorkPausedError(
      owner.dispatchError ?? "Mailbox requires authorization",
    );
  return { done: true };
}
