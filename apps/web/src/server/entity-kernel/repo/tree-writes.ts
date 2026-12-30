/**
 * Writes along a declared `model.hierarchy`: the moves a tree refuses, and
 * the inherited values a record keeps when it leaves its parent.
 */
import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
} from "@cubby/schemas/identifiers";
import type { AppErrorReason } from "@cubby/schemas/values/error-utils";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { createAppError } from "~/server/errors/app-error";
import {
  hierarchyDescendantsSql,
  hierarchyLevelSql,
  type HierarchyEntity,
} from "~/server/generic/list/repo/hierarchy";

export type TreePolicy = {
  /** Refused when the new parent is the record itself or one of its descendants. */
  cycle: AppErrorReason;
  /** A tree of at most two levels: a child has no children of its own. */
  oneLevel?: { parentIsChild: AppErrorReason; hasChildren: AppErrorReason };
  /** A record leaving its parent keeps the values it inherited, as its own. */
  keepInheritedOnDetach?: true;
};

const parentKeyOf = (entity: HierarchyEntity) =>
  generatedEntityListFields[entity].hierarchy!.column;

type Values = Readonly<Record<string, unknown>>;

/** Refuse a parent that would loop the tree or nest it past its levels. */
export async function assertTreeMove(
  tx: DrizzleTransaction,
  entity: HierarchyEntity,
  policy: TreePolicy,
  id: string | null,
  values: Values,
): Promise<void> {
  const parent = values[parentKeyOf(entity)];
  if (typeof parent !== "string") return;
  const label = ENTITY_LABEL[entity].toLowerCase();
  if (parent === id)
    throw createAppError(
      "SELF_DEPENDENCY",
      `A ${label} cannot be its own parent.`,
    );
  const own = sql`${id}::uuid`;
  const [facts] = await tx.execute(
    sql`SELECT
    ${hierarchyLevelSql(entity, sql`${parent}::uuid`)} AS level,
    ${sql`${parent}::uuid IN ${hierarchyDescendantsSql(entity, sql`(SELECT ${own})`)}`} AS cycle,
    EXISTS ${hierarchyDescendantsSql(entity, sql`(SELECT ${own})`, { descendantsOnly: true })} AS "hasChildren"`,
    "objects",
  );
  const { level, cycle, hasChildren } = z
    .object({
      level: z.number(),
      cycle: z.boolean().nullable(),
      hasChildren: z.boolean(),
    })
    .parse(facts);
  // Level 0 is no live record: the parent was deleted after it was looked up.
  if (level === 0)
    throw createAppError(
      ENTITY_NOT_FOUND_REASON[entity],
      `That parent ${label} was not found.`,
    );
  if (cycle)
    throw createAppError(
      policy.cycle,
      `Cannot move this ${label}: its parent would be one of its own descendants.`,
    );
  if (policy.oneLevel && level > 1)
    throw createAppError(
      policy.oneLevel.parentIsChild,
      `That parent ${label} already has a parent. Only one level is supported.`,
    );
  if (policy.oneLevel && hasChildren)
    throw createAppError(
      policy.oneLevel.hasChildren,
      `A ${label} with children cannot itself have a parent.`,
    );
}

/** The inherited values a detached record stores, for fields the write leaves alone. */
export async function keptOnDetach(
  tx: DrizzleTransaction,
  entity: HierarchyEntity,
  id: string,
  before: Values,
  values: Values,
): Promise<Values> {
  const parent = parentKeyOf(entity);
  if (values[parent] !== null || before[parent] === null) return {};
  const kept = Object.entries(generatedEntityListFields[entity].inherit).filter(
    ([, { column, mode }]) =>
      values[column] === undefined &&
      (mode
        ? values[mode.column] === undefined &&
          before[mode.column] === mode.inherit
        : before[column] === null),
  );
  if (!kept.length) return {};
  const [inherited] = await tx.execute(
    sql`SELECT ${sql.join(
      kept.map(
        ([field, { column }]) =>
          sql`${effectiveFieldSql(entity, field, { id: sql`${id}::uuid` })} AS ${sql.identifier(column)}`,
      ),
      sql`, `,
    )}`,
    "objects",
  );
  return Object.fromEntries(
    kept.flatMap(([, { column, mode }]) => [
      [column, inherited![column]],
      ...(mode ? [[mode.column, "explicit"]] : []),
    ]),
  );
}
