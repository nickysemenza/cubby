import { runEntityId } from "@cubby/schemas/identifiers";
import { imageAttachExistingOutput } from "@cubby/schemas/image";
import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import type { CubbyMcpMutationAction } from "@cubby/schemas/mcp-tools";
import { purchaseImportRunExecution } from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/shared/sha256";
import { eq } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import {
  PiCohortEvidenceWait,
  PiEvidenceHold,
} from "~/server/db/pi-write-context";
import { run as runTable, entityIdentity } from "~/server/db/schema";
import {
  completeOperation,
  failOperation,
  insertOperation,
  readOperation,
  setOperationResult,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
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
  "purchase_import.prepare",
  "purchase_import.commit",
  "run.propose_groups",
  "run.commit_group",
] satisfies CubbyMcpMutationAction[]);

export const purchaseAgentSelfGoverned = (action: string) =>
  SELF_GOVERNED_ACTIONS.has(action);

/** The failed write has rolled back. Count its typed refusal once per logical request. */
export async function recordCohortRefusal(
  principal: Principal,
  action: string,
  args: AgentToolArguments,
  reason: string,
) {
  const delegation = principal.delegation;
  if (!delegation?.generation) return;
  const db = getDb(principal.context.db);
  const [owner] = await db
    .select({
      purpose: runTable.purpose,
      user: runTable.actorUserId,
      generation: runTable.dispatchEventId,
    })
    .from(runTable)
    .where(eq(runTable.id, runEntityId.parse(delegation.runId)));
  if (
    owner?.purpose !== "agent_work" ||
    owner.user !== principal.context.actorContext.userId ||
    owner.generation !== delegation.generation
  )
    return;
  const fingerprint = await sha256Hex(
    JSON.stringify([delegation.generation, action, args, reason]),
  );
  await insertOperation(
    db,
    {
      runId: runEntityId.parse(delegation.runId),
      operationId: `refusal:${fingerprint}`,
      kind: "cohort_refusal",
      state: "failed",
      inputFingerprint: fingerprint,
      error: reason,
    },
    { ifAbsent: true },
  );
}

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
          context: bindWriteContext(selected, transactionDb),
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
        const targets = new Set(
          merge && merge.success
            ? [merge.data.keepId, ...merge.data.deletedIds]
            : target
              ? [target]
              : [],
        );
        if (
          input.toolName === "entity.update" ||
          input.toolName === "entity.commands"
        ) {
          const updated = z
            .object({
              action: z.literal("update"),
              item: z.object({ id: z.string() }),
            })
            .safeParse(result);
          if (updated.success) targets.add(updated.data.item.id);
        }
        if (input.toolName === "entity.bulkUpdate") {
          const updated = z
            .object({
              updatedReferences: z.array(z.object({ id: z.string() })),
            })
            .parse(result);
          for (const row of updated.updatedReferences) targets.add(row.id);
        }
        if (
          input.toolName === "activity.resolve_arrived_findings" &&
          z.object({ resolved: z.number().positive() }).safeParse(result)
            .success
        )
          targets.add(
            z.object({ purchaseId: z.string() }).parse(input.args).purchaseId,
          );
        // Each of these scoped writers requires a real change under the same
        // gate. Assignment completion separately checks for remaining work.
        if (input.toolName === "data_exception.set_exception")
          targets.add(
            z.object({ entityId: z.string() }).parse(input.args).entityId,
          );
        if (input.toolName === "ai.apply_finance_category_suggestion")
          targets.add(
            z
              .object({ entity: z.literal("expense"), entityId: z.string() })
              .parse(result).entityId,
          );
        if (input.toolName === "entity.confirm_ownership")
          targets.add(
            z.object({ entries: z.tuple([z.string()]) }).parse(result)
              .entries[0],
          );
        if (input.toolName === "shipments.associate")
          targets.add(
            z.object({ shipmentId: z.string() }).parse(result).shipmentId,
          );
        if (input.toolName === "image.attach_existing") {
          const attached = imageAttachExistingOutput.parse(result);
          if (!attached.reused) targets.add(attached.targetId);
        }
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
        const { publishCohortWait } =
          await import("~/server/domains/run/repo/run-finding");
        const finding = await publishCohortWait(
          transactionDb,
          run.id,
          run.party,
          error.message,
          error.message,
        );
        await setOperationResult(database, operationKey, {
          createdEvidenceWait: finding.created,
        });
        await failOperation(database, operationKey, error.message);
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
  });
  if ("refusal" in outcome)
    throw createAppError("MACHINERY_DECISION_NOT_OFFERED", outcome.refusal);
  return outcome.value;
}
