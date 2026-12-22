import { runEntityId } from "@cubby/schemas/identifiers";
import { PURCHASE_REPAIR_WRITES } from "@cubby/schemas/import-run-agent";
import type { CubbyMcpMutationAction } from "@cubby/schemas/mcp-tools";
import { purchaseImportRunExecution } from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { prepareShipmentEvidenceCapture } from "~/domains/shipment/server/repo/evidence";
import { sleep } from "~/lib/retry";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { PiEvidenceHold } from "~/server/db/pi-write-context";
import { run as runTable } from "~/server/db/schema";
import { loadPurchaseAgentProtocolHooks } from "~/server/entity-kernel/plugins";
import { createAppError } from "~/server/errors/app-error";
import {
  canRetryGateRefusal,
  translateDatabaseWriteFailure,
  withDatabaseWriteOutcome,
} from "~/server/errors/db-errors";
import type { Principal, RunDelegation } from "~/server/http/authenticate";
import {
  bindWriteContext,
  selectOperationContext,
} from "~/server/http/request-context";

/**
 * Writers that enforce the purchase agent's run protocol themselves (stable
 * operation ids, replay, target checks) and so run without the
 * generic replay wrapper. Batch actions govern each item the same way.
 */
const SELF_GOVERNED_ACTIONS = new Set<string>([
  "purchase_import.mail_search",
  "purchase_import.mail_resolve",
  "purchase_import.classify_mail",
  "purchase_import.prepare",
  "purchase_import.commit",
  "product_enrichment.verify_images",
  "run.propose_groups",
  "run.commit_group",
  ...PURCHASE_REPAIR_WRITES.map((name) => `run.${name}` as const),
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
  options: { wait?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const selected = await selectOperationContext(principal.context, "strong");
  const wait = options.wait ?? sleep;
  for (let attempt = 0; ; attempt++) {
    // Each attempt proves its own outcome: a lock refusal before any write SQL
    // rolled back nothing, so the unchanged transaction may run again.
    const outcome = await withDatabaseWriteOutcome(
      async (): Promise<{ done: true; value: T } | { done: false }> => {
        try {
          return {
            done: true,
            value: await withMoneyLock(
              selected.db,
              (transactionDb) =>
                run(
                  {
                    ...principal,
                    budget: null,
                    context: bindWriteContext(selected, transactionDb),
                  },
                  transactionDb,
                ),
              { limits: "queued" },
            ),
          };
        } catch (error) {
          if (
            attempt < GATE_RETRY_DELAYS_MS.length &&
            canRetryGateRefusal(error)
          )
            return { done: false };
          throw translateDatabaseWriteFailure(error) ?? error;
        }
      },
      true,
    );
    if (outcome.done) return outcome.value;
    await wait(
      GATE_RETRY_DELAYS_MS[attempt]! +
        Math.floor(Math.random() * GATE_RETRY_JITTER_MS),
    );
  }
}

/**
 * Waits before re-running a delegated write whose money lock or row lock
 * timed out (`55P03`) before it wrote anything. Background convergence holds
 * `cubby:money` in short chunks, so a few spaced attempts outlast it.
 */
const GATE_RETRY_DELAYS_MS = [400, 1_000, 2_000] as const;
const GATE_RETRY_JITTER_MS = 250;

export async function executePurchaseAgentMutation<T>(input: {
  principal: Principal;
  delegation: RunDelegation;
  toolName: string;
  args: unknown;
  execution: z.infer<typeof purchaseImportRunExecution>;
  /** Scope check run before any unlocked preparation (rechecked inside tx). */
  authorizeBeforePrepare?: () => Promise<void>;
  run: (principal: Principal) => Promise<T>;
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
      purpose: runTable.purpose,
      party: runTable.ledgerPartyId,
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
  const operationKind = `mcp:${input.toolName}`;
  const operationRecord = {
    ...operationKey,
    kind: operationKind,
    inputFingerprint: argsFingerprint,
    executor: {
      kind: "cloud" as const,
      name: actor.agentId ?? actor.userId,
      platform: "cloud" as const,
      deviceId: null,
      osVersion: null,
      appVersion: null,
    },
  };
  const { completeOperation, failOperation, insertOperation, readOperation } =
    await loadPurchaseAgentProtocolHooks();
  const checkReplay = (
    operation: NonNullable<Awaited<ReturnType<typeof readOperation>>>,
  ) => {
    if (
      operation.inputFingerprint !== argsFingerprint ||
      operation.kind !== operationKind
    )
      throw createAppError(
        "RUN_OPERATION_REPLAY_CONFLICT",
        "Operation id was replayed with different input. Reuse it only for the exact original request, or choose a new operation id for a changed request.",
      );
  };
  const replay = await readOperation(
    getDb(input.principal.context.db),
    operationKey,
  );
  if (replay) {
    checkReplay(replay);
    if (replay.state === "completed") {
      // SAFETY: the stable operation id and exact arguments own this output.
      return replay.result as T;
    }
  }
  type WriteOutcome = { value: T } | { refusal: string };
  const apply = async (
    transactional: Principal,
    transactionDb: Database,
  ): Promise<WriteOutcome> => {
    const database = getDb(transactionDb);
    // Serialize replay with cancellation and other attempts before any write.
    const [lockedRun] = await database
      .select({ status: runTable.status, retiredAt: runTable.retiredAt })
      .from(runTable)
      .where(eq(runTable.id, run.id))
      .limit(1)
      // Serializes against status changes without blocking FK-only writers.
      .for("no key update");
    const operation = await readOperation(database, operationKey, {
      forUpdate: true,
    });
    if (operation) {
      checkReplay(operation);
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
    if (!lockedRun || lockedRun.retiredAt || lockedRun.status !== "running")
      throw new Error(`Purchase-agent run is fenced in ${lockedRun?.status}`);
    await insertOperation(database, operationRecord);
    try {
      const result = await withTransactionDatabase(transactionDb, (writeDb) =>
        input.run({
          ...transactional,
          context: bindWriteContext(transactional.context, writeDb),
        }),
      );
      await completeOperation(database, operationKey, result);
      return { value: result };
    } catch (error) {
      if (!(error instanceof PiEvidenceHold)) throw error;
      // The admission check raised this before a domain write. The Email and
      // its claim are still locked. Commit the member hold with the refusal.
      const { resolveMail } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the mail tool loads only to commit an evidence hold.
        await import("~/domains/purchase-import/server/operations/mail-tool");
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
  };
  if (input.toolName === "shipments.record" && run.status === "running") {
    // Verify delegated Run write scope before unlocked R2/key preparation so a
    // refused or superseded operation leaves no side effects. A PiEvidenceHold
    // skips preparation and lets the transactional recheck commit the hold.
    let prepareAuthorized = true;
    if (input.authorizeBeforePrepare) {
      try {
        await input.authorizeBeforePrepare();
      } catch (error) {
        if (error instanceof PiEvidenceHold) prepareAuthorized = false;
        else throw error;
      }
    }
    if (prepareAuthorized) {
      // Its R2 read and upload must not run under the transaction's money lock.
      await prepareShipmentEvidenceCapture(
        input.principal.context.db,
        input.args,
        actor,
      );
    }
  }
  const outcome = await inPurchaseAgentTransaction(input.principal, apply);
  if ("refusal" in outcome)
    throw createAppError("MACHINERY_DECISION_NOT_OFFERED", outcome.refusal);
  return outcome.value;
}
