import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  type MemberPiCall,
  type MemberPiChange,
  type MemberPiChangeStatus,
  type MemberPiClassification,
  type MemberPiMessage,
  type MemberPiUndo,
  memberPiChange,
  memberPiMessage,
} from "@cubby/schemas/member-pi";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { insertOperation } from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  run,
  runOperation,
  task,
  project,
  location,
  plant,
  recipe,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

/**
 * A member Pi session is a `member_session` Run (ADR 0031). Its lease rows
 * (`member_session_assignment`) name the records; this module adds three
 * RunOperation kinds on the same Run, so the session needs no table of its
 * own:
 *
 * - `member_pi_message`: one transcript line, completed on insert.
 * - `member_pi_taint`: present once the session saw untrusted content.
 * - `member_pi_change`: one staged or applied call. `started` while its card
 *   is pending; `completed` once applied, rejected, undone or expired;
 *   `failed` when its writer failed. `result` holds the change.
 */
const MESSAGE = "member_pi_message";
const TAINT = "member_pi_taint";
const CHANGE = "member_pi_change";
const ASSIGNMENT = "member_session_assignment";

export type PiSessionRow = {
  runId: RunId;
  run: string;
  status: string;
};

const notAvailable = () =>
  createAppError(
    "MACHINERY_DECISION_NOT_OFFERED",
    "This Pi session is not available to this member.",
  );

/** The member's own session Run; anyone else's is not found. */
export async function requirePiSession(
  db: Database,
  actor: ActorContext,
  code: string,
  options: { running?: boolean } = {},
): Promise<PiSessionRow> {
  const [session] = await getDb(db)
    .select({ runId: run.id, run: run.shortcode, status: run.status })
    .from(run)
    .where(
      and(
        eq(run.shortcode, code),
        eq(run.purpose, "member_session"),
        eq(run.actorUserId, actor.userId),
        isNull(run.retiredAt),
        notDeleted(run),
      ),
    )
    .limit(1);
  if (!session) throw notAvailable();
  if (options.running && session.status !== "running")
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "This Pi session has ended. Start a new one.",
    );
  return session;
}

const leaseResult = z.object({ record: z.string() });

/** The records the member leased to the session. */
export async function readLeasedRecords(
  db: Database,
  runId: RunId,
): Promise<string[]> {
  const rows = await getDb(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        eq(runOperation.kind, ASSIGNMENT),
        eq(runOperation.state, "started"),
      ),
    );
  return rows.flatMap(
    (row) => leaseResult.safeParse(row.result).data?.record ?? [],
  );
}

const storedMessage = memberPiMessage.extend({ seq: z.number().int() });

export async function appendPiMessages(
  db: Database,
  runId: RunId,
  messages: readonly Pick<MemberPiMessage, "role" | "text">[],
) {
  if (!messages.length) return;
  await withTransactionDatabase(db, async (tx) => {
    const client = getDb(tx);
    // Use the same Run lock as insertOperation, held through the transcript write.
    await client
      .select({ id: run.id })
      .from(run)
      .where(eq(run.id, runId))
      .for("no key update");
    const [tail] = await client
      .select({ result: runOperation.result })
      .from(runOperation)
      .where(and(eq(runOperation.runId, runId), eq(runOperation.kind, MESSAGE)))
      .orderBy(
        desc(sql`${runOperation.result}->>'at'`),
        desc(sql`(${runOperation.result}->>'seq')::int`),
      )
      .limit(1);
    const last = storedMessage.safeParse(tail?.result).data;
    const now = new Date().toISOString();
    const at = last && last.at >= now ? last.at : now;
    const start = last?.at === at ? last.seq + 1 : 0;
    await insertOperation(
      client,
      messages.map((message, index) => {
        const id = crypto.randomUUID();
        return {
          runId,
          operationId: `member-pi-message:${id}`,
          kind: MESSAGE,
          inputFingerprint: id,
          state: "completed" as const,
          result: {
            id,
            role: message.role,
            text: message.text.slice(0, 20_000),
            at,
            seq: start + index,
          },
        };
      }),
    );
  });
}

export async function readPiMessages(
  db: Database,
  runId: RunId,
): Promise<MemberPiMessage[]> {
  const rows = await getDb(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(and(eq(runOperation.runId, runId), eq(runOperation.kind, MESSAGE)))
    .orderBy(asc(runOperation.startedAt), asc(runOperation.id));
  return rows
    .flatMap((row) => storedMessage.safeParse(row.result).data ?? [])
    .sort((a, b) => a.at.localeCompare(b.at) || a.seq - b.seq)
    .map(({ seq: _seq, ...message }) => message);
}

/** Serialize Pi writes with session ending and extractor taint. For text
 * edits, also lock the edited record before taking its Undo snapshot. */
export function withPiEditLock<T>(
  db: Database,
  runId: RunId,
  edit: { entity: string; id: string } | null,
  work: (tx: Database, revision?: string) => Promise<T>,
) {
  return withTransactionDatabase(db, async (tx) => {
    const [active] = await getDb(tx)
      .select({ id: run.id })
      .from(run)
      .where(
        and(
          eq(run.id, runId),
          eq(run.status, "running"),
          isNull(run.retiredAt),
          notDeleted(run),
        ),
      )
      .for("update");
    if (!active) throw notAvailable();
    if (edit) {
      const table = new Map(
        Object.entries({ task, project, location, plant, recipe }),
      ).get(edit.entity);
      if (!table) throw notAvailable();
      const [row] = await getDb(tx)
        .select({
          id: table.id,
          revision: sql<string>`${table.updatedAt}::text`,
        })
        .from(table)
        .where(eq(table.shortcode, edit.id))
        .for("update");
      if (!row) throw notAvailable();
      return work(tx, row.id + "/" + row.revision);
    }
    return work(tx);
  });
}

/** Mark the session as having seen untrusted content. Idempotent and permanent. */
export async function markPiTainted(
  db: Database,
  runId: RunId,
  source: string,
) {
  await insertOperation(
    getDb(db),
    {
      runId,
      operationId: "member-pi-taint",
      kind: TAINT,
      inputFingerprint: "taint",
      state: "completed",
      result: { source, at: new Date().toISOString() },
    },
    { ifAbsent: true },
  );
}

export async function isPiTainted(db: Database, runId: RunId) {
  const [row] = await getDb(db)
    .select({ id: runOperation.id })
    .from(runOperation)
    .where(and(eq(runOperation.runId, runId), eq(runOperation.kind, TAINT)))
    .limit(1);
  return row !== undefined;
}

const changeKey = (id: string) => `member-pi-change:${id}`;

const stateOf = (status: MemberPiChangeStatus) =>
  status === "pending" || status === "applying" || status === "undoing"
    ? ("started" as const)
    : status === "failed"
      ? ("failed" as const)
      : ("completed" as const);

/** Shortcodes a call names, for the card's record pills. */
function namedRecords(input: unknown): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || found.size >= 50) return;
    if (typeof value === "string") {
      if (/^[A-Z]{2,5}-[0-9A-Z]{3,8}$/u.test(value)) found.add(value);
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else if (typeof value === "object" && value !== null) {
      for (const item of Object.values(value)) visit(item, depth + 1);
    }
  };
  visit(input, 0);
  return [...found];
}

// Keep record revisions server-side. The proposed values and the version
// they would replace must still agree when the member approves the call.
export function piChangeFingerprint(call: MemberPiCall, revision?: string) {
  return sha256Hex(
    canonicalJson(jsonSnapshot.parse(revision ? { call, revision } : call)),
  );
}

export async function insertPiChange(
  db: Database,
  runId: RunId,
  input: {
    call: MemberPiCall;
    classification: MemberPiClassification;
    summary: string;
    tainted: boolean;
    status: "pending" | "applied";
    edit?: { entity: string; id: string } | null;
    undo: MemberPiUndo | null;
    receipt?: string;
  },
): Promise<MemberPiChange> {
  const id = crypto.randomUUID();
  const change = memberPiChange.parse({
    id,
    status: input.status,
    call: input.call,
    classification: input.classification,
    summary: input.summary.slice(0, 500),
    records: namedRecords({
      ...input.call.input,
      ...(input.undo && "kind" in input.undo && { taskId: input.undo.taskId }),
    }),
    provenance: input.tainted ? "untrusted" : "member",
    undo: input.undo,
    receipt: input.receipt ?? null,
    error: null,
    createdAt: new Date().toISOString(),
    decidedAt: input.status === "applied" ? new Date().toISOString() : null,
  });
  const save = async (tx: Database, revision?: string) => {
    const fingerprint = await piChangeFingerprint(change.call, revision);
    const q = getDb(tx);
    if (input.status === "pending") {
      // A repeated proposal shares the outstanding decision, never an earlier
      // approval. Changed risk or provenance must still be shown to the member.
      const rows = await q
        .select({ result: runOperation.result })
        .from(runOperation)
        .where(
          and(
            eq(runOperation.runId, runId),
            eq(runOperation.kind, CHANGE),
            eq(runOperation.state, "started"),
            eq(runOperation.inputFingerprint, fingerprint),
          ),
        )
        .for("update");
      for (const row of rows) {
        const previous = memberPiChange.safeParse(row.result).data;
        if (
          previous?.status === "pending" &&
          previous.provenance === change.provenance &&
          previous.classification.reason === change.classification.reason
        )
          return previous;
      }
    }
    await insertOperation(q, {
      runId,
      operationId: changeKey(id),
      kind: CHANGE,
      inputFingerprint: fingerprint,
      state: stateOf(change.status),
      result: change,
    });
    return change;
  };
  return input.status === "pending"
    ? withPiEditLock(db, runId, input.edit ?? null, save)
    : save(db);
}

export async function readPiChanges(
  db: Database,
  runId: RunId,
): Promise<MemberPiChange[]> {
  const rows = await getDb(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(and(eq(runOperation.runId, runId), eq(runOperation.kind, CHANGE)))
    .orderBy(asc(runOperation.startedAt), asc(runOperation.id));
  return rows.flatMap((row) => memberPiChange.safeParse(row.result).data ?? []);
}

/**
 * Move one change between statuses: a compare-and-set under a short row lock.
 * A second approval, or an Undo racing an approval, finds the status already
 * moved and is refused. Writers run between two transitions, never inside
 * one, so no lock is held across a tool call.
 */
export async function transitionPiChange(
  db: Database,
  runId: RunId,
  id: string,
  from: readonly MemberPiChangeStatus[],
  patch: (
    change: MemberPiChange,
    fingerprint: string,
  ) => {
    status: MemberPiChangeStatus;
    error?: string | null;
    undo?: MemberPiUndo | null;
    receipt?: string | null;
  },
): Promise<MemberPiChange> {
  return withTransactionDatabase(db, async (tx) => {
    const q = getDb(tx);
    const [row] = await q
      .select({
        result: runOperation.result,
        fingerprint: runOperation.inputFingerprint,
      })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, runId),
          eq(runOperation.kind, CHANGE),
          eq(runOperation.operationId, changeKey(id)),
        ),
      )
      .for("update");
    const current = memberPiChange.safeParse(row?.result).data;
    if (!current || !row)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "This change is not part of the session.",
      );
    if (!from.includes(current.status))
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        `This change is already ${current.status}. Refresh the session.`,
      );
    const next = patch(current, row.fingerprint);
    const change = memberPiChange.parse({
      ...current,
      status: next.status,
      error: next.error === undefined ? current.error : next.error,
      undo: next.undo === undefined ? current.undo : next.undo,
      receipt: next.receipt === undefined ? current.receipt : next.receipt,
      decidedAt: new Date().toISOString(),
    });
    const state = stateOf(change.status);
    await q
      .update(runOperation)
      .set({
        state,
        result: change,
        error: change.error,
        completedAt: state === "started" ? null : new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(runOperation.runId, runId),
          eq(runOperation.operationId, changeKey(id)),
        ),
      );
    return change;
  });
}

/** Expire every pending card of an ended session. */
export async function expirePendingPiChanges(db: Database, runId: RunId) {
  const pending = (await readPiChanges(db, runId)).filter(
    (change) => change.status === "pending",
  );
  for (const change of pending)
    await transitionPiChange(db, runId, change.id, ["pending"], () => ({
      status: "expired",
    }));
}
