import { purchaseRepairRunInput } from "@cubby/schemas/browser-repair";
import { emailPurchaseLinkState } from "@cubby/schemas/email-fields";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  type EmailShortcode,
  type LedgerPartyId,
  type UserId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import type { investigationMailAcquireResult } from "@cubby/schemas/purchase-agent-services";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { mailResearchRunInput, runStatus } from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, exists, isNotNull, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { emailLinkDecisionsForEmailSql } from "~/domains/email/server/repo/email-decision-sql";
import { retainedMailJoin } from "~/domains/mail/server/repo/retained-mail";
import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import { purchaseProductShortcodeWhere } from "~/domains/purchase/server/repo/purchase-products";
import { liveSettlementAllocationWhere } from "~/domains/purchase/server/repo/settlement-predicates";
import { storedInvestigationCandidate } from "~/domains/retailer-capture/server/repo/investigation-receipt";
import { readInvestigationTarget } from "~/domains/retailer-capture/server/repo/investigation-target";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import {
  loadAgentMcpAuth,
  ownsPrivatePurchaseRepair,
} from "~/domains/run/server/repo/run-control";
import {
  INVESTIGATION_GMAIL_CANDIDATE,
  readOperation,
} from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  orderMail,
  purchase,
  run,
  runOperation,
  shipment,
  shopOrder,
  sourceOrderObservation,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import { currentInvestigationConnection } from "./gmail/investigation";
import { recordedReceiptRepair } from "./receipt-repair-receipt";

export const receiptRepairRefused = (message: string) =>
  createAppError("MAIL_REQUEST_REFUSED", message);

type ReceiptRepairSeal = NonNullable<
  z.output<typeof mailResearchRunInput>["receiptRepair"]
>;

/** Only the parent's currently authorized, acquired and unchanged original may
 * book. A resumed Mail Run never regains an expired investigation's authority. */
export async function loadReceiptRepairHandoff(
  db: Database,
  childId: RunId,
  lock = true,
) {
  const parent = alias(run, "parent");
  const [child] = await getDb(db)
    .select({
      input: run.input,
      parentRunId: run.parentRunId,
      parentPurpose: parent.purpose,
      actor: run.actorUserId,
      party: run.ledgerPartyId,
      live: sql<boolean>`${run.status} = ${runStatus.enum.running} AND ${run.deletedAt} IS NULL AND ${run.retiredAt} IS NULL`,
    })
    .from(run)
    .leftJoin(parent, eq(parent.id, run.parentRunId))
    .where(eq(run.id, childId));
  const roster = mailResearchRunInput.safeParse(child?.input).data;
  const seal = roster?.receiptRepair;
  if (!child || (!seal && child.parentPurpose !== "purchase_repair"))
    return null;
  const { parentRunId, actor, party } = child;
  if (
    !seal ||
    !parentRunId ||
    !child.live ||
    !actor ||
    !party ||
    roster.sources.length !== 1
  )
    throw receiptRepairRefused(
      "The Mail Run has no current, exact acquired receipt.",
    );
  return authorizeReceiptRepairSource(
    db,
    { parentRunId, actor, party, seal, source: roster.sources[0] },
    lock,
  );
}

/** Resolve custody from the current Gmail grant and the parent's exact acquisition. */
export async function authorizeReceiptRepairSource(
  db: Database,
  request: {
    parentRunId: RunId;
    actor: UserId;
    party: LedgerPartyId;
    seal: ReceiptRepairSeal;
    source: { orderMailId: string; checksum: string } | undefined;
  },
  lock = true,
) {
  const { parentRunId, actor, party, seal, source } = request;
  const q = getDb(db);
  const auth = await loadAgentMcpAuth(
    db,
    parentRunId,
    lock ? "no key update" : false,
  );
  const [parent] = await q
    .select({ input: run.input })
    .from(run)
    .where(eq(run.id, parentRunId));
  const input = purchaseRepairRunInput.safeParse(parent?.input).data;
  if (
    !ownsPrivatePurchaseRepair(auth, actor) ||
    auth.ledgerPartyId !== party ||
    auth.trigger !== "manual" ||
    auth.status !== "running" ||
    auth.deletedAt ||
    auth.retiredAt ||
    auth.dispatchEventId !== seal.generation ||
    !(await findActivePurchaseAgentGrant(db, actor, seal.grantId, {
      lock,
    })) ||
    input?.targetKind !== "investigation" ||
    input.mode !== "repair"
  )
    throw receiptRepairRefused(
      "The initiating receipt repair is no longer authorized.",
    );
  const operation = await readOperation(q, {
    runId: parentRunId,
    operationId: seal.candidate,
  });
  const candidate = storedInvestigationCandidate.safeParse(
    operation?.result,
  ).data;
  const original = candidate?.acquired;
  if (
    operation?.kind !== INVESTIGATION_GMAIL_CANDIDATE ||
    operation.state !== "completed" ||
    !candidate ||
    !original?.targetRevision ||
    original.actorUserId !== actor ||
    candidate.generation !== seal.generation ||
    candidate.anchor.kind === "merchant" ||
    candidate.reversal ||
    source?.orderMailId !== original.orderMailId ||
    source.checksum !== candidate.checksum
  )
    throw receiptRepairRefused(
      "The Mail Run has no current, exact acquired receipt.",
    );
  const orderKey =
    candidate.root.kind !== "receipt" && candidate.anchor.kind === "order"
      ? normalizeOrderKey(candidate.anchor.value) || null
      : null;
  if (
    (candidate.root.kind !== "receipt" &&
      candidate.anchor.kind === "order" &&
      !orderKey) ||
    (orderKey &&
      candidate.root.kind === "order" &&
      normalizeOrderKey(candidate.root.value) !== orderKey)
  )
    throw receiptRepairRefused(
      "The receipt prints no order number, or another order than the initiating record.",
    );
  const member = { userId: auth.actorUserId, ledgerPartyId: party };
  const { target } = input.investigation;
  const scope = await readInvestigationTarget(db, member, target);
  await assertReceiptRepairTarget(scope, original);
  const { householdReceipt } = scope;
  const { ledgerPartyId } = await currentInvestigationConnection(
    { db, userId: actor },
    candidate,
    lock,
  );
  const mail = q
    .select({ emailId: email.id })
    .from(orderMail)
    .innerJoin(email, retainedMailJoin)
    .where(
      and(
        eq(orderMail.id, original.orderMailId),
        eq(orderMail.rawChecksum, candidate.checksum),
        eq(orderMail.contentObjectKey, original.contentObjectKey),
        eq(email.id, parseEntityId("email", original.emailId)),
        eq(email.shortcode, original.shortcode),
        eq(email.checksum, candidate.checksum),
        eq(email.ledgerPartyId, ledgerPartyId),
        eq(email.provider, "gmail"),
        eq(email.mailboxId, candidate.mailboxId),
        eq(email.messageId, candidate.messageId),
        isNull(email.contentClearedAt),
        notDeleted(email),
        eq(email.classification, "related"),
        sql`${email.status} NOT IN (${"excluded"}, ${"deleted"})`,
      ),
    );
  const [current] = lock ? await mail.for("share") : await mail;
  if (
    !current ||
    original.ledgerPartyId !== ledgerPartyId ||
    (householdReceipt && householdReceipt.purchaserPartyId !== ledgerPartyId)
  )
    throw receiptRepairRefused("The acquired Gmail original changed.");
  return {
    target,
    scope,
    candidate,
    original: { ...original, emailId: current.emailId, ledgerPartyId },
    orderKey,
    purchaserPartyId: householdReceipt?.purchaserPartyId ?? party,
    member,
    parentRunId,
  };
}

async function assertReceiptRepairTarget(
  scope: Awaited<ReturnType<typeof readInvestigationTarget>>,
  original: NonNullable<
    z.output<typeof storedInvestigationCandidate>["acquired"]
  >,
) {
  const {
    clues,
    householdReceipt,
    purchaseLeads: _purchaseLeads,
    ...legacyScope
  } = scope;
  if (
    (scope.purchaseCount && !householdReceipt?.purchase) ||
    (clues.readOnly && !householdReceipt) ||
    original.purchaseShortcode !== (householdReceipt?.purchase ?? null) ||
    ((await sha256Hex(JSON.stringify(scope))) !== original.targetRevision &&
      (householdReceipt ||
        (await sha256Hex(JSON.stringify(legacyScope))) !==
          original.targetRevision))
  )
    throw receiptRepairRefused(
      "The initiating target changed. Start a fresh repair.",
    );
}

export type ReceiptRepairHandoff = NonNullable<
  Awaited<ReturnType<typeof loadReceiptRepairHandoff>>
>;

export function matchesReceiptRepairRef(
  repair: ReceiptRepairHandoff,
  ref: { mailboxId: string; messageId: string },
) {
  return (
    ref.mailboxId === repair.candidate.mailboxId &&
    ref.messageId === repair.candidate.messageId
  );
}

export async function targetHasPurchase(
  db: Database,
  target: ReceiptRepairHandoff["target"],
  purchaseId: PurchaseId,
): Promise<boolean> {
  const q = getDb(db);
  switch (target.entity) {
    case "shipment":
      return Boolean(
        await q.$count(
          shipment,
          and(
            eq(shipment.shortcode, target.id),
            eq(shipment.purchaseId, purchaseId),
            notDeleted(shipment),
          ),
        ),
      );
    case "shopOrder":
      return Boolean(
        await q.$count(
          shopOrder,
          and(
            eq(shopOrder.shortcode, target.id),
            eq(shopOrder.linkedPurchaseId, purchaseId),
            notDeleted(shopOrder),
          ),
        ),
      );
    case "financialTransaction": {
      const allocation = financialTransactionAllocation;
      const settled = await q
        .select({ id: allocation.id })
        .from(allocation)
        .innerJoin(
          financialTransaction,
          eq(financialTransaction.id, allocation.transactionId),
        )
        .where(
          and(
            eq(financialTransaction.shortcode, target.id),
            eq(
              financialTransaction.status,
              financialTransactionStatus.enum.posted,
            ),
            eq(allocation.purchaseId, purchaseId),
            eq(allocation.amountMinor, financialTransaction.amount),
            liveSettlementAllocationWhere,
          ),
        );
      return settled.length > 0;
    }
    case "purchase":
    case "product":
      return (
        (await q.$count(
          purchase,
          and(
            eq(purchase.id, purchaseId),
            eq(
              purchase.shortcode,
              target.entity === "product" ? target.purchaseId : target.id,
            ),
            notDeleted(purchase),
            target.entity === "product"
              ? purchaseProductShortcodeWhere(target.id)
              : undefined,
          ),
        )) > 0
      );
    case "expense":
      return (
        (await q.$count(
          expense,
          and(
            eq(expense.shortcode, target.id),
            eq(expense.purchaseId, purchaseId),
            notDeleted(expense),
          ),
        )) > 0
      );
  }
}

export async function readReceiptRepairResult(
  db: Database,
  child: Pick<
    typeof run.$inferSelect,
    "id" | "shortcode" | "status" | "parentRunId" | "ledgerPartyId"
  >,
  emailId: EmailShortcode,
): Promise<z.output<typeof investigationMailAcquireResult>> {
  const q = getDb(db);
  const runId = parseShortcodeFor("run", child.shortcode);
  const [completed] = await q
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, child.id),
        eq(runOperation.kind, "commit_purchase_import"),
        eq(runOperation.state, "completed"),
      ),
    )
    .limit(1);
  const recorded = recordedReceiptRepair.safeParse(completed?.result).data;
  const item = recorded?.items[0];
  if (
    item?.purchaseId &&
    item.outcome !== "conflict" &&
    child.parentRunId &&
    child.ledgerPartyId
  ) {
    const { repairUndo } = recorded!;
    const [booked] = await q
      .select({ id: purchase.id, input: run.input })
      .from(purchase)
      .innerJoin(
        sourceOrderObservation,
        eq(sourceOrderObservation.purchaseId, purchase.id),
      )
      .innerJoin(email, eq(email.id, sourceOrderObservation.emailId))
      .innerJoin(run, eq(run.id, child.parentRunId))
      .where(
        and(
          eq(purchase.shortcode, item.purchaseId),
          eq(
            purchase.lifecycleDisposition,
            purchaseLifecycleDisposition.enum.active,
          ),
          notDeleted(purchase),
          eq(sourceOrderObservation.id, repairUndo.observationId),
          eq(
            sourceOrderObservation.ledgerPartyId,
            repairUndo.purchaserPartyId ?? child.ledgerPartyId,
          ),
          eq(sourceOrderObservation.checksum, repairUndo.checksum),
          eq(email.id, parseEntityId("email", repairUndo.emailId)),
          eq(email.shortcode, emailId),
          eq(email.checksum, repairUndo.checksum),
          notDeleted(email),
          sql`EXISTS (
            SELECT FROM ${emailLinkDecisionsForEmailSql(sql`${sourceOrderObservation.emailId}`)} linked
            WHERE linked."purchaseId" = ${purchase.id}
              AND linked."evidenceChecksum" = ${sourceOrderObservation.checksum}
              AND linked.active
              AND linked.decision = ${emailPurchaseLinkState.enum.linked}
          )`,
          exists(
            q
              .select({ id: expense.id })
              .from(expense)
              .where(
                and(
                  eq(expense.purchaseId, purchase.id),
                  notDeleted(expense),
                  isNotNull(expense.cost),
                ),
              ),
          ),
        ),
      );
    const input = purchaseRepairRunInput.safeParse(booked?.input).data;
    if (
      booked &&
      input?.targetKind === "investigation" &&
      (await targetHasPurchase(db, input.investigation.target, booked.id))
    )
      return {
        status: "import_verified",
        emailId,
        runId,
        purchaseId: item.purchaseId,
      };
  }
  if (!completed && ACTIVE_RUN_STATUSES.some((value) => value === child.status))
    return { status: "import_pending", emailId, runId };
  return {
    status: "import_unresolved",
    emailId,
    runId,
    reason: "The Mail Run has no verified booking and target link.",
  };
}
