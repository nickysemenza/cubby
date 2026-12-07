/**
 * Decisions (ADR 0029 section 1): four independent channels, each resolved
 * by its newest row. A later assignment never removes a veto, and one
 * identity decision never removes another pair's. The insert takes the
 * gate first; the scopes that read the subject are dirtied in the same
 * transaction. A
 * decision on an authored entity's field is applied by that entity's own
 * writer in the same transaction, and a `reject` runs the record's delete
 * policy and marks its `RecordKey` so its evidence does not recreate it.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { type EntityRef, parseEntityRef } from "@cubby/schemas/identifiers";
import {
  FIELDS_SCOPE,
  QUALITY_SCOPE,
  recordScopeKey,
} from "@cubby/schemas/kernel/capability";
import { DECISION_KINDS } from "@cubby/schemas/kernel/stage";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { isShortcodeEntity } from "~/server/entity-kernel/repo/entity-identity";

import { settleAskOutcome } from "./ask";
import type { DecisionInput, DecisionRef, ScopeRef } from "./define";
import { markDirty } from "./dirty";
import { admitHouseholdGate } from "./gate";
import { clearRejected, markRejected, removeRecords } from "./identity";
import { membershipKeys, relatedMemberships, rowIndexKeys } from "./index-keys";
import {
  askOfSubject,
  askOutcomes,
  ASK_OUTCOME_FIELD,
  columnKey,
  decisionKey,
  hashCanonical,
  ownerKey,
  scopeOwnerKey,
  rowKey,
  tableKey,
  VETO_SEPARATOR,
} from "./keys";
import { KernelContractError } from "./reads";
import type { KernelRegistry } from "./registry";
import { wakeAfterCommit } from "./wake";

export type StoredDecision = DecisionInput & {
  id: string;
  slot: string;
  other: string | null;
};

/** A `set`/`none` assignment of one authored field on a shortcode-entity record. */
type AuthoredFieldDecision = Omit<
  StoredDecision,
  "channel" | "kind" | "field"
> & { channel: "assignment"; kind: "set" | "none"; field: string };

/** A rejection of a shortcode-entity record no reconciler owns. */
type RecordRejectDecision = Omit<StoredDecision, "channel" | "kind"> & {
  channel: "rejection";
  kind: "reject";
};

/**
 * The entity writers a caller supplies: the authored entity's ordinary writer
 * for a field decision, or its delete policy for a rejection of a record no
 * reconciler owns. Both receive the resolved record; ask, drift, bank,
 * observation and link subjects never reach them.
 */
export type DecisionWriters = {
  field?(
    tx: Database,
    record: EntityRef,
    decision: AuthoredFieldDecision,
  ): Promise<void>;
  reject?(
    tx: Database,
    record: EntityRef,
    decision: RecordRejectDecision,
  ): Promise<void>;
  /** Scopes already handled by the caller in the same transaction. */
  excludes?: readonly ScopeRef[];
};

const actorKind = (actor: ActorContext) =>
  actor.channel === "system" ? "system" : actor.agentId ? "agent" : "member";

/** `entity:id` → its parts; subjects that are not records return null. */
const recordOf = (subject: string, registry: KernelRegistry) => {
  const match = /^([A-Za-z][\w-]*):([0-9a-f-]{36})$/u.exec(subject);
  if (!match) return null;
  const entity = match[1]!;
  return isShortcodeEntity(entity) ||
    [...registry.reconcilers.values()].some((reconciler) =>
      reconciler.writes.some(
        (target) => (target.entity ?? target.name) === entity,
      ),
    )
    ? { entity, id: match[2]! }
    : null;
};

/** A shortcode-entity record subject, parsed once; reconciler table targets are not authored records. */
const authoredRecordOf = (subject: string): EntityRef | null => {
  const match = /^([A-Za-z][\w-]*):([0-9a-f-]{36})$/u.exec(subject);
  const entity = match?.[1];
  return match && entity && isShortcodeEntity(entity)
    ? parseEntityRef(entity, match[2])
    : null;
};

/** Whether a registered reconciler owns `entity.field` (a `fields` scope's column, say). */
const ownsField = (registry: KernelRegistry, entity: string, field: string) =>
  [...registry.reconcilers.values()].some((reconciler) =>
    reconciler.writes.some(
      (ref) =>
        (ref.entity ?? ref.name) === entity && ref.columns.includes(field),
    ),
  );

const UUID_REF =
  /^([A-Za-z][\w-]*:)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;

/**
 * `prefix:<uuid>` with the uuid in canonical lowercase. Subjects and fields
 * (`email:`, `emailEvent:`, `link:` and the rest) are stored only in this form,
 * so readers compare them, and JSON copies of their uuids, as exact text.
 */
const canonicalRef = (value: string) =>
  value.replace(
    UUID_REF,
    (_, prefix: string, id: string) => prefix + id.toLowerCase(),
  );

const EVENT_LINK_REF =
  /^link:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;

const canonicalDecision = (decision: DecisionInput): DecisionInput => ({
  ...decision,
  subject: canonicalRef(decision.subject),
  ...(decision.field
    ? {
        field: EVENT_LINK_REF.test(decision.field)
          ? decision.field.toLowerCase()
          : canonicalRef(decision.field),
      }
    : {}),
});

async function normalize(decision: DecisionInput) {
  const allowed: readonly string[] = DECISION_KINDS[decision.channel];
  if (!allowed.includes(decision.kind))
    throw new KernelContractError(
      `${decision.kind} is not a ${decision.channel} decision`,
    );
  switch (decision.channel) {
    case "assignment":
      if (!decision.field)
        throw new KernelContractError("An assignment names its field");
      return { subject: decision.subject, slot: decision.field, other: null };
    case "veto":
      if (!decision.field)
        throw new KernelContractError("A veto names its field");
      return {
        subject: decision.subject,
        slot: `${decision.field}${VETO_SEPARATOR}${await hashCanonical(decision.value ?? null)}`,
        other: null,
      };
    case "identity": {
      if (!decision.field || decision.field === decision.subject)
        throw new KernelContractError(
          "An identity decision names two subjects",
        );
      const [subject, other] = [decision.subject, decision.field].sort();
      return { subject: subject!, slot: other!, other: other! };
    }
    case "rejection":
      return { subject: decision.subject, slot: "", other: null };
  }
}

export async function decide(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  inputs: readonly DecisionInput[],
  writers: DecisionWriters = {},
): Promise<DecisionRef[]> {
  if (!inputs.length) return [];
  const decisions = inputs.map(canonicalDecision);
  const normalized = await Promise.all(decisions.map(normalize));
  return repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    const rows = decisions.map((decision, index) => ({
      id: crypto.randomUUID(),
      channel: decision.channel,
      subject: normalized[index]!.subject,
      slot: normalized[index]!.slot,
      field: decision.channel === "identity" ? null : (decision.field ?? null),
      kind: decision.kind,
      value: decision.value ?? null,
      other: normalized[index]!.other,
      actorKind: actorKind(actor),
      actorId: actor.agentId ?? actor.userId,
      proposalHash: decision.proposalHash ?? null,
    }));
    await admitHouseholdGate(q);
    // The newest decision in a slot wins. One clock reading per statement
    // orders separate calls; each row's ordinal orders one call's rows.
    await q.execute(sql`
      WITH base AS MATERIALIZED (SELECT clock_timestamp() AS at)
      INSERT INTO "Decision" (id, channel, subject, slot, field, kind, value, other, "actorKind", "actorId", "proposalHash", at)
      SELECT d.id, d.channel, d.subject, d.slot, d.field, d.kind, d.value, d.other, d."actorKind", d."actorId", d."proposalHash",
        base.at + d.ord * interval '1 microsecond'
      FROM base, ROWS FROM (jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS (
        id uuid, channel text, subject text, slot text, field text, kind text, value jsonb,
        other text, "actorKind" text, "actorId" text, "proposalHash" text))
        WITH ORDINALITY AS d(id, channel, subject, slot, field, kind, value, other,
          "actorKind", "actorId", "proposalHash", ord)`);
    const stored: StoredDecision[] = decisions.map((decision, index) => ({
      ...decision,
      ...normalized[index]!,
      id: rows[index]!.id,
    }));
    const discovered: ScopeRef[] = [];
    // A rejection or its clearing changes the record's RecordKey ownership;
    // a plain removal changes the record's row and read-index memberships.
    const removalKeys: string[] = [];
    // A record's own scopes rerun on any decision about it, including one
    // they never read before (its first decision).
    const records = stored.flatMap((decision) =>
      [decision.subject, decision.other].flatMap((subject) => {
        const record = subject ? recordOf(subject, registry) : null;
        return record ? [record] : [];
      }),
    );
    const { recordPiWrites } = await import("~/server/db/pi-write-context");
    await recordPiWrites(
      tx,
      records.map(({ id }) => id),
    );
    if (records.length) {
      const owners = await q.execute<{ kind: string; key: string }>(sql`
        SELECT DISTINCT rk."scopeKind" AS kind, rk."scopeKey" AS key FROM "RecordKey" rk
        JOIN jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS r(entity text, id uuid)
          ON rk.entity = r.entity AND rk."entityId" = r.id`);
      discovered.push(...owners.rows);
      for (const record of records) {
        const capability = registry.machinery.get(record.entity);
        if (capability?.fields)
          discovered.push({
            kind: FIELDS_SCOPE,
            key: recordScopeKey(record.entity, record.id),
          });
        if (capability?.quality)
          discovered.push({
            kind: QUALITY_SCOPE,
            key: recordScopeKey(record.entity, record.id),
          });
      }
    }
    for (const decision of stored) {
      discovered.push(...(decision.scopes ?? []));
      const record = recordOf(decision.subject, registry);
      const authored = authoredRecordOf(decision.subject);
      if (decision.channel === "rejection" && record) {
        removalKeys.push(ownerKey(record.entity, record.id));
        if (decision.kind === "reject") {
          const owners = await markRejected(q, record.entity, record.id);
          discovered.push(...owners);
          removalKeys.push(...owners.map(scopeOwnerKey));
          // The owning scope's target names the record's delete policy.
          const owner = owners[0];
          const target = owner
            ? registry.reconcilers
                .get(owner.kind)
                ?.writes.find(
                  (ref) => (ref.entity ?? ref.name) === record.entity,
                )
            : undefined;
          if (owner && target) {
            // The kernel removes its own record; the delete rows carry the decision.
            await withKernelApply(
              {
                scope: owner,
                version: registry.reconcilers.get(owner.kind)?.version ?? 0,
                inputs: [
                  {
                    kind: "decision",
                    id: decision.id,
                    subject: decision.subject,
                  },
                ],
              },
              async () => {
                const removed = await removeRecords(tx, target, [record.id]);
                for (const row of removed)
                  removalKeys.push(
                    tableKey(target.name),
                    rowKey(target.name, record.id),
                    ...[...target.columns, ...(target.createOnly ?? [])].map(
                      (column) => columnKey(target.name, column),
                    ),
                    ...rowIndexKeys(registry, target.name, row),
                  );
              },
            );
          } else if (writers.reject && authored)
            await writers.reject(tx, authored, {
              ...decision,
              channel: "rejection",
              kind: "reject",
            });
          else
            throw new KernelContractError(
              `No reconciler owns ${decision.subject} and no delete policy was supplied`,
            );
        } else {
          const owners = await clearRejected(q, record.entity, record.id);
          discovered.push(...owners);
          removalKeys.push(...owners.map(scopeOwnerKey));
        }
      }
      const askHash = askOfSubject(decision.subject);
      if (askHash && decision.channel === "assignment") {
        const outcome = askOutcomes.find((value) => value === decision.value);
        if (decision.field !== ASK_OUTCOME_FIELD || !outcome)
          throw new KernelContractError(
            `An ask decision sets ${ASK_OUTCOME_FIELD} to one of ${askOutcomes.join(", ")}`,
          );
        await settleAskOutcome(
          tx,
          registry,
          askHash,
          outcome,
          actorKind(actor),
        );
        continue;
      }
      // A column a reconciler owns takes its decision through that
      // reconciler; the entity's writer applies only authored columns.
      // A `release` of an authored field names no writer.
      if (
        authored &&
        writers.field &&
        decision.channel === "assignment" &&
        (decision.kind === "set" || decision.kind === "none") &&
        decision.field &&
        !ownsField(registry, authored.entity, decision.field)
      )
        await writers.field(tx, authored, {
          ...decision,
          channel: "assignment",
          kind: decision.kind,
          field: decision.field,
        });
    }
    const assignments = await relatedMemberships(
      tx,
      registry,
      rows.map((row) => ({
        table: "Decision",
        id: row.id,
        before: null,
        after: row,
      })),
    );
    const dirtied = await markDirty(q, registry, {
      keys: [
        ...new Set(
          stored.flatMap((decision) => [
            decisionKey(decision.subject),
            ...(decision.other ? [decisionKey(decision.other)] : []),
          ]),
        ),
        ...removalKeys,
        // Decisions are insert-only: a row's read-index membership is fixed.
        ...rows.flatMap((row) => rowIndexKeys(registry, "Decision", row)),
        ...membershipKeys(assignments, true),
      ],
      discovers: discovered,
      excludes: writers.excludes,
      memberDecided: actorKind(actor) === "member",
      reason: "decision",
    });
    if (dirtied.count) await wakeAfterCommit(tx, dirtied);
    return stored.map((decision) => ({
      id: decision.id,
      subject: decision.subject,
    }));
  });
}
