import {
  type AuditEntityKind,
  type AuditFieldChange,
  auditLogActionSchema,
  auditLogChangeSchema as auditChangeSchema,
  type AuditStoredChanges,
} from "@cubby/schemas/audit";
import { type ActorContext, type AuditChannel } from "@cubby/schemas/context";
import { backgroundResultAlertEntities } from "@cubby/schemas/entity-roster";
import type { RunId } from "@cubby/schemas/identifiers";
import { runPurpose } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  mergeDatabaseChanges,
  scopedChangeIds,
  type DatabaseChanges,
} from "~/lib/doorbell";
import { refreshPredictionInputs } from "~/server/ai/fields/repo/prediction-refresh";
import type { Database, DrizzleTransaction } from "~/server/db";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { inHttpRequest } from "~/server/db/freshness/member-marker";
import { unwrapDb, runAfterCommit } from "~/server/db/helpers/core";
import { kernelApplyProvenance } from "~/server/db/kernel-apply-context";
import { auditLog } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  archivedFieldFallback,
  parseAuditLogBlobPointer,
} from "~/server/generic/audit-log/repo/audit-log-blob-archive";
import { captureAuditId } from "~/server/generic/audit-log/repo/audit-receipts";
import { recordChange } from "~/server/generic/changes/repo/change";
import { admitBackgroundAlerts } from "~/server/generic/push/repo/admission";
import type { RemovalAuditEntry } from "~/server/generic/removal/repo/core";
import { jsonCursor } from "~/server/lib/json-cursor";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

/** Fence preflight reads against newer writes under the household gate. */
export async function assertRecordWorkUnchanged(
  db: Database,
  records: readonly { entity: string; id: string }[],
  checkedAt: Date,
): Promise<void> {
  const { rows } = await unwrapDb(db).execute<{ changed: number }>(sql`
    SELECT 1 AS changed
    FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS record(entity text, id uuid)
    JOIN "AuditLog" a ON a."entityKind" = record.entity AND a."entityId" = record.id
    WHERE a."createdAt" > ${checkedAt.toISOString()}::timestamp
    LIMIT 1`);
  if (rows.length)
    throw createAppError(
      "RECORD_WORK_STALE",
      "A record changed during the work check. Refresh it and try again.",
    );
}

type AuditAction = z.infer<typeof auditLogActionSchema>;
export { auditLogActionSchema as auditActionSchema };

export type AuditChanges = Record<string, z.output<typeof auditChangeSchema>>;
const auditChangesSchema: z.ZodType<AuditChanges> = z.record(
  z.string(),
  auditChangeSchema,
);
const auditSightingChangesSchema = z.object({
  sightings: z.record(z.string(), z.record(z.string(), auditChangeSchema)),
});

function replaceUnhydratedArchivePointers(stored: unknown): unknown {
  if (!stored || typeof stored !== "object" || Array.isArray(stored))
    return stored;
  let replaced: Record<string, unknown> | null = null;
  for (const [field, value] of Object.entries(stored)) {
    const pointer = parseAuditLogBlobPointer(value);
    if (!pointer) continue;
    if (!replaced) replaced = { ...(stored as Record<string, unknown>) };
    replaced[field] = archivedFieldFallback(pointer);
  }
  return replaced ?? stored;
}

/**
 * Stored `AuditLog.changes` as flat field diffs. An `ImageSighting` event is
 * stored on its Image as `{ sightings: { <sighting id>: <field diffs> } }`
 * (sightings are not entities, so the Image is the audit subject); it reads
 * as `sightings.<field>` entries, or a lone `sighting` entry when the report
 * changed no tracked field, so the row still says what happened.
 */
export function readStoredChanges(stored: unknown) {
  const nested = auditSightingChangesSchema.safeParse(stored);
  if (!nested.success)
    return auditChangesSchema.parse(replaceUnhydratedArchivePointers(stored));
  const fields = Object.values(nested.data.sightings).flatMap((diff) =>
    Object.entries(diff).map(
      ([field, change]) => [`sightings.${field}`, change] as const,
    ),
  );
  return Object.fromEntries(
    fields.length > 0 ? fields : [["sighting", { to: "reported" }] as const],
  );
}

const auditCursor = jsonCursor(
  z.object({ createdAt: z.iso.datetime(), id: z.string().min(1) }),
  { prefix: "v1.", invalid: "Invalid audit log cursor" },
);

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

type AuditEntryFields = {
  entityKind: AuditEntityKind;
  entityId: string;
  changes?: AuditStoredChanges;
};

type AuditChange = { from: unknown; to: unknown };
export type AuditChangeMap = { [field: string]: AuditChange };

/** A create/update entry — anyone may write one; nothing cascades. */
type MutationAuditEntry = AuditEntryFields & {
  action: "create" | "update";
};

/**
 * A delete entry, and the proof that an embedding cascade ran with it.
 *
 * The removal-path invariant (root AGENTS.md) says every path that removes an
 * entity must soft-delete its `SearchDocument` rows in the same transaction
 * (retiring both lexical search and the Vectorize tombstone). The witness moves
 * the check to compile time: `cascadeRemoval` is the only thing that can
 * produce this type, and it does the cascade before it produces one — so a
 * removal path that writes a delete entry without cascading no longer
 * typechecks.
 *
 * Runtime detection stays: types can't see out-of-band SQL, migrations, or a
 * removal that writes no audit row at all.
 */
export type AuditEntryInput = MutationAuditEntry | RemovalAuditEntry;

type AuditLogUser = {
  id: string;
  name: string | null;
  email: string;
  image: string | null;
} | null;

export type AuditLogRow = Omit<
  typeof auditLog.$inferSelect,
  "action" | "changes" | "channel"
> & {
  action: AuditAction;
  changes: AuditChanges | null;
  channel: AuditChannel;
  user: AuditLogUser;
  identity: {
    shortcode: string | null;
    canonical: { shortcode: string | null } | null;
  } | null;
  device: { shortcode: string; name: string } | null;
  run: { shortcode: string } | null;
  client: { name: string | null } | null;
};

type DecodedAuditCursor = {
  createdAt: Date;
  createdAtIso: string;
  id: string;
};

/**
 * Base64-pack the timestamp and private PK into one opaque token.
 * Keeps 3-digit JS `Date.toISOString()` formatting so optimistic-concurrency
 * `entryKey` / `undoEntryKey` exact-string checks stay stable across readers.
 */
export function encodeAuditCursor(entry: {
  createdAt: Date;
  id: string;
}): string {
  return auditCursor.encode({
    createdAt: entry.createdAt.toISOString(),
    id: entry.id,
  });
}

/**
 * Microsecond-preserving keyset pagination cursor for audit log listings.
 * Accepts either a Postgres-projected ISO string (with 6-digit fractional
 * microseconds) or a JS Date.
 */
export function encodeAuditPageCursor(entry: {
  createdAt: Date | string;
  id: string;
}): string {
  return auditCursor.encode({
    createdAt:
      typeof entry.createdAt === "string"
        ? entry.createdAt
        : entry.createdAt.toISOString(),
    id: entry.id,
  });
}

export function decodeAuditCursor(cursor: string): DecodedAuditCursor {
  const payload = auditCursor.decode(cursor);
  return {
    createdAt: new Date(payload.createdAt),
    createdAtIso: payload.createdAt,
    id: payload.id,
  };
}

/**
 * Compute changes between before and after objects for specific fields.
 * Returns undefined if no changes detected.
 */
export function computeChanges<T extends object>(
  before: T,
  after: T,
  fields: (keyof T)[],
): AuditChangeMap | undefined {
  const changes: AuditChangeMap = {};

  for (const field of fields) {
    const fromVal = before[field];
    const toVal = after[field];

    // Deep compare for objects (like JSONB fields)
    const fromStr = JSON.stringify(fromVal);
    const toStr = JSON.stringify(toVal);

    if (fromStr !== toStr) {
      changes[String(field)] = { from: fromVal, to: toVal };
    }
  }

  return Object.keys(changes).length > 0 ? changes : undefined;
}

/**
 * Diff two id arrays where order doesn't matter — e.g. a `blockedByIds`
 * full-replacement set — unlike {@link computeChanges}' order-sensitive
 * (JSON.stringify) diff. Compares sorted copies so a mere reorder doesn't
 * register as a change; the returned `from`/`to` preserve the original
 * (unsorted) arrays. Returns `undefined` when the sets are equal.
 */
export function diffUnorderedIdSet<T extends string>(
  before: readonly T[],
  after: readonly T[],
): { from: T[]; to: T[] } | undefined {
  const beforeSorted = [...before].sort();
  const afterSorted = [...after].sort();
  if (JSON.stringify(beforeSorted) === JSON.stringify(afterSorted)) {
    return undefined;
  }
  return { from: [...before], to: [...after] };
}

/**
 * The column is typed as flat diffs so every reader must go through
 * {@link readStoredChanges}; the one nested shape (a sighting event on its
 * Image) is written here.
 */
const storedChanges = (
  changes: AuditStoredChanges | undefined,
): Record<string, AuditFieldChange> | undefined =>
  // SAFETY: jsonb stores either shape as-is; `readStoredChanges` reads both.
  changes as Record<string, AuditFieldChange> | undefined;

/**
 * Whether an `AuditLog` row (`alias`) is an automatic change by Cubby: kernel
 * provenance or a non-`member_session` Run. A member's own edit may carry a
 * `member_session` Run as a batch receipt without being automatic.
 */
export const automaticAuditRowSql = (alias = "a"): SQL => {
  const row = sql.identifier(alias);
  // includes-deleted: a soft-deleted Run still wrote this historical audit row automatically.
  return sql`(${row}.provenance IS NOT NULL OR (${row}."runId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "Run" _auto_run
    WHERE _auto_run.id = ${row}."runId"
      AND _auto_run.purpose <> ${runPurpose.enum.member_session}
  )))`;
};

/**
 * Name the Run a write belongs to on its history, without the authority
 * `actorInRun` gives. A Run the actor already carries stays.
 */
export const auditedInRun = (
  actor: ActorContext,
  runId: RunId,
): ActorContext => ({ ...actor, receiptRunId: actor.receiptRunId ?? runId });

const auditActorColumns = (actor: ActorContext) => ({
  userId: actor.userId,
  channel: actor.channel,
  writeSource: actor.writeSource ?? null,
  oauthClientId: actor.oauthClientId,
  clientName: actor.clientName ?? null,
  deviceId: actor.deviceId,
  runId: actor.runId ?? actor.receiptRunId ?? null,
});

// The audit shares its writer's transaction. Its notification must preserve
// known subject identities when the transaction unions all producers' hints.
const auditSubjectShortcode = () =>
  inHttpRequest()
    ? sql<
        string | null
      >`(select ${entityIdentity.shortcode} from ${entityIdentity} where ${entityIdentity.id} = ${auditLog}.${sql.identifier(auditLog.entityId.name)})`
    : sql<null>`null`;

function auditRowValues(actor: ActorContext, entry: AuditEntryInput) {
  return {
    entityKind: entry.entityKind,
    entityId: entry.entityId,
    action: entry.action,
    changes: storedChanges(entry.changes),
    ...auditActorColumns(actor),
    provenance: kernelApplyProvenance(entry.entityKind, entry.entityId),
  };
}

async function scheduleBackgroundAlertsIfEligible(
  db: Database | DrizzleTransaction,
  actor: ActorContext,
  entries: readonly AuditEntryInput[],
  insertedIds: readonly string[],
): Promise<void> {
  if (
    actor.runId &&
    entries.some(
      (entry) =>
        entry.action === "create" &&
        backgroundResultAlertEntities.some(
          (entity) => entity === entry.entityKind,
        ),
    ) &&
    (await admitBackgroundAlerts(db, [...insertedIds]))
  ) {
    await runAfterCommit(db, async () => {
      await enqueueBackgroundJob(
        { version: BACKGROUND_JOB_MESSAGE_VERSION, kind: "push_deliver" },
        { delaySeconds: 120 },
      );
    });
  }
}

export async function logAuditEntry(
  db: Database | DrizzleTransaction,
  actor: ActorContext,
  entry: AuditEntryInput,
): Promise<string | null> {
  const [inserted] = await unwrapDb(db)
    .insert(auditLog)
    .values(auditRowValues(actor, entry))
    .returning({
      id: auditLog.id,
      createdAt: auditLog.createdAt,
      shortcode: auditSubjectShortcode(),
    });
  if (inserted) {
    captureAuditId(inserted.id);
    await refreshPredictionInputs(db, actor, [entry]);
    await scheduleBackgroundAlertsIfEligible(db, actor, [entry], [inserted.id]);
    await recordChange(db, {
      kind: "source",
      categories: [entry.entityKind, "auditLog"],
      changes: {
        [entry.entityKind]: inserted.shortcode
          ? scopedChangeIds(entry.entityKind, [inserted.shortcode])
          : null,
      },
    });
    return encodeAuditCursor(inserted);
  }
  return null;
}

const auditRecordKeys = [
  "entityKind",
  "entityId",
  "action",
  "changes",
  "userId",
  "channel",
  "writeSource",
  "oauthClientId",
  "clientName",
  "deviceId",
  "runId",
  "provenance",
] as const satisfies readonly (keyof typeof auditLog.$inferInsert)[];
const auditRecordColumns = sql.join(
  auditRecordKeys.map((key) => sql.identifier(auditLog[key].name)),
  sql`, `,
);
const auditRecordTypes = sql.join(
  auditRecordKeys.map(
    (key) =>
      sql`${sql.identifier(auditLog[key].name)} ${sql.raw(auditLog[key].getSQLType())}`,
  ),
  sql`, `,
);

/**
 * Insert multiple audit log entries in a single batch operation.
 * Much more efficient than calling logAuditEntry in a loop (40x faster for 100 items).
 */
export async function logAuditEntries(
  db: Database | DrizzleTransaction,
  actor: ActorContext,
  entries: AuditEntryInput[],
): Promise<void> {
  if (entries.length === 0) return;

  // A kernel apply's rows carry its scope, version and inputs.
  const auditRecords = entries.map((entry) => auditRowValues(actor, entry));

  // One jsonb parameter however many rows: a layer's audit stays within the
  // per-statement bind budget.
  const inserted = await unwrapDb(db).execute<{
    id: string;
    entityKind: AuditEntityKind;
    shortcode: string | null;
  }>(
    sql`INSERT INTO ${auditLog} (${auditRecordColumns})
      SELECT ${auditRecordColumns} FROM jsonb_to_recordset(${JSON.stringify(auditRecords)}::jsonb)
        AS record(${auditRecordTypes})
      RETURNING ${sql.identifier(auditLog.id.name)} AS id, ${sql.identifier(auditLog.entityKind.name)} AS "entityKind", ${auditSubjectShortcode()} AS shortcode`,
    "objects",
  );
  for (const row of inserted) captureAuditId(row.id);
  await refreshPredictionInputs(db, actor, entries);
  await scheduleBackgroundAlertsIfEligible(
    db,
    actor,
    entries,
    inserted.map((row) => row.id),
  );
  if (inHttpRequest()) {
    const changes: DatabaseChanges = { auditLog: null };
    for (const row of inserted)
      mergeDatabaseChanges(changes, {
        [row.entityKind]: row.shortcode
          ? scopedChangeIds(row.entityKind, [row.shortcode])
          : null,
      });
    await recordChange(db, {
      kind: "source",
      categories: Object.keys(changes),
      changes,
    });
  }
}
