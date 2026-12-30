import type { ActorContext } from "@cubby/schemas/context";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  logAuditEntries,
  type AuditChangeMap,
  type AuditEntryInput,
} from "~/server/generic/audit-log/repo/audit-log";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

/** Compare stored values, including JSON evidence and observation timestamps. */
function evidenceChanges<T extends object>(
  before: T | undefined,
  after: T,
): AuditChangeMap | undefined {
  const changes: AuditChangeMap = {};
  for (const [key, value] of Object.entries(after)) {
    if (key === "id") continue;
    const previousValue: unknown =
      before && Object.hasOwn(before, key)
        ? (before as Record<string, unknown>)[key]
        : undefined;
    if (
      canonicalJson(jsonSnapshot.parse(previousValue)) !==
      canonicalJson(jsonSnapshot.parse(value))
    )
      changes[key] = { from: previousValue ?? null, to: value };
  }
  return Object.keys(changes).length ? changes : undefined;
}

/** Audit entries for evidence rows whose stored values changed, in `after` order. */
export function evidenceAuditEntries<T extends { id: string }>(
  entityKind: "sourceTransactionRecord" | "transactionImport",
  before: readonly T[],
  after: readonly T[],
): AuditEntryInput[] {
  const previous = new Map(before.map((row) => [row.id, row]));
  const entries: AuditEntryInput[] = [];
  for (const row of after) {
    const prior = previous.get(row.id);
    const changes = evidenceChanges(prior, row);
    if (changes)
      entries.push({
        entityKind,
        entityId: row.id,
        action: prior ? "update" : "create",
        changes,
      });
  }
  return entries;
}

export async function auditEvidenceRows<T extends { id: string }>(
  db: Database | DrizzleTransaction,
  actor: ActorContext,
  entityKind: "sourceTransactionRecord" | "transactionImport",
  before: readonly T[],
  after: readonly T[],
) {
  await logAuditEntries(
    db,
    actor,
    evidenceAuditEntries(entityKind, before, after),
  );
}
