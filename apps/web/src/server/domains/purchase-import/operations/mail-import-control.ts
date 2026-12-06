import type { runShortcode } from "@cubby/schemas/identifiers";
import type {
  MailImportStatus,
  SetMailImportInput,
} from "@cubby/schemas/mail-import-settings";
import { runStatus } from "@cubby/schemas/run-fields";
import type { z } from "zod";

import { withTransactionDatabase } from "~/server/db/helpers/core";
import {
  advanceMailBackfill,
  startMailDiscovery,
} from "~/server/domains/purchase-import/operations/gmail/discovery";
import { withMailSearchProgress } from "~/server/domains/purchase-import/repo/gmail/search-progress";
import { listMemberMailboxes } from "~/server/domains/purchase-import/repo/gmail/targets";
import {
  readMailImportSettings,
  resumeControlledMailImport,
  setHistoricalMailImport,
  setMailImport,
} from "~/server/domains/purchase-import/repo/mail-import-settings";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";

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
): Promise<MailImportStatus> {
  const party = await memberParty(context);
  const [members, settings] = await Promise.all([
    listMemberMailboxes(context.db),
    readMailImportSettings(context.db),
  ]);
  const connected = members.filter(
    (member) =>
      member.userId === context.auth.userId &&
      member.ledgerPartyId === party.id,
  );
  return {
    historicalEnabled: settings.historyEnabledAt !== null,
    mailboxes: await withMailSearchProgress(
      context.db,
      party.id,
      connected.map(({ mailboxId, name }, index) => ({
        mailboxId,
        label: `${name} · Gmail${connected.length > 1 ? ` ${index + 1}` : ""}`,
        enabled: settings.enabledMailboxes.includes(mailboxId),
      })),
    ),
  };
}

export async function changeMailImport(
  context: AuthenticatedRequestContext,
  change:
    | ({ kind: "switch" } & SetMailImportInput)
    | ({ kind: "resume" } & Pick<SetMailImportInput, "mailboxId">),
): Promise<MailImportStatus> {
  const { mailboxes } = await mailImportStatusFor(context);
  if (!mailboxes.some((mailbox) => mailbox.mailboxId === change.mailboxId))
    throw new Error(
      `Mailbox ${change.mailboxId} is not connected to this member.`,
    );
  await withTransactionDatabase(context.db, async (tx) => {
    if (change.kind === "switch") await setMailImport(tx, change);
    else await resumeControlledMailImport(tx, change.mailboxId);
    if (change.kind === "resume" || change.enabled)
      await (
        await import("~/server/kernel/claim")
      ).releaseParkedProbes(
        tx,
        ["configuration"],
        `paused for mailbox ${change.mailboxId}`,
      );
    await (
      await import("~/server/workflows/background-tasks/publish")
    ).publishBackgroundTasks(
      tx,
      [
        {
          kind: "maintenance.purchase-discovery",
          requestedAt: new Date().toISOString(),
        },
      ],
      { source: "mail-import-setting" },
    );
  });
  return mailImportStatusFor(context);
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
    const { scheduleMachineryPass } = await import("~/server/kernel/api");
    const { mailboxDiscoveryPass } =
      await import("~/server/workflows/purchase-discovery-pass");
    await scheduleMachineryPass(tx, mailboxDiscoveryPass, {
      memberRequested: true,
    });
  });
  return mailImportStatusFor(context);
}

/** Starts Mail discovery for one of the member's own mailboxes; `broad` crawls its history. */
export async function startMemberMailDiscovery(
  context: AuthenticatedRequestContext,
  mailboxId: string,
  { broad }: { broad: boolean },
) {
  if (!broad) requireMemberControl(context.actorContext);
  const party = await memberParty(context);
  return startMailDiscovery(context.db, {
    target: { ledgerPartyId: party.id, userId: context.auth.userId, mailboxId },
    requestedBy: context.actorContext,
    ...(broad ? { broad } : {}),
  });
}

/** Runs one bounded historical backfill step (1..5 pending searches) for the member's mailbox. */
export async function advanceMemberMailBackfill(
  context: AuthenticatedRequestContext,
  mailboxId: string,
  maxQueries: number,
) {
  requireMemberControl(context.actorContext);
  const party = await memberParty(context);
  return advanceMailBackfill(context.db, {
    target: { ledgerPartyId: party.id, userId: context.auth.userId, mailboxId },
    requestedBy: context.actorContext,
    maxQueries,
  });
}

export async function promoteMemberMailDiscovery(
  context: AuthenticatedRequestContext,
  runId: z.infer<typeof runShortcode>,
) {
  const party = await memberParty(context);
  const { promoteMailDiscovery } =
    await import("~/server/workflows/runs/control");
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
