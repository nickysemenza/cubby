import { buildActorContext } from "@cubby/schemas/context";
import type { UserId } from "@cubby/schemas/identifiers";
import type {
  MessageIntakeDomain,
  MessageIntakeEntityRef,
  MessageIntakeParserStage,
  RetryMessageIntakeOut,
} from "@cubby/schemas/message-intake";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import {
  importToastReceipt,
  type ToastReceiptDeps,
} from "~/domains/message-intake/server/operations/toast-receipt-handler";
import {
  lockQueuedReceipt,
  readReceipt,
  updateReceipt,
  type MessageIntakeReceiptRow,
} from "~/domains/message-intake/server/repo/receipt-queries";
import {
  classifyMessage,
  hasDeliveryCue,
  isVerificationCodeText,
} from "~/domains/message-intake/server/repo/safety-filter";
import { parseSmsShipment } from "~/domains/message-intake/server/repo/sms-shipment-parser";
import { extractSmsShipmentWithLlm } from "~/domains/message-intake/server/service/llm-extractors";
import {
  recordSmsShipment,
  type HandlerOutcome,
} from "~/domains/message-intake/server/service/shipment-handler";
import type { Database } from "~/server/db";
import {
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createLogger } from "~/server/observability/log";
import { enqueueBackgroundJob } from "~/server/worker/background-jobs";

const log = createLogger("message-intake");

export type MessageIntakeDeps = ToastReceiptDeps & {
  enqueue?: typeof enqueueBackgroundJob;
  now?: () => Date;
};

/**
 * Settle a receipt with its outcome. The body is cleared from
 * `pendingContent`; only an unmatched or failed domain text keeps a snippet
 * for review, and an ignored text keeps none.
 */
export async function settleReceipt(
  db: Database,
  receipt: Pick<MessageIntakeReceiptRow, "id">,
  content: string,
  outcome: HandlerOutcome,
  stage: {
    domain: MessageIntakeDomain | null;
    parserStage: MessageIntakeParserStage | null;
  },
  now = new Date(),
) {
  const entityRefs: MessageIntakeEntityRef[] =
    outcome.status === "recorded"
      ? outcome.entityRefs
      : outcome.status === "unmatched"
        ? outcome.candidates
        : [];
  const keepsSnippet =
    stage.domain !== null &&
    (outcome.status === "unmatched" || outcome.status === "failed");
  return updateReceipt(db, receipt.id, {
    status: outcome.status,
    domain: stage.domain,
    parserStage: stage.parserStage,
    entityRefsJson: entityRefs,
    summary: outcome.summary,
    error: outcome.status === "failed" ? outcome.error : null,
    pendingContent: null,
    retainedSnippet: keepsSnippet ? content : null,
    completedAt: now,
  });
}

/** Read a shipment text the deterministic parser missed, through the verified model. */
async function shipmentByModel(
  db: Database,
  receipt: MessageIntakeReceiptRow,
  content: string,
  deps: MessageIntakeDeps,
  now: Date,
): Promise<HandlerOutcome> {
  // SAFETY: the receipt row stores the authenticated member's user id, written by imports.ingestMessage.
  const actor = buildActorContext(receipt.userId as UserId, "system");
  const reading = await extractSmsShipmentWithLlm(
    db,
    actor,
    { content, receivedAt: receipt.receivedAt.toISOString() },
    deps.extractors,
  );
  if (reading.outcome === "ignored")
    return { status: "ignored", summary: reading.detail };
  if (reading.outcome === "rejected")
    return {
      status: "failed",
      error: reading.detail,
      summary: "Model reading did not match the message.",
    };
  return recordSmsShipment(
    db,
    {
      userId: receipt.userId,
      externalKey: receipt.externalKey,
      sender: receipt.sender,
      receivedAt: receipt.receivedAt.toISOString(),
      content,
    },
    reading.parse,
    now,
  );
}

/**
 * The `message_intake_process` worker: one queued receipt through its domain
 * handler. Only the receipt id rides the queue; the body is read from the
 * receipt and cleared once it settles. A settled receipt is never re-run.
 */
export async function processMessageIntakeJob(
  db: Database,
  receiptId: string,
  deps: MessageIntakeDeps = {},
): Promise<MessageIntakeReceiptRow | null> {
  return withTransactionDatabase(db, async (tx) => {
    const receipt = await lockQueuedReceipt(tx, receiptId);
    if (!receipt?.pendingContent) return readReceipt(tx, receiptId);
    return processClaimedReceipt(tx, receipt, receipt.pendingContent, deps);
  });
}

async function processClaimedReceipt(
  db: Database,
  receipt: MessageIntakeReceiptRow,
  content: string,
  deps: MessageIntakeDeps,
) {
  const now = deps.now?.() ?? new Date();
  const kind = isVerificationCodeText(content)
    ? "verification_code"
    : (receipt.domain ?? classifyMessage(content).kind);
  const prepareSettlement = async (): Promise<
    [Parameters<typeof settleReceipt>[3], Parameters<typeof settleReceipt>[4]]
  > => {
    try {
      return await withTransactionDatabase(db, async (handlerDb) => {
        if (kind === "receipt") {
          const outcome = await importToastReceipt(
            handlerDb,
            {
              userId: receipt.userId,
              ledgerPartyId: receipt.ledgerPartyId,
              externalKey: receipt.externalKey,
              sender: receipt.sender,
              receivedAt: receipt.receivedAt.toISOString(),
              content,
            },
            deps,
          );
          return [
            outcome,
            { domain: "receipt", parserStage: outcome.parserStage },
          ];
        }
        if (kind === "shipment") {
          const parse = parseSmsShipment({
            content,
            receivedAt: receipt.receivedAt.toISOString(),
          });
          if (!parse && !hasDeliveryCue(content))
            return [
              { status: "ignored", summary: "No delivery wording to read." },
              { domain: null, parserStage: null },
            ];
          const outcome = parse
            ? await recordSmsShipment(
                handlerDb,
                {
                  userId: receipt.userId,
                  externalKey: receipt.externalKey,
                  sender: receipt.sender,
                  receivedAt: receipt.receivedAt.toISOString(),
                  content,
                },
                parse,
                now,
              )
            : await shipmentByModel(handlerDb, receipt, content, deps, now);
          return [
            outcome,
            {
              domain: outcome.status === "ignored" ? null : "shipment",
              parserStage: parse ? "deterministic" : "llm",
            },
          ];
        }
        return [
          { status: "ignored", summary: "No delivery or receipt cue." },
          { domain: null, parserStage: null },
        ];
      });
    } catch (error) {
      log.warn("message intake failed", {
        receiptId: receipt.id,
        error: getErrorMessage(error),
      });
      return [
        {
          status: "failed",
          error: getErrorMessage(error).slice(0, 1000),
          summary: "Message intake failed.",
        },
        {
          domain: kind === "receipt" ? "receipt" : "shipment",
          parserStage: null,
        },
      ];
    }
  };

  const [outcome, stage] = await prepareSettlement();
  const settled = await settleReceipt(
    db,
    receipt,
    content,
    outcome,
    stage,
    now,
  );
  if (outcome.status === "recorded" && outcome.registerWithParcel && settled) {
    const shipmentCodes = outcome.entityRefs
      .filter((ref) => ref.entity === "shipment")
      .map((ref) => ref.id);
    await runAfterCommit(db, async (committedDb) => {
      try {
        const ids = await resolveAllOrThrow(
          committedDb,
          "shipment",
          shipmentCodes,
        );
        const enqueue = deps.enqueue ?? enqueueBackgroundJob;
        for (const shipmentId of ids)
          await enqueue({
            version: 4,
            kind: "parcel_register_shipment",
            shipmentId,
          });
      } catch (error) {
        // Regular Parcel sync discovers eligible unregistered Shipments.
        log.warn(
          "shipment recorded before Parcel registration could be queued",
          {
            shipmentCodes,
            error: getErrorMessage(error),
          },
        );
      }
    });
  }
  return settled;
}

/** Hand a queued receipt to the worker; without a queue (local dev) it runs now. */
export async function dispatchMessageIntake(
  db: Database,
  receiptId: string,
  deps: MessageIntakeDeps = {},
) {
  let queued: boolean;
  try {
    queued = await (deps.enqueue ?? enqueueBackgroundJob)({
      version: 4,
      kind: "message_intake_process",
      receiptId,
    });
  } catch (error) {
    // A send can be accepted before the caller sees an error. Leave the
    // original body claimable by either that delivery or an explicit retry.
    throw new Error(
      `Could not queue message intake receipt ${receiptId}. Retry this receipt. ${getErrorMessage(error)}`,
      { cause: error },
    );
  }
  return queued ? null : processMessageIntakeJob(db, receiptId, deps);
}

/** Retry an unsettled queue handoff or re-queue a receipt from retained text. */
export async function retryMessageIntake(
  db: Database,
  receiptId: string,
  deps: MessageIntakeDeps = {},
): Promise<RetryMessageIntakeOut> {
  const receipt = await readReceipt(db, receiptId);
  if (!receipt)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "No such message intake receipt.",
    );
  if (receipt.status !== "queued" || !receipt.pendingContent) {
    if (
      (receipt.status !== "failed" && receipt.status !== "unmatched") ||
      !receipt.retainedSnippet
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Only a queued, failed or unmatched receipt with its text can be retried.",
      );
    const requeued = await updateReceipt(
      db,
      receipt.id,
      {
        status: "queued",
        pendingContent: receipt.retainedSnippet,
        retainedSnippet: null,
        error: null,
        completedAt: null,
      },
      receipt.status,
    );
    if (!requeued) {
      const current = await readReceipt(db, receipt.id);
      if (current) return { receiptId: current.id, status: current.status };
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "No such message intake receipt.",
      );
    }
  }
  const settled = await dispatchMessageIntake(db, receipt.id, deps);
  return { receiptId: receipt.id, status: settled?.status ?? "queued" };
}
