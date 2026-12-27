import { parseShortcodeFor, runEntityId } from "@cubby/schemas/identifiers";
import type { investigationReceiptWorkInput } from "@cubby/schemas/purchase-agent-services";
import { commitPurchaseImportOut } from "@cubby/schemas/purchase-import";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { z } from "zod";

import type { RunServices } from "~/domains/purchase-agent/server/service/environment";
import { currentInvestigationConnection } from "~/domains/purchase-import/server/repo/gmail/investigation";
import { recordMailAttempt } from "~/domains/purchase-import/server/repo/mail-attempts";
import { assertMailRunMembership } from "~/domains/purchase-import/server/repo/mail-run-membership";
import { finishEmptyMailRun } from "~/domains/purchase-import/server/repo/mail-run-settlement";
import {
  loadReceiptRepairHandoff,
  readReceiptRepairResult,
  receiptRepairRefused,
} from "~/domains/purchase-import/server/repo/receipt-repair-handoff";
import { findReceiptRepairRun } from "~/domains/purchase-import/server/repo/receipt-repair-run";
import { storedInvestigationCandidate } from "~/domains/retailer-capture/server/repo/investigation-receipt";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { loadAgentMcpAuth } from "~/domains/run/server/repo/run-control";
import { readOperation } from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { AppError } from "~/server/errors/app-error";
import type { Principal } from "~/server/http/authenticate";
import { callReceiptImport } from "~/server/mcp/private-repair-read";

const CLAIM_OPERATION = "investigation-receipt-claim";

export async function investigationReceiptWork(
  principal: Principal,
  input: z.output<typeof investigationReceiptWorkInput>,
  signal: AbortSignal,
  services: (childId: string) => Pick<RunServices, "claimNextWork">,
) {
  const { context, delegation } = principal;
  const { db, actorContext } = context;
  if (
    delegation?.scope !== "purchase_repair" ||
    delegation.generation !== input.generation
  )
    throw receiptRepairRefused("The investigation dispatch changed.");
  const parentId = runEntityId.parse(delegation.runId);
  const child = await findReceiptRepairRun(db, parentId);
  const seal = mailResearchRunInput.safeParse(child?.input).data?.receiptRepair;
  if (
    !child?.dispatchEventId ||
    child.deletedAt ||
    child.retiredAt ||
    child.actorUserId !== actorContext.userId ||
    !seal ||
    seal.grantId !== delegation.grantId ||
    seal.generation !== delegation.generation
  )
    throw receiptRepairRefused(
      "Acquire an exact receipt in this repair first.",
    );
  if (child.coordinatorStartedAt)
    throw receiptRepairRefused(
      "The selected receipt already started its Mail coordinator. Review that Run's result before repairing the receipt again.",
    );
  const generation = child.dispatchEventId;
  const candidate = await readOperation(getDb(db), {
    runId: parentId,
    operationId: seal.candidate,
  });
  const original = storedInvestigationCandidate.safeParse(
    candidate?.result,
  ).data;
  if (!original?.acquired)
    throw receiptRepairRefused("The acquired original is unavailable.");

  const emailId = parseShortcodeFor("email", original.acquired.shortcode);
  signal.throwIfAborted();
  if (input.kind === "claim") {
    if (child.status !== "running")
      return readReceiptRepairResult(db, child, emailId);
    try {
      return await services(child.id).claimNextWork({
        operationId: CLAIM_OPERATION,
      });
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        error.reason !== "MAIL_REQUEST_REFUSED"
      )
        throw error;
      return {
        emailId,
        status: "import_unresolved" as const,
        reason: error.message,
      };
    }
  }
  const claim = await readOperation(getDb(db), {
    runId: child.id,
    operationId: CLAIM_OPERATION,
  });
  if (
    claim?.kind !== "claim_next_work" ||
    claim.state !== "completed" ||
    !z.object({ kind: z.literal("email") }).safeParse(claim.result).success
  )
    throw receiptRepairRefused(
      "Acquire and read the receipt before importing it.",
    );

  // Lock the parent first, as parent settlement and cancellation do.
  const authorizeParent = async (tx: Database) => {
    const parent = await loadAgentMcpAuth(tx, parentId, "no key update");
    if (
      parent.status !== "running" ||
      parent.dispatchEventId !== input.generation ||
      parent.ledgerPartyId !== child.ledgerPartyId ||
      parent.deletedAt ||
      parent.retiredAt ||
      !(await findActivePurchaseAgentGrant(
        tx,
        actorContext.userId,
        seal.grantId,
        { lock: true },
      ))
    )
      throw receiptRepairRefused("The investigation is no longer authorized.");
  };
  if (input.kind === "attempt")
    return withTransactionDatabase(db, async (tx) => {
      await authorizeParent(tx);
      return recordMailAttempt(tx, child.id, { ...input.attempt, generation });
    });

  const read = input.args.action === "operation_status";
  const operation = await readOperation(getDb(db), {
    runId: child.id,
    operationId: input.operationId,
  });
  if (
    read &&
    operation &&
    operation.kind !== "prepare_purchase_import" &&
    operation.kind !== "commit_purchase_import"
  )
    throw receiptRepairRefused("Use a preparation or commit operation ID.");
  if (read || operation?.state === "completed") {
    // The writer replays before checking live scope, and booking changes the
    // target revision. Use the verified link and current Gmail grant for replay.
    const result = await readReceiptRepairResult(db, child, emailId);
    if (result.status === "import_verified") {
      const connection = await currentInvestigationConnection(
        { db, userId: actorContext.userId },
        original,
      );
      if (connection.ledgerPartyId !== original.acquired.ledgerPartyId)
        throw receiptRepairRefused("The acquired original changed owners.");
    } else {
      const repair = await loadReceiptRepairHandoff(db, child.id, false);
      if (!repair) throw receiptRepairRefused("The receipt claim changed.");
      await assertMailRunMembership(
        repositoryQueries(db),
        child.id,
        repair.original.orderMailId,
      );
    }
  }
  const response = await callReceiptImport(
    input.tool,
    {
      ...principal,
      context: {
        ...context,
        actorContext: { ...actorContext, runId: child.id, generation },
      },
      delegation: { runId: child.id, grantId: seal.grantId, generation },
    },
    {
      ...input.args,
      _runExecution: {
        runId: child.id,
        generation,
        operationId: input.operationId,
      },
    },
    signal,
    authorizeParent,
  );
  if (
    input.args.action !== "commit" ||
    !("structuredContent" in response) ||
    response.isError
  )
    return response;
  const committed = commitPurchaseImportOut.safeParse(
    response.structuredContent,
  );
  if (!committed.success) return response;
  await finishEmptyMailRun(db, child.id, generation);
  const settled = await findReceiptRepairRun(db, parentId);
  const receiptRepair = await readReceiptRepairResult(
    db,
    settled ?? child,
    emailId,
  );
  return {
    ...response,
    content: [
      ...z.array(z.unknown()).parse(response.content),
      { type: "text", text: JSON.stringify(receiptRepair) },
    ],
    structuredContent: { ...committed.data, receiptRepair },
  };
}
