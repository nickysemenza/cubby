import { runEntityId } from "@cubby/schemas/identifiers";
import type { CubbyMcpMutationAction } from "@cubby/schemas/mcp-tools";
import { purchaseImportRunExecution } from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/shared/sha256";
import { createLogger } from "@cubby/worker-tracing";
import { eq } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import {
  boundTransaction,
  getDb,
  withTransactionDatabase,
  runAfterCommit,
} from "~/server/db/helpers/core";
import {
  PiCohortEvidenceWait,
  type PiWriteScope,
  PiEvidenceHold,
  setPiWriteBudget,
  withPiWriteScope,
} from "~/server/db/pi-write-context";
import { run as runTable, entityIdentity } from "~/server/db/schema";
import {
  completeOperation,
  failOperation,
  insertOperation,
  readOperation,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
import {
  isWriteBudgetTimeout,
  translateDatabaseWriteFailure,
} from "~/server/errors/db-errors";
import type { Principal, RunDelegation } from "~/server/http/authenticate";
import {
  bindWriteContext,
  selectOperationContext,
} from "~/server/http/request-context";
import { householdWrite } from "~/server/kernel/gate";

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
  "purchase_import.prepare_reconciliation",
  "purchase_import.commit",
  "run.commit_prepared",
  "product_enrichment.verify_images",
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
  cohort = false,
): Promise<T> {
  const selected = await selectOperationContext(principal.context, "strong");
  return householdWrite(
    selected.db,
    async (transactionDb) => {
      if (cohort) await setPiWriteBudget(transactionDb);
      return run(
        {
          ...principal,
          budget: null,
          context: bindWriteContext(selected, transactionDb),
        },
        transactionDb,
      );
    },
    {
      mode: "queued",
      onAdmissionBusy: (error) => {
        throw createAppError(
          "DATABASE_WRITE_BUSY",
          "Cubby is applying other changes. Retry the unchanged operation with the same operation ID.",
          error,
        );
      },
    },
  ).catch((error: unknown) => {
    throw (
      (isWriteBudgetTimeout(error) && translateDatabaseWriteFailure(error)) ||
      error
    );
  });
}

async function cohortWaitTargets(
  db: Database,
  runId: RunDelegation["runId"],
  args: unknown,
) {
  const request = z
    .object({
      id: z.string().optional(),
      ids: z.array(z.string()).optional(),
      record: z.string().optional(),
      targetId: z.string().optional(),
      transactionId: z.string().optional(),
      runId: z.string().optional(),
      data: z
        .object({
          keepId: z.string().optional(),
          mergeIds: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .parse(args);
  const receipt = await readOperation(getDb(db), {
    runId: runEntityId.parse(runId),
    operationId: "cohort",
  });
  const claim = z
    .object({
      records: z.array(z.string()),
      work: z.array(
        z.object({
          record: z.string(),
          reviewIds: z.array(z.string()).optional(),
        }),
      ),
    })
    .safeParse(receipt?.result);
  if (!claim.success) return [];
  const codes = new Set([
    request.id,
    ...(request.ids ?? []),
    request.record,
    request.targetId,
    request.transactionId,
    request.runId,
    request.data?.keepId,
    ...(request.data?.mergeIds ?? []),
  ]);
  for (const offer of claim.data.work)
    if (offer.reviewIds?.some((id) => codes.has(id))) codes.add(offer.record);
  return claim.data.records.filter((record) => codes.has(record));
}

function cohortPublicationTarget(action: string, output: unknown) {
  if (action === "entity.update")
    return z
      .object({ item: z.object({ id: z.string() }) })
      .parse(purchaseAgentArguments.parse(output)).item.id;
  if (action === "image.attach_existing")
    return z
      .object({ targetId: z.string() })
      .parse(purchaseAgentArguments.parse(output)).targetId;
  return null;
}

export async function executePurchaseAgentMutation<T>(input: {
  principal: Principal;
  delegation: RunDelegation;
  toolName: string;
  args: unknown;
  execution: z.infer<typeof purchaseImportRunExecution>;
  checkImportScope?: (db: Database) => ReturnType<PiWriteScope>;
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
  const splitImport = input.toolName === "run.commit_prepared";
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
  let importResult: { value: T } | { wait: PiCohortEvidenceWait } | undefined;
  if (splitImport) {
    const db = input.principal.context.db;
    const receipt = replay;
    if (!receipt || receipt.state === "started") {
      const checkScope = input.checkImportScope;
      if (!checkScope)
        throw new Error("The delegated import requires its write scope");
      let wait: PiCohortEvidenceWait | undefined;
      try {
        if (!receipt) await checkScope(db);
        const value = await withPiWriteScope(
          async (writeDb) => {
            const inWrite = boundTransaction(writeDb);
            if (!inWrite && !receipt) return;
            let publication: Awaited<ReturnType<PiWriteScope>>;
            try {
              publication = await checkScope(writeDb);
            } catch (error) {
              if (error instanceof PiCohortEvidenceWait) wait = error;
              throw error;
            }
            if (inWrite) {
              // Bind the transport operation id to this payload in the same
              // commit as the import. A redelivery can finish the started receipt.
              const q = getDb(writeDb);
              const owned = await readOperation(q, operationKey, {
                forUpdate: true,
              });
              if (owned) {
                checkReplay(owned);
                if (owned.state !== "started")
                  throw createAppError(
                    "RUN_OPERATION_OUTCOME_UNCERTAIN",
                    "Read back the first operation before retrying.",
                  );
              } else await insertOperation(q, operationRecord);
            }
            return (
              publication &&
              (async (...args: Parameters<typeof publication>) => {
                try {
                  await publication(...args);
                } catch (error) {
                  if (error instanceof PiCohortEvidenceWait) wait = error;
                  throw error;
                }
              })
            );
          },
          () => input.run(input.principal),
          { preparedImport: true },
        );
        importResult = { value };
      } catch (error) {
        // The operation runner normalizes errors, so retain the scope's
        // wait for publication with the MCP receipt.
        if (error instanceof PiCohortEvidenceWait) wait = error;
        if (!wait) throw error;
        importResult = { wait };
      }
    }
  }
  // Calendar verification reads and refreshes the feed Durable Object. Its exact
  // marker and commit receipt fence the remote publication. Keep network time
  // out of the household gate and retain its result across ledger retries.
  let calendarCheck: { value: T } | undefined;
  if (
    run.purpose === "agent_work" &&
    input.toolName === "maintenance.clear_uncertain_write" &&
    !replay
  ) {
    const { executeLeasedOperation } =
      await import("~/server/domains/run/repo/operation");
    calendarCheck = await executeLeasedOperation(
      input.principal.context.db,
      {
        runId: run.id,
        operationId: `calendar-verify:${await sha256Hex(operationKey.operationId)}`,
        kind: "calendar_verification",
        payload: args,
      },
      async () => ({ value: await input.run(input.principal) }),
    );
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
      .for("update");
    const operation = await readOperation(database, operationKey, {
      forUpdate: true,
    });
    if (operation) {
      checkReplay(operation);
      if (operation.state === "completed") {
        // SAFETY: the same tool, stable operation ID and exact arguments own this result.
        return { value: operation.result as T };
      }
      if (!(splitImport && operation.state === "started" && importResult))
        throw new Error(
          operation.state === "failed"
            ? `Operation ${operationKey.operationId} failed and cannot be replayed; re-issue it under a new operation id: ${operation.error ?? "no error recorded"}`
            : "Mutation outcome is uncertain; inspect operation status",
        );
    }
    // A completed import can publish its receipt even if the cohort stopped
    // between the two commits. New writes still require a live claim.
    const committedImport = importResult && "value" in importResult;
    if (
      !committedImport &&
      (lockedRun?.retiredAt || !lockedRun || lockedRun.status !== "running")
    )
      throw new Error(`Purchase-agent run is fenced in ${lockedRun?.status}`);
    if (splitImport && !importResult)
      throw createAppError(
        "RUN_OPERATION_OUTCOME_UNCERTAIN",
        "Read back the first operation before retrying.",
      );
    if (!operation) await insertOperation(database, operationRecord);
    try {
      if (calendarCheck) {
        const { assertPiWriteScope } = await import("./pi-write-scope");
        await assertPiWriteScope(
          transactionDb,
          input.delegation,
          input.toolName,
          z.looseObject({}).parse(input.args),
        );
      }
      if (importResult && "wait" in importResult) throw importResult.wait;
      const result = importResult
        ? importResult.value
        : calendarCheck
          ? calendarCheck.value
          : await withTransactionDatabase(transactionDb, (writeDb) =>
              input.run({
                ...transactional,
                context: bindWriteContext(transactional.context, writeDb),
              }),
            );
      if (run.purpose === "agent_work") {
        const calendar = input.toolName === "maintenance.clear_uncertain_write";
        if (calendar) {
          const wait = z
            .object({ cleared: z.literal(false), waitingFor: z.string() })
            .safeParse(result);
          if (wait.success)
            throw new PiCohortEvidenceWait(wait.data.waitingFor);
        }
        const decision =
          input.toolName === "machinery.decide" &&
          z
            .union([
              z.object({
                decisions: z.array(z.object({ id: z.string() })).min(1),
              }),
              z.object({ notice: z.literal("Group answer saved.") }),
            ])
            .safeParse(result).success;
        const imported =
          input.toolName === "run.commit_prepared" &&
          z
            .object({
              items: z
                .array(
                  z.object({
                    outcome: z.enum(["created", "updated", "replayed"]),
                  }),
                )
                .min(1),
            })
            .safeParse(result).success;
        const settlement =
          (input.toolName === "finance.converge" &&
            z.object({ status: z.literal("applied") }).safeParse(result)
              .success) ||
          (input.toolName === "finance.allocate_settlement" &&
            z
              .object({ allocations: z.array(z.unknown()).length(1) })
              .safeParse(result).success);
        const target =
          calendar &&
          z.object({ cleared: z.literal(true) }).safeParse(result).success
            ? z.object({ record: z.string() }).parse(input.args).record
            : settlement
              ? z.object({ transactionId: z.string() }).parse(input.args)
                  .transactionId
              : decision
                ? z.object({ id: z.string() }).parse(input.args).id
                : imported
                  ? z.object({ runId: z.string() }).parse(input.args).runId
                  : null;
        const merge =
          input.toolName === "entity.merge" &&
          z
            .object({
              keepId: z.string(),
              deletedIds: z.array(z.string()).length(1),
              merged: z.literal(1),
            })
            .safeParse(result);
        const publicationTarget =
          target ?? cohortPublicationTarget(input.toolName, result);
        const targets =
          merge && merge.success
            ? [merge.data.keepId, ...merge.data.deletedIds]
            : publicationTarget
              ? [publicationTarget]
              : [];
        for (const code of targets) {
          const [record] = await database
            .select({ id: entityIdentity.id, entity: entityIdentity.kind })
            .from(entityIdentity)
            .where(eq(entityIdentity.shortcode, code))
            .limit(1);
          if (!record)
            throw new Error(
              "The assigned record changed while publishing its outcome",
            );
          await insertOperation(
            database,
            {
              runId: run.id,
              operationId: `outcome:${argsFingerprint}:${record.id}`,
              kind: "member_session_evidence",
              inputFingerprint: argsFingerprint,
              state: "completed",
              result: {
                operationId: operationKey.operationId,
                target: {
                  entityId: record.id,
                  entityKind: record.entity,
                  state: "completed",
                },
              },
            },
            { ifAbsent: true },
          );
        }
      }
      await completeOperation(database, operationKey, result);
      return { value: result };
    } catch (error) {
      if (
        error instanceof PiCohortEvidenceWait &&
        run.purpose === "agent_work" &&
        run.party
      ) {
        await failOperation(database, operationKey, error.message, {
          recordWait: {
            generation: input.delegation.generation,
            records: await cohortWaitTargets(
              transactionDb,
              input.delegation.runId,
              input.args,
            ),
            reason: error.message,
          },
        });
        return { refusal: error.message };
      }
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
  };
  const outcome = await inPurchaseAgentTransaction(
    input.principal,
    apply,
    run.purpose === "agent_work",
  );
  if ("refusal" in outcome)
    throw createAppError("MACHINERY_DECISION_NOT_OFFERED", outcome.refusal);
  if (run.purpose === "agent_work" && run.party && run.actorUserId) {
    const { settleCohortReceipts } =
      await import("~/server/domains/run/operations/agent-work");
    await runAfterCommit(input.principal.context.db, async (db) => {
      try {
        await settleCohortReceipts(db, run.id);
      } catch (error) {
        createLogger("agent-work").warn(
          "Committed outcome awaits cohort completion",
          { error, runId: run.id },
        );
      }
    });
  }
  return outcome.value;
}
