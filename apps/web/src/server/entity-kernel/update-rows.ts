/**
 * The set-based update of many records of one entity. A bulk update and a
 * homogeneous MCP `commands` batch share it: the records' writes run in one
 * write transaction as one set-based statement where the entity's writer
 * allows it, and record by record otherwise.
 *
 * - `columns`: every patched field is an ordinary column the entity's update
 *   policy releases to the kernel; one audited column patch per distinct patch.
 * - `set`: the repository's `updateMany` writes the whole set under one set of
 *   locks.
 * - `rows`: the repository's `update` runs once per record.
 *
 * Only replay a refused set through `rows` when the caller can isolate
 * that refusal and still commit the other records.
 */
import {
  columnClassificationPolicy,
  declaredClassificationPolicies,
} from "@cubby/schemas/classification-field-policy";
import type { Entity } from "@cubby/schemas/entity";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { AppErrors } from "@cubby/schemas/values/error-utils";

import {
  canUpdateColumns,
  type UpdatePolicy,
} from "~/server/entity-kernel/repo/column-update";
import {
  AppError,
  appErrorFromUnknown,
  isPolicyRefusal,
} from "~/server/errors/app-error";
import { databaseWriteFailure, findPgError } from "~/server/errors/db-errors";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

type UpdateRoute = "columns" | "set" | "rows";

/** Whether an entity's classification policy governs any of these fields. */
export const governsFields = (entity: Entity, fields: readonly string[]) => {
  const expectation = columnClassificationPolicy(
    "spendingCategory.productExpectation",
  );
  return fields.some(
    (field) =>
      Object.values(declaredClassificationPolicies).some(
        (policy) =>
          policy.target.entity === entity &&
          policy.fields.some((item) => item.field === field),
      ) ||
      (expectation.target.entity === entity &&
        field === expectation.target.field),
  );
};

/** A patch the kernel itself must persist: the record emoji. */
export const writesRecordEmoji = (
  entity: Entity,
  data: Readonly<Record<string, unknown>>,
) => {
  const field = entityKernelFacts[entity].recordEmojiField;
  return !!field && Object.hasOwn(data, field);
};

/** The cheapest route that keeps every record's normal writer semantics. */
export function planUpdateRoute(input: {
  entity: Entity;
  patches: readonly Readonly<Record<string, unknown>>[];
  updatePolicy: UpdatePolicy | undefined;
  updateMany: boolean;
}): UpdateRoute {
  const { entity, patches } = input;
  if (
    patches.length &&
    patches.every(
      (patch) =>
        !governsFields(entity, Object.keys(patch)) &&
        canUpdateColumns(entity, patch, input.updatePolicy),
    )
  )
    return "columns";
  if (
    input.updateMany &&
    patches.length &&
    !patches.some((patch) => writesRecordEmoji(entity, patch))
  )
    return "set";
  return "rows";
}

/** Indexes of records with the same patch, in first-seen order. */
export function groupIdenticalPatches(
  patches: readonly Readonly<Record<string, unknown>>[],
): number[][] {
  const groups = new Map<string, number[]>();
  for (const [index, patch] of patches.entries()) {
    const key = canonicalJson(jsonSnapshot.parse(patch));
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  }
  return [...groups.values()];
}

/**
 * A failure whose outcome a replay cannot settle: the write budget, a busy
 * gate or lock, or a dropped connection. Everything else is the records' own
 * refusal and can be attributed record by record.
 */
export const isUnsettledWriteFailure = (error: unknown) =>
  !appErrorFromUnknown(error) && databaseWriteFailure(error) !== null;

/** The classification refusal a record's write raised, directly or from SQL. */
export function policyRefusalOf(error: unknown) {
  if (isPolicyRefusal(error)) return error;
  const pg = findPgError(error);
  if (
    pg?.code === "23514" &&
    pg.constraint &&
    /_classification_.*_check$/.test(pg.constraint)
  ) {
    const entity = pg.table
      ? pg.table.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
      : "record";
    return new AppError({
      code: AppErrors.CLASSIFICATION_POLICY_REFUSED,
      reason: "CLASSIFICATION_POLICY_REFUSED",
      message: `This ${entity} fails a classification policy (${pg.constraint}).`,
      cause: error,
    });
  }
  return null;
}

export type RowOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: unknown };

/**
 * Run a planned update over `rows`, returning one outcome per row in input
 * order. A `set` or `columns` attempt runs inside `setScope` (a savepoint);
 * when it throws an error `replay` accepts, that savepoint has rolled back and
 * the rows replay one by one through `writeRow`, each inside `rowScope`. A
 * row error `isolate` accepts becomes that row's failed outcome; any other
 * error aborts the whole run.
 */
export async function runUpdatePlan<Row, T, Db>(plan: {
  rows: readonly Row[];
  route: UpdateRoute;
  setScope: <R>(run: (db: Db) => Promise<R>) => Promise<R>;
  rowScope: <R>(run: (db: Db) => Promise<R>) => Promise<R>;
  writeSet: (db: Db, rows: readonly Row[]) => Promise<readonly T[]>;
  writeRow: (db: Db, row: Row, index: number) => Promise<T>;
  replay: (error: unknown) => boolean;
  isolate: (error: unknown) => boolean;
}): Promise<RowOutcome<T>[]> {
  if (!plan.rows.length) return [];
  if (plan.route !== "rows") {
    try {
      const values = await plan.setScope(async (db) => {
        const result = await plan.writeSet(db, plan.rows);
        if (result.length !== plan.rows.length)
          throw new Error(
            `A set-based update returned ${result.length} results for ${plan.rows.length} records`,
          );
        return result;
      });
      return values.map((value) => ({ ok: true, value }));
    } catch (error) {
      if (!plan.replay(error)) throw error;
    }
  }
  const outcomes: RowOutcome<T>[] = [];
  for (const [index, row] of plan.rows.entries()) {
    try {
      outcomes.push({
        ok: true,
        value: await plan.rowScope((db) => plan.writeRow(db, row, index)),
      });
    } catch (error) {
      if (!plan.isolate(error)) throw error;
      outcomes.push({ ok: false, error });
    }
  }
  return outcomes;
}
