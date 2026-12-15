import type { LedgerPartyId, RunId, UserId } from "@cubby/schemas/identifiers";
import {
  agentImportRunPurpose,
  type AgentImportRunPurpose,
} from "@cubby/schemas/import-run-agent";
import type { CommitPurchaseImportInput } from "@cubby/schemas/purchase-import";

import type { Database } from "~/server/db";
import type { RunPurposeLifecycle } from "~/server/domains/run/repo/purpose-lifecycle";
import type {
  AuthenticatedRequestContext,
  CurrentParty,
} from "~/server/http/request-context";

/**
 * The owning domain's code for each Run purpose that generic Run code calls.
 * `domains/run/` reaches purpose behavior only through this module, one loader
 * per purpose; nothing registers itself at runtime. Keep it out of
 * `purpose-policy.ts`: that module sits in the Worker environment's type
 * graph, and depending on the domain modules there collapses `Env` inference.
 */
const lifecycles = {
  mail_import: async () =>
    (await import("~/server/domains/purchase-import/repo/mail-run-lifecycle"))
      .mailRunLifecycle,
  photo_inventory: async () =>
    (await import("~/server/domains/photo-import/repo/run/photo-run"))
      .photoRunLifecycle,
  purchase_repair: async () =>
    (
      await import("~/server/domains/retailer-capture/operations/browser-repair")
    ).purchaseRepairLifecycle,
} satisfies Record<AgentImportRunPurpose, () => Promise<RunPurposeLifecycle>>;

/** The owning domain's lifecycle, or null for a purpose without a coordinator. */
export async function runPurposeLifecycle(
  purpose: string,
): Promise<RunPurposeLifecycle | null> {
  const agent = agentImportRunPurpose.safeParse(purpose);
  return agent.success ? lifecycles[agent.data]() : null;
}

/**
 * A funding stop paused this Run in `tx`. Mail discovery gives up its mailbox
 * admission slot so a waiting discovery can start.
 */
export async function runPurposePaused(
  tx: Database,
  run: { id: RunId; purpose: string },
): Promise<void> {
  if (run.purpose !== "mail_discovery") return;
  await (
    await import("~/server/domains/purchase-import/repo/gmail/mail-admission-release")
  ).queueMailAdmissionRelease(tx, run.id);
}

type RunOwner = { userId: UserId; ledgerPartyId: LedgerPartyId } | null;

/**
 * The purpose evidence `run.workSnapshot` adds for an owned Run: a Mail
 * discovery Run's audited Emails and checkpoint, and a relevance
 * reclassification Run's publication receipts. Each is null for any other Run.
 */
export async function readRunPurposeSnapshot(
  db: Database,
  publicId: string,
  owner: RunOwner,
  emails: { cursor: number; limit: number },
) {
  const [{ loadMailDiscoveryRead }, { loadMailReclassificationRead }] =
    await Promise.all([
      import("~/server/domains/purchase-import/repo/gmail/discovery-run-read"),
      import("~/server/domains/purchase-import/repo/gmail/reclassification-read"),
    ]);
  return {
    mailDiscovery: await loadMailDiscoveryRead(db, publicId, owner, emails),
    mailReclassification: await loadMailReclassificationRead(
      db,
      publicId,
      owner,
    ),
  };
}

/**
 * An agent-coordinated Run's hosted conversation, or null for a Mail
 * discovery Workflow, which has no coordinator.
 */
export async function readRunConversation(
  context: AuthenticatedRequestContext,
  publicId: string,
  party: CurrentParty,
) {
  const [{ findOwnedMailDiscovery }, { readPurchaseAgentConversation }] =
    await Promise.all([
      import("~/server/domains/purchase-import/repo/gmail/discovery-run-read"),
      import("~/server/domains/purchase-import/service/agent-proxy"),
    ]);
  if (
    await findOwnedMailDiscovery(context.db, publicId, {
      userId: context.auth.userId,
      ledgerPartyId: party.id,
    })
  )
    return null;
  return readPurchaseAgentConversation({ publicId, context, party });
}

/**
 * Commits a Run's prepared Purchase import batch through the import writer,
 * which checks the Run's purpose may commit it.
 */
export async function commitPreparedRunImport(
  context: AuthenticatedRequestContext,
  input: CommitPurchaseImportInput,
) {
  const [{ commitPurchaseImport }, { sweepImportedProductCategories }] =
    await Promise.all([
      import("~/server/domains/purchase-import/operations/import-orders"),
      import("~/server/domains/purchase-import/service/import-category-sweep"),
    ]);
  return commitPurchaseImport(
    context.db,
    input,
    context.actorContext,
    undefined,
    {
      onProductsCreated: (productIds, parentRunId) =>
        sweepImportedProductCategories(context, productIds, parentRunId),
    },
  );
}
