/**
 * Renders a field's declared `resolution.chain`: the guarded policy chains
 * (Expense category, Expense project, Purchase itemization expectation) whose
 * eligibility rules a plain fallback (`resolution.inherit`, effective-field.ts)
 * cannot express. The declaration owns the order of the rungs, what an
 * explanation says and names when a rung decides, and the records a rung
 * reads; a repository resolver owns only each rung's guarded candidate.
 * Every helper takes one input per declared rung, so a resolver that misses
 * or invents a rung fails typecheck, and the precedence, the "inherited from"
 * label, the record it names, and the rows a change can reach are all read
 * from the same declaration.
 */
import type { Entity } from "@cubby/schemas/entity";
import {
  type GeneratedChainRung,
  generatedEntityListFields,
} from "@cubby/schemas/entity-list-fields";
import { entityManifest } from "@cubby/schemas/entity-manifest";
import { type SQL, sql } from "drizzle-orm";

import { uuidArrayParam } from "~/server/db/helpers/query";

type ListFields = typeof generatedEntityListFields;
type ChainsOf<E extends Entity> = ListFields[E]["chains"];

/** A field that declares `resolution.chain`. */
export type ChainField<E extends Entity> = keyof ChainsOf<E> & string;

/** The declared rung keys of a chain, in no particular order. */
export type ChainRungKey<
  E extends Entity,
  F extends ChainField<E>,
> = ChainsOf<E>[F] extends { readonly rungs: readonly { key: infer K }[] }
  ? K & string
  : never;

/**
 * One rung's guarded candidate. `value` is what the rung would decide, NULL
 * when it does not decide (for a `blocks` rung, whether it decides
 * its empty value). `ref` is the shortcode and name of the record the
 * explanation names; `labelField` is the value of the rung's `labelWhen`
 * field.
 */
export type ChainRungInput = {
  readonly value: SQL;
  readonly ref?: { readonly code: SQL; readonly name: SQL };
  readonly labelField?: SQL;
};

export type ChainInputs<E extends Entity, F extends ChainField<E>> = {
  readonly [K in ChainRungKey<E, F>]: ChainRungInput;
};

const rungsOf = <E extends Entity, F extends ChainField<E>>(
  entity: E,
  field: F,
): readonly GeneratedChainRung[] => {
  // SAFETY: the generated chain map is keyed by `ChainField<E>` and holds the
  // `GeneratedChain` shape; the literal `as const` type only narrows it.
  const chains = generatedEntityListFields[entity].chains as Readonly<
    Record<string, { readonly rungs: readonly GeneratedChainRung[] }>
  >;
  const chain = chains[field];
  if (chain === undefined)
    throw new Error(`${entity}.${field} declares no resolution.chain`);
  return chain.rungs;
};

const inputOf = (
  inputs: Readonly<Record<string, ChainRungInput>>,
  rung: GeneratedChainRung,
): ChainRungInput => {
  const input = inputs[rung.key];
  if (input === undefined) throw new Error(`no input for rung ${rung.key}`);
  return input;
};

// Declared labels and values are checked plain text; inline them so a
// SELECT and its GROUP BY render identical text.
const literal = (value: string) => sql.raw(`'${value.replaceAll("'", "''")}'`);

/** The declared rung of a chain, for a resolver that formats in TypeScript. */
export const chainRung = <E extends Entity, F extends ChainField<E>>(
  entity: E,
  field: F,
  key: ChainRungKey<E, F>,
): GeneratedChainRung => {
  const rung = rungsOf(entity, field).find((item) => item.key === key);
  if (rung === undefined) throw new Error(`${entity}.${field} has no ${key}`);
  return rung;
};

/**
 * The chain's decision: the first rung, in declared order, that decides.
 * Consecutive value rungs read as one COALESCE; an empty rung stops every
 * later rung. `skip` leaves rungs out (the override, for a fallback).
 */
export const chainValueSql = <E extends Entity, F extends ChainField<E>>(
  entity: E,
  field: F,
  inputs: ChainInputs<E, F>,
  options: { readonly skip?: readonly ChainRungKey<E, F>[] } = {},
): SQL => {
  const skip = new Set<string>(options.skip ?? []);
  const rungs = rungsOf(entity, field).filter((rung) => !skip.has(rung.key));
  // Trailing blocking rungs decide NULL, which is already the fallthrough.
  while (rungs.at(-1)?.blocks) rungs.pop();
  const render = (from: number): SQL => {
    const values: SQL[] = [];
    for (let index = from; index < rungs.length; index++) {
      const rung = rungs[index]!;
      if (!rung.blocks) {
        values.push(inputOf(inputs, rung).value);
        continue;
      }
      const rest = render(index + 1);
      const stop = sql`CASE WHEN ${inputOf(inputs, rung).value} THEN NULL ELSE ${rest} END`;
      return values.length
        ? sql`COALESCE(${sql.join([...values, stop], sql`,`)})`
        : stop;
    }
    if (values.length === 0) return sql`NULL`;
    return values.length === 1
      ? values[0]!
      : sql`COALESCE(${sql.join(values, sql`,`)})`;
  };
  return render(0);
};

const decides = (rung: GeneratedChainRung, input: ChainRungInput): SQL =>
  rung.blocks ? input.value : sql`${input.value} IS NOT NULL`;

/**
 * The "inherited from" label of the rung that decides: its declared label,
 * or its `labelWhen` label when that field holds the declared value; `none`
 * when nothing decides.
 */
export const chainSourceLabelSql = <E extends Entity, F extends ChainField<E>>(
  entity: E,
  field: F,
  inputs: ChainInputs<E, F>,
  none: SQL,
): SQL => {
  const arms = rungsOf(entity, field).map((rung) => {
    const input = inputOf(inputs, rung);
    const label =
      rung.labelWhen === null || input.labelField === undefined
        ? literal(rung.label)
        : sql`CASE WHEN ${input.labelField}=${literal(rung.labelWhen.value)} THEN ${literal(rung.labelWhen.label)} ELSE ${literal(rung.label)} END`;
    return sql`WHEN ${decides(rung, input)} THEN ${label}`;
  });
  return sql`CASE ${sql.join(arms, sql` `)} ELSE ${none} END`;
};

/**
 * The record the deciding rung's explanation names, as a field-resolution
 * `sourceEntity` (`{ entityKind, entityId, name }`), or NULL. A rung without
 * a `ref` names nothing; `skip` leaves rungs out.
 */
export const chainSourceEntitySql = <E extends Entity, F extends ChainField<E>>(
  entity: E,
  field: F,
  inputs: ChainInputs<E, F>,
  options: { readonly skip?: readonly ChainRungKey<E, F>[] } = {},
): SQL => {
  const skip = new Set<string>(options.skip ?? []);
  const arms = rungsOf(entity, field)
    .filter((rung) => !skip.has(rung.key))
    .map((rung) => {
      const input = inputOf(inputs, rung);
      const named = input.ref
        ? sql`jsonb_build_object('entityKind',${literal(rung.explains)},'entityId',${input.ref.code},'name',${input.ref.name})`
        : sql`NULL::jsonb`;
      return sql`WHEN ${decides(rung, input)} THEN ${named}`;
    });
  return sql`CASE ${sql.join(arms, sql` `)} ELSE NULL END`;
};

const quoted = (name: string) => sql.raw(`"${name}"`);
const tableOf = (entity: Entity) => {
  const { dbTable } = entityManifest[entity];
  if (dbTable === null) throw new Error(`${entity} has no table`);
  return quoted(dbTable);
};

/**
 * The live rows of `entity` whose chain reads a changed record: one listed in
 * `touched` (ids by entity) on any declared path, a descendant of one
 * on a hierarchy rung, or a record whose read field references a `redirected`
 * id (a merged record). A row that reads none of them resolves identically
 * before and after the change. Intermediate records are joined without a
 * liveness filter: a superset is safe. Renders one `SELECT id` statement.
 */
export const chainReachSql = <E extends Entity, F extends ChainField<E>>(
  entity: E,
  field: F,
  touched: Partial<Readonly<Record<Entity, readonly string[]>>>,
  redirected?: { readonly entity: Entity; readonly ids: readonly string[] },
): SQL => {
  const rungs = rungsOf(entity, field);
  const root = "ch0";
  const aliases = new Map<string, string>();
  const joins: SQL[] = [];
  const conditions: SQL[] = [];
  const seen = new Set<string>();
  const condition = (key: string, value: SQL) => {
    if (seen.has(key)) return;
    seen.add(key);
    conditions.push(value);
  };
  const ref = (alias: string, column: string) =>
    sql.raw(`"${alias}"."${column}"`);
  const redirects = (rung: GeneratedChainRung) =>
    redirected !== undefined && rung.reference === redirected.entity;
  // Hierarchy targets: the touched or redirected records and their
  // descendants, one recursive set per target entity.
  const walks = new Map<
    Entity,
    { parentColumn: string; seeds: Map<string, SQL> }
  >();
  const ids = (entity: Entity) => {
    const list = touched[entity];
    return list?.length ? list : null;
  };
  const redirectedIds = redirected?.ids.length ? redirected.ids : null;
  const ownIds = ids(entity);
  if (ownIds)
    condition(
      `${root}.id`,
      sql`${ref(root, "id")} = ANY(${uuidArrayParam(ownIds)})`,
    );
  for (const rung of rungs) {
    let alias = root;
    let path = "";
    for (const [index, hop] of rung.hops.entries()) {
      const parent = alias;
      path += `.${hop.field}`;
      const existing = aliases.get(path);
      if (existing === undefined) {
        alias = `ch${aliases.size + 1}`;
        aliases.set(path, alias);
        joins.push(
          sql`LEFT JOIN ${tableOf(hop.target)} ${quoted(alias)} ON ${ref(alias, "id")} = ${ref(parent, hop.column)}`,
        );
      } else alias = existing;
      const leaf = index === rung.hops.length - 1;
      if (leaf && rung.hierarchy !== null) {
        const walk = walks.get(hop.target) ?? {
          parentColumn: rung.hierarchy.parentColumn,
          seeds: new Map<string, SQL>(),
        };
        walks.set(hop.target, walk);
        const seeds = ids(hop.target);
        if (seeds)
          walk.seeds.set("id", sql`c.id = ANY(${uuidArrayParam(seeds)})`);
        if (redirects(rung) && redirectedIds)
          walk.seeds.set(
            rung.column,
            sql`${sql.raw(`c."${rung.column}"`)} = ANY(${uuidArrayParam(redirectedIds)})`,
          );
        if (walk.seeds.size > 0)
          condition(
            `${parent}.${hop.column}:walk`,
            sql`${ref(parent, hop.column)} IN (SELECT id FROM ${quoted(`reach_${hop.target}`)})`,
          );
        continue;
      }
      const hopIds = ids(hop.target);
      if (hopIds)
        condition(
          `${parent}.${hop.column}`,
          sql`${ref(parent, hop.column)} = ANY(${uuidArrayParam(hopIds)})`,
        );
    }
    if (rung.hierarchy === null && redirects(rung) && redirectedIds)
      condition(
        `${alias}.${rung.column}`,
        sql`${ref(alias, rung.column)} = ANY(${uuidArrayParam(redirectedIds)})`,
      );
  }
  const ctes = [...walks]
    .filter(([, walk]) => walk.seeds.size > 0)
    .map(([target, walk]) => {
      const table = tableOf(target);
      const name = quoted(`reach_${target}`);
      return sql`${name} AS (
      SELECT c.id FROM ${table} c WHERE ${sql.join([...walk.seeds.values()], sql` OR `)}
      UNION
      SELECT child.id FROM ${table} child JOIN ${name} t ON ${sql.raw(`child."${walk.parentColumn}"`)} = t.id
    )`;
    });
  const live = entityManifest[entity].softDelete
    ? sql`${ref(root, "deletedAt")} IS NULL`
    : sql`TRUE`;
  return sql`${ctes.length ? sql`WITH RECURSIVE ${sql.join(ctes, sql`, `)} ` : sql``}SELECT ${ref(root, "id")} FROM ${tableOf(entity)} ${quoted(root)}
    ${sql.join(joins, sql` `)}
    WHERE ${live} AND (${conditions.length ? sql.join(conditions, sql` OR `) : sql`FALSE`})`;
};
