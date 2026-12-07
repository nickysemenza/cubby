/**
 * Evidence appends (ADR 0029 sections 1 and 5). Rows are insert-only; a
 * correction or withdrawal is a new row. An append takes the gate before it
 * inserts; the evidence table's unique constraints on source
 * identity decide a race between two writers of the same observation, and the
 * loser inserts nothing.
 * In the same transaction it stores the rows' fact keys where the kind keeps
 * them, and dirties every scope they discover or that read one of their keys, including the declared
 * read-index memberships of the inserted rows, and wakes the runner after
 * commit only when it dirtied one.
 */
import { generateShortcode } from "@cubby/shared";
import { retryWithBackoff } from "@cubby/shared/retry";
import { getTableColumns, getTableName, inArray } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  repositoryQueries,
  repositorySavepoint,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { isEntityShortcodeCollision } from "~/server/entity-kernel/repo/entity-identity-writer";

import type {
  ColumnValues,
  EvidenceKind,
  EvidenceRow,
  FactRef,
  Key,
  ScopeRef,
} from "./define";
import { markDirty } from "./dirty";
import { storeFactKeys } from "./evidence-keys";
import {
  anyGateHeld,
  enterHouseholdGate,
  isPgDeadlock,
  type GateLane,
} from "./gate";
import { membershipKeys, relatedMemberships, rowIndexKeys } from "./index-keys";
import { tableKey, columnKey } from "./keys";
import type { KernelRegistry } from "./registry";
import { wakeAfterCommit } from "./wake";

/** A losing source-identity race must discard its unused Entity reservation. */
async function insertEvidence(
  db: Database,
  evidence: EvidenceKind,
  values: ColumnValues[],
): Promise<ColumnValues[]> {
  if (!evidence.entity) {
    // SAFETY: evidenceRow checked the insert model for this same table.
    return (await repositoryQueries(db)
      .insert(evidence.table)
      .values(values as never[])
      .onConflictDoNothing()
      .returning()) as ColumnValues[];
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return await repositorySavepoint(db, async (q) => {
        const entity = evidence.entity;
        const rows = entity
          ? values.map((row) => ({
              ...row,
              id: row.id ?? crypto.randomUUID(),
              shortcode: row.shortcode ?? generateShortcode(entity),
            }))
          : values;
        const reserved = entity
          ? await q
              .insert(entityIdentity)
              .values(
                rows.map((row) => ({
                  id: String(row.id),
                  shortcode: String(row.shortcode),
                  kind: entity,
                })),
              )
              .onConflictDoNothing({ target: entityIdentity.id })
              .returning({ id: entityIdentity.id })
          : [];
        // SAFETY: `evidenceRow` typed these values as this table's insert model;
        // returning() selects that same table's rows.
        const inserted = (await q
          .insert(evidence.table)
          .values(rows as never[])
          .onConflictDoNothing()
          .returning()) as ColumnValues[];
        const accepted = new Set(inserted.map((row) => String(row.id)));
        const unused = reserved
          .filter((row) => !accepted.has(row.id))
          .map((row) => row.id);
        if (unused.length)
          await q
            .delete(entityIdentity)
            .where(inArray(entityIdentity.id, unused));
        return inserted;
      });
    } catch (error) {
      if (
        !evidence.entity ||
        !isEntityShortcodeCollision(error, getTableName(evidence.table)) ||
        attempt === 9
      )
        throw error;
    }
  }
  throw new Error("Failed to reserve evidence identities");
}

const MAIL_EVIDENCE_KINDS = new Set([
  "email",
  "emailPrediction",
  "mailOriginal",
  "emailLinkEvent",
]);

const MEDIA_EVIDENCE_KINDS = new Set(["image.execution", "image.observation"]);

function appendGateLane(kinds: Iterable<string>): GateLane {
  let sawMail = false;
  let sawMedia = false;
  for (const kind of kinds) {
    if (MAIL_EVIDENCE_KINDS.has(kind)) {
      sawMail = true;
    } else if (MEDIA_EVIDENCE_KINDS.has(kind)) {
      sawMedia = true;
    } else {
      return "money";
    }
  }
  if (sawMail && !sawMedia) return "mail";
  if (sawMedia && !sawMail) return "media";
  return "money";
}

export async function append(
  db: Database,
  registry: KernelRegistry,
  rows: readonly EvidenceRow[],
  options: { runId?: string | null; changedKeys?: readonly string[] } = {},
): Promise<FactRef[]> {
  if (!rows.length) return [];
  const groups = new Map<
    string,
    { evidence: EvidenceKind; values: ColumnValues[] }
  >();
  for (const row of rows) {
    const group = groups.get(row.evidence.kind) ?? {
      evidence: row.evidence,
      values: [],
    };
    group.values.push(row.values);
    groups.set(row.evidence.kind, group);
  }
  const runAppend = () =>
    repositoryTransactionDatabase(db, async (tx) => {
      const q = repositoryQueries(tx);
      if (!anyGateHeld(q)) {
        const lane = appendGateLane(groups.keys());
        await enterHouseholdGate(tx, "member", undefined, lane);
      }
      const facts: { kind: string; id: string; keys: Key[] }[] = [];
      const discovers: ScopeRef[] = [];
      // A predicate read of an evidence table depends on index membership.
      const indexKeys: Key[] = [];
      for (const { evidence, values } of groups.values()) {
        const hasRun = "runId" in getTableColumns(evidence.table);
        const insertValues = values.map((value) =>
          hasRun && options.runId && value.runId === undefined
            ? { ...value, runId: options.runId }
            : value,
        );
        const inserted = await insertEvidence(tx, evidence, insertValues);
        await storeFactKeys(q, evidence, inserted);
        for (const row of inserted) {
          // SAFETY: returned rows are this evidence table's select model.
          const typed = row as Parameters<EvidenceKind["keys"]>[0];
          facts.push({
            kind: evidence.kind,
            id: String(row.id),
            keys: evidence.keys(typed),
          });
          discovers.push(...evidence.discovers(typed));
        }
        const name = getTableName(evidence.table);
        indexKeys.push(
          ...inserted.flatMap((row) => rowIndexKeys(registry, name, row)),
          ...membershipKeys(
            await relatedMemberships(
              tx,
              registry,
              inserted.map((row) => ({
                table: name,
                id: String(row.id),
                before: null,
                after: row,
              })),
            ),
            true,
          ),
        );
      }
      const dirtied = await markDirty(q, registry, {
        keys: [
          ...new Set([
            ...facts.flatMap((fact) => fact.keys),
            ...(options.changedKeys ?? []),
            ...indexKeys,
            ...[...groups.values()]
              .filter(({ evidence }) =>
                facts.some((fact) => fact.kind === evidence.kind),
              )
              .flatMap(({ evidence }) => [
                tableKey(getTableName(evidence.table)),
                ...registry
                  .readers(getTableName(evidence.table))
                  .flatMap((reader) =>
                    reader.columns.map((column) =>
                      columnKey(getTableName(evidence.table), column),
                    ),
                  ),
              ]),
          ]),
        ],
        discovers,
        reason: `evidence:${[...groups.keys()].join(",")}`,
      });
      if (dirtied.count) await wakeAfterCommit(tx, dirtied);
      return facts.map((fact) => ({ kind: fact.kind, id: fact.id }));
    });
  if ("rollback" in repositoryQueries(db)) return runAppend();
  return retryWithBackoff(runAppend, {
    delayFor: (result, attempt) =>
      !result.ok && isPgDeadlock(result.error) && attempt < 3
        ? 25 + attempt * 50
        : null,
  });
}
