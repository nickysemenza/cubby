import { runEntityId } from "@cubby/schemas/identifiers";
import type { CubbyMcpMutationAction } from "@cubby/schemas/mcp-tools";
import { purchaseImportRunExecution } from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/shared/sha256";
import { eq } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { PiEvidenceHold } from "~/server/db/pi-write-context";
import { run as runTable } from "~/server/db/schema";
import {
  completeOperation,
  failOperation,
  insertOperation,
  readOperation,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
import type { Principal, RunDelegation } from "~/server/http/authenticate";
import { selectOperationContext } from "~/server/http/request-context";
import { householdWrite } from "~/server/kernel/gate";

/**
 * Writers that enforce the purchase agent's run protocol themselves (stable
 * operation ids, replay, target checks) and so run without the
 * generic replay wrapper. Batch actions govern each item the same way.
 */
const SELF_GOVERNED_ACTIONS = new Set<string>([
  "purchase_import.mail_search",
  "purchase_import.mail_resolve",
  "purchase_import.prepare",
  "purchase_import.commit",
  "run.propose_groups",
  "run.commit_group",
] satisfies CubbyMcpMutationAction[]);

export const purchaseAgentSelfGoverned = (action: string) =>
  SELF_GOVERNED_ACTIONS.has(action);

const purchaseAgentArguments = z.json();
/**
 * Run one delegated write in a single transaction under the same principal.
 * Kernel units inside it nest as savepoints. Pass intents commit with the
 * writes; queue wakes and storage deletes wait for this commit
 * (`runAfterCommit`). Recipe costing is rebound to the transaction: a
 * pool-bound stale mark on a Recipe row this transaction locked would wait on
 * it forever. The transactional principal carries no budget: a deadline must
 * answer outside the transaction, never roll it back under running work.
 */
export async function inPurchaseAgentTransaction<T>(
  principal: Principal,
  run: (transactional: Principal, db: Database) => Promise<T>,
): Promise<T> {
  const selected = await selectOperationContext(principal.context, "strong");
  return householdWrite(
    selected.db,
    async (transactionDb) =>
      run(
        {
          ...principal,
          budget: null,
          context: {
            ...selected,
            db: transactionDb,
            services: {
              ...selected.services,
              recipeCosting:
                selected.services.recipeCosting.bindTo(transactionDb),
            },
          },
        },
        transactionDb,
      ),
    { mode: "background" },
  );
}

export async function executePurchaseAgentMutation<T>(input: {
  principal: Principal;
  delegation: RunDelegation;
  toolName: string;
  args: unknown;
  execution: z.infer<typeof purchaseImportRunExecution>;
  run: (transactional: Principal) => Promise<T>;
}): Promise<T> {
  const actor = input.principal.context.actorContext;
  const args = {
    toolName: input.toolName,
    params: purchaseAgentArguments.parse(input.args),
  };
  const argsFingerprint = await sha256Hex(JSON.stringify(args));
  const [run] = await getDb(input.principal.context.db)
    .select({
      id: runTable.id,
      actorUserId: runTable.actorUserId,
      status: runTable.status,
    })
    .from(runTable)
    .where(eq(runTable.id, runEntityId.parse(input.delegation.runId)))
    .limit(1);
  // The envelope names the run by its private id, the same value the
  // delegation token was minted for; the public code is never trusted here.
  if (
    !run ||
    run.id !== input.execution.runId ||
    run.actorUserId !== actor.userId
  )
    throw new Error(
      "Purchase-agent run execution does not match its delegation",
    );
  const operationKey = {
    runId: run.id,
    operationId: input.execution.operationId,
  };
  const outcome = await inPurchaseAgentTransaction<
    { value: T } | { refusal: string }
  >(input.principal, async (transactional, transactionDb) => {
    const database = getDb(transactionDb);
    // Serialize replay with cancellation and other attempts before any write.
    const [lockedRun] = await database
      .select({ status: runTable.status, retiredAt: runTable.retiredAt })
      .from(runTable)
      .where(eq(runTable.id, run.id))
      .limit(1)
      .for("update");
    const operation = await readOperation(database, operationKey, {
      forUpdate: true,
    });
    if (operation) {
      if (
        operation.inputFingerprint !== argsFingerprint ||
        operation.kind !== `mcp:${input.toolName}`
      )
        throw createAppError(
          "RUN_OPERATION_REPLAY_CONFLICT",
          "Operation id was replayed with different input. Reuse it only for the exact original request, or choose a new operation id for a changed request.",
        );
      if (operation.state === "completed") {
        // SAFETY: the same tool, stable operation ID and exact arguments own this result.
        return { value: operation.result as T };
      }
      throw new Error(
        operation.state === "failed"
          ? `Operation ${operationKey.operationId} failed and cannot be replayed; re-issue it under a new operation id: ${operation.error ?? "no error recorded"}`
          : "Mutation outcome is uncertain; inspect operation status",
      );
    }
    // Completed operations are read-only replays even after the Run stops.
    if (lockedRun?.retiredAt || !lockedRun || lockedRun.status !== "running")
      throw new Error(`Purchase-agent run is fenced in ${lockedRun?.status}`);
    await insertOperation(database, {
      ...operationKey,
      kind: `mcp:${input.toolName}`,
      inputFingerprint: argsFingerprint,
      executor: {
        kind: "cloud",
        name: actor.agentId ?? actor.userId,
        deviceId: null,
        platform: "cloud",
        appVersion: null,
        osVersion: null,
      },
    });
    try {
      const result = await input.run(transactional);
      await completeOperation(database, operationKey, result);
      return { value: result };
    } catch (error) {
      if (!(error instanceof PiEvidenceHold)) throw error;
      // The admission check raised this before a domain write. The Email and
      // its claim are still locked. Commit the member hold with the refusal.
      const { resolveMail } =
        await import("~/server/domains/purchase-import/operations/mail-tool");
      await resolveMail(
        transactionDb,
        {
          ...error.source,
          disposition: {
            kind: "unresolved",
            category: error.category,
            reason: error.message,
          },
        },
        actor,
      );
      await failOperation(database, operationKey, error.message);
      return { refusal: error.message };
    }
  });
  if ("refusal" in outcome)
    throw createAppError("MACHINERY_DECISION_NOT_OFFERED", outcome.refusal);
  return outcome.value;
}
