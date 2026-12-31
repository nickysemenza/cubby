import { parseShortcodeFor, type RunId } from "@cubby/schemas/identifiers";
import type { investigationMailSearchInput } from "@cubby/schemas/purchase-agent-services";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";

import { readRetainedMailIdentity } from "~/domains/mail/server/repo/retained-mail";
import {
  currentInvestigationConnection,
  findInvestigationConnection,
  searchInvestigationGmail,
  verifyInvestigationGmailPivot,
  type InvestigationGmailAnchor,
  type InvestigationGmailContext,
  type InvestigationPartyLockMode,
} from "~/domains/purchase-import/server/repo/gmail/investigation";
import { startMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { readReceiptRepairResult } from "~/domains/purchase-import/server/repo/receipt-repair-handoff";
import { findReceiptRepairRun } from "~/domains/purchase-import/server/repo/receipt-repair-run";
import {
  acquireInvestigationGmail,
  readInvestigationGmailStatus,
} from "~/domains/purchase-import/server/service/gmail/investigation";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
  hasInvestigationAnchor,
  storedInvestigationCandidate,
} from "~/domains/retailer-capture/server/repo/investigation-receipt";
import {
  readInvestigationPurchaseLeads,
  type readInvestigationTarget,
} from "~/domains/retailer-capture/server/repo/investigation-target";
import {
  ownedByReceipt,
  purchaseOrderKey,
} from "~/domains/retailer-capture/server/repo/purchase-scope";
import { resolveStoreVendor } from "~/domains/retailer-capture/server/repo/store-resolver";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import {
  INVESTIGATION_GMAIL_CANDIDATE,
  insertOperation,
  readOperation,
  setOperationResult,
} from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, shipment } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

type EvidenceScope = Awaited<ReturnType<typeof readInvestigationTarget>>;
export type InvestigationRun = {
  id: RunId;
  generation: string;
  grantId: string;
  member: Parameters<typeof readInvestigationTarget>[1];
  scope: EvidenceScope;
  wasUnlinked: boolean;
};
type InvestigationSearchRun = Omit<InvestigationRun, "grantId" | "wasUnlinked">;

const refused = (message: string) =>
  createAppError("RUN_CONTROL_REFUSED", message);
async function candidateFor(
  db: Database,
  run: InvestigationSearchRun,
  ref: string,
) {
  const receipt = await readOperation(getDb(db), {
    runId: run.id,
    operationId: ref,
  });
  const candidate = storedInvestigationCandidate.safeParse(
    receipt?.result,
  ).data;
  if (
    receipt?.kind !== INVESTIGATION_GMAIL_CANDIDATE ||
    receipt.state !== "completed" ||
    candidate?.generation !== run.generation ||
    !hasInvestigationAnchor(run.scope, candidate.root)
  )
    throw refused("Use a Gmail candidate reference from this investigation.");
  return candidate;
}

async function purchaseLeads(
  db: Database,
  run: InvestigationSearchRun,
  anchor: InvestigationGmailAnchor,
) {
  const domains = anchor.kind === "order" ? (anchor.senderDomains ?? []) : [];
  const store =
    !run.scope.vendorId && domains.length === 1
      ? await resolveStoreVendor(db, run.member, domains[0]!)
      : null;
  const vendorId =
    run.scope.vendorId ??
    (store?.kind === "resolved" ? store.vendor.vendorId : null);
  const evidence =
    anchor.kind === "order" && vendorId
      ? and(
          eq(purchase.vendorId, vendorId),
          sql`${purchaseOrderKey} = ${normalizeOrderKey(anchor.value)}`,
        )
      : anchor.kind === "tracking"
        ? sql`exists (select 1 from ${shipment} where ${shipment.purchaseId} = ${purchase.id} and ${shipment.trackingNumber} = ${anchor.value} and ${notDeleted(shipment)})`
        : undefined;
  if (!evidence)
    return readInvestigationPurchaseLeads(db, run.member, run.scope);
  const rows = await repositoryQueries(db)
    .select({
      id: purchase.shortcode,
      order: purchase.orderId,
      owned: sql<boolean>`${ownedByReceipt(run.member)} IS TRUE`,
    })
    .from(purchase)
    .where(and(notDeleted(purchase), evidence))
    .limit(12);
  return rows.map(({ id, order, owned }) => ({
    id: parseShortcodeFor("purchase", id),
    order,
    ...((run.scope.clues.readOnly || !owned) && { readOnly: true }),
  }));
}

export async function searchInvestigationMail(
  ctx: InvestigationGmailContext,
  run: InvestigationSearchRun,
  input: z.output<typeof investigationMailSearchInput>,
  recordCurrent: <T>(
    work: (tx: Database, current: InvestigationSearchRun) => Promise<T>,
  ) => Promise<T>,
) {
  const { db } = ctx;
  const { senderDomain } = run.scope;
  const requested = input.anchor;
  let anchor: InvestigationGmailAnchor =
    requested.kind === "order" && senderDomain
      ? { ...requested, kind: "order", senderDomains: [senderDomain] }
      : requested;
  let root = requested;
  if ("candidate" in input) {
    if (anchor.kind === "merchant" || anchor.kind === "receipt")
      throw refused("A Gmail pivot needs an exact identifier.");
    const candidate = await candidateFor(db, run, input.candidate);
    root = candidate.root;
    anchor = await verifyInvestigationGmailPivot(ctx, { candidate, anchor });
  } else if (!hasInvestigationAnchor(run.scope, root)) {
    throw refused(
      "Use an anchor from the saved investigation target, or cite the candidate where you found it.",
    );
  }
  const { clues, anchors } = run.scope;
  const [purchases, matches] = await Promise.all([
    purchaseLeads(db, run, anchor),
    searchInvestigationGmail(ctx, {
      anchor,
      scope: {
        senderDomain: senderDomain ?? clues.senderDomain,
        anchors,
        sellerNames: [clues.merchant ?? "", ...(clues.aliases ?? [])],
        items: clues.items,
      },
    }),
  ]);
  const candidates = await recordCurrent(async (tx, current) => {
    if (
      current.generation !== run.generation ||
      current.member.userId !== run.member.userId ||
      !hasInvestigationAnchor(current.scope, root) ||
      current.scope.senderDomain !== senderDomain
    )
      throw refused(
        "The investigation evidence changed. Inspect the target again.",
      );
    const connections = new Map(
      matches.map((entry) => [entry.connectionId, entry]),
    );
    const allowed = new Set<string>();
    for (const [id, entry] of connections)
      if (await findInvestigationConnection({ ...ctx, db: tx }, entry, true))
        allowed.add(id);
    const recorded = await Promise.all(
      matches
        .filter(({ connectionId }) => allowed.has(connectionId))
        .map(
          async ({
            sender,
            subject,
            receivedAt,
            text,
            claimedSender,
            reversalOrderKeys,
            ...original
          }) => {
            const operationId =
              "mail_" + crypto.randomUUID().replaceAll("-", "");
            return {
              preview: {
                candidate: operationId,
                sender,
                subject,
                receivedAt,
                text,
              },
              receipt: {
                runId: run.id,
                operationId,
                kind: INVESTIGATION_GMAIL_CANDIDATE,
                state: "completed" as const,
                inputFingerprint: original.checksum,
                result: storedInvestigationCandidate.parse({
                  ...original,
                  root,
                  generation: run.generation,
                  // Keep comparison tokens local to this dispatch. Store neither
                  // the original address nor the reversal's raw order identifiers.
                  senderKey: claimedSender
                    ? await sha256Hex(
                        `${run.generation}:sender:${claimedSender}`,
                      )
                    : undefined,
                  reversalOrderDigests:
                    reversalOrderKeys &&
                    (await Promise.all(
                      reversalOrderKeys.map((key) =>
                        sha256Hex(`${run.generation}:order:${key}`),
                      ),
                    )),
                }),
              },
            };
          },
        ),
    );
    await insertOperation(
      getDb(tx),
      recorded.map(({ receipt }) => receipt),
    );
    return recorded.map(({ preview }) => preview);
  });
  return { candidates, purchases };
}

export async function retainInvestigationMail(
  db: Database,
  run: InvestigationRun,
  ref: string,
  statusOnly: boolean,
  importOrder: boolean,
  loadCurrent: (tx: Database) => Promise<InvestigationRun>,
) {
  const candidate = await candidateFor(db, run, ref);
  if (importOrder && statusOnly && !candidate.acquired?.targetRevision)
    throw refused("Acquire the exact original before checking the import.");
  const ctx = { db, userId: run.member.userId };
  const householdPurchaser =
    importOrder && run.scope.householdReceipt?.purchaserPartyId;
  if (householdPurchaser) {
    const connection = await currentInvestigationConnection(ctx, candidate);
    if (connection.ledgerPartyId !== householdPurchaser)
      throw refused(
        "Select the verified original from the recorded purchaser's mailbox.",
      );
  }

  const assertCurrent = async (tx: Database) => {
    const current = await loadCurrent(tx);
    if (
      current.id !== run.id ||
      current.generation !== run.generation ||
      current.grantId !== run.grantId ||
      current.member.userId !== run.member.userId ||
      current.member.ledgerPartyId !== run.member.ledgerPartyId ||
      current.scope.householdReceipt?.purchaserPartyId !==
        run.scope.householdReceipt?.purchaserPartyId ||
      (current.scope.clues.readOnly &&
        !(importOrder && current.scope.householdReceipt)) ||
      current.scope.purchase !== run.scope.purchase ||
      (importOrder &&
        current.scope.sourceRevision?.updatedAt.getTime() !==
          run.scope.sourceRevision?.updatedAt.getTime()) ||
      !hasInvestigationAnchor(current.scope, candidate.root) ||
      current.scope.senderDomain !== run.scope.senderDomain
    )
      throw refused(
        "The investigation evidence changed. Inspect the target again.",
      );
    return current;
  };
  if (run.scope.clues.readOnly && !(importOrder && run.scope.householdReceipt))
    throw refused(
      "This household record can only be repaired through its verified receipt.",
    );
  if (importOrder && candidate.reversal)
    throw refused(
      "Select a complete order receipt. This message describes a reversal or exception.",
    );
  if (importOrder && !run.wasUnlinked)
    throw refused("Use the linked Purchase repair for this investigation.");
  const result =
    statusOnly || (importOrder && candidate.acquired?.targetRevision)
      ? await readInvestigationGmailStatus(ctx, { candidate })
      : await acquireInvestigationGmail(ctx, {
          candidate,
          assertCurrent: async (tx) => {
            await assertCurrent(tx);
          },
        });
  if (result.status === "unavailable") return { status: result.status };
  const { emailId, status, ledgerPartyId } = result;
  const response = { emailId, status };
  if (importOrder) {
    return withMoneyLock(db, async (tx) => {
      const current = await assertCurrent(tx);
      const child = await findReceiptRepairRun(tx, run.id);
      if (child) {
        const seal = mailResearchRunInput.parse(child.input).receiptRepair;
        if (
          seal?.generation !== run.generation ||
          seal.candidate !== ref ||
          seal.grantId !== run.grantId
        )
          throw refused(
            "This investigation already selected a receipt for import.",
          );
        if (
          child.actorUserId !== run.member.userId ||
          child.ledgerPartyId !== run.member.ledgerPartyId ||
          !(await findActivePurchaseAgentGrant(
            tx,
            run.member.userId,
            seal.grantId,
            { lock: true },
          ))
        )
          throw refused("This receipt repair is no longer authorized.");
        const retained = await acquiredOriginal(tx, current);
        if (
          !candidate.acquired ||
          retained.emailId !== candidate.acquired.emailId ||
          retained.orderMailId !== candidate.acquired.orderMailId ||
          retained.ledgerPartyId !== candidate.acquired.ledgerPartyId ||
          retained.contentObjectKey !== candidate.acquired.contentObjectKey
        )
          throw refused("The acquired original changed.");
        return readReceiptRepairResult(tx, child, emailId);
      }
      if (
        current.scope.purchaseCount &&
        !current.scope.householdReceipt?.purchase
      )
        throw refused(
          "The target gained a Purchase link. Start a fresh repair.",
        );
      // `startMailImport` below locks this member `FOR NO KEY UPDATE`.
      const original = await acquiredOriginal(
        tx,
        current,
        status === "ready" ? "no key update" : "share",
      );
      if (
        candidate.acquired?.targetRevision &&
        JSON.stringify(original) !== JSON.stringify(candidate.acquired)
      )
        throw refused("The acquired original or initiating target changed.");
      await recordAcquisition(tx, original);
      if (status !== "ready") return response;
      const [admitted] = await startMailImport(tx, {
        parentRunId: run.id,
        userId: run.member.userId,
        ledgerPartyId: run.member.ledgerPartyId,
        messageIds: [original.orderMailId],
        expectedChecksums: [
          {
            orderMailId: original.orderMailId,
            checksum: candidate.checksum,
          },
        ],
        memberRequested: true,
        receiptRepair: {
          candidate: ref,
          generation: run.generation,
          grantId: run.grantId,
        },
      });
      const created = admitted
        ? await findReceiptRepairRun(tx, run.id)
        : undefined;
      if (created) return readReceiptRepairResult(tx, created, emailId);
      return {
        emailId,
        status: "import_unresolved",
        reason: "The retained Email could not be admitted to this repair.",
      } as const;
    });
  }
  if (!statusOnly && run.scope.purchase)
    await withTransactionDatabase(db, async (tx) => {
      const current = await assertCurrent(tx);
      await recordAcquisition(tx, await acquiredOriginal(tx, current));
    });
  return response;

  async function acquiredOriginal(
    tx: Database,
    current: InvestigationRun,
    partyLock: InvestigationPartyLockMode = "share",
  ) {
    const connection = await currentInvestigationConnection(
      { ...ctx, db: tx },
      candidate,
      partyLock,
    );
    const [original, duplicate] = await readRetainedMailIdentity(
      tx,
      {
        ledgerPartyIds: [connection.ledgerPartyId],
        provider: "gmail",
        mailboxId: candidate.mailboxId,
        messageId: candidate.messageId,
      },
      "share",
    );
    if (
      !original?.contentObjectKey ||
      duplicate ||
      original.rawChecksum !== candidate.checksum ||
      ledgerPartyId !== connection.ledgerPartyId
    )
      throw refused("The selected original changed during acquisition.");
    return {
      emailId: original.emailId,
      shortcode: emailId,
      orderMailId: original.id,
      contentObjectKey: original.contentObjectKey,
      ledgerPartyId: connection.ledgerPartyId,
      actorUserId: current.member.userId,
      purchaseShortcode:
        current.scope.purchase ??
        current.scope.householdReceipt?.purchase ??
        null,
      senderDomain: current.scope.senderDomain,
      ...(importOrder && {
        targetRevision: await sha256Hex(JSON.stringify(current.scope)),
      }),
    };
  }

  async function recordAcquisition(
    tx: Database,
    acquired: Awaited<ReturnType<typeof acquiredOriginal>>,
  ) {
    await setOperationResult(
      getDb(tx),
      { runId: run.id, operationId: ref },
      storedInvestigationCandidate.parse({ ...candidate, acquired }),
    );
  }
}
