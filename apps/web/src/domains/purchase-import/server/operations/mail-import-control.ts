import type {
  LedgerPartyShortcode,
  runShortcode,
} from "@cubby/schemas/identifiers";
import type {
  MailImportStatus,
  SetMailImportInput,
} from "@cubby/schemas/mail-import-settings";
import { runStatus } from "@cubby/schemas/run-fields";
import type { z } from "zod";

import { resolveTargetMemberLogin } from "~/domains/ledger-party/server/repo/target-member";
import {
  advanceMailBackfill,
  startMailDiscovery,
} from "~/domains/purchase-import/server/operations/gmail/discovery";
import { withMailSearchProgress } from "~/domains/purchase-import/server/repo/gmail/search-progress";
import {
  readMailImportSettings,
  receiptLookupConnections,
  resumeControlledMailImport,
  setHistoricalMailImport,
  setHouseholdReceiptLookup,
  setMailImport,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";
import { promoteMailDiscovery } from "~/server/workflows/runs/control";

/** Mail import belongs to a household member's ledger party. */
export async function memberParty(context: AuthenticatedRequestContext) {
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
    mailboxes: await withMailSearchProgress(
      context.db,
      target.party.id,
      connected.map(({ mailboxId, name, connectionId }, index) => ({
        mailboxId,
        label: `${name} · Gmail${connected.length > 1 ? ` ${index + 1}` : ""}`,
        enabled: settings.enabledMailboxes.includes(mailboxId),
        householdReceiptLookup:
          settings.householdReceiptLookupConnections.includes(connectionId),
      })),
    ),
  };
}

export async function changeMailImport(
  context: AuthenticatedRequestContext,
  change:
    | ({ kind: "switch" } & SetMailImportInput)
    | ({ kind: "resume" } & Pick<SetMailImportInput, "mailboxId" | "member">),
): Promise<MailImportStatus> {
  const { mailboxes } = await mailImportStatusFor(context, change.member);
  if (!mailboxes.some((mailbox) => mailbox.mailboxId === change.mailboxId))
    throw new Error(
      `Mailbox ${change.mailboxId} is not connected to this member.`,
    );
  await withTransactionDatabase(context.db, async (tx) => {
    if (change.kind === "switch") await setMailImport(tx, change);
    else await resumeControlledMailImport(tx, change.mailboxId);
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
  });
  return mailImportStatusFor(context, change.member);
}

export async function changeHouseholdReceiptLookup(
  context: AuthenticatedRequestContext,
  input: SetMailImportInput,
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
  enabled: boolean,
): Promise<MailImportStatus> {
  requireMemberControl(context.actorContext);
  await memberParty(context);
  await withTransactionDatabase(context.db, async (tx) => {
    await setHistoricalMailImport(tx, enabled);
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
  const party = await memberParty(context);
  const promoted = await promoteMailDiscovery(
    context.db,
    context.actorContext,
    { runPublicId: runId, ledgerPartyId: party.id },
  );
  return {
    runId,
    status: runStatus.parse(promoted.status),
    failureCode: promoted.failureCode,
  };
}
