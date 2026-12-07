import { getTableName, sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { uuidArrayParam } from "~/server/db/helpers/query";

import type { Key, Reconciler } from "./define";
import { entityShortcodes } from "./identity-keys";
import { acceptedContentKey } from "./reads";

/**
 * Reverse dependency discovery (ADR 0029, "Shadow-mode rollout gate").
 *
 * `ScopeDep` records, per scope, every key its last computation read, and
 * `markDirty` wakes the scopes holding a raised key. Retiring `ScopeDep`
 * (with `KeyRev` and `FactKey`) needs the opposite direction: given raised
 * keys, find every scope that would have read one of them from the rows the
 * keys name. A reconciler declares that as its {@link Dependents}:
 *
 * - `rules` resolve one key family (a key prefix) to the reconciler's scope
 *   keys from current rows, without `ScopeDep` or `FactKey`;
 * - `unresolved` names each family it can read that no rule resolves yet,
 *   with the reason.
 *
 * The kernel adds the families every reconciler shares (see
 * {@link kernelDependentRules}). Until the rollout gate passes, `ScopeDep`
 * stays authoritative for waking and these rules only feed shadow mode,
 * which reports every unsettled scope `ScopeDep` woke that they missed.
 */
export type DependentRule = {
  /** The key prefix this rule resolves; the remainder of each key is its value. */
  readonly family: string;
  /** The family is one exact key rather than a prefix. */
  readonly exact?: true;
  /** `SELECT <text> AS key` of this reconciler's scope keys reading `values`. */
  scopes(values: readonly string[]): SQL;
};

export type Dependents = {
  readonly rules: readonly DependentRule[];
  /**
   * Families read but not resolvable from current rows yet, by reason. A
   * family that also has a rule is resolved only in part.
   */
  readonly unresolved?: Readonly<Record<string, string>>;
  /**
   * Declared families this reconciler never reads (for example a table it
   * reads only by row, never by column or predicate). Shadow mode reports a
   * wrong entry as a miss.
   */
  readonly unread?: readonly string[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The values that can name a uuid row; other spellings name no row. */
export const uuidValues = (values: readonly string[]) =>
  values.filter((value) => UUID.test(value)).map((id) => id.toLowerCase());

/** Values that already are scope keys of `scope`, limited to known scopes. */
export const knownScopeKeys = (scope: string, values: readonly string[]) => sql`
  SELECT state."scopeKey" AS key FROM "ScopeState" state
  WHERE state."scopeKind" = ${scope}
    AND state."scopeKey" = ANY(${textArrayParam(values)})`;

/** Values that name a scope key of `scope`, whether or not it has run. */
export const valuesAsScopeKeys = (values: readonly string[]) =>
  sql`SELECT value AS key FROM unnest(${textArrayParam(values)}) AS value`;

/** The scopes of `scope` that own one of the `entity` records `ids`. */
export const recordOwners = (
  scope: string,
  entity: string,
  ids: readonly string[],
) => {
  const uuids = uuidValues(ids);
  return uuids.length
    ? sql`
      SELECT owner."scopeKey" AS key FROM "RecordKey" owner
      WHERE owner."scopeKind" = ${scope} AND owner.entity = ${entity}
        AND owner."entityId" = ANY(${uuidArrayParam(uuids)})`
    : sql`SELECT NULL::text AS key WHERE false`;
};

/** A rule for uuid row ids resolved through one domain column. */
export const rowRule = (
  family: string,
  scopes: (ids: readonly string[]) => SQL,
): DependentRule => ({
  family,
  scopes: (values) => {
    const ids = uuidValues(values);
    return ids.length ? scopes(ids) : sql`SELECT NULL::text AS key WHERE false`;
  },
});

const recordEntity = (target: Reconciler["writes"][number]) =>
  target.entity ?? target.name;

/**
 * The families every reconciler shares, resolved from kernel rows:
 * the scope's own decision and ownership keys, owned records, member
 * decisions on a scope or record subject, evidence bindings it owns and the
 * Asks it waits on.
 */
function kernelDependentRules(reconciler: Reconciler): DependentRule[] {
  const scope = reconciler.scope;
  const written = reconciler.writes.filter((target) => !target.bindingKind);
  const rules: DependentRule[] = [
    { family: `scope-decision:${scope}:`, scopes: valuesAsScopeKeys },
    { family: `owned:${scope}:`, scopes: valuesAsScopeKeys },
    // A decision addressed to the scope itself (`<scope>:<key>` subjects:
    // booking authority, member choices) or to its drift proposal.
    {
      family: `decision:${scope}:`,
      scopes: (values) => knownScopeKeys(scope, values),
    },
    {
      family: `decision:drift:${scope}:`,
      scopes: (values) => knownScopeKeys(scope, values),
    },
    // A class-wide drift approval reaches every scope holding a proposal.
    {
      family: `decision:drift:${scope}`,
      exact: true,
      scopes: () => sql`
        SELECT state."scopeKey" AS key FROM "ScopeState" state
        WHERE state."scopeKind" = ${scope} AND state.gaps <> '[]'::jsonb`,
    },
    // A first answer for a hash reaches the scopes that asked for it.
    {
      family: "answer:",
      scopes: (values) => sql`
        SELECT waiter."scopeKey" AS key FROM "AskScope" waiter
        JOIN "Ask" asked ON asked.id = waiter."askId"
        WHERE waiter."scopeKind" = ${scope}
          AND asked."inputHash" = ANY(${textArrayParam(values)})`,
    },
  ];
  for (const target of written) {
    const entity = recordEntity(target);
    const owners = (ids: readonly string[]) => recordOwners(scope, entity, ids);
    rules.push(
      { family: `owner:${entity}:`, scopes: owners },
      { family: `decision:${entity}:`, scopes: owners },
      { family: `row:${target.name}:`, scopes: owners },
    );
  }
  if (reconciler.reads.some((source) => source.type === "bindings"))
    rules.push(
      {
        family: "binding:event:",
        scopes: (values) => sql`
          SELECT bound."scopeKey" AS key FROM "EvidenceBinding" bound
          WHERE bound."scopeKind" = ${scope}
            AND bound."eventKey" = ANY(${textArrayParam(values)})
          UNION ${knownScopeKeys(scope, values)}`,
      },
      {
        family: "binding:fact:",
        scopes: (values) => sql`
          SELECT bound."scopeKey" AS key FROM "EvidenceBinding" bound
          WHERE bound."scopeKind" = ${scope}
            AND bound."factKind" || ':' || bound."factId" = ANY(${textArrayParam(values)})`,
      },
    );
  return rules;
}

/**
 * Every key family a reconciler's declaration lets it read: row, column,
 * table and index keys of each declared table, the declared evidence tables'
 * rows, binding keys when it reads bindings, and the kernel's own families.
 * Domain keys a reconciler passes to `facts`/`select` are not derivable from
 * the declaration; its {@link Dependents} names those itself.
 */
export function declaredKeyFamilies(reconciler: Reconciler): string[] {
  const scope = reconciler.scope;
  const families = new Set<string>([
    `scope-decision:${scope}:`,
    `owned:${scope}:`,
    `decision:${scope}:`,
    `decision:drift:${scope}:`,
    "answer:",
  ]);
  for (const target of reconciler.writes) {
    if (target.bindingKind) continue;
    const entity = recordEntity(target);
    families.add(`owner:${entity}:`);
    families.add(`decision:${entity}:`);
    families.add(`row:${target.name}:`);
  }
  for (const source of reconciler.reads) {
    if (source.type === "bindings") {
      families.add("binding:event:");
      families.add("binding:fact:");
      continue;
    }
    if (source.type === "evidence") {
      families.add(`row:${getTableName(source.evidence.table)}:`);
      continue;
    }
    families.add(`row:${source.name}:`);
    families.add(`table:${source.name}`);
    for (const column of source.columns)
      families.add(`column:${source.name}:${column}`);
    for (const index of source.indexes ?? []) {
      families.add(`index:${index.name}:`);
      families.add(acceptedContentKey(`index:${index.name}:`));
    }
  }
  if (reconciler.identityKinds?.length) {
    families.add("row:Entity:");
    families.add(`index:${entityShortcodes.name}:`);
  }
  return [...families];
}

/** All rules of a reconciler: the kernel's, then its own. */
export const dependentRules = (reconciler: Reconciler): DependentRule[] => [
  ...kernelDependentRules(reconciler),
  ...(reconciler.dependents?.rules ?? []),
];

/** How a family is covered: by rules, by a stated gap, or not at all. */
export function familyCoverage(
  reconciler: Reconciler,
  family: string,
): "rule" | "partial" | "unread" | "unresolved" | "missing" {
  const unresolved = Object.keys(reconciler.dependents?.unresolved ?? {});
  if (
    dependentRules(reconciler).some((rule) =>
      rule.exact ? rule.family === family : covers(rule.family, family),
    )
  )
    return unresolved.some((prefix) => covers(prefix, family))
      ? "partial"
      : "rule";
  if (
    (reconciler.dependents?.unread ?? []).some((prefix) =>
      covers(prefix, family),
    )
  )
    return "unread";
  if (unresolved.some((prefix) => covers(prefix, family))) return "unresolved";
  return "missing";
}

/** A rule family covers a declared family it equals or is a prefix of. */
const covers = (rule: string, family: string) => family.startsWith(rule);

/**
 * `SELECT key` of the reconciler's scopes reading any of `keys`, or null
 * when no rule matches. Each matching rule resolves only the keys of its
 * family; overlapping rules are unioned.
 */
export function dependentsSql(
  reconciler: Reconciler,
  keys: readonly Key[],
): SQL | null {
  const parts: SQL[] = [];
  for (const rule of dependentRules(reconciler)) {
    const values = rule.exact
      ? keys.filter((key) => key === rule.family)
      : keys.flatMap((key) =>
          key.startsWith(rule.family) ? [key.slice(rule.family.length)] : [],
        );
    if (values.length) parts.push(sql`(${rule.scopes(values)})`);
  }
  return parts.length ? sql.join(parts, sql` UNION `) : null;
}
