/**
 * A person's field writes are decisions (ADR 0028 item 4, ADR 0036).
 * An edit records an assignment directly in `Decision`; an edit over a value
 * Cubby held also records a veto and enqueues async `field_fill` jobs for at
 * most 25 sibling records where Cubby holds the same value, those sharing a
 * parent first. Entity writers write columns directly without kernel holding.
 */
import type { ActorContext } from "@cubby/schemas/context";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { undecidedFieldValue } from "@cubby/schemas/field-suggestion-policy";
import { getTableColumns, sql } from "drizzle-orm";
import { z } from "zod";

import type { FieldValue } from "~/server/ai/policy/field-rules";
import { afterResponse } from "~/server/cf-env";
import type { DrizzleTransaction } from "~/server/db";
import { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  runAfterCommit,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decision } from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";
import { enqueueBackgroundJob } from "~/server/worker/background-jobs";

import {
  fieldsPlanOf,
  type EntityFieldsPlan,
  type FieldPlan,
  type FieldsChanges,
  type FieldsRow,
} from "./plan";

/** Records one correction rechecks (ADR 0028 item 5). */
const RECHECK_LIMIT = 25;

const decisionKindSchema = z.enum([
  "set",
  "none",
  "release",
  "veto",
  "same",
  "distinct",
  "reject",
]);
type DecisionKind = z.infer<typeof decisionKindSchema>;

type FieldEdit = {
  field: string;
  /** The stored value before the edit, as JSON. */
  from: FieldValue;
  /** The value the person chose, as JSON. */
  to: FieldValue;
};

const isPerson = (actor: ActorContext) => actor.channel !== "system";
const recordSubject = (entity: string, recordId: string) =>
  `${entity}:${recordId}`;

/**
 * Queue `field_fill` for each target once the write commits, so the consumer
 * never reads the record before it is visible.
 */
async function enqueueFieldFillBestEffort(
  db: Database | DrizzleTransaction,
  targets: readonly { entity: ShortcodeEntity; recordId: string }[],
): Promise<void> {
  if (!targets.length) return;
  const deduped = new Map<
    string,
    { entity: ShortcodeEntity; recordId: string }
  >();
  for (const t of targets) {
    deduped.set(`${t.entity}:${t.recordId}`, t);
  }
  const send = async () => {
    for (const target of deduped.values()) {
      await enqueueBackgroundJob({
        version: 4,
        kind: "field_fill",
        entity: target.entity,
        recordId: target.recordId,
      });
    }
  };
  const publish = () =>
    afterResponse(() =>
      send().catch(() => {
        // SILENT: Best-effort async field-fill enqueue; daily upkeep backstops missed fills.
      }),
    );
  await runAfterCommit(db, publish).catch(publish);
}

/** The newest assignment kind in force per field of one record. */
export async function assignmentsInForce(
  db: Database,
  entity: ShortcodeEntity,
  recordId: string,
  fields: readonly string[],
): Promise<Map<string, { kind: DecisionKind; value: unknown }>> {
  if (!fields.length) return new Map();
  const rows = z
    .array(
      z.object({
        slot: z.string(),
        kind: decisionKindSchema,
        value: z.unknown(),
      }),
    )
    .parse(
      (
        await repositoryQueries(db).execute<FieldsRow>(sql`
          SELECT DISTINCT ON (d.slot) d.slot, d.kind, d.value FROM "Decision" d
          WHERE d.channel = ${"assignment"}
            AND d.subject = ${recordSubject(entity, recordId)}
            AND d.slot = ANY(${textArrayParam(fields)})
          ORDER BY d.slot, d.at DESC, d.id DESC`)
      ).rows,
    );
  return new Map(
    rows
      .filter((row) => row.kind !== "release")
      .map((row) => [row.slot, { kind: row.kind, value: row.value }]),
  );
}

/** Up to 25 sibling record ids where Cubby holds `value`, sharing a parent first. */
async function recheckSiblingIds(
  db: Database,
  plan: EntityFieldsPlan,
  field: FieldPlan,
  recordId: string,
  value: FieldValue,
): Promise<string[]> {
  const columns = getTableColumns(plan.table);
  const column = (key: string) => sql.identifier(columns[key]!.name);
  const shares = field.parents.length
    ? sql.join(
        field.parents.map(
          (key) => sql`t.${column(key)} = subject.${column(key)}`,
        ),
        sql` OR `,
      )
    : sql`false`;
  const live = plan.hasDeletedAt
    ? sql`AND t.${column("deletedAt")} IS NULL`
    : sql``;
  const rows = z.array(z.object({ id: z.string() })).parse(
    (
      await repositoryQueries(db).execute<FieldsRow>(sql`
          SELECT t.id::text AS id FROM ${plan.table} t
          JOIN ${plan.table} subject ON subject.id = ${recordId}::uuid
          WHERE t.id <> subject.id AND t.${column(field.key)}::text = ${String(value)} ${live}
            AND COALESCE((
              SELECT d.kind FROM "Decision" d
              WHERE d.channel = ${"assignment"}
                AND d.subject = ${`${plan.entity}:`} || t.id::text AND d.slot = ${field.key}
              ORDER BY d.at DESC, d.id DESC LIMIT 1), ${"release"}) = ${"release"}
          ORDER BY ${field.parents.length ? sql`(${shares}) IS TRUE DESC,` : sql``} t.id
          LIMIT ${RECHECK_LIMIT}`)
    ).rows,
  );
  return rows.map((row) => row.id);
}

/**
 * Record a person's or an import's edits of `fields` columns directly in
 * `Decision` inside the caller's transaction, and return any sibling records
 * that should be re-evaluated asynchronously.
 */
async function recordFieldEdits(
  db: Database,
  actor: ActorContext,
  plan: EntityFieldsPlan,
  recordId: string,
  edits: readonly FieldEdit[],
): Promise<{ entity: ShortcodeEntity; recordId: string }[]> {
  const fields = edits.flatMap((edit) => {
    const field = plan.fields.find((candidate) => candidate.key === edit.field);
    return field ? [{ field, edit }] : [];
  });
  if (!fields.length) return [];

  const subject = recordSubject(plan.entity, recordId);
  const held = await assignmentsInForce(
    db,
    plan.entity,
    recordId,
    fields.map(({ field }) => field.key),
  );

  const actorKind: typeof decision.$inferInsert.actorKind =
    actor.channel === "system" ? "system" : actor.agentId ? "agent" : "member";
  const rowsToInsert: (typeof decision.$inferInsert)[] = [];
  const recheckTargets: { entity: ShortcodeEntity; recordId: string }[] = [];

  for (const { field, edit } of fields) {
    const none = undecidedFieldValue(plan.entity, field.key, edit.to);
    rowsToInsert.push({
      channel: "assignment",
      kind: none ? "none" : "set",
      subject,
      slot: field.key,
      field: field.key,
      value: none ? null : edit.to,
      actorKind,
      actorId: actor.userId,
    });

    const correctsCubby =
      isPerson(actor) &&
      field.apply === "auto" &&
      !held.has(field.key) &&
      !undecidedFieldValue(plan.entity, field.key, edit.from) &&
      String(edit.from) !== String(edit.to);
    if (!correctsCubby) continue;

    rowsToInsert.push({
      channel: "veto",
      kind: "veto",
      subject,
      slot: `${field.key}:${String(edit.from)}`,
      field: field.key,
      value: edit.from,
      actorKind,
      actorId: actor.userId,
    });

    const siblingIds = await recheckSiblingIds(
      db,
      plan,
      field,
      recordId,
      edit.from,
    );
    for (const siblingId of siblingIds) {
      recheckTargets.push({ entity: plan.entity, recordId: siblingId });
    }
  }

  if (rowsToInsert.length) {
    await repositoryQueries(db).insert(decision).values(rowsToInsert);
  }
  return recheckTargets;
}

/**
 * Pass-through split kept for shared entity writers: columns are written
 * directly on the entity row rather than held back for kernel reconciliation.
 */
export type SplitFieldsValues<V> = { authored: V; owned: FieldsRow };

export function splitFieldsValues<V extends object>(
  _plan: EntityFieldsPlan | undefined,
  values: V,
): SplitFieldsValues<V> {
  return { authored: values, owned: {} };
}

const toJson = (value: unknown): FieldValue => {
  if (value instanceof Date) return value.toISOString();
  if (value === undefined) return null;
  // SAFETY: fill fields are scalar columns (enums, references, text).
  return value as FieldValue;
};

/**
 * Record an entity write's field edits directly in `Decision` and enqueue
 * async `field_fill` work for any affected basis columns or vetoed siblings.
 */
export async function settleFieldEdits(
  db: Database,
  actor: ActorContext,
  plan: EntityFieldsPlan | undefined,
  recordId: string,
  before: Readonly<FieldsRow>,
  owned: Readonly<FieldsRow>,
  changes?: FieldsChanges,
): Promise<void> {
  if (!plan) return;
  const edits: FieldEdit[] = [
    ...Object.entries(owned).flatMap(([field, value]) =>
      String(toJson(before[field])) === String(toJson(value))
        ? []
        : [{ field, from: toJson(before[field]), to: toJson(value) }],
    ),
    ...Object.entries(changes ?? {}).flatMap(([field, change]) =>
      plan.fields.some((candidate) => candidate.key === field) &&
      !Object.hasOwn(owned, field)
        ? [{ field, from: toJson(change.from), to: toJson(change.to) }]
        : [],
    ),
  ];

  const brand =
    plan.entity === "product" && edits.find((edit) => edit.field === "brandId");
  if (brand && typeof brand.to === "string") {
    const [peer] = (
      await repositoryQueries(db).execute<{ name: string; shortcode: string }>(
        sql`SELECT peer.name, peer.shortcode
          FROM "Product" current
          JOIN "Product" peer ON peer.name = current.name
            AND peer."brandId" = ${brand.to}::uuid AND ${notDeleted("peer")}
          WHERE current.id = ${recordId}::uuid AND peer.id <> current.id`,
      )
    ).rows;
    if (peer)
      throw createAppError(
        "PRODUCT_ALREADY_EXISTS",
        `A product named “${peer.name}” by “${brand.to}” already exists: ${peer.shortcode}.`,
      );
  }

  const recheckTargets = await recordFieldEdits(
    db,
    actor,
    plan,
    recordId,
    edits,
  );
  const changedKeys = new Set([
    ...Object.keys(owned),
    ...Object.keys(changes ?? {}),
  ]);
  const basisChanged = plan.fields.some((f) =>
    f.basis.some((col) => changedKeys.has(col)),
  );
  const fillTargets = basisChanged
    ? [{ entity: plan.entity, recordId }, ...recheckTargets]
    : recheckTargets;
  await enqueueFieldFillBestEffort(db, fillTargets);
}

/**
 * Direct-write wrapper preserving the entity writer contract while writing
 * all columns directly and recording field Decisions + async `field_fill`
 * enqueues on settle (ADR 0036).
 */
export type HeldFieldsValues<V> = {
  values: V;
  held: readonly string[];
  lock(db: Database | DrizzleTransaction, recordId: string): Promise<void>;
  settle(
    db: Database | DrizzleTransaction,
    actor: ActorContext,
    row: string | (FieldsRow & { id: string }),
    before?: Readonly<FieldsRow>,
    changes?: FieldsChanges,
  ): Promise<void>;
};

export function holdFieldsValues<V extends object>(
  entity: string,
  written: V,
  mode: "create" | "update" = "update",
): HeldFieldsValues<V> {
  const plan = fieldsPlanOf(entity);
  return {
    values: written,
    held: [],
    async lock() {
      // No reconciler-owned write lock needed under direct writes (ADR 0036).
    },
    async settle(db, actor, row, before, changes) {
      if (!plan) return;
      const recordId = typeof row === "string" ? row : row.id;
      const database = db instanceof Database ? db : databaseForTransaction(db);
      const effectiveChanges: FieldsChanges =
        changes ??
        (mode === "create"
          ? Object.fromEntries(
              Object.entries(written).flatMap(([key, value]) =>
                value === null || value === undefined
                  ? []
                  : [[key, { from: null, to: value }] as const],
              ),
            )
          : Object.fromEntries(
              Object.entries(written).flatMap(([key, value]) =>
                value === undefined
                  ? []
                  : [
                      [
                        key,
                        { from: before?.[key] ?? null, to: value },
                      ] as const,
                    ],
              ),
            ));
      await settleFieldEdits(
        database,
        actor,
        plan,
        recordId,
        before ?? {},
        {},
        effectiveChanges,
      );
      if (mode === "create") {
        await enqueueFieldFillBestEffort(database, [
          { entity: plan.entity, recordId },
        ]);
      }
    },
  };
}
