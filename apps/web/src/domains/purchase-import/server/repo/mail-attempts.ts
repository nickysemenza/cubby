import {
  extractedOrderInput,
  extractionProposalIdentity,
} from "@cubby/schemas/extracted-order";
import {
  runEntityId,
  type LedgerPartyId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  mailAttemptInput,
  mailAttemptResult,
  mailCommitDecisions,
} from "@cubby/schemas/purchase-agent-services";
import { runStatus } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { RETAINED_MAIL_PROVIDERS } from "~/domains/mail/server/repo/retained-mail";
import {
  insertOperation,
  setOperationResult,
} from "~/domains/run/server/repo/run-operation";
import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { requestedRows } from "~/server/db/helpers/requested";
import { email, run, runOperation } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

const fencedOwnerStatuses = runStatus.extract([
  "completed",
  "failed",
  "needs_review",
]).options;
/** One writer call of a commit, in the Run that made it. */
const commitOperation = z.object({
  runId: runEntityId,
  operationId: z.string(),
});
const attemptReceipt = mailAttemptInput.extend({
  /**
   * The latest commit of these facts. While `pending`, its outcome is unknown
   * and `operations` names every call of it, the original Run's first.
   */
  commit: z
    .object({
      decisions: mailCommitDecisions,
      operations: z.array(commitOperation).min(1),
    })
    .optional(),
  charged: z.boolean(),
  pending: z.boolean(),
  rejected: z.boolean().default(false),
  replayedFromRunId: z.string().optional(),
});

/** Charged slots `recordMailAttempt` allows per stage before `exhausted`. */
const STAGE_SLOTS = { primary: 2, escalation: 1 } as const;

/**
 * Receipts of this evidence. An unknown commit is matched by message and
 * checksum alone: applying it changes what the Email's next claim knows, and so
 * its `evidenceVersion`, which would hide the commit exactly when it was written.
 */
function matchesEvidence(source: z.infer<typeof mailAttemptInput>["source"]) {
  const { evidenceVersion: _version, ...original } = source;
  const recorded = sql`(${runOperation.result}->'source')`;
  return sql`(${recorded} = ${JSON.stringify(source)}::jsonb OR (
    ${runOperation.result}->>'pending' = 'true'
    AND ${runOperation.result}->'commit' IS NOT NULL
    AND (${recorded} - 'evidenceVersion'::text) = ${JSON.stringify(original)}::jsonb))`;
}

/**
 * Whether a later receipt settled a pending one's facts. A receipt from before
 * an unknown commit only prepared the same facts, so it settles nothing.
 */
function settledBy(
  receipts: readonly (z.infer<typeof attemptReceipt> & { updatedAt: Date })[],
) {
  const settled = receipts.filter((row) => row.charged && !row.pending);
  return (row: (typeof receipts)[number]) =>
    settled.some(
      (other) =>
        other.identity === row.identity &&
        (!row.commit || other.updatedAt > row.updatedAt),
    );
}

/**
 * Whether `own`, one of a commit's calls, established what happened to it. A
 * commit and its operation row are one transaction. When another call applied
 * it, a refusal of this one says nothing about that write.
 */
async function hasCommitVerdict(
  tx: DrizzleTransaction,
  own: z.infer<typeof commitOperation>,
  operations: readonly z.infer<typeof commitOperation>[],
) {
  // An erased or retired Run's commit still happened.
  const calls = requestedRows(
    operations,
    { runId: "uuid", operationId: "text" },
    "calls",
  );
  const applied = await tx
    .select({
      runId: runOperation.runId,
      operationId: runOperation.operationId,
    })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.kind, "commit_purchase_import"),
        eq(runOperation.state, "completed"),
        sql`EXISTS (SELECT 1 FROM ${calls.from} WHERE ${calls.col("runId")} = ${runOperation.runId} AND ${calls.col("operationId")} = ${runOperation.operationId})`,
      ),
    );
  return !applied.length || applied.some((call) => isEqual(call, own));
}

/** Evidence-scoped receipts survive coordinator retirement and successor Runs. */
export async function recordMailAttempt(
  db: Database,
  runId: RunId,
  input: z.infer<typeof mailAttemptInput>,
) {
  return withTransaction(db, async (tx) => {
    const [owner] = await tx
      .select()
      .from(run)
      .where(eq(run.id, runId))
      .for("no key update");
    if (
      !owner ||
      !owner.ledgerPartyId ||
      owner.purpose !== "mail_import" ||
      (input.action === "admit" && owner.status !== "running") ||
      owner.retiredAt ||
      owner.deletedAt ||
      owner.dispatchEventId !== input.generation
    )
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Mail attempt generation is no longer active",
      );
    const [source] = await tx
      .select()
      .from(email)
      .where(
        and(
          eq(email.ledgerPartyId, owner.ledgerPartyId),
          inArray(email.provider, [...RETAINED_MAIL_PROVIDERS]),
          eq(email.mailboxId, input.source.mailboxId),
          eq(email.messageId, input.source.messageId),
        ),
      )
      .for("update")
      .limit(1);
    if (
      !source ||
      source.runId !== runId ||
      source.checksum !== input.source.checksum
    )
      throw new Error("Mail attempt source changed ownership or evidence");
    if (input.action === "admit" && source.status !== "researching")
      throw new Error("Mail extraction source is already settled");
    // Only the host claim can establish the version; model-supplied versions
    // cannot create a fresh budget. Historical claims are read through runId.
    const [claim] = await tx
      .select({ id: runOperation.id })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, runId),
          eq(runOperation.kind, "claim_next_work"),
          eq(runOperation.state, "completed"),
          sql`${runOperation.result}->>'evidenceVersion' = ${input.source.evidenceVersion}`,
          sql`${runOperation.result}->${"email"}->>'messageId' = ${input.source.messageId}`,
          sql`${runOperation.result}->${"email"}->>'mailboxId' = ${input.source.mailboxId}`,
        ),
      )
      .limit(1);
    if (!claim) throw new Error("Mail attempt requires trusted claim evidence");
    const operationId = `mail-attempt:${await sha256Hex(JSON.stringify([input.source, input.identity, input.invocation]))}`;
    // A saved proposal identifies the same extraction after a restart, even
    // when the receipt's digest used a different serialization. Keep its
    // operation, charged slot and uncertain outcome intact.
    const proposal = extractedOrderInput.safeParse(input.proposal);
    const hasCanonicalProposal =
      proposal.success &&
      (await extractionProposalIdentity(proposal.data)) === input.identity;
    // Product decisions belong to the commit. A proposal retained with them is
    // the same extraction.
    const facts = (value: SQL) =>
      sql`((${value}) #- '{extraction,detail}' #- '{products}' #- '{defaultTrade}' #- '{defaultProjectId}' #- '{defaultOutingId}')`;
    // An ordered batch has the same rule for each of its orders.
    const batchFacts = (value: SQL) =>
      sql`(SELECT jsonb_agg(entry #- '{extraction,detail}' ORDER BY place)
        FROM jsonb_array_elements((${value})->'orders') WITH ORDINALITY AS batch(entry, place))`;
    const matchesAttempt = Array.isArray(input.proposal?.orders)
      ? sql`(${runOperation.result}->>'identity' = ${input.identity} OR
          COALESCE(${batchFacts(sql`${runOperation.result}->'proposal'`)} =
          ${batchFacts(sql`${JSON.stringify(input.proposal)}::jsonb`)}, false))`
      : hasCanonicalProposal
        ? sql`(${runOperation.result}->>'identity' = ${input.identity} OR
          ${facts(sql`${runOperation.result}->'proposal'`)} =
          ${facts(sql`${JSON.stringify(input.proposal)}::jsonb`)})`
        : sql`${runOperation.result}->>'identity' = ${input.identity}`;
    if (input.action !== "admit") {
      const aliases = await tx
        .select({
          operationId: runOperation.operationId,
          result: runOperation.result,
        })
        .from(runOperation)
        .where(
          and(
            eq(runOperation.runId, runId),
            eq(runOperation.kind, "mail_extraction_attempt"),
            matchesEvidence(input.source),
            // A schema change can make a previously malformed proposal parse
            // between reservation and refusal. Its old key was the call id.
            // Never release a pending writer or an already rejected attempt
            // through that alias.
            input.action === "refused"
              ? or(
                  matchesAttempt,
                  sql`${runOperation.result}->>'identity' = ${input.invocation}
                  AND ${runOperation.result} @> '{"publicationPossible":false,"pending":false,"charged":true}'::jsonb
                  AND NOT (${runOperation.result} ? ${"rejected"})`,
                )
              : matchesAttempt,
            // A refused call never reached a writer: it releases only its own
            // reservation. Uncharged, it neither reconciles an identical
            // uncertain attempt nor blocks that identity's later replay.
            input.action === "refused"
              ? sql`${runOperation.result}->>${"invocation"} = ${input.invocation}`
              : undefined,
          ),
        );
      const recorded = aliases.map(({ operationId: id, result }) => ({
        operationId: id,
        receipt: attemptReceipt.parse(result),
      }));
      const unknown = recorded.find(
        ({ receipt }) => receipt.pending && receipt.commit,
      )?.receipt.commit;
      const own = input.commit && {
        runId,
        operationId: input.commit.operationId,
      };
      if (
        unknown &&
        input.action === "pending" &&
        input.commit &&
        !isEqual(unknown.decisions, input.commit.decisions)
      )
        return mailAttemptResult.parse({
          kind: "pending",
          decisions: unknown.decisions,
        });
      // Preparing the facts again is no verdict on their unknown commit.
      if (
        unknown &&
        input.action !== "pending" &&
        !(own && (await hasCommitVerdict(tx, own, unknown.operations)))
      )
        return mailAttemptResult.parse({ kind: "admitted" });
      const started =
        input.action === "pending" && input.commit && own
          ? {
              decisions: input.commit.decisions,
              operations: [
                ...(unknown?.operations ?? []).filter(
                  (call) => !isEqual(call, own),
                ),
                own,
              ],
            }
          : undefined;
      for (const { operationId: id, receipt } of recorded)
        await setOperationResult(
          tx,
          { runId, operationId: id },
          {
            // Classification preserves the original stage when model recovery moved on.
            ...receipt,
            commit: started ?? receipt.commit,
            charged: input.action !== "exempt" && input.action !== "refused",
            pending: input.action === "pending",
            rejected: input.action === "invalid",
          },
        );
      return mailAttemptResult.parse({ kind: "admitted" });
    }
    // includes-deleted: terminal and erased owners' receipts still constrain replay.
    // Probe RunOperation through `RunOperation_mail_attempt_message_idx` and
    // PK-join Run; Runs without an attempt for this source contribute nothing
    // to replay, budget or fencing checks.
    const messageHash = sql`md5(${input.source.messageId}::text)`;
    const receipts = await tx
      .select({
        result: runOperation.result,
        sameAttempt: sql<boolean>`${matchesAttempt}`,
        runId: runOperation.runId,
        operationId: runOperation.operationId,
        updatedAt: runOperation.updatedAt,
        ownerRetiredAt: run.retiredAt,
        ownerStatus: run.status,
      })
      .from(runOperation)
      .innerJoin(run, eq(run.id, runOperation.runId))
      .where(
        and(
          eq(run.ledgerPartyId, owner.ledgerPartyId),
          eq(run.purpose, "mail_import"),
          // Literal kind matches the partial lookup index on RunOperation.
          sql`${runOperation.kind} = 'mail_extraction_attempt'`,
          sql`md5(${runOperation.result} #>> '{source,messageId}') = ${messageHash}`,
          sql`${runOperation.result}->'source'->>'messageId' = ${input.source.messageId}`,
          sql`${runOperation.result}->'source'->>'mailboxId' = ${input.source.mailboxId}`,
          sql`${runOperation.result}->'source'->>'checksum' = ${input.source.checksum}`,
        ),
      )
      .orderBy(desc(runOperation.updatedAt));
    const history = receipts.map((row) => {
      const receipt = attemptReceipt.parse(row.result);
      return {
        ...receipt,
        recordedIdentity: receipt.identity,
        identity: row.sameAttempt ? input.identity : receipt.identity,
        operationId: row.operationId,
        ownerRunId: row.runId,
        updatedAt: row.updatedAt,
      };
    });
    const isSettled = settledBy(history);
    // Another evidence version has its own budget, but not its own outcome of
    // a commit that may already have been written.
    const saved = history.filter(
      (row) =>
        row.source.evidenceVersion === input.source.evidenceVersion ||
        (row.pending && row.commit && !isSettled(row)),
    );
    const localReplay = saved.some(
      (row) =>
        row.ownerRunId === runId &&
        row.identity === input.identity &&
        row.charged &&
        (!row.rejected || row.invocation === input.invocation),
    );
    if (localReplay) return mailAttemptResult.parse({ kind: "admitted" });
    const fenced = new Set(
      receipts
        .filter(
          (row) =>
            row.ownerRetiredAt !== null ||
            fencedOwnerStatuses.some((status) => status === row.ownerStatus),
        )
        .map((row) => row.runId),
    );
    const pending = saved.filter((row) => row.pending && !isSettled(row));
    // A terminal or retired owner fences its writers; this transaction holds the
    // unchanged Email under its successor. Only identical facts can retry
    // through the canonical source writer; a changed extraction must wait.
    if (
      pending.some(
        (row) => row.identity !== input.identity || !fenced.has(row.ownerRunId),
      )
    )
      return mailAttemptResult.parse({ kind: "pending" });
    const rejectedHere = saved.some(
      (row) =>
        row.ownerRunId === runId &&
        row.identity === input.identity &&
        row.charged &&
        row.rejected,
    );
    const replay = rejectedHere
      ? undefined
      : saved.find(
          (row) =>
            row.identity === input.identity &&
            row.charged &&
            !row.rejected &&
            (!row.pending || !isSettled(row)),
        );
    const charged = new Set(
      saved
        .filter((row) => row.stage === input.stage && row.charged)
        .map((row) =>
          row.rejected && !row.replayedFromRunId
            ? `invalid:${row.ownerRunId}:${row.invocation}`
            : `candidate:${row.identity}`,
        ),
    );
    if (!replay && charged.size >= STAGE_SLOTS[input.stage])
      return mailAttemptResult.parse({ kind: "exhausted" });
    // A replay keeps the identity its predecessor recorded, so its outcome also
    // settles the predecessor's pending receipt wherever receipts are compared.
    const admitted = {
      ...input,
      identity: replay?.recordedIdentity ?? input.identity,
      charged: true,
      pending: input.publicationPossible,
      // The latest unknown commit stays with the attempt that must settle it.
      commit: pending.find((row) => row.commit)?.commit,
      ...(replay ? { replayedFromRunId: replay.ownerRunId } : {}),
    };
    const prior = saved.find(
      (row) =>
        row.identity === input.identity &&
        !row.charged &&
        row.ownerRunId === runId,
    );
    if (prior) {
      await setOperationResult(
        tx,
        { runId, operationId: prior.operationId },
        admitted,
      );
      return mailAttemptResult.parse({ kind: "admitted" });
    }
    await insertOperation(tx, {
      runId,
      operationId,
      kind: "mail_extraction_attempt",
      inputFingerprint: await sha256Hex(JSON.stringify(input)),
      state: "completed",
      result: admitted,
    });
    return mailAttemptResult.parse({ kind: "admitted" });
  });
}

/**
 * The exact proposal a claim returns for receipt recovery, as the prepare call
 * that replays it: a fenced owner's, or the claiming Run's own. Its own pending
 * attempt blocks every changed extraction, and the coordinator's trimmed context
 * no longer holds the arguments, so withholding it re-claimed one Email in a
 * loop (2026-11-11). `decisions` are those of its unknown commit, by order and
 * line position, or the ones an older proposal retained.
 */
export async function readMailAttemptRecovery(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    orderMailId: string;
    runId: RunId;
    source: z.infer<typeof mailAttemptInput.shape.source>;
  },
) {
  const messageHash = sql`md5(${input.source.messageId}::text)`;
  const [attempt] = await getDb(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.ledgerPartyId, input.ledgerPartyId),
        eq(run.purpose, "mail_import"),
        or(
          eq(run.id, input.runId),
          isNotNull(run.retiredAt),
          inArray(run.status, fencedOwnerStatuses),
        ),
        sql`${run.input}->'sources' @> ${JSON.stringify([{ orderMailId: input.orderMailId, checksum: input.source.checksum }])}::jsonb`,
        // The literal kind lets generic plans use the partial lookup index.
        sql`${runOperation.kind} = 'mail_extraction_attempt'`,
        sql`md5(${runOperation.result} #>> '{source,messageId}') = ${messageHash}`,
        matchesEvidence(input.source),
        sql`${runOperation.result}->>${"pending"} = 'true'`,
        sql`${runOperation.result}->>${"charged"} = 'true'`,
        sql`${runOperation.result}->${"proposal"} IS NOT NULL`,
        sql`/* includes-deleted: Retained replay receipts stay authoritative after their Run is deleted. */
        NOT EXISTS (SELECT 1 FROM "RunOperation" known
        JOIN "Run" known_owner ON known_owner.id = known."runId"
        WHERE known_owner."ledgerPartyId" = ${input.ledgerPartyId}
          AND known.kind = 'mail_extraction_attempt'
          AND md5(known.result #>> '{source,messageId}') = ${messageHash}
          AND CASE WHEN ${runOperation.result}->'commit' IS NULL
            THEN known.result->'source' = ${runOperation.result}->'source'
            ELSE known."updatedAt" > ${runOperation.updatedAt}
              AND known.result->'source'->>'mailboxId' = ${input.source.mailboxId}
              AND known.result->'source'->>'messageId' = ${input.source.messageId}
              AND known.result->'source'->>'checksum' = ${input.source.checksum}
          END
          AND known.result->>${"identity"} = ${runOperation.result}->>${"identity"}
          AND known.result->>${"charged"} = 'true'
          AND known.result->>${"pending"} = 'false')`,
      ),
    )
    .orderBy(desc(runOperation.updatedAt))
    .limit(1);
  const retained = attemptReceipt
    .pick({ proposal: true, commit: true })
    .safeParse(attempt?.result).data;
  if (!retained?.proposal) return null;
  // The host supplies the source of every prepare call from the claim.
  const {
    source: _source,
    products,
    defaultTrade,
    defaultProjectId: _project,
    defaultOutingId,
    ...order
  } = retained.proposal;
  return {
    tool: "purchase_import.prepare" as const,
    arguments: {
      action: "prepare",
      input: { orders: Array.isArray(order.orders) ? order.orders : [order] },
    },
    decisions: retained.commit?.decisions ?? {
      products,
      defaultTrade,
      defaultOutingId,
    },
  };
}

/**
 * One Email's durable extraction budget at its current checksum, across every
 * Mail import that held it: charged primary and escalation slots under the
 * slot identity `recordMailAttempt` counts, and whether an uncertain commit
 * still waits for replay.
 */
export async function readMailAttemptBudget(
  db: Database,
  source: {
    ledgerPartyId: LedgerPartyId;
    mailboxId: string;
    messageId: string;
    checksum: string;
  },
) {
  const rows = await getDb(db)
    .select({
      runId: runOperation.runId,
      result: runOperation.result,
      updatedAt: runOperation.updatedAt,
    })
    .from(runOperation)
    // Terminal and erased owners' receipts still count, as in admission.
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.ledgerPartyId, source.ledgerPartyId),
        eq(run.purpose, "mail_import"),
        // The literal kind lets generic plans use the partial lookup index.
        sql`${runOperation.kind} = 'mail_extraction_attempt'`,
        sql`md5(${runOperation.result} #>> '{source,messageId}') = md5(${source.messageId}::text)`,
        sql`${runOperation.result}->'source'->>'messageId' = ${source.messageId}`,
        sql`${runOperation.result}->'source'->>'mailboxId' = ${source.mailboxId}`,
        sql`${runOperation.result}->'source'->>'checksum' = ${source.checksum}`,
      ),
    );
  const receipts = rows.flatMap((row) => {
    const receipt = attemptReceipt.safeParse(row.result);
    return receipt.success
      ? [{ ...receipt.data, ownerRunId: row.runId, updatedAt: row.updatedAt }]
      : [];
  });
  const isSettled = settledBy(receipts);
  const charged = (stage: keyof typeof STAGE_SLOTS) =>
    Math.min(
      STAGE_SLOTS[stage],
      new Set(
        receipts
          .filter((row) => row.stage === stage && row.charged)
          .map((row) =>
            row.rejected && !row.replayedFromRunId
              ? `invalid:${row.ownerRunId}:${row.invocation}`
              : `candidate:${row.identity}`,
          ),
      ).size,
    );
  return {
    primaryCharged: charged("primary"),
    primarySlots: STAGE_SLOTS.primary,
    escalationCharged: charged("escalation"),
    escalationSlots: STAGE_SLOTS.escalation,
    hasPendingCommit: receipts.some((row) => row.pending && !isSettled(row)),
  };
}

/**
 * Release non-pending charged attempt receipts for re-queued Emails so their
 * next Run gets a fresh extraction budget without disturbing any pending
 * uncertain commit recovery receipt.
 */
export async function releaseNonPendingMailAttempts(
  db: Database,
  sources: readonly {
    ledgerPartyId: LedgerPartyId;
    messageId: string;
    checksum: string;
  }[],
): Promise<void> {
  const database = getDb(db);
  for (const source of sources) {
    const messageHash = sql`md5(${source.messageId}::text)`;
    await database
      .update(runOperation)
      .set({
        result: sql`jsonb_set(${runOperation.result}, '{charged}', 'false'::jsonb)`,
        updatedAt: new Date(),
      })
      .where(
        and(
          // Literal kind matches the partial lookup index on RunOperation.
          sql`${runOperation.kind} = 'mail_extraction_attempt'`,
          sql`md5(${runOperation.result} #>> '{source,messageId}') = ${messageHash}`,
          sql`${runOperation.result}->'source'->>'messageId' = ${source.messageId}`,
          sql`${runOperation.result}->'source'->>'checksum' = ${source.checksum}`,
          sql`${runOperation.result}->>'charged' = 'true'`,
          sql`${runOperation.result}->>'pending' = 'false'`,
          sql`/* includes-deleted: Historical mail_import Runs still hold receipts for re-queued Emails. */
          EXISTS (SELECT 1 FROM "Run" owner WHERE owner.id = ${runOperation.runId}
            AND owner."ledgerPartyId" = ${source.ledgerPartyId}
            AND owner.purpose = 'mail_import')`,
        ),
      );
  }
}
