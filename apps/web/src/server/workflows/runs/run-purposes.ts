import type { ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import {
  agentImportRunPurpose,
  type AgentImportRunPurpose,
} from "@cubby/schemas/import-run-agent";
import {
  runShortcode,
  type CommitPurchaseImportInput,
} from "@cubby/schemas/purchase-import";
import { and, eq } from "drizzle-orm";

import type { RunPurposeLifecycle } from "~/domains/run/server/repo/purpose-lifecycle";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run as runTable } from "~/server/db/schema";
import type {
  AuthenticatedRequestContext,
  CurrentParty,
} from "~/server/http/request-context";
import { isDirectMember } from "~/server/lib/member-actor";

/**
 * The owning domain's code for each Run purpose that generic Run code calls.
 * `domains/run/` reaches purpose behavior only through this module, one loader
 * per purpose; nothing registers itself at runtime. Keep it out of
 * `purpose-policy.ts`: that module sits in the Worker environment's type
 * graph, and depending on the domain modules there collapses `Env` inference.
 */
const lifecycles = {
  mail_import: async () =>
    (await import("~/domains/purchase-import/server/repo/mail-run-lifecycle"))
      .mailRunLifecycle,
  photo_inventory: async () =>
    (await import("~/domains/photo-import/server/repo/run/photo-run"))
      .photoRunLifecycle,
  purchase_repair: async () =>
    (
      await import("~/domains/retailer-capture/server/operations/browser-repair")
    ).purchaseRepairLifecycle,
} satisfies Record<AgentImportRunPurpose, () => Promise<RunPurposeLifecycle>>;

/** The owning domain's lifecycle, or null for a purpose without a coordinator. */
export async function runPurposeLifecycle(
  purpose: string,
): Promise<RunPurposeLifecycle | null> {
  const agent = agentImportRunPurpose.safeParse(purpose);
  return agent.success ? lifecycles[agent.data]() : null;
}

type RunOwner = { userId: UserId; ledgerPartyId: LedgerPartyId } | null;

const WITHHELD = { mailDiscovery: null, mailReclassification: null };

/** Whether the Run works for another member than `viewer`. */
async function isForeignRun(
  db: Database,
  publicId: string,
  viewer: NonNullable<RunOwner>,
) {
  const [run] = await getDb(db)
    .select({
      actorUserId: runTable.actorUserId,
      ledgerPartyId: runTable.ledgerPartyId,
    })
    .from(runTable)
    .where(
      and(
        eq(runTable.shortcode, runShortcode.parse(publicId)),
        notDeleted(runTable),
      ),
    )
    .limit(1);
  return (
    run !== undefined &&
    (run.actorUserId !== viewer.userId ||
      run.ledgerPartyId !== viewer.ledgerPartyId)
  );
}

/**
 * The purpose evidence `run.workSnapshot` adds for an owned Run: a Mail
 * discovery Run's audited Emails and checkpoint, and a relevance
 * reclassification Run's publication receipts. Each is null for any other Run.
 *
 * This evidence quotes a member's mail, so another direct member gets null and
 * still reads the Run's ordinary metadata. Anyone else is refused by the
 * readers themselves, which conversation routing also relies on.
 */
export async function readRunPurposeSnapshot(
  db: Database,
  publicId: string,
  owner: RunOwner,
  emails: { cursor: number; limit: number },
  actor: ActorContext,
) {
  if (
    owner &&
    isDirectMember(actor) &&
    (await isForeignRun(db, publicId, owner))
  )
    return WITHHELD;
  const [{ loadMailDiscoveryRead }, { loadMailReclassificationRead }] =
    await Promise.all([
      import("~/domains/purchase-import/server/repo/gmail/discovery-run-read"),
      import("~/domains/purchase-import/server/repo/gmail/reclassification-read"),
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
      import("~/domains/purchase-import/server/repo/gmail/discovery-run-read"),
      import("~/domains/purchase-import/server/service/agent-proxy"),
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

/** Stops an agent-coordinated Run and its live agent; see `abortPurchaseAgent`. */
export async function abortRunAgent(input: {
  publicId: string;
  context: AuthenticatedRequestContext;
  party: CurrentParty;
  cancel: () => Promise<unknown>;
}) {
  const { abortPurchaseAgent } =
    await import("~/domains/purchase-import/server/service/agent-proxy");
  return abortPurchaseAgent(input);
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
      import("~/domains/purchase-import/server/operations/import-orders"),
      import("~/domains/purchase-import/server/service/import-category-sweep"),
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
