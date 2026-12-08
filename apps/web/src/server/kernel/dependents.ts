import { getTableName, sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { uuidArrayParam } from "~/server/db/helpers/query";

import type { Key, Reconciler } from "./define";
import { DRIFT_GAP_INPUTS } from "./held-gap";
import { entityShortcodes } from "./identity-keys";
import { KernelContractError } from "./reads";

/**
 * Reverse dependency discovery (ADR 0029, "Invalidation and publication").
 *
 * A mutation names the keys it changed; `markDirty` wakes every scope that
 * reads one of them, resolved from current rows. A reconciler declares that
 * resolution as its {@link Dependents}:
 *
 * - `rules` resolve one key family (a key prefix) to the reconciler's scope
 *   keys from current rows;
 * - `unread` names each declared family the reconciler never reads.
 *
 * The kernel adds the families every reconciler shares (see
 * {@link kernelDependentRules}). Every declared family must be covered by a
 * rule or stated unread; `dependents.unit.test.ts` enforces it.
 */
export type DependentRule = {
  /** The key prefix this rule resolves; the remainder of each key is its value. */
  readonly family: string;
  /** Additional key prefixes resolved by this same SQL template in one pass. */
  readonly alsoFamilies?: readonly string[];
  /** The family is one exact key rather than a prefix. */
  readonly exact?: true;
  /** `SELECT <text> AS key` of this reconciler's scope keys reading `values`. */
  scopes(values: readonly string[]): SQL;
};

export type Dependents = {
  readonly rules: readonly DependentRule[];
  /**
   * Declared families this reconciler never reads, or whose changes cannot
   * change its output (for example a table it reads only by row, never by
   * column or predicate).
   */
  readonly unread?: readonly string[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The values that can name a uuid row; other spellings name no row. */
export const uuidValues = (values: readonly string[]) =>
  values.filter((value) => UUID.test(value)).map((id) => id.toLowerCase());

const sqlText = (value: string) => sql.raw(`'${value.replaceAll("'", "''")}'`);

/**
 * Whether the text `key` names a scope of `scope` that has run or is pending.
 * A pending scope counts: its first run may be loading right now, and only a
 * raised `seq` fences that run against this write.
 */
export const isKnownScope = (scope: string, key: SQL) => sql`(
  EXISTS (
    SELECT 1 FROM "ScopeState" known_state
    WHERE known_state."scopeKind" = ${sqlText(scope)} AND known_state."scopeKey" = ${key}
  ) OR EXISTS (
    SELECT 1 FROM "ScopeDirty" known_dirty
    WHERE known_dirty."scopeKind" = ${sqlText(scope)} AND known_dirty."scopeKey" = ${key}
  ))`;

/** Values that already are scope keys of `scope`, limited to known scopes. */
export const knownScopeKeys = (scope: string, values: readonly string[]) => sql`
  SELECT value AS key FROM unnest(${textArrayParam(values)}) AS value
  WHERE ${isKnownScope(scope, sql`value`)}`;

/**
 * Every known scope of `scope`. Only reference data that changes rarely and
 * that a reconciler reads across most of its scopes (an account, a party, a
 * member) resolves this widely; the extra visits find their inputs unchanged.
 */
export const allScopes = (scope: string) => sql`
  SELECT state."scopeKey" AS key FROM "ScopeState" state WHERE state."scopeKind" = ${sqlText(scope)}
  UNION
  SELECT dirty."scopeKey" FROM "ScopeDirty" dirty WHERE dirty."scopeKind" = ${sqlText(scope)}`;

/** A rule waking every known scope of `scope`; see {@link allScopes}. */
export const everyScopeRule = (
  scope: string,
  family: string,
): DependentRule => ({
  family,
  scopes: () => allScopes(scope),
});

const DRIFT_GAP_LIST_SQL = sql.raw(
  [...DRIFT_GAP_INPUTS].map((v) => `'${v.replaceAll("'", "''")}'`).join(", "),
);

/**
 * Scopes of `scope` that a shared lookup can still change: pending scopes,
 * scopes holding an open (non-drift) gap, and scopes with no accepted basis
 * or binding. An accepted scope ignores shared lookup changes (see
 * `protectSharedLookups` in compute).
 */
export const unsettledScopes = (scope: string) => sql`
  SELECT dirty."scopeKey" AS key FROM "ScopeDirty" dirty WHERE dirty."scopeKind" = ${sqlText(scope)}
  UNION
  SELECT state."scopeKey" FROM "ScopeState" state
  WHERE state."scopeKind" = ${sqlText(scope)}
    AND state.gaps <> '[]'::jsonb
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(state.gaps) gap
      WHERE NOT (gap->>'input' IN (${DRIFT_GAP_LIST_SQL})))`;

/** The empty scope-key set. */
export const noScopes = sql`SELECT NULL::text AS key WHERE false`;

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
    ? // includes-merged-record-key -- dependent invalidation wakes all owning scopes (merged scopes redirect)
      sql`
      SELECT owner."scopeKey" AS key FROM "RecordKey" owner
      WHERE owner."scopeKind" = ${scope} AND owner.entity = ${entity}
        AND owner."entityId" = ANY(${uuidArrayParam(uuids)})`
    : noScopes;
};

/** A rule for uuid row ids resolved through one domain column. */
export const rowRule = (
  family: string,
  scopes: (ids: readonly string[]) => SQL,
): DependentRule => ({
  family,
  scopes: (values) => {
    const ids = uuidValues(values);
    return ids.length ? scopes(ids) : noScopes;
  },
});

const recordEntity = (target: Reconciler["writes"][number]) =>
  target.entity ?? target.name;

/**
 * The families every reconciler shares, resolved from kernel rows:
 * the scope's own ownership keys, owned records, member decisions on a scope
 * or record subject, evidence bindings it owns and the Asks it waits on.
 */
function kernelDependentRules(reconciler: Reconciler): DependentRule[] {
  const scope = reconciler.scope;
  const written = reconciler.writes.filter((target) => !target.bindingKind);
  const rules: DependentRule[] = [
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
    // A first answer or terminal Ask decision reaches the scopes that asked for it.
    {
      family: "answer:",
      alsoFamilies: ["decision:ask:"],
      scopes: (values: readonly string[]) => sql`
        SELECT waiter."scopeKey" AS key FROM "AskScope" waiter
        JOIN "Ask" asked ON asked.id = waiter."askId"
        WHERE waiter."scopeKind" = ${scope}
          AND asked."inputHash" = ANY(${textArrayParam(values)})`,
    },
  ];
  for (const target of written) {
    const entity = recordEntity(target);
    const owners = (ids: readonly string[]) => recordOwners(scope, entity, ids);
    rules.push({
      family: `owner:${entity}:`,
      alsoFamilies: [`decision:${entity}:`, `row:${target.name}:`],
      scopes: owners,
    });
  }
  const declaredFamilies = new Set(
    (reconciler.dependents?.rules ?? []).flatMap((rule) => ruleFamilies(rule)),
  );
  // A shared lookup reaches only scopes it can still change; a routing index
  // only scopes that own no accepted record of its entity yet — unless the
  // reconciler declared a narrower rule for that index family.
  const sharedLookupFamilies: string[] = [];
  const routesByEntity = new Map<string, string[]>();
  for (const source of reconciler.reads) {
    if (source.type !== "table") continue;
    for (const index of source.indexes ?? []) {
      const family = `index:${index.name}:`;
      if (declaredFamilies.has(family)) continue;
      if (index.sharedLookup) sharedLookupFamilies.push(family);
      if (index.routesUntilAccepted) {
        const list = routesByEntity.get(index.routesUntilAccepted) ?? [];
        list.push(family);
        routesByEntity.set(index.routesUntilAccepted, list);
      }
    }
  }
  if (sharedLookupFamilies.length)
    rules.push({
      family: sharedLookupFamilies[0]!,
      alsoFamilies: sharedLookupFamilies.slice(1),
      scopes: () => unsettledScopes(scope),
    });
  for (const [entity, families] of routesByEntity)
    rules.push({
      family: families[0]!,
      alsoFamilies: families.slice(1),
      // includes-merged-record-key -- checks whether a scope has ever owned an entity row
      scopes: () => sql`
        SELECT known.key FROM (${allScopes(scope)}) known
        WHERE NOT EXISTS (
          SELECT 1 FROM "RecordKey" owner
          WHERE owner."scopeKind" = ${sqlText(scope)} AND owner."scopeKey" = known.key
            AND owner.entity = ${sqlText(entity)})`,
    });
  if (reconciler.reads.some((source) => source.type === "bindings"))
    rules.push(
      {
        family: "binding:event:",
        scopes: (values) => sql`
          SELECT bound."scopeKey" AS key FROM "EvidenceBinding" bound
          WHERE bound."scopeKind" = ${sqlText(scope)}
            AND bound."eventKey" = ANY(${textArrayParam(values)})
          UNION ${knownScopeKeys(scope, values)}`,
      },
      {
        family: "binding:fact:",
        scopes: (values) => sql`
          SELECT bound."scopeKey" AS key FROM "EvidenceBinding" bound
          WHERE bound."scopeKind" = ${sqlText(scope)}
            AND bound."factKind" || ':' || bound."factId" = ANY(${textArrayParam(values)})`,
      },
      {
        family: `binding:scope:${scope}:`,
        scopes: (values) => knownScopeKeys(scope, values),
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
      families.add(`binding:scope:${scope}:`);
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
    // Accepted lookup content is compared on the next visit, never raised by
    // a write: the lookup's own index key wakes the scope.
    for (const index of source.indexes ?? [])
      families.add(`index:${index.name}:`);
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

const ruleFamilies = (rule: DependentRule): readonly string[] =>
  rule.alsoFamilies ? [rule.family, ...rule.alsoFamilies] : [rule.family];

/** How a family is covered: by rules, stated unread, or not at all. */
export function familyCoverage(
  reconciler: Reconciler,
  family: string,
): "rule" | "unread" | "missing" {
  if (
    dependentRules(reconciler).some((rule) =>
      ruleFamilies(rule).some((rf) =>
        rule.exact ? rf === family : covers(rf, family),
      ),
    )
  )
    return "rule";
  if (
    (reconciler.dependents?.unread ?? []).some((prefix) =>
      covers(prefix, family),
    )
  )
    return "unread";
  return "missing";
}

/** A rule family covers a declared family it equals or is a prefix of. */
const covers = (rule: string, family: string) => family.startsWith(rule);

const coverage = new WeakMap<Reconciler, (key: Key) => boolean>();

/**
 * Throw unless every key a scope recorded belongs to a family a rule resolves
 * or the reconciler states unread: a read no rule resolves would never wake
 * its scope. Accepted lookup content is compared on the next visit, never
 * raised by a write.
 */
export function assertResolvableReads(
  reconciler: Reconciler,
  keys: Iterable<Key>,
): void {
  // A fixture reconciler without declared dependents is woken only by kernel
  // families and explicit discovery; every production reconciler declares them.
  if (!reconciler.dependents) return;
  let resolvable = coverage.get(reconciler);
  if (!resolvable) {
    const rules = dependentRules(reconciler);
    const unread = reconciler.dependents?.unread ?? [];
    resolvable = (key) =>
      key.startsWith("accepted-content:") ||
      rules.some((rule) =>
        ruleFamilies(rule).some((rf) =>
          rule.exact ? rf === key : key.startsWith(rf),
        ),
      ) ||
      unread.some((prefix) => key.startsWith(prefix));
    coverage.set(reconciler, resolvable);
  }
  for (const key of keys)
    if (!resolvable(key))
      throw new KernelContractError(
        `Reconciler ${reconciler.scope} read ${key}, which no dependents rule resolves`,
      );
}

/**
 * `SELECT key` of the reconciler's scopes reading any of `keys`, or null
 * when no rule matches. Each matching rule resolves only the keys of its
 * family; overlapping rules are unioned.
 */
export function dependentsSql(
  reconciler: Reconciler,
  keys: readonly Key[],
): SQL | null {
  const parts = dependentsParts(reconciler, keys);
  return parts.length ? sql.join(parts, sql` UNION `) : null;
}

/** Each matching rule's parenthesized `SELECT key`, in rule order. */
function dependentsParts(reconciler: Reconciler, keys: readonly Key[]): SQL[] {
  const parts: SQL[] = [];
  for (const rule of dependentRules(reconciler)) {
    const families = ruleFamilies(rule);
    const values = [
      ...new Set(
        rule.exact
          ? keys.filter((key) => families.includes(key))
          : keys.flatMap((key) => {
              const matched = families.find((rf) => key.startsWith(rf));
              return matched !== undefined ? [key.slice(matched.length)] : [];
            }),
      ),
    ];
    if (values.length) parts.push(sql`(${rule.scopes(values)})`);
  }
  return parts;
}

/**
 * `SELECT kind, key` of every scope that reads one of `keys`, resolved from
 * current rows by each reconciler's `discover` and `dependents`.
 */
export function scopesReadingSql(
  reconcilers: Iterable<Reconciler>,
  keys: readonly Key[],
): SQL {
  const parts = keys.length
    ? [...reconcilers].flatMap((reconciler) =>
        [reconciler.discover?.(keys), dependentsSql(reconciler, keys)]
          .filter((from) => from != null)
          .map((from) => scopeKindSelect(reconciler, from)),
      )
    : [];
  return parts.length
    ? sql.join(parts, sql` UNION `)
    : sql`SELECT NULL::text AS kind, NULL::text AS key WHERE false`;
}

const scopeKindSelect = (reconciler: Reconciler, from: SQL) =>
  sql`SELECT ${sqlText(reconciler.scope)}::text AS kind, found.key FROM (${from}) found`;

/**
 * Dependent branches resolved by one statement. A wide write's keys can match
 * many rules whose expansions each join several money tables; one statement
 * over all of them plans and holds every branch at once, which can exhaust
 * the database's memory or the publication's budget. Packing up to four
 * branches per statement keeps narrow writes in a single inlined statement
 * while splitting wide writes into small bounded plans.
 */
const DEPENDENT_RULES_PER_STATEMENT = 4;

/**
 * The resolution {@link scopesReadingSql} performs, split into statements of
 * at most {@link DEPENDENT_RULES_PER_STATEMENT} branches (`discover` or rule
 * expansion), each a `SELECT kind, key`.
 */
export function scopesReadingStatements(
  reconcilers: Iterable<Reconciler>,
  keys: readonly Key[],
): SQL[] {
  if (!keys.length) return [];
  const branches: SQL[] = [];
  for (const reconciler of reconcilers) {
    const discovered = reconciler.discover?.(keys);
    if (discovered != null)
      branches.push(scopeKindSelect(reconciler, discovered));
    for (const part of dependentsParts(reconciler, keys))
      branches.push(scopeKindSelect(reconciler, part));
  }
  const statements: SQL[] = [];
  for (
    let start = 0;
    start < branches.length;
    start += DEPENDENT_RULES_PER_STATEMENT
  )
    statements.push(
      sql.join(
        branches.slice(start, start + DEPENDENT_RULES_PER_STATEMENT),
        sql` UNION `,
      ),
    );
  return statements;
}
