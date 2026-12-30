import {
  extractedOrderInput,
  extractionProposalIdentity,
} from "@cubby/schemas/extracted-order";
import type { LedgerPartyId, RunId } from "@cubby/schemas/identifiers";
import {
  mailAttemptInput,
  mailAttemptResult,
} from "@cubby/schemas/purchase-agent-services";
import { mailResearchRunInput, runStatus } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { RETAINED_MAIL_PROVIDERS } from "~/domains/mail/server/repo/retained-mail";
import {
  insertOperation,
  setOperationResult,
} from "~/domains/run/server/repo/run-operation";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { email, run, runOperation } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { createAppError } from "~/server/errors/app-error";

import {
  loadReceiptRepairHandoff,
  matchesReceiptRepairRef,
  receiptRepairRefused,
} from "./receipt-repair-handoff";

const fencedOwnerStatuses = runStatus.extract([
  "completed",
  "failed",
  "needs_review",
]).options;
const attemptReceipt = mailAttemptInput.extend({
  charged: z.boolean(),
  pending: z.boolean(),
  /** Absent until the attempt is classified. */
  rejected: z.boolean().optional(),
  /** Its slot was given back. Its outcome still settles the same facts. */
  released: z.boolean().optional(),
  replayedFromRunId: z.string().optional(),
});

/** Charged slots `recordMailAttempt` allows per stage before `exhausted`. */
const STAGE_SLOTS = { primary: 2, escalation: 1 } as const;

type Receipt = Awaited<ReturnType<typeof readReceipts>>[number];
type Message = Pick<
  z.infer<typeof mailAttemptInput>["source"],
  "mailboxId" | "messageId" | "checksum"
>;

// Literal kind and indexed hash narrow the search. The full source decides identity.
function forMessage(
  source: Message,
  ledgerPartyId: LedgerPartyId,
  onlyRun?: RunId,
) {
  return and(
    onlyRun
      ? eq(runOperation.runId, onlyRun)
      : eq(run.ledgerPartyId, ledgerPartyId),
    eq(run.purpose, "mail_import"),
    sql`${runOperation.kind} = 'mail_extraction_attempt'`,
    sql`md5(${runOperation.result} #>> '{source,messageId}') = md5(${source.messageId}::text)`,
    sql`${runOperation.result}->'source'->>'messageId' = ${source.messageId}`,
    sql`${runOperation.result}->'source'->>'mailboxId' = ${source.mailboxId}`,
    sql`${runOperation.result}->'source'->>'checksum' = ${source.checksum}`,
  );
}

function slots(receipts: readonly Receipt[], stage: Receipt["stage"]) {
  const used = new Set<string>();
  for (const row of receipts)
    if (row.stage === stage && row.charged && !row.released)
      used.add(
        row.rejected && !row.replayedFromRunId
          ? `invalid:${row.ownerRunId}:${row.invocation}`
          : `candidate:${row.identity}`,
      );
  return Math.min(STAGE_SLOTS[stage], used.size);
}

const commitApplied = sql<boolean>`EXISTS (SELECT 1 FROM "RunOperation" written
        WHERE written."runId" = ${runOperation.runId}
          AND written."operationId" = ${runOperation.result}->'commit'->>'operationId'
          AND written.kind = 'commit_purchase_import'
          AND written.state = ${sqlEnumConstant(runStatus, runStatus.enum.completed)})`;

/**
 * Every attempt on one message, newest first. `sameAttempt` finds the facts an
 * admission submits; it refuses an unreadable receipt, which other reads skip.
 *
 * A commit and its operation row are one transaction, so a completed row says
 * that a commit whose response was lost was applied. Its receipt then reads as
 * settled, and nobody has to repeat it.
 */
async function readReceipts(
  client: DrizzleClient | DrizzleTransaction,
  source: Message,
  ledgerPartyId: LedgerPartyId,
  sameAttempt?: SQL,
  onlyRun?: RunId,
) {
  // includes-deleted: terminal and erased owners' receipts still constrain replay.
  // Probe RunOperation through `RunOperation_mail_attempt_message_idx` and
  // PK-join Run; Runs without an attempt for this source contribute nothing
  // to replay, budget or fencing checks.
  const rows = await client
    .select({
      result: runOperation.result,
      sameAttempt: sameAttempt
        ? sql<boolean | null>`${sameAttempt}`
        : sql<boolean | null>`false`,
      applied: commitApplied,
      ownerRunId: runOperation.runId,
      operationId: runOperation.operationId,
      updatedAt: runOperation.updatedAt,
      ownerRetiredAt: run.retiredAt,
      ownerStatus: run.status,
    })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(forMessage(source, ledgerPartyId, onlyRun))
    .orderBy(desc(runOperation.updatedAt));
  return rows.flatMap(
    ({ result, applied, ownerRetiredAt, ownerStatus, ...row }) => {
      const parsed = attemptReceipt.safeParse(result);
      if (!parsed.success) {
        if (sameAttempt) throw parsed.error;
        return [];
      }
      return [
        {
          ...parsed.data,
          ...row,
          pending: parsed.data.pending && !applied,
          fenced:
            ownerRetiredAt !== null ||
            fencedOwnerStatuses.some((status) => status === ownerStatus),
        },
      ];
    },
  );
}

/**
 * The attempts whose outcome is unknown. Only a later commit settles a commit:
 * preparing the same facts again says nothing about it.
 */
function unsettled<Row extends Receipt>(receipts: readonly Row[]) {
  const settled = receipts.filter((row) => row.charged && !row.pending);
  return receipts.filter(
    (row) =>
      row.pending &&
      !settled.some(
        (other) =>
          other.identity === row.identity &&
          (row.commit
            ? other.commit && other.updatedAt > row.updatedAt
            : other.source.evidenceVersion === row.source.evidenceVersion),
      ),
  );
}

async function matchingExtraction(input: z.infer<typeof mailAttemptInput>) {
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
    sql`(SELECT jsonb_agg(
          CASE WHEN jsonb_typeof(entry->'extraction') = 'object' THEN entry #- '{extraction,detail}'
          ELSE entry END ORDER BY place)
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof((${value})->'orders') = 'array'
          THEN (${value})->'orders' ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS batch(entry, place))`;
  return Array.isArray(input.proposal?.orders)
    ? sql`(${runOperation.result}->>'identity' = ${input.identity} OR
          COALESCE(${batchFacts(sql`${runOperation.result}->'proposal'`)} =
          ${batchFacts(sql`${JSON.stringify(input.proposal)}::jsonb`)}, false))`
    : hasCanonicalProposal
      ? sql`(${runOperation.result}->>'identity' = ${input.identity} OR
          ${facts(sql`${runOperation.result}->'proposal'`)} =
          ${facts(sql`${JSON.stringify(input.proposal)}::jsonb`)})`
      : sql`${runOperation.result}->>'identity' = ${input.identity}`;
}

async function receiptSourceForAttempt(
  tx: DrizzleTransaction,
  runId: RunId,
  runInput: unknown,
  input: z.infer<typeof mailAttemptInput>,
) {
  const roster = mailResearchRunInput.safeParse(runInput).data;
  if (!roster?.receiptRepair) return null;
  if (roster.sources.length !== 1)
    throw receiptRepairRefused(
      "This Mail Run has no exact receipt to extract.",
    );
  if (input.action === "admit") {
    const repair = await loadReceiptRepairHandoff(
      databaseForTransaction(tx),
      runId,
    );
    if (
      !repair ||
      !matchesReceiptRepairRef(repair, input.source) ||
      input.source.checksum !== repair.candidate.checksum
    )
      throw receiptRepairRefused(
        "This Mail Run extracts only its selected receipt.",
      );
  }
  return roster.sources[0];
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
    const repairSource = await receiptSourceForAttempt(
      tx,
      runId,
      owner.input,
      input,
    );
    const [source] = await tx
      .select()
      .from(email)
      .where(
        and(
          repairSource
            ? and(
                eq(email.orderMailId, repairSource.orderMailId),
                eq(email.runId, runId),
              )
            : eq(email.ledgerPartyId, owner.ledgerPartyId),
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
    const receipts = await readReceipts(
      tx,
      input.source,
      owner.ledgerPartyId,
      await matchingExtraction(input),
      repairSource ? runId : undefined,
    );
    const history = receipts.map((receipt) => ({
      ...receipt,
      recordedIdentity: receipt.identity,
      identity: receipt.sameAttempt ? input.identity : receipt.identity,
    }));
    const uncertain = unsettled(history);
    if (input.action !== "admit") {
      const own = history.filter(
        (row) =>
          row.ownerRunId === runId &&
          // Applying a commit changes what the Email's next claim knows, and so
          // its `evidenceVersion`. An unknown commit is matched without it.
          (isEqual(row.source, input.source) || (row.pending && row.commit)) &&
          // A refused call never reached a writer: it releases only its own
          // reservation. Uncharged, it neither reconciles an identical
          // uncertain attempt nor blocks that identity's later replay.
          // A schema change can make a previously malformed proposal parse
          // between reservation and refusal. Its old key was the call id.
          // Never release a pending writer or an already rejected attempt
          // through that alias.
          (input.action === "refused"
            ? row.invocation === input.invocation &&
              (row.sameAttempt ||
                (row.recordedIdentity === input.invocation &&
                  !row.publicationPossible &&
                  !row.pending &&
                  row.charged &&
                  row.rejected === undefined))
            : row.sameAttempt),
      );
      if (input.action === "pending" && !own.length)
        return mailAttemptResult.parse({ kind: "pending" });
      const unknown = uncertain.find(
        (row) => row.sameAttempt && row.commit,
      )?.commit;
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
      const uncharged = input.action === "exempt" || input.action === "refused";
      for (const row of own) {
        // Preparing the facts again is no verdict on their unknown commit, and
        // a preparation that spent nothing does not undo a settled one.
        if (row.commit && !input.commit && (row.pending || uncharged)) continue;
        await setOperationResult(
          tx,
          { runId, operationId: row.operationId },
          // Classification preserves the original stage when model recovery moved on.
          attemptReceipt.parse({
            ...row,
            identity: row.recordedIdentity,
            commit: input.commit ?? row.commit,
            charged: !uncharged,
            pending: input.action === "pending",
            rejected: input.action === "invalid",
          }),
        );
      }
      return mailAttemptResult.parse({ kind: "admitted" });
    }
    // Another evidence version has its own budget, but not its own outcome of
    // a commit that may already have been written.
    const inScope = (row: (typeof history)[number]) =>
      row.source.evidenceVersion === input.source.evidenceVersion ||
      (row.commit && uncertain.includes(row));
    const saved = history.filter(inScope);
    const localReplay = saved.some(
      (row) =>
        row.ownerRunId === runId &&
        row.identity === input.identity &&
        row.charged &&
        (!row.rejected || row.invocation === input.invocation),
    );
    if (localReplay) return mailAttemptResult.parse({ kind: "admitted" });
    const pending = uncertain.filter(inScope);
    // A terminal or retired owner fences its writers; this transaction holds the
    // unchanged Email under its successor. Only identical facts can retry
    // through the canonical source writer; a changed extraction must wait.
    if (pending.some((row) => row.identity !== input.identity || !row.fenced))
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
            !row.released &&
            !row.rejected &&
            (!row.pending || uncertain.includes(row)),
        );
    if (!replay && slots(saved, input.stage) >= STAGE_SLOTS[input.stage])
      return mailAttemptResult.parse({ kind: "exhausted" });
    // A replay keeps the identity its predecessor recorded, so its outcome also
    // settles the predecessor's pending receipt wherever receipts are compared.
    const admitted = {
      ...input,
      identity: replay?.recordedIdentity ?? input.identity,
      charged: true,
      pending: input.publicationPossible,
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
    runId: RunId;
    receiptRepair?: boolean;
    source: z.infer<typeof mailAttemptInput.shape.source>;
  },
) {
  const waiting = unsettled(
    await readReceipts(
      getDb(db),
      input.source,
      input.ledgerPartyId,
      undefined,
      input.receiptRepair ? input.runId : undefined,
    ),
  ).filter(
    (row) =>
      row.charged &&
      row.proposal &&
      (row.fenced || row.ownerRunId === input.runId) &&
      (row.commit ||
        row.source.evidenceVersion === input.source.evidenceVersion),
  );
  // An interrupted preparation of a later Run does not hide the commit.
  const retained = waiting.find((row) => row.commit) ?? waiting[0];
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
  source: Message & { ledgerPartyId: LedgerPartyId },
) {
  const receipts = await readReceipts(getDb(db), source, source.ledgerPartyId);
  return {
    primaryCharged: slots(receipts, "primary"),
    primarySlots: STAGE_SLOTS.primary,
    escalationCharged: slots(receipts, "escalation"),
    escalationSlots: STAGE_SLOTS.escalation,
    hasPendingCommit: unsettled(receipts).some(
      (receipt) => receipt.commit !== undefined,
    ),
  };
}

/**
 * Release the slots of settled attempts for re-queued Emails so their next Run
 * gets a fresh extraction budget. Only the budget changes: each receipt keeps
 * its outcome and the time it settled, which an earlier or later uncertain
 * commit is compared with.
 */
export async function releaseNonPendingMailAttempts(
  db: Database,
  sources: readonly (Message & { ledgerPartyId: LedgerPartyId })[],
): Promise<void> {
  const database = getDb(db);
  for (const source of sources) {
    const messageHash = sql`md5(${source.messageId}::text)`;
    await database
      .update(runOperation)
      .set({
        result: sql`jsonb_set(${runOperation.result}, '{released}', 'true'::jsonb)`,
        // The table's default would restamp the row.
        updatedAt: sql`${runOperation.updatedAt}`,
      })
      .where(
        and(
          // Literal kind matches the partial lookup index on RunOperation.
          sql`${runOperation.kind} = 'mail_extraction_attempt'`,
          sql`md5(${runOperation.result} #>> '{source,messageId}') = ${messageHash}`,
          sql`${runOperation.result}->'source'->>'messageId' = ${source.messageId}`,
          sql`${runOperation.result}->'source'->>'mailboxId' = ${source.mailboxId}`,
          sql`${runOperation.result}->'source'->>'checksum' = ${source.checksum}`,
          sql`${runOperation.result}->>'charged' = 'true'`,
          sql`(${runOperation.result}->>'pending' = 'false' OR ${commitApplied})`,
          sql`/* includes-deleted: Historical mail_import Runs still hold receipts for re-queued Emails. */
          EXISTS (SELECT 1 FROM "Run" owner WHERE owner.id = ${runOperation.runId}
            AND owner."ledgerPartyId" = ${source.ledgerPartyId}
            AND owner.purpose = 'mail_import')`,
        ),
      );
  }
}
