import type { ActorContext } from "@cubby/schemas/context";
import type { RunId, VendorId } from "@cubby/schemas/identifiers";
import {
  controlledMailImportInput,
  controlledMailImportOutput,
  mailMatchPreview,
  type MailMatchPreview,
  type ControlledMailImportInput,
  type ControlledMailImportOutput,
} from "@cubby/schemas/mail-coverage-control";
import {
  MAIL_DISCOVERY_ADMISSION_WAIT,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";

import { queuedControlledRuns } from "~/domains/purchase-import/server/repo/controlled-mail-import";
import {
  lockMailDiscoveryAdmission,
  mailDiscoveryLineBack,
} from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import { gmailProviderForUser } from "~/domains/purchase-import/server/repo/gmail/provider";
import { listMemberMailboxes } from "~/domains/purchase-import/server/repo/gmail/targets";
import { vendorSearchTerms } from "~/domains/purchase-import/server/repo/gmail/vendor-identity";
import {
  mailSearchDateRange,
  eligibleMailSearchQuery,
  genericSenderMailQueries,
  vendorMailQueries,
} from "~/domains/purchase-import/server/repo/gmail/vendor-mail-scope";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, run, vendor, vendorAccount } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { launchWorkflowRun } from "~/server/workflows/runs/lifecycle";

/** Launching takes the mailbox's admission lock, and a request not yet first in line keeps its place. */
const launchQueuedRequest = (db: Database, runId: RunId) =>
  launchWorkflowRun(db, {
    runId,
    purpose: "mail_discovery",
    automatic: true,
    memberRequested: true,
  });

/** Requests an earlier release parked outside the shared queue join it here. */
export async function adoptLegacyControlledMailImports(
  transaction: <T>(work: (tx: Database) => Promise<T>) => Promise<T>,
): Promise<void> {
  const parked = await transaction((tx) => queuedControlledRuns(tx, "legacy"));
  for (const runId of parked)
    await transaction((tx) => launchQueuedRequest(tx, runId));
}

/** A finished discovery starts the next request now; its own check can be an hour away. */
export async function launchNextControlledMailImport(
  db: Database,
  mailbox: { ledgerPartyId: string; mailboxId: string },
): Promise<void> {
  const [next] = await queuedControlledRuns(db, mailbox);
  if (next) await launchQueuedRequest(db, next);
}

async function selectedMailScope(
  db: Database,
  actor: ActorContext,
  input: ControlledMailImportInput,
): Promise<{
  sellers: (typeof vendor.$inferSelect)[];
  selectedAccountId: typeof vendorAccount.$inferSelect.id | null;
  mailbox: Awaited<ReturnType<typeof listMemberMailboxes>>[number];
}> {
  const mailbox = (await listMemberMailboxes(db)).find(
    (target) =>
      target.userId === actor.userId && target.mailboxId === input.mailboxId,
  );
  if (!mailbox)
    throw new Error("Selected mailbox is not connected to this member.");
  const selectedAccountId = input.vendorAccountId
    ? await resolveOrThrow(db, "vendorAccount", input.vendorAccountId)
    : null;
  const [selectedAccount] = selectedAccountId
    ? await getDb(db)
        .select()
        .from(vendorAccount)
        .where(
          and(
            eq(vendorAccount.id, selectedAccountId),
            eq(vendorAccount.ledgerPartyId, mailbox.ledgerPartyId),
            notDeleted(vendorAccount),
          ),
        )
    : [];
  if (selectedAccountId && !selectedAccount)
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Choose a VendorAccount owned by this mailbox member.",
    );
  const submitted = input.vendorIds ?? (input.vendorId ? [input.vendorId] : []);
  const vendorIds = new Set<VendorId>();
  for (const code of submitted)
    vendorIds.add(await resolveOrThrow(db, "vendor", code));
  if (selectedAccount) {
    if (vendorIds.size && !vendorIds.has(selectedAccount.vendorId))
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The VendorAccount belongs to a different Vendor.",
      );
    vendorIds.add(selectedAccount.vendorId);
  }
  const sellers = await getDb(db)
    .select()
    .from(vendor)
    .where(
      and(
        inArray(vendor.id, [...vendorIds]),
        notDeleted(vendor),
        isNull(vendor.systemKey),
      ),
    )
    .orderBy(asc(vendor.name), asc(vendor.id));
  if (!sellers.length || sellers.length !== vendorIds.size)
    throw new Error("Choose a live Vendor with a mail search identity.");
  return { sellers, mailbox, selectedAccountId };
}

/**
 * Each physical Gmail search once, with every selected Vendor it serves. A
 * Vendor nothing can find is refused by name rather than silently skipped.
 */
function selectedVendorSearches(sellers: (typeof vendor.$inferSelect)[]) {
  const searches = new Map<
    string,
    { key: string; query: string; vendorIds: VendorId[] }
  >();
  for (const seller of sellers) {
    const queries = [
      ...vendorMailQueries(seller.id, vendorSearchTerms(seller)),
      ...genericSenderMailQueries(seller),
    ];
    if (!queries.length)
      throw new Error(
        `${sellers.length === 1 ? "This Vendor" : seller.name} has no verified sender, website domain or searchable name.`,
      );
    for (const { key, query } of queries) {
      const shared = searches.get(query);
      if (shared) shared.vendorIds.push(seller.id);
      else searches.set(query, { key, query, vendorIds: [seller.id] });
    }
  }
  return [...searches.values()];
}

/**
 * Queues one search pass over the selected Vendors behind earlier discovery of
 * the mailbox. Automatic imports and other requests keep running.
 */
export async function startControlledMailImport(
  db: Database,
  actor: ActorContext,
  submitted: ControlledMailImportInput,
): Promise<ControlledMailImportOutput> {
  const input = controlledMailImportInput.parse(submitted);
  const { sellers, mailbox, selectedAccountId } = await selectedMailScope(
    db,
    actor,
    input,
  );
  // A new request must find mail received since a prior search completed.
  // Frozen request keys resume on replay without resetting canonical cursors.
  const controlKey = crypto.randomUUID();
  const searches = selectedVendorSearches(sellers).map((search) => ({
    ...search,
    key:
      input.from || input.to
        ? `${search.key}:range:${input.from ?? ""}:${input.to ?? ""}:controlled:${controlKey}`
        : `${search.key}:controlled:${controlKey}`,
    query: mailSearchDateRange(search.query, input),
  }));
  const [onlySeller, otherSeller] = sellers;
  const queued = await withTransactionDatabase(db, async (tx) => {
    await lockMailDiscoveryAdmission(tx, {
      ledgerPartyId: mailbox.ledgerPartyId,
      mailboxId: input.mailboxId,
    });
    // Mailbox admission precedes member, account, Run and Job locks.
    await getDb(tx)
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(eq(ledgerParty.id, mailbox.ledgerPartyId))
      .for("no key update");
    if (selectedAccountId) {
      const [owned] = await getDb(tx)
        .select({ id: vendorAccount.id })
        .from(vendorAccount)
        .where(
          and(
            eq(vendorAccount.id, selectedAccountId),
            eq(vendorAccount.ledgerPartyId, mailbox.ledgerPartyId),
            inArray(
              vendorAccount.vendorId,
              sellers.map((seller) => seller.id),
            ),
            notDeleted(vendorAccount),
          ),
        )
        .for("share");
      if (!owned)
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "The VendorAccount scope changed.",
        );
    }
    const progress = mailboxDiscoveryProgress.parse({
      attempt: 0,
      phase: "listing",
      admissionRequestedAt: await mailDiscoveryLineBack(tx, {
        ledgerPartyId: mailbox.ledgerPartyId,
        mailboxId: input.mailboxId,
      }),
    });
    // The completed form avoids the active-discovery constraint; this
    // transaction publishes its paused request and frozen inputs together.
    const id = await ensureRun(
      tx,
      { ...actor, runId: null },
      {
        purpose: "mail_discovery",
        trigger: "manual",
        status: "completed",
        execution: false,
        ledgerPartyId: mailbox.ledgerPartyId,
        notes: `Import mail for ${sellers.map((seller) => seller.name).join(", ")}`,
        input: {
          emailAuditVersion: 1,
          mailboxId: input.mailboxId,
          executionPolicy: "import",
          scopedQueries: searches.map(({ key, query }) => ({ key, query })),
          controlled: {
            from: input.from,
            to: input.to,
            vendorIds: sellers.map((seller) => seller.id),
            queryVendors: Object.fromEntries(
              searches.map(({ key, vendorIds }) => [key, vendorIds]),
            ),
            // `Run.vendorAccountId` is an exclusive slot. This request, its
            // imports and the next request would otherwise refuse each other.
            vendorAccountId: selectedAccountId ?? undefined,
          },
        },
        progress,
      },
    );
    await getDb(tx)
      .update(run)
      .set({
        status: "paused",
        endedAt: null,
        // Several Vendors have no single owner; each child import names one.
        vendorId: otherSeller ? null : onlySeller?.id,
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      })
      .where(eq(run.id, id));
    await launchWorkflowRun(tx, { runId: id, purpose: "mail_discovery" });
    const [request] = await getDb(tx)
      .select({ shortcode: run.shortcode, status: run.status })
      .from(run)
      .where(eq(run.id, id));
    return request;
  });
  if (!queued) throw new Error("The controlled import request was not saved.");
  return controlledMailImportOutput.parse({
    run: queued.shortcode,
    state: queued.status === "running" ? "running" : "queued",
  });
}

/** One union search avoids double-counting messages matching several senders. */
export async function previewControlledMailMatches(
  db: Database,
  actor: ActorContext,
  submitted: ControlledMailImportInput,
): Promise<MailMatchPreview> {
  const input = controlledMailImportInput.parse(submitted);
  const { sellers } = await selectedMailScope(db, actor, input);
  const queries = selectedVendorSearches(sellers);
  const query = eligibleMailSearchQuery(
    mailSearchDateRange(
      queries.map((entry) => `(${entry.query})`).join(" OR "),
      input,
    ),
  );
  const provider = await gmailProviderForUser(
    db,
    actor.userId,
    input.mailboxId,
  );
  const page = await provider.listMessages({ query, maxResults: 100 });
  return mailMatchPreview.parse({
    query,
    matchedMessages: page.nextPageToken
      ? page.resultSizeEstimate === undefined
        ? null
        : Math.max(page.resultSizeEstimate, page.messages?.length ?? 0)
      : (page.messages?.length ?? 0),
    approximate: Boolean(page.nextPageToken),
    checkedAt: new Date().toISOString(),
  });
}
