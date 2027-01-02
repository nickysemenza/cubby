import {
  parseShortcodeFor,
  type LedgerPartyShortcode,
  type runShortcode,
} from "@cubby/schemas/identifiers";
import type { ControlledMailImportInput } from "@cubby/schemas/mail-coverage-control";
import type {
  historicalMailImportInput,
  MailImportSettings,
  MailImportStatus,
  MailSourceChange,
  SetHouseholdReceiptLookupInput,
  SetMailImportInput,
} from "@cubby/schemas/mail-import-settings";
import { runStatus } from "@cubby/schemas/run-fields";
import type { z } from "zod";

import {
  assertDirectMember,
  resolveTargetMemberLogin,
} from "~/domains/ledger-party/server/repo/target-member";
import type { mailSourcePauseInput } from "~/domains/purchase-import/purchase-import.contract";
import {
  previewControlledMailMatches,
  startControlledMailImport,
} from "~/domains/purchase-import/server/operations/gmail/controlled-import";
import {
  advanceMailBackfill,
  startMailDiscovery,
} from "~/domains/purchase-import/server/operations/gmail/discovery";
import { withMailSearchProgress } from "~/domains/purchase-import/server/repo/gmail/search-progress";
import { listMemberMailboxes } from "~/domains/purchase-import/server/repo/gmail/targets";
import {
  readMailImportSettings,
  receiptLookupConnections,
  setHistoricalMailImport,
  setHouseholdReceiptLookup,
  setMailImport,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { reviewMailSource } from "~/domains/purchase-import/server/repo/mail-source-pause";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import type { Database } from "~/server/db/database";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryAfterCommit } from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";
import { promoteMailDiscovery } from "~/server/workflows/runs/control";

/** Mail import belongs to a household member's ledger party. */
async function memberParty(context: AuthenticatedRequestContext) {
  const party = await context.currentParty();
  if (!party)
    throw new Error("This login is not linked to a member ledger party yet.");
  return party;
}

/** The member's connected Google mailboxes with their switches and search progress. */
export async function mailImportStatusFor(
  context: AuthenticatedRequestContext,
  targetMember?: LedgerPartyShortcode,
): Promise<MailImportStatus> {
  const target = await resolveTargetMemberLogin(context, targetMember);
  const [members, settings] = await Promise.all([
    receiptLookupConnections(context.db),
    readMailImportSettings(context.db),
  ]);
  const connected = members.filter(
    (member) =>
      member.userId === target.userId &&
      member.ledgerPartyId === target.party.id,
  );
  return {
    historicalEnabled: settings.historyEnabledAt !== null,
    ...(settings.historyControl && {
      historyControl: {
        revision: settings.historyControl.revision,
        pauseReason: settings.historyControl.pauseReason,
      },
    }),
    mailboxes: await withMailSearchProgress(
      context.db,
      target.party.id,
      connected.map(({ mailboxId, name, connectionId }, index) => ({
        mailboxId,
        label: `${name} · Gmail${connected.length > 1 ? ` ${index + 1}` : ""}`,
        enabled: settings.enabledMailboxes.includes(mailboxId),
        control: settings.mailboxControls?.[mailboxId],
        householdReceiptLookup:
          settings.householdReceiptLookupConnections.includes(connectionId),
      })),
    ),
  };
}

/**
 * Resolves the owning household member for a mailbox through the single
 * Settings authorization path (`resolveTargetMemberLogin`). When `member` is
 * omitted, looks up the connected mailbox's owner so a member can act on
 * another member's mailbox. Runs, Cubby agents and the system stay own-only.
 */
async function resolveMailboxTargetMember(
  context: AuthenticatedRequestContext,
  mailboxId: string,
  member?: LedgerPartyShortcode,
) {
  if (member) {
    return resolveTargetMemberLogin(context, member);
  }
  const mailboxes = await listMemberMailboxes(context.db);
  const matches = mailboxes.filter((row) => row.mailboxId === mailboxId);
  const own = matches.find((row) => row.userId === context.auth.userId);
  const matched = own ?? (matches.length === 1 ? matches[0] : undefined);
  if (!matched) {
    await resolveTargetMemberLogin(context);
    throw new Error(`Mailbox ${mailboxId} is not connected to this member.`);
  }
  return resolveTargetMemberLogin(
    context,
    parseShortcodeFor("ledgerParty", matched.memberShortcode),
  );
}

async function reviewMemberMailSource(
  db: Database,
  target: Awaited<ReturnType<typeof resolveTargetMemberLogin>>,
  settings: MailImportSettings,
  mailboxId: string | null,
  lock = false,
) {
  const members = await receiptLookupConnections(db, mailboxId ?? undefined, {
    lock,
    lockParty: false,
  });
  const connections = members
    .filter(
      (row) =>
        row.ledgerPartyId === target.party.id && row.userId === target.userId,
    )
    .map(({ mailboxId, connectionId }) => ({ mailboxId, connectionId }));
  if (mailboxId !== null && (connections.length !== 1 || members.length !== 1))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The Gmail connection could not be verified. Refresh it and try again.",
    );
  return reviewMailSource(
    db,
    target.party.id,
    settings,
    connections,
    mailboxId,
  );
}

export async function mailSourcePauseReview(
  context: AuthenticatedRequestContext,
  { mailboxId, member }: z.output<typeof mailSourcePauseInput>,
) {
  assertDirectMember(context.actorContext);
  const target = await resolveTargetMemberLogin(
    context,
    mailboxId === null ? undefined : member,
  );
  const settings = await readMailImportSettings(context.db);
  return reviewMemberMailSource(context.db, target, settings, mailboxId);
}

function checkMailPauseReview(
  target: Awaited<ReturnType<typeof resolveTargetMemberLogin>>,
  mailboxId: string | null,
  sourceControl?: MailSourceChange,
) {
  if (sourceControl?.intent !== "pause") return undefined;
  return async (tx: Database, settings: MailImportSettings) => {
    const current = await reviewMemberMailSource(
      tx,
      target,
      settings,
      mailboxId,
      true,
    );
    if (current.revision !== sourceControl.reviewRevision)
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "The Mail source changed. Refresh the review and try again.",
      );
  };
}

export async function changeMailImport(
  context: AuthenticatedRequestContext,
  change: SetMailImportInput,
): Promise<MailImportStatus> {
  if (change.sourceControl) assertDirectMember(context.actorContext);
  const target = await resolveTargetMemberLogin(context, change.member);
  const connections = await receiptLookupConnections(
    context.db,
    change.mailboxId,
  );
  if (
    !connections.some(
      (row) =>
        row.userId === target.userId && row.ledgerPartyId === target.party.id,
    )
  )
    throw new Error(
      `Mailbox ${change.mailboxId} is not connected to this member.`,
    );
  await withTransactionDatabase(context.db, async (tx) => {
    await setMailImport(
      tx,
      change,
      checkMailPauseReview(target, change.mailboxId, change.sourceControl),
    );
    await publishBackgroundTasks(tx, [
      {
        kind: "maintenance.purchase-discovery",
        wake: "mail",
        requestedAt: new Date().toISOString(),
      },
      {
        kind: "maintenance.purchase-discovery",
        wake: "repair",
        requestedAt: new Date().toISOString(),
      },
    ]);
    await repositoryAfterCommit(
      tx,
      async () => {
        await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "scheduled_job",
          jobKey: "mailbox-discovery",
        });
      },
      "maintenance.mailbox-discovery",
    );
  });
  return mailImportStatusFor(context, change.member);
}

/** Preview matching Gmail messages for a Vendor/VendorAccount under the Settings member rule. */
export async function previewMemberControlledMailMatches(
  context: AuthenticatedRequestContext,
  input: ControlledMailImportInput,
) {
  const target = await resolveMailboxTargetMember(context, input.mailboxId);
  return previewControlledMailMatches(
    context.db,
    { ...context.actorContext, userId: target.userId },
    input,
  );
}

/** Start a Vendor-scoped controlled mail import; Run and actor belong to the mailbox owner. */
export async function startMemberControlledMailImport(
  context: AuthenticatedRequestContext,
  input: ControlledMailImportInput,
) {
  requireMemberControl(context.actorContext);
  const target = await resolveMailboxTargetMember(context, input.mailboxId);
  // The owner's Run keeps the agent, client and device that asked for it.
  return startControlledMailImport(
    context.db,
    { ...context.actorContext, userId: target.userId, runId: null },
    input,
  );
}

export async function changeHouseholdReceiptLookup(
  context: AuthenticatedRequestContext,
  input: SetHouseholdReceiptLookupInput,
): Promise<MailImportStatus> {
  requireMemberControl(context.actorContext);
  const target = await resolveTargetMemberLogin(context, input.member);
  await setHouseholdReceiptLookup(context.db, input, {
    userId: target.userId,
    ledgerPartyId: target.party.id,
  });
  return mailImportStatusFor(context, input.member);
}

/** Parks or enables mailbox-history acquisition and wakes the discovery Pass. */
export async function setMailHistory(
  context: AuthenticatedRequestContext,
  { enabled, sourceControl }: z.output<typeof historicalMailImportInput>,
): Promise<MailImportStatus> {
  requireMemberControl(context.actorContext);
  if (sourceControl) assertDirectMember(context.actorContext);
  const target = await resolveTargetMemberLogin(context);
  await withTransactionDatabase(context.db, async (tx) => {
    await setHistoricalMailImport(
      tx,
      enabled,
      sourceControl,
      checkMailPauseReview(target, null, sourceControl),
    );
  });
  return mailImportStatusFor(context);
}

/** Starts Mail discovery for one of the member's mailboxes; `broad` crawls its history. */
export async function startMemberMailDiscovery(
  context: AuthenticatedRequestContext,
  mailboxId: string,
  { broad, member }: { broad: boolean; member?: LedgerPartyShortcode },
) {
  if (!broad) requireMemberControl(context.actorContext);
  const target = await resolveTargetMemberLogin(context, member);
  return startMailDiscovery(context.db, {
    target: {
      ledgerPartyId: target.party.id,
      userId: target.userId,
      mailboxId,
    },
    requestedBy: context.actorContext,
    ...(broad ? { broad } : {}),
  });
}

/** Runs one bounded historical backfill step (1..5 pending searches) for the member's mailbox. */
export async function advanceMemberMailBackfill(
  context: AuthenticatedRequestContext,
  mailboxId: string,
  maxQueries: number,
  member?: LedgerPartyShortcode,
) {
  requireMemberControl(context.actorContext);
  const target = await resolveTargetMemberLogin(context, member);
  return advanceMailBackfill(context.db, {
    target: {
      ledgerPartyId: target.party.id,
      userId: target.userId,
      mailboxId,
    },
    requestedBy: context.actorContext,
    maxQueries,
  });
}

export async function promoteMemberMailDiscovery(
  context: AuthenticatedRequestContext,
  runId: z.infer<typeof runShortcode>,
) {
  await memberParty(context);
  const promoted = await promoteMailDiscovery(
    context.db,
    context.actorContext,
    { runPublicId: runId },
  );
  return {
    runId,
    status: runStatus.parse(promoted.status),
    failureCode: promoted.failureCode,
  };
}
