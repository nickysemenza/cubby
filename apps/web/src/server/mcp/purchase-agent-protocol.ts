import { runEntityId } from "@cubby/schemas/identifiers";
import { PRIVATE_REPAIR_WRITES } from "@cubby/schemas/import-run-agent";
import type { CubbyMcpMutationAction } from "@cubby/schemas/mcp-tools";
import { purchaseImportRunExecution } from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { withRetriedMoneyLock } from "~/server/db/money-lock";
import { PiEvidenceHold } from "~/server/db/pi-write-context";
import { run as runTable } from "~/server/db/schema";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";
import {
  isEntityKernelEntity,
  loadPurchaseAgentProtocolHooks,
  preloadEntityRuntime,
} from "~/server/entity-kernel/plugins";
import { createAppError } from "~/server/errors/app-error";
import type { Principal, RunDelegation } from "~/server/http/authenticate";
import { bindWriteContext } from "~/server/http/request-context";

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
  ...PRIVATE_REPAIR_WRITES.map((name) => `run.${name}` as const),
] satisfies CubbyMcpMutationAction[]);

export const purchaseAgentSelfGoverned = (action: string) =>
  SELF_GOVERNED_ACTIONS.has(action);

const purchaseAgentArguments = z.json();
const preloadEntityArg = z.object({
  entity: z.string().min(1).optional(),
  action: z.string().min(1).optional(),
});
const preloadBatchItemArg = z.object({
  item: preloadEntityArg,
});
const RELATION_TOOL_ACTIONS = new Set([
  "entity.link",
  "entity.unlink",
  "purchase.attach_products",
]);

function preloadTargetsForDelegatedTool(
  toolName: string,
  rawArgs: unknown,
  explicitEntities?: readonly string[],
): { entities: EntityKernelEntity[]; relations: boolean } {
  const candidates = new Set<string>(explicitEntities ?? []);
  const direct = preloadEntityArg.safeParse(rawArgs).data;
  const nested = preloadBatchItemArg.safeParse(rawArgs).data?.item;
  if (direct?.entity) candidates.add(direct.entity);
  if (nested?.entity) candidates.add(nested.entity);
  const dot = toolName.indexOf(".");
  if (dot > 0) {
    const prefix = toolName.slice(0, dot);
    const camel = prefix.replace(/_([a-z])/gu, (_, ch: string) =>
      ch.toUpperCase(),
    );
    candidates.add(prefix);
    candidates.add(camel);
  }
  if (toolName === "product.create_with_inventory") {
    candidates.add("product");
    candidates.add("inventory");
  }
  if (toolName === "ingredient.resolve") {
    candidates.add("ingredient");
    candidates.add("product");
  }
  if (toolName.startsWith("spending_classification.")) {
    candidates.add("product");
    candidates.add("purchase");
    candidates.add("expense");
    candidates.add("spendingCategory");
  }
  if (toolName.startsWith("finance_")) {
    candidates.add("expense");
    candidates.add("purchase");
  }
  const entities = [...candidates].filter(isEntityKernelEntity);
  const action = direct?.action ?? nested?.action;
  const relations =
    RELATION_TOOL_ACTIONS.has(toolName) ||
    action === "attach" ||
    action === "detach" ||
    action === "listRelation";
  return { entities, relations };
}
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
  const selected = principal.context;
  return withRetriedMoneyLock(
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
    options,
  );
}

export async function executePurchaseAgentMutation<T>(input: {
  principal: Principal;
  delegation: RunDelegation;
  toolName: string;
  args: unknown;
  execution: z.infer<typeof purchaseImportRunExecution>;
  /** Target entity names to warm before opening the delegated transaction. */
  preloadEntities?: readonly string[];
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
      const { prepareShipmentEvidenceCapture } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- shipment evidence capture loads only for delegated shipments.record calls.
        await import("~/domains/shipment/server/repo/evidence");
      await prepareShipmentEvidenceCapture(
        input.principal.context.db,
        input.args,
        actor,
      );
    }
  }
  // Warm entity bindings/operations before acquiring the delegated money lock
  // so no first-time dynamic import runs while holding a transaction lock.
  const preload = preloadTargetsForDelegatedTool(
    input.toolName,
    input.args,
    input.preloadEntities,
  );
  if (preload.entities.length > 0 || preload.relations) {
    await preloadEntityRuntime(preload.entities, {
      relations: preload.relations,
    });
  }
  const outcome = await inPurchaseAgentTransaction(input.principal, apply);
  if ("refusal" in outcome)
    throw createAppError("MACHINERY_DECISION_NOT_OFFERED", outcome.refusal);
  return outcome.value;
}
