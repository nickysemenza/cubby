import type { ActorContext } from "@cubby/schemas/context";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
/** Edits record assignments. Only explicit rejection records a veto. */
import {
  decisionKind,
  type DecisionKind,
} from "@cubby/schemas/field-provenance";
import { undecidedFieldValue } from "@cubby/schemas/field-suggestion-policy";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { refreshLinkedEvidence } from "~/domains/financial-transaction/server/repo/spending-predictions";
import { fieldJson, type FieldValue } from "~/server/ai/policy/field-rules";
import { afterResponse, getBackgroundQueue } from "~/server/cf-env";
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
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import {
  fieldsPlanOf,
  type EntityFieldsPlan,
  assignmentKind,
  type FieldsChanges,
  type FieldsRow,
} from "./plan";
import { refreshCategoryPrecedents } from "./prediction-refresh";
import { recordScopeKey } from "./provenance-keys";

const log = createLogger("field-decisions");

const sameFieldValue = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (left === undefined || right === undefined) return false;
  if (
    typeof left !== "object" ||
    left === null ||
    typeof right !== "object" ||
    right === null
  )
    return false;
  if (left instanceof Date && right instanceof Date)
    return Object.is(left.getTime(), right.getTime());
  if (left instanceof Date || right instanceof Date) return false;
  return (
    canonicalJson(jsonSnapshot.parse(left)) ===
    canonicalJson(jsonSnapshot.parse(right))
  );
};

type FieldEdit = {
  field: string;
  /** The value the person chose, as JSON. */
  to: FieldValue | string[];
};

/** Coalesce edits to the same record across savepoints. Rolled-back
 * writes never publish work, even when queue delivery is unavailable. */
export async function enqueueFieldFillAfterCommit(
  db: Database | DrizzleTransaction,
  entity: ShortcodeEntity,
  recordId: string,
  fields?: readonly string[],
) {
  if (!getBackgroundQueue()) return;
  await runAfterCommit(db, {
    key: `field_fill:${recordScopeKey(entity, recordId)}${fields ? `:${fields.join(",")}` : ""}`,
    items: [],
    flush: async () =>
      afterResponse(async () => {
        await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "field_fill",
          entity,
          recordId,
          ...(fields ? { fields: [...fields] } : {}),
        }).catch((error) => {
          log.error("field_fill_enqueue_failed", {
            entity,
            error: getErrorMessage(error),
          });
        });
      }),
  });
}

type AssignmentsByField = Map<string, { kind: DecisionKind; value: unknown }>;

/** The newest assignment kind in force per field of one record. */
export async function assignmentsInForce(
  db: Database,
  entity: ShortcodeEntity,
  recordId: string,
  fields: readonly string[],
): Promise<AssignmentsByField> {
  const held = await assignmentsInForceByRecord(db, entity, [recordId], fields);
  return held.get(recordId) ?? new Map();
}

/** {@link assignmentsInForce} for many records in one read. Records without one are absent. */
export async function assignmentsInForceByRecord(
  db: Database,
  entity: ShortcodeEntity,
  recordIds: readonly string[],
  fields: readonly string[],
): Promise<Map<string, AssignmentsByField>> {
  const held = new Map<string, AssignmentsByField>();
  if (!recordIds.length || !fields.length) return held;
  const idBySubject = new Map(
    recordIds.map((id) => [recordScopeKey(entity, id), id]),
  );
  // Project any still-active legacy `product.sizeSystem` hold onto `size`
  // unless a newer `size` decision (including a release) superseded it.
  const projectLegacySizeSystem =
    entity === "product" && fields.includes("size");
  const queryFields = projectLegacySizeSystem
    ? [...new Set([...fields, "sizeSystem"])]
    : fields;
  const rows = z
    .array(
      z.object({
        subject: z.string(),
        slot: z.string(),
        kind: decisionKind,
        value: z.unknown(),
        at: z.union([z.date(), z.string()]),
        id: z.string(),
      }),
    )
    .parse(
      (
        await repositoryQueries(db).execute<FieldsRow>(sql`
          SELECT DISTINCT ON (d.subject, d.slot) d.subject, d.slot, d.kind, d.value, d.at, d.id
          FROM "Decision" d
          WHERE d.channel = ${"assignment"}
            AND d.subject = ANY(${textArrayParam([...idBySubject.keys()])})
            AND d.slot = ANY(${textArrayParam(queryFields)})
          ORDER BY d.subject, d.slot, d.at DESC, d.id DESC`)
      ).rows,
    );
  const bySubjectAndSlot = new Map<
    string,
    Map<string, (typeof rows)[number]>
  >();
  for (const row of rows) {
    const slots = bySubjectAndSlot.get(row.subject) ?? new Map();
    slots.set(row.slot, row);
    bySubjectAndSlot.set(row.subject, slots);
  }
  const isNewer = (
    a: (typeof rows)[number],
    b: (typeof rows)[number],
  ): boolean => {
    const ta = new Date(a.at).getTime();
    const tb = new Date(b.at).getTime();
    return ta !== tb ? ta > tb : a.id > b.id;
  };
  for (const { subject, slot, kind, value } of rows) {
    if (slot === "sizeSystem" && !fields.includes("sizeSystem")) continue;
    if (assignmentKind(entity, slot, kind) === "release") continue;
    const id = idBySubject.get(subject)!;
    const byField: AssignmentsByField = held.get(id) ?? new Map();
    held.set(id, byField.set(slot, { kind, value }));
  }
  if (projectLegacySizeSystem) {
    for (const [subject, slots] of bySubjectAndSlot) {
      const legacy = slots.get("sizeSystem");
      if (
        !legacy ||
        assignmentKind(entity, "sizeSystem", legacy.kind) === "release"
      )
        continue;
      const modern = slots.get("size");
      if (modern && isNewer(modern, legacy)) continue;
      const id = idBySubject.get(subject)!;
      const byField: AssignmentsByField = held.get(id) ?? new Map();
      if (!byField.has("size")) {
        held.set(
          id,
          byField.set("size", { kind: legacy.kind, value: legacy.value }),
        );
      }
    }
  }
  return held;
}

async function recordFieldEdits(
  db: Database,
  actor: ActorContext,
  plan: EntityFieldsPlan,
  recordId: string,
  edits: readonly FieldEdit[],
): Promise<void> {
  if (!edits.length) return;
  const rows: (typeof decision.$inferInsert)[] = edits.map(({ field, to }) => {
    const empty = undecidedFieldValue(plan.entity, field, to);
    return {
      channel: "assignment",
      kind: assignmentKind(plan.entity, field, empty ? "none" : "set"),
      subject: recordScopeKey(plan.entity, recordId),
      slot: field,
      field,
      value: empty ? null : to,
      actorKind:
        actor.channel === "system"
          ? "system"
          : actor.agentId
            ? "agent"
            : "member",
      actorId: actor.agentId ?? actor.userId,
    };
  });
  await repositoryQueries(db).insert(decision).values(rows);
}

/**
 * Record an entity write's field edits directly in `Decision` and enqueue
 * async `field_fill` work for affected basis columns.
 * A writer with its own undo receipt can opt out of scheduling this work.
 */
export async function settleFieldEdits(
  db: Database,
  actor: ActorContext,
  plan: EntityFieldsPlan | undefined,
  recordId: string,
  changes: FieldsChanges = {},
  mode: "create" | "update" = "update",
  options?: { enqueueFill?: boolean },
): Promise<void> {
  if (!plan) return;
  const edits = plan.fields.flatMap(({ key }) => {
    const change = changes[key];
    return change ? [{ field: key, to: fieldJson(change.to) }] : [];
  });

  const brand =
    plan.entity === "product" && edits.find((edit) => edit.field === "brandId");
  if (brand && typeof brand.to === "string") {
    const [peer] = (
      await repositoryQueries(db).execute<{
        name: string;
        shortcode: string;
        brandName: string | null;
      }>(
        sql`SELECT peer.name, peer.shortcode, v.name AS "brandName"
          FROM "Product" current
          JOIN "Product" peer ON peer.name = current.name
            AND peer."brandId" = ${brand.to}::uuid AND ${notDeleted("peer")}
            AND (peer.size, peer.attributes) IS NOT DISTINCT FROM (current.size, current.attributes)
          LEFT JOIN "Vendor" v ON v.id = peer."brandId"
          WHERE current.id = ${recordId}::uuid AND peer.id <> current.id`,
      )
    ).rows;
    if (peer)
      throw createAppError(
        "PRODUCT_ALREADY_EXISTS",
        peer.brandName
          ? `A product named “${peer.name}” by “${peer.brandName}” already exists: ${peer.shortcode}.`
          : `A product named “${peer.name}” already exists: ${peer.shortcode}.`,
      );
  }

  await recordFieldEdits(db, actor, plan, recordId, edits);
  if (
    plan.entity === "product" &&
    edits.some((edit) => edit.field === "categoryId")
  )
    await refreshCategoryPrecedents(db, [
      { productId: recordId, decided: true },
    ]);
  if (
    mode === "update" &&
    (plan.entity === "product" || plan.entity === "vendor")
  )
    await refreshLinkedEvidence(
      db,
      plan.entity,
      recordId,
      Object.keys(changes).filter(
        (key) => !sameFieldValue(changes[key]?.from, changes[key]?.to),
      ),
    );
  if (
    options?.enqueueFill !== false &&
    (mode === "create" ||
      plan.fields.some((f) =>
        f.basis.some((key) => Object.hasOwn(changes, key)),
      ))
  )
    await enqueueFieldFillAfterCommit(db, plan.entity, recordId);
}

/**
 * Direct-write wrapper preserving the entity writer contract while writing
 * all columns directly and recording field Decisions + async `field_fill`
 * enqueues on settle (ADR 0036).
 */
type HeldFieldsValues<V> = {
  values: V;
  settle(
    db: Database | DrizzleTransaction,
    actor: ActorContext,
    row: string | (FieldsRow & { id: string }),
    before?: Readonly<FieldsRow>,
    changes?: FieldsChanges,
    options?: { enqueueFill?: boolean },
  ): Promise<void>;
};

export function holdFieldsValues<V extends object>(
  entity: string,
  written: V,
  mode: "create" | "update" = "update",
  explicitNoneOnCreate: readonly (keyof V & string)[] = [],
): HeldFieldsValues<V> {
  const plan = fieldsPlanOf(entity);
  return {
    values: written,
    async settle(db, actor, row, before, changes, options) {
      if (!plan) return;
      const recordId = typeof row === "string" ? row : row.id;
      const database = db instanceof Database ? db : databaseForTransaction(db);
      const effectiveChanges: FieldsChanges =
        changes ??
        (mode === "create"
          ? Object.fromEntries(
              Object.entries(written).flatMap(([key, value]) =>
                value === undefined ||
                (value === null &&
                  !explicitNoneOnCreate.some((field) => field === key))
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
        effectiveChanges,
        mode,
        options,
      );
    },
  };
}
