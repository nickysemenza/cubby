import { moneySummaryForField } from "@cubby/schemas/field-provenance";
import { machineryColumnLabel } from "@cubby/schemas/field-envelope-presentation";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { assertCrossPlatformIcon, entityIconName } from "../icons.ts";
import type { CompiledEntityListFields } from "./list-field-types.ts";
import type {
  AttributeSection,
  GeneratedListField,
  GeneratedRowSet,
  GeneratedGroupChoice,
  GeneratedInherit,
  GeneratedChain,
  GeneratedChainRung,
  GeneratedListScope,
  GeneratedListFieldPresentation,
  GeneratedListOperation,
} from "@cubby/schemas/entity-projection-types";
import {
  excludableFilterKind,
  filterExcludeField,
  filterFieldLabel,
} from "@cubby/schemas/filter-sentinel-fields";
import {
  type EntityPhase,
  INHERITANCE_SOURCES,
  inheritanceSourceKey,
  LIST_PHASES,
  optionPhase,
  PHASE_GROUPING_KEY,
} from "@cubby/schemas/entity-definitions/definition-constants";
import { z } from "zod";
import { humanize } from "@cubby/schemas/values/text-case";
import type { relationshipPathStepSchema } from "@cubby/schemas/compiler/entity-definitions/relationship-shape";

import {
  type CompiledEntity,
  dateRangeBounds,
  EntityDeclarationError,
  type FilterDescriptor,
} from "./declaration-types.ts";

type RelationshipPathStep = z.infer<typeof relationshipPathStepSchema>;

type Terminal = Extract<
  GeneratedListField<string>,
  { shape: "via" }
>["terminal"];

/**
 * A compiled `model.derived` entry. `sort`/`group` hold the reason the list
 * compiler rejects that use, derived from the declaration, or null.
 */
type CompiledListField = GeneratedListField<string>;

type GroupOption = Readonly<{ value: string; label: string }>;

/**
 * A compiled `model.rows` entry. A path's row table and its `where` columns
 * are checked when the server loads (`rowSetSql`); a JSON row set's `keys`
 * come from its field's item schema.
 */
type CompiledRowSet = GeneratedRowSet<string>;

/**
 * What a section key reads: an own column, a to-one related record (keyed by
 * its public id, labelled by its title), a related record's field, or a
 * derived value the repository supplies. `options` orders and labels enum
 * sections in declared order; text sections order by value.
 */
type GroupValue = NonNullable<GeneratedGroupChoice<string>["value"]>;

/**
 * One `model.grouping` choice. `value` is null exactly when `reason` says why
 * the field cannot group. `filter` is the column filter a section header
 * applies (the same path), whether it can select the no-value section, and
 * its generated "Include sub-…" toggle. `levels` counts the hierarchy levels
 * (1 = top) the choice can group at; 0 exactly when `levelReason` says why.
 */
type CompiledGroupChoice = GeneratedGroupChoice<string>;

/**
 * Group by menus offer this many hierarchy levels at most. Deeper levels hold
 * few enough records that grouping by the exact value reads the same.
 */
const GROUP_LEVEL_CHOICES = 3;

/**
 * One step of an inheritance path: the foreign key on the current entity
 * (by field key and column) and the entity it leads to.
 */
type InheritHop = Extract<
  GeneratedInherit<string>["from"][number],
  { kind: "effective" }
>["hops"][number];

/** A compiled `resolution.inherit` source, in declared order. */
type InheritSource = GeneratedInherit<string>["from"][number];

/**
 * A field's compiled fallback chain: its column, the mode that decides
 * whether the row's own value wins, and its sources. `empty` is the value a
 * non-nullable list reads when nothing decides.
 */
type CompiledInherit = GeneratedInherit<string>;

/**
 * A related scope: the entity whose list filter record the request key
 * holds, and the compiled path (to-one, to-many or a row-set terminal) that
 * leads to its records.
 */
type CompiledListScope = GeneratedListScope<string>;

/**
 * Compiles `presentation.list.scope` to columns and each related scope's
 * `via` to the path the list compiler walks. A path that does not end at
 * the scope's `filters` entity, or a key a filter already uses, would
 * scope by nothing or shadow a filter, so the generator rejects it.
 */
const compileListScopes = (
  entity: CompiledEntity,
  byKey: ReadonlyMap<string, CompiledEntity>,
  rows: Readonly<Record<string, CompiledRowSet>>,
  urlKeys: readonly string[],
): Pick<CompiledEntityListFields, "scope" | "scopes"> => {
  const context = `${entity.key}.presentation.list`;
  const scope = entity.listScopes.scope.map((key) => {
    const stored = entity.fieldModel.storage.find(
      (candidate) => candidate.key === key,
    );
    if (stored === undefined)
      throw new EntityDeclarationError(
        `${context}.scope names ${key}, which is not a stored field.`,
      );
    return stored.column;
  });
  const scopes: Record<string, CompiledListScope> = {};
  for (const [key, declared] of Object.entries(entity.listScopes.scopes)) {
    const scopeContext = `${context}.scopes.${key}`;
    if (urlKeys.includes(key))
      throw new EntityDeclarationError(
        `${scopeContext} shares its key with a filter.`,
      );
    const target = byKey.get(declared.filters);
    if (target === undefined)
      throw new EntityDeclarationError(
        `${scopeContext}.filters names unknown entity ${declared.filters}.`,
      );
    const via = compileVia(entity, declared.via, byKey, scopeContext, rows);
    const reaches =
      (via.shape === "via" &&
        via.terminal.kind === "record" &&
        via.target === target.key) ||
      (via.shape === "rows" &&
        via.terminal.kind === "record" &&
        via.terminal.target === target.key);
    if (!reaches)
      throw new EntityDeclarationError(
        `${scopeContext} via ${declared.via} does not lead to a ${target.key} record.`,
      );
    scopes[key] = { filters: target.key, via };
  }
  return { scope, scopes };
};

const pascal = (text: string) =>
  text
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join("");

const pluralOf = (entity: CompiledEntity) =>
  entity.inspector.plural ?? `${entity.inspector.singular}s`;

/** A plural for filter keys, from the entity key so a relabel keeps its URL contract. */
const keyPlural = (entity: CompiledEntity) => {
  const name = pascal(entity.key);
  return name.endsWith("y") ? `${name.slice(0, -1)}ies` : `${name}s`;
};

const titleColumn = (entity: CompiledEntity): string | null => {
  const title = entity.fieldModel.fields.find(
    ({ readKey }) => readKey === entity.inspector.titleField,
  );
  return (
    entity.fieldModel.storage.find(({ key }) => key === title?.key)?.column ??
    null
  );
};

/**
 * The record keys of a JSON field's item schema (`z.array(z.object(…))`),
 * through any default, optional, nullable or refinement wrapper.
 */
const jsonItemKeys = (schema: unknown): readonly string[] | null => {
  let current = schema instanceof z.ZodType ? schema : null;
  for (let depth = 0; current !== null && depth < 8; depth += 1) {
    if (current instanceof z.ZodArray) {
      const element: unknown = current.element;
      return element instanceof z.ZodObject ? Object.keys(element.shape) : null;
    }
    const inner: unknown =
      "innerType" in current.def ? current.def.innerType : undefined;
    current = inner instanceof z.ZodType ? inner : null;
  }
  return null;
};

/** Compiles `model.rows`, rejecting a row set no `via` could read. */
const compileRowSets = (
  entity: CompiledEntity,
  byKey: ReadonlyMap<string, CompiledEntity>,
) => {
  const compiled: Record<string, CompiledRowSet> = {};
  for (const [key, declared] of Object.entries(entity.fieldModel.rows)) {
    const context = `${entity.key}.model.rows.${key}`;
    if (
      entity.relations.some((relation) => relation.key === key) ||
      Object.hasOwn(entity.fieldModel.derived, key)
    )
      throw new EntityDeclarationError(
        `${context} shares its key with a relation or model.derived entry; a via's first segment must name one.`,
      );
    if ("relation" in declared) {
      const relation = entity.relations.find(
        (candidate) => candidate.key === declared.relation,
      );
      const provenance = relation?.provenance;
      if (
        relation === undefined ||
        provenance?.kind !== "local-path" ||
        !byKey.has(relation.target)
      )
        throw new EntityDeclarationError(
          `${context}.relation ${declared.relation} is not a stored-path relation of ${entity.key}.`,
        );
      compiled[key] = {
        label: declared.label,
        storage: {
          kind: "relation",
          steps: provenance.steps,
          target: relation.target,
        },
      };
      continue;
    }
    if ("repository" in declared) {
      const columns: Record<string, string | null> = {};
      const types: Record<string, string> = {};
      const connections: string[] = [];
      for (const [column, type] of Object.entries(declared.repository)) {
        const reference = typeof type === "string" ? null : type.reference;
        if (typeof type === "string") types[column] = type;
        if (reference !== null && !byKey.has(reference))
          throw new EntityDeclarationError(
            `${context}.repository.${column} references unknown entity ${reference}.`,
          );
        columns[column] = reference;
        if (typeof type !== "string" && type.connection)
          connections.push(column);
      }
      compiled[key] = {
        label: declared.label,
        storage: { kind: "repository", columns, connections, types },
      };
      continue;
    }
    if ("json" in declared) {
      const stored = entity.fieldModel.storage.find(
        (candidate) => candidate.key === declared.json,
      );
      const keys = jsonItemKeys(
        entity.fieldModel.fields.find(
          (candidate) => candidate.key === declared.json,
        )?.validation.read,
      );
      if (stored?.kind !== "json" || keys === null)
        throw new EntityDeclarationError(
          `${context}.json ${declared.json} is not a stored JSON field whose read schema is an array of records.`,
        );
      compiled[key] = {
        label: declared.label,
        storage: { kind: "json", column: stored.column, keys },
      };
      continue;
    }
    const where = declared.where ?? {};
    if (Object.keys(where).some((column) => !sqlWord.test(column)))
      throw new EntityDeclarationError(
        `${context}.where columns must be plain words.`,
      );
    compiled[key] = {
      label: declared.label,
      storage: { kind: "path", steps: declared.path, where },
    };
  }
  return compiled;
};

/**
 * A `via` that starts at a row set: one terminal after it, a column of the
 * row (a JSON item key) or an entity the row references.
 */
const compileRowsVia = (
  path: string,
  key: string,
  rowSet: CompiledRowSet,
  terminal: string | undefined,
  more: number,
  byKey: ReadonlyMap<string, CompiledEntity>,
  context: string,
): Extract<CompiledListField, { shape: "rows" }> => {
  if (terminal === undefined || more > 0)
    throw new EntityDeclarationError(
      `${context} via ${path}: row set ${key} takes exactly one terminal (a column or a referenced entity).`,
    );
  const { storage } = rowSet;
  const declared =
    storage.kind === "json"
      ? storage.keys
      : storage.kind === "repository"
        ? Object.keys(storage.columns)
        : null;
  if (declared !== null && !declared.includes(terminal))
    throw new EntityDeclarationError(
      `${context} via ${path}: ${terminal} is not a column of ${key} (${declared.join(", ")}).`,
    );
  const related =
    storage.kind === "relation" ? byKey.get(storage.target) : undefined;
  const field = related?.fieldModel.fields.find(
    (candidate) => candidate.key === terminal,
  );
  const stored = related?.fieldModel.storage.find(
    (candidate) => candidate.key === terminal,
  );
  if (related !== undefined && stored === undefined)
    throw new EntityDeclarationError(
      `${context} via ${path}: ${terminal} is not a stored field of ${related.key}.`,
    );
  const reference =
    storage.kind === "repository"
      ? storage.columns[terminal]
      : (stored?.reference ?? undefined);
  const target =
    storage.kind === "path"
      ? byKey.get(terminal)
      : reference == null
        ? undefined
        : byKey.get(reference);
  const repositoryType =
    storage.kind === "repository" ? (storage.types[terminal] ?? null) : null;
  return {
    shape: "rows",
    path,
    rows: key,
    terminal:
      target === undefined
        ? {
            kind: "column",
            column: stored?.column ?? terminal,
            fieldKind: stored?.kind ?? repositoryType,
            options: enumOptions(field),
          }
        : {
            kind: "record",
            target: target.key,
            titleColumn: titleColumn(target),
            column: stored?.column ?? null,
          },
    sort: `Goes through a list of ${rowSet.label}. Only paths that lead to a single record can sort.`,
    group:
      target === undefined
        ? `Grouping values from ${rowSet.label} is unavailable.`
        : target.table === null
          ? `${target.inspector.singular} has no stored records to group.`
          : null,
  };
};

const compileVia = (
  owner: CompiledEntity,
  path: string,
  byKey: ReadonlyMap<string, CompiledEntity>,
  context: string,
  rows: Readonly<Record<string, CompiledRowSet>> = {},
): CompiledListField => {
  const segments = path.split(".");
  const [first, rowTerminal, ...more] = segments;
  const rowSet = first === undefined ? undefined : rows[first];
  if (first !== undefined && rowSet !== undefined)
    return compileRowsVia(
      path,
      first,
      rowSet,
      rowTerminal,
      more.length,
      byKey,
      context,
    );
  let current = owner;
  const steps: RelationshipPathStep[] = [];
  let toMany: CompiledEntity | null = null;
  let terminal: Terminal | null = null;
  for (const [index, segment] of segments.entries()) {
    const last = index === segments.length - 1;
    const relation = current.relations.find(({ key }) => key === segment);
    if (relation === undefined) {
      const stored = current.fieldModel.storage.find(
        ({ key }) => key === segment,
      );
      if (stored === undefined || !last || index === 0)
        throw new EntityDeclarationError(
          `${context} via ${path}: ${segment} is not a relation of ${current.key}${last && index > 0 ? " or one of its stored fields" : ""}.`,
        );
      terminal = {
        kind: "field",
        column: stored.column,
        fieldKind: stored.kind,
      };
      break;
    }
    const provenance = relation.provenance;
    if (provenance.kind !== "local-path")
      throw new EntityDeclarationError(
        `${context} via ${path}: ${current.key}.${segment} is ${provenance.kind}, not a stored path.`,
      );
    const target = byKey.get(relation.target);
    if (target === undefined)
      throw new EntityDeclarationError(
        `${context} via ${path}: unknown entity ${relation.target}.`,
      );
    steps.push(...provenance.steps);
    const single =
      relation.cardinality === "one" &&
      provenance.steps.every(({ direction }) => direction === "outgoing");
    if (!single && toMany === null) toMany = target;
    current = target;
  }
  const resolved = terminal ?? {
    kind: "record" as const,
    titleColumn: titleColumn(current),
  };
  const sort =
    toMany !== null
      ? `Goes through a list of ${pluralOf(toMany)}. Only paths that lead to a single record can sort.`
      : resolved.kind === "record" && resolved.titleColumn === null
        ? `${current.inspector.singular} has no stored title to sort by.`
        : null;
  return {
    shape: "via",
    path,
    steps,
    target: current.key,
    terminal: resolved,
    many: toMany !== null,
    sort,
    group: null,
  };
};

const rollupNumericKinds = new Set(["number", "currency", "integer"]);

/**
 * A `rollup` derived entry: its relation path compiles like `via`, then the
 * aggregate is checked against what the path ends in. `count` needs a path
 * to a list of records; `sum` a numeric stored field; `min`/`max` a numeric
 * or date one. `absent` and `unset` name stored fields of the path's last entity.
 */
const compileRollup = (
  owner: CompiledEntity,
  entry: {
    rollup: "count" | "sum" | "min" | "max";
    via: string;
    absent?: readonly string[];
    unset?: readonly string[];
  },
  byKey: ReadonlyMap<string, CompiledEntity>,
  context: string,
): CompiledListField => {
  const via = compileVia(owner, entry.via, byKey, context);
  if (via.shape !== "via")
    throw new EntityDeclarationError(
      `${context} rollup via ${entry.via} must be a relation path, not a row set.`,
    );
  if (!via.many)
    throw new EntityDeclarationError(
      `${context} rollup via ${entry.via} leads to a single record; aggregate a list of records.`,
    );
  const target = byKey.get(via.target);
  if (target === undefined)
    throw new EntityDeclarationError(
      `${context} rollup via ${entry.via}: unknown entity ${via.target}.`,
    );
  const terminal = via.terminal.kind === "field" ? via.terminal : null;
  if (entry.rollup === "count" && terminal !== null)
    throw new EntityDeclarationError(
      `${context} counts records: end the path at a relation, not ${terminal.column}.`,
    );
  if (entry.rollup !== "count") {
    if (terminal === null)
      throw new EntityDeclarationError(
        `${context} ${entry.rollup} needs the path to end in a stored field.`,
      );
    const numeric = rollupNumericKinds.has(terminal.fieldKind);
    const dated = terminal.fieldKind === "date";
    if (!(numeric || (entry.rollup !== "sum" && dated)))
      throw new EntityDeclarationError(
        `${context} cannot ${entry.rollup} ${terminal.column} (${terminal.fieldKind}).`,
      );
  }
  const storedColumns = (option: "absent" | "unset") =>
    (entry[option] ?? []).map((field) => {
      const stored = target.fieldModel.storage.find(({ key }) => key === field);
      if (stored === undefined)
        throw new EntityDeclarationError(
          `${context} ${option} ${field} is not a stored field of ${target.key}.`,
        );
      return stored.column;
    });
  const dated = terminal?.fieldKind === "date";
  return {
    shape: "value",
    type: dated ? "date" : "number",
    options: null,
    sort: null,
    // Same grouping availability as the `type` value it replaces.
    group: null,
    rollup: {
      aggregate: entry.rollup,
      path: entry.via,
      steps: via.steps,
      target: via.target,
      column: terminal?.column ?? null,
      absent: storedColumns("absent"),
      unset: storedColumns("unset"),
    },
  };
};

// Mode values reach SQL as literals, so they must stay plain words.
const sqlWord = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** A path of to-one foreign keys, each one outgoing step from a stored column. */
const compileInheritHops = (
  owner: CompiledEntity,
  segments: readonly string[],
  byKey: ReadonlyMap<string, CompiledEntity>,
  context: string,
) => {
  let current = owner;
  const hops: InheritHop[] = [];
  for (const segment of segments) {
    const relation = current.relations.find(({ key }) => key === segment);
    const steps =
      relation?.provenance.kind === "local-path"
        ? relation.provenance.steps
        : undefined;
    const [step, ...more] = steps ?? [];
    const column = step?.edge.split(".").at(-1);
    const stored = current.fieldModel.storage.find(
      (candidate) => candidate.column === column,
    );
    const target =
      relation === undefined ? undefined : byKey.get(relation.target);
    if (
      relation?.cardinality !== "one" ||
      step?.direction !== "outgoing" ||
      more.length > 0 ||
      stored === undefined ||
      target === undefined
    )
      throw new EntityDeclarationError(
        `${context}: ${current.key}.${segment} is not a to-one reference through one stored foreign key.`,
      );
    hops.push({ field: stored.key, column: stored.column, target: target.key });
    current = target;
  }
  return { hops, target: current };
};

/**
 * Compiles every field's `resolution.inherit` into the chain the runtime
 * renders (`effectiveFieldSql`), rejecting a chain it cannot render.
 */
const compileInherit = (
  entity: CompiledEntity,
  byKey: ReadonlyMap<string, CompiledEntity>,
) => {
  const compiled: Record<string, CompiledInherit> = {};
  for (const field of entity.fieldModel.fields) {
    const inherit = field.resolution?.inherit;
    if (inherit === undefined) continue;
    const context = `${entity.key}.${field.key}.resolution.inherit`;
    const stored = entity.fieldModel.storage.find(
      ({ key }) => key === field.key,
    );
    if (stored === undefined)
      throw new EntityDeclarationError(`${context} needs a stored field.`);
    if (!stored.nullable && stored.kind !== "text-array")
      throw new EntityDeclarationError(
        `${context}: ${field.key} is not nullable, so a chain that decides nothing has no value.`,
      );
    let mode: CompiledInherit["mode"] = null;
    if (inherit.mode !== undefined) {
      const declared = inherit.mode;
      const modeColumn = entity.fieldModel.storage.find(
        ({ key }) => key === declared.field,
      );
      if (modeColumn === undefined)
        throw new EntityDeclarationError(
          `${context}.mode.field ${declared.field} is not stored.`,
        );
      const values = [declared.inherit, ...(declared.none ?? [])];
      if (values.some((value) => !sqlWord.test(value)))
        throw new EntityDeclarationError(
          `${context}.mode values must be plain words.`,
        );
      mode = {
        column: modeColumn.column,
        inherit: declared.inherit,
        none: declared.none ?? [],
        explicitIfSet: declared.explicitIfSet === true,
      };
    }
    const from = inherit.from.map((source): InheritSource => {
      if (source === "hierarchy" || "hierarchy" in source) {
        const hierarchy = entity.fieldModel.hierarchy;
        const parent =
          hierarchy === null
            ? undefined
            : entity.fieldModel.storage.find(
                ({ key }) => key === hierarchy.parentField,
              );
        if (hierarchy === null || parent === undefined)
          throw new EntityDeclarationError(
            `${context}.from hierarchy: ${entity.key} declares no model.hierarchy.`,
          );
        let whileSame: Readonly<{ field: string; column: string }> | null =
          null;
        if (source !== "hierarchy") {
          const same = source.hierarchy.whileSame;
          const column = entity.fieldModel.storage.find(
            ({ key }) => key === same,
          )?.column;
          if (same === field.key || column === undefined)
            throw new EntityDeclarationError(
              `${context}.from hierarchy.whileSame ${same} must be another stored field of ${entity.key}.`,
            );
          whileSame = { field: same, column };
        }
        return {
          kind: "hierarchy",
          parentColumn: parent.column,
          maxDepth: hierarchy.maxDepth,
          whileSame,
        };
      }
      const segments = source.path.split(".");
      const terminal = segments.at(-1)!;
      const { hops, target } = compileInheritHops(
        entity,
        segments.slice(0, -1),
        byKey,
        `${context}.from ${source.path}`,
      );
      const column = target.fieldModel.storage.find(
        ({ key }) => key === terminal,
      )?.column;
      if (hops.length === 0 || column === undefined)
        throw new EntityDeclarationError(
          `${context}.from ${source.path} must end at a stored field of a related record.`,
        );
      let when: { column: string; value: string } | null = null;
      if (source.when) {
        const predicate = source.when;
        const condition = target.fieldModel.storage.find(
          (field) => field.key === predicate.field,
        );
        if (!condition || !sqlWord.test(source.when.value))
          throw new EntityDeclarationError(
            `${context}.from ${source.path} requires a stored condition field and a plain-word value.`,
          );
        when = { column: condition.column, value: source.when.value };
      }
      return {
        kind: "effective",
        hops,
        field: terminal,
        column,
        ...(when ? { when } : {}),
      };
    });
    compiled[field.key] = {
      column: stored.column,
      reference: stored.reference,
      empty: stored.nullable ? null : "array",
      mode,
      from,
    };
  }
  return compiled;
};

/**
 * Compiles every field's `resolution.chain`: each rung's path to the record
 * it reads, the column read there, and the record an explanation names.
 */
const compileChains = (
  entity: CompiledEntity,
  byKey: ReadonlyMap<string, CompiledEntity>,
) => {
  const compiled: Record<string, GeneratedChain<string>> = {};
  for (const field of entity.fieldModel.fields) {
    const chain = field.resolution?.chain;
    if (chain === undefined) continue;
    const context = `${entity.key}.${field.key}.resolution.chain`;
    const own = entity.fieldModel.storage.find(({ key }) => key === field.key);
    if (own === undefined)
      throw new EntityDeclarationError(`${context} needs a stored field.`);
    const keys = new Set<string>();
    const rungs = chain.rungs.map((rung): GeneratedChainRung<string> => {
      const at = `${context} ${rung.key}`;
      if (keys.has(rung.key) || !sqlWord.test(rung.key))
        throw new EntityDeclarationError(
          `${at}: rung keys must be unique plain words.`,
        );
      keys.add(rung.key);
      const { hops, target } =
        rung.reads === "self"
          ? { hops: [], target: entity }
          : compileInheritHops(entity, rung.reads.split("."), byKey, at);
      const stored = target.fieldModel.storage.find(
        ({ key }) => key === rung.field,
      );
      if (stored === undefined)
        throw new EntityDeclarationError(
          `${at}: ${target.key}.${rung.field} is not stored.`,
        );
      let hierarchy: GeneratedChainRung<string>["hierarchy"] = null;
      if (rung.hierarchy) {
        const declared = target.fieldModel.hierarchy;
        const parent =
          declared === null
            ? undefined
            : target.fieldModel.storage.find(
                ({ key }) => key === declared.parentField,
              );
        if (declared === null || parent === undefined || hops.length === 0)
          throw new EntityDeclarationError(
            `${at}: hierarchy needs a related ${target.key} that declares model.hierarchy.`,
          );
        hierarchy = {
          parentColumn: parent.column,
          maxDepth: declared.maxDepth,
        };
      }
      let labelWhen: GeneratedChainRung<string>["labelWhen"] = null;
      if (rung.labelWhen) {
        const when = rung.labelWhen;
        const condition = target.fieldModel.storage.find(
          ({ key }) => key === when.field,
        );
        if (condition === undefined || !sqlWord.test(when.value))
          throw new EntityDeclarationError(
            `${at}.labelWhen needs a stored ${target.key} field and a plain-word value.`,
          );
        labelWhen = {
          column: condition.column,
          value: when.value,
          label: when.label,
        };
      }
      const explain =
        rung.explain ?? (rung.reads === "self" ? "reference" : "record");
      const explains = explain === "record" ? target.key : own.reference;
      if (explains === null)
        throw new EntityDeclarationError(
          `${at}: explain "reference" needs ${entity.key}.${field.key} to reference a record.`,
        );
      return {
        key: rung.key,
        hops,
        entity: target.key,
        hierarchy,
        field: rung.field,
        column: stored.column,
        reference: stored.reference,
        label: rung.label,
        labelWhen,
        blocks: rung.blocks === true,
        explains,
      };
    });
    compiled[field.key] = { rungs };
  }
  return compiled;
};

/**
 * Rejects a chain that reads itself: an effective value whose sources lead
 * back to it would render without end.
 */
const assertAcyclicInherit = (
  entities: readonly CompiledEntity[],
  inherit: ReadonlyMap<string, Readonly<Record<string, CompiledInherit>>>,
) => {
  const depends = (entity: string, field: string): string[] => {
    const chain = inherit.get(entity)?.[field];
    if (chain === undefined) return [];
    return chain.from.flatMap((source) => {
      if (source.kind === "hierarchy")
        return source.whileSame === null
          ? []
          : [`${entity}.${source.whileSame.field}`];
      const reads: string[] = [];
      let current = entity;
      for (const hop of source.hops) {
        if (inherit.get(current)?.[hop.field] !== undefined)
          reads.push(`${current}.${hop.field}`);
        current = hop.target;
      }
      reads.push(`${current}.${source.field}`);
      return reads;
    });
  };
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (node: string, trail: readonly string[]) => {
    if (done.has(node)) return;
    if (visiting.has(node))
      throw new EntityDeclarationError(
        `resolution.inherit reads itself: ${[...trail, node].join(" → ")}.`,
      );
    visiting.add(node);
    const dot = node.indexOf(".");
    const [entity, field] = [node.slice(0, dot), node.slice(dot + 1)];
    for (const next of depends(entity, field)) visit(next, [...trail, node]);
    visiting.delete(node);
    done.add(node);
  };
  for (const entity of entities)
    for (const field of Object.keys(inherit.get(entity.key) ?? {}))
      visit(`${entity.key}.${field}`, []);
};

const compatibleKinds = (
  field: CompiledListField,
): readonly FilterDescriptor["kind"][] => {
  switch (field.shape) {
    case "predicate":
      return [field.predicate];
    // Any value reads presence: a boolean as true, any other as non-NULL.
    // A text value may hold a record's shortcode (Purchase's effective
    // purchaser), which a branded idMulti matches by code.
    case "value":
      return field.type === "number" ||
        field.type === "date" ||
        field.type === "dateInterval"
        ? ["range", "presence"]
        : field.type === "boolean"
          ? ["boolean", "presence"]
          : field.type === "text"
            ? ["text", "multiselect", "idMulti", "presence"]
            : ["text", "multiselect", "presence"];
    case "via":
      return field.terminal.kind === "record"
        ? ["idMulti", "text", "presence"]
        : ["text", "multiselect", "boolean", "presence"];
    // A row-set column of a date or number field also takes bounds.
    case "rows":
      return field.terminal.kind === "record"
        ? ["idMulti", "text", "presence"]
        : field.terminal.fieldKind === "date" ||
            field.terminal.fieldKind === "number"
          ? ["text", "multiselect", "boolean", "presence", "range"]
          : ["text", "multiselect", "boolean", "presence"];
  }
};

const toggleDescriptor = (
  target: CompiledEntity,
  owner: FilterDescriptor,
  defaultValue: boolean,
): FilterDescriptor => {
  // Existing target-wide keys retain their contract. New exact filters own
  // distinct keys so independent relationship modes can round-trip together.
  const key =
    owner.subtree ??
    (defaultValue
      ? `includeSub${keyPlural(target)}`
      : `${owner.field ?? owner.columnId}IncludeDescendants`);
  const label = `Include sub-${pluralOf(target).toLowerCase()}`;
  return {
    columnId: key,
    field: null,
    urlKey: key,
    kind: "boolean",
    placeholder: label,
    options: null,
    optionsRef: null,
    optionsKey: null,
    label,
    schemaDescription: `Include live descendants for ${filterFieldLabel(owner).toLowerCase()}. Defaults to ${defaultValue}; false matches only selected records.`,
    deriveSchema: true,
    schemaFromRead: false,
    brandRef: null,
    expandRef: null,
    schemaRef: null,
    stored: null,
    anyOf: null,
    derived: null,
    range: null,
    nullable: null,
    sentinels: null,
    match: null,
    exclude: null,
    subtree: null,
    currentMember: false,
    singleValue: null,
    exclusiveGroup: null,
    aliasOf: null,
    wire: { kind: "param", name: key },
  };
};

/**
 * An unbound value filter binds to the derived list field of its name,
 * including entries synthesized after the declaration compiles.
 */
const withInferredDerived = (
  descriptor: FilterDescriptor,
  derived: Readonly<Record<string, CompiledListField>>,
): FilterDescriptor =>
  descriptor.derived === null &&
  descriptor.stored === null &&
  descriptor.anyOf === null &&
  descriptor.kind !== "text" &&
  descriptor.kind !== "range" &&
  derived[descriptor.columnId] !== undefined
    ? { ...descriptor, derived: descriptor.columnId }
    : descriptor;

/**
 * A value filter over a `via` path gets the generated keys a stored filter
 * gets in `compile.ts`: Any value / No value (a related record exists or not),
 * and Match all when the path holds several records per row.
 */
const withViaKeys = (
  descriptor: FilterDescriptor,
  derived: Readonly<Record<string, CompiledListField>>,
  byKey: ReadonlyMap<string, CompiledEntity>,
  context: string,
): FilterDescriptor => {
  const bound =
    descriptor.derived === null ? undefined : derived[descriptor.derived];
  if (
    (bound?.shape !== "via" && bound?.shape !== "rows") ||
    (descriptor.kind !== "multiselect" && descriptor.kind !== "idMulti")
  )
    return descriptor;
  const target =
    bound.shape === "via"
      ? bound.target
      : bound.terminal.kind === "record"
        ? bound.terminal.target
        : null;
  // A row-set filter may keep the presence key it was published under.
  if (descriptor.nullable !== null && bound.shape !== "rows")
    throw new EntityDeclarationError(
      `${context}.filters ${descriptor.columnId} is compiled, so its Any value / No value key is generated; remove nullable.`,
    );
  return {
    ...descriptor,
    nullable: descriptor.nullable ?? {
      field: `${descriptor.columnId}PresenceFilter`,
      label: (
        descriptor.label ??
        (target === null ? undefined : byKey.get(target)?.inspector.singular) ??
        humanize(descriptor.columnId)
      ).toLowerCase(),
    },
    // A row set always holds several rows per record.
    match:
      bound.shape === "rows" || bound.many
        ? { field: `${descriptor.columnId}Match` }
        : null,
  };
};

/**
 * A range over a row set filters by its bounds alone. Only a related view's
 * column may also carry a presence key, which the view applies ("has any
 * related record", product tasks), not the row set.
 */
const assertRowSetRange = (
  descriptor: FilterDescriptor,
  bound: CompiledListField | undefined,
  context: string,
) => {
  if (
    bound?.shape === "rows" &&
    descriptor.wire.kind === "range" &&
    descriptor.wire.presence !== undefined &&
    !descriptor.columnId.startsWith("related:")
  )
    throw new EntityDeclarationError(
      `${context}.filters ${descriptor.columnId} is a range over row set ${bound.rows}; only a related view's column may carry a presence key, which the view applies.`,
    );
};

/**
 * Every compiled value filter gets a generated Exclude key: the negation of
 * the predicate its include builds, so rows with no value stay. A
 * single-value scope has none.
 */
const withExcludeKey = (
  descriptor: FilterDescriptor,
  bound: CompiledListField | undefined,
): FilterDescriptor => {
  if (
    !excludableFilterKind(descriptor.kind) ||
    descriptor.singleValue !== null ||
    (descriptor.stored === null && bound === undefined)
  )
    return descriptor;
  return {
    ...descriptor,
    exclude: { field: filterExcludeField(descriptor.columnId) },
  };
};

/**
 * A stored reference is missing when its column is null or its target is
 * gone: soft-deleted, or hard-deleted behind an unconstrained column. Every
 * single-column reference filter gets the exact No value key, whatever its
 * target's lifecycle; a nullable column already has it from `compile.ts`.
 */
const withReferencePresence = (
  descriptor: FilterDescriptor,
  entity: CompiledEntity,
  byKey: ReadonlyMap<string, CompiledEntity>,
): FilterDescriptor => {
  if (
    descriptor.kind !== "idMulti" ||
    descriptor.nullable !== null ||
    descriptor.stored === null ||
    descriptor.stored.columns.length !== 1
  )
    return descriptor;
  const field = entity.fieldModel.storage.find(
    ({ key }) => key === descriptor.stored?.columns[0],
  );
  return field?.reference && byKey.has(field.reference)
    ? {
        ...descriptor,
        nullable: {
          field: `${descriptor.columnId}PresenceFilter`,
          label: filterFieldLabel(descriptor).toLowerCase(),
        },
      }
    : descriptor;
};

/**
 * The noun a descriptor's menu entry reads by: a related view's relation
 * label (its column header), else its placeholder's noun. `singular` names
 * one of the relation's records ("Expense search").
 */
const menuNoun = (
  descriptor: FilterDescriptor,
  entity: CompiledEntity,
  byKey: ReadonlyMap<string, CompiledEntity>,
  singular = false,
): string => {
  const relation = relationOf(descriptor, entity);
  if (relation !== undefined) {
    const target = byKey.get(relation.target);
    return singular && target && relation.label === pluralOf(target)
      ? target.inspector.singular
      : relation.label;
  }
  return placeholderNoun(descriptor);
};

const relationOf = (descriptor: FilterDescriptor, entity: CompiledEntity) => {
  const key = /^related:[^.]+\.(.+)$/u.exec(descriptor.columnId)?.[1];
  if (key === undefined) return undefined;
  return entity.relations.find(
    (candidate) => candidate.key === key || candidate.view?.key === key,
  );
};

/** The noun a placeholder names ("Filter by related expenses id..."). */
const placeholderNoun = (descriptor: FilterDescriptor): string => {
  // Mirrors `filterSpecLabel`: only "related … id" drops its "id".
  const related = /^(Filter|Search)( by)? related\b/iu.test(
    descriptor.placeholder,
  );
  const noun = descriptor.placeholder
    .replace(/^(Filter|Search)( by)?( related)?\s*/iu, "")
    .replace(
      related ? /\s*(id|presence)?\.\.\.$/iu : /\s*(presence)?\.\.\.$/iu,
      "",
    )
    .trim();
  return noun.slice(0, 1).toUpperCase() + noun.slice(1);
};

/**
 * A text search or a count range that names the same noun as another of the
 * entity's filters (a relation's record picker reads "Expenses") is labelled
 * for what it is — "Expense search", "Expenses count" — so no two Filters-menu
 * entries read alike. A declared label is kept.
 */
const withDistinctMenuLabels = (
  descriptors: readonly FilterDescriptor[],
  entity: CompiledEntity,
  byKey: ReadonlyMap<string, CompiledEntity>,
): FilterDescriptor[] => {
  const wire = (descriptor: FilterDescriptor) =>
    descriptor.field ?? descriptor.columnId;
  // A related column reads its relation label as a header, and its
  // placeholder's noun where no column hosts it; either can collide.
  const nouns = descriptors.map(
    (descriptor) =>
      new Set(
        (descriptor.label === null
          ? [menuNoun(descriptor, entity, byKey), placeholderNoun(descriptor)]
          : [descriptor.label]
        ).map((noun) => noun.toLowerCase()),
      ),
  );
  return descriptors.map((descriptor, index) => {
    if (
      descriptor.label !== null ||
      (descriptor.kind !== "text" && descriptor.kind !== "range")
    )
      return descriptor;
    const collides = descriptors.some(
      (other, otherIndex) =>
        otherIndex !== index &&
        [...nouns[otherIndex]!].some((noun) => nouns[index]!.has(noun)) &&
        wire(other) !== wire(descriptor),
    );
    if (!collides) return descriptor;
    const noun = menuNoun(descriptor, entity, byKey, true);
    return {
      ...descriptor,
      label: `${noun} ${descriptor.kind === "text" ? "search" : "count"}`,
    };
  });
};

/**
 * A multiselect over a derived enum value offers that value's options when it
 * declares none, labelled as its group sections are; one over a row set's
 * enum field offers that field's options.
 */
const withDerivedOptions = (
  descriptor: FilterDescriptor,
  bound: CompiledListField | undefined,
): FilterDescriptor => {
  if (
    descriptor.kind !== "multiselect" ||
    descriptor.options !== null ||
    descriptor.optionsRef !== null ||
    descriptor.optionsKey !== null
  )
    return descriptor;
  if (
    bound?.shape === "rows" &&
    bound.terminal.kind === "column" &&
    bound.terminal.options !== null
  )
    return { ...descriptor, options: bound.terminal.options };
  if (bound?.shape !== "value" || bound.options === null) return descriptor;
  return {
    ...descriptor,
    options: bound.options.map((value) => ({
      value,
      label: value[0]!.toUpperCase() + value.slice(1),
    })),
  };
};

/**
 * Two declarations of one request field — a list column's filter and an
 * older deep-link key for it (task `relatedParentTaskId` beside
 * `parentTaskId`) — hold one state: the non-column one becomes the column
 * filter's alias, which the URL codec reads into that state and never writes.
 */
const withAliases = (
  descriptors: readonly FilterDescriptor[],
  entity: CompiledEntity,
): FilterDescriptor[] => {
  const listColumns = new Set(
    entity.fieldModel.fields
      .filter((field) => field.display.list)
      .map((field) => field.display.columnId ?? field.key),
  );
  const hosted = (descriptor: FilterDescriptor) =>
    listColumns.has(descriptor.columnId) ||
    descriptor.columnId.startsWith("related:");
  const wire = (descriptor: FilterDescriptor) =>
    descriptor.field ?? descriptor.columnId;
  return descriptors.map((descriptor) => {
    if (hosted(descriptor)) return descriptor;
    const canonical = descriptors.filter(
      (peer) =>
        peer !== descriptor &&
        hosted(peer) &&
        peer.kind === descriptor.kind &&
        wire(peer) === wire(descriptor),
    );
    return canonical.length === 1
      ? { ...descriptor, aliasOf: canonical[0]!.columnId }
      : descriptor;
  });
};

const enumOptions = (
  field: CompiledEntity["fieldModel"]["fields"][number] | undefined,
  fallback?: FilterDescriptor,
): readonly GroupOption[] | null =>
  field?.kind !== "enum"
    ? null
    : (
        field.display.valueOptions ??
        field.control?.options ??
        fallback?.options?.filter((option) => !option.meta) ??
        []
      ).map(({ value, label }) => ({ value, label }));

const groupFilterBinding = (descriptor: FilterDescriptor | undefined) =>
  descriptor === undefined
    ? null
    : {
        columnId: descriptor.columnId,
        noValue: Boolean(
          descriptor.nullable || dateRangeBounds(descriptor)?.presence,
        ),
        subtree: descriptor.subtree,
      };

/** Public surfaces and date-range bounds admit fields; storage alone does not. */
const listedGroupField = (
  entity: CompiledEntity,
  field: CompiledEntity["fieldModel"]["fields"][number] | undefined,
  hasFilter: boolean,
): boolean =>
  field !== undefined &&
  field.key !== "deletedAt" &&
  (entity.fieldModel.output.includes(field.key) ||
    field.reference !== null ||
    field.control !== null ||
    field.display.list ||
    field.display.detail ||
    field.display.readPath !== null ||
    hasFilter ||
    entity.fieldModel.fields.some(
      (candidate) =>
        candidate.dateRange !== null &&
        (candidate.dateRange.start === field.key ||
          candidate.dateRange.end === field.key),
    ));

const projectedRecordValue = (
  field: CompiledEntity["fieldModel"]["fields"][number] | undefined,
  bound: CompiledListField | undefined,
  byKey: ReadonlyMap<string, CompiledEntity>,
  key: string,
  shortcode: boolean,
): Extract<GroupValue, { kind: "projectedRecord" }> | null => {
  if (
    !field?.reference ||
    (!shortcode && (!field.storedPath || !field.storedProjection)) ||
    bound?.shape !== "value"
  )
    return null;
  const target = byKey.get(field.reference.entity);
  return {
    kind: "projectedRecord",
    ...(shortcode ? { referenceColumn: "shortcode" as const } : {}),
    field: key,
    target: field.reference.entity,
    titleColumn: target ? titleColumn(target) : null,
  };
};

/**
 * Compiles one `model.grouping` key. A model field groups by its own column,
 * or by its referenced record; a `model.derived` key groups through its
 * declared SQL path or repository value. Stored arrays and related paths
 * expand memberships; unsupported row sets and predicates retain their reason.
 */
const compileGroupChoice = (
  entity: CompiledEntity,
  key: string,
  derived: Readonly<Record<string, CompiledListField>>,
  descriptors: readonly FilterDescriptor[],
  byKey: ReadonlyMap<string, CompiledEntity>,
  context: string,
): CompiledGroupChoice => {
  const where = `${context}.model.grouping ${key}`;
  const field = entity.fieldModel.fields.find(
    (candidate) => candidate.key === key,
  );
  const stored = entity.fieldModel.storage.find(
    (candidate) => candidate.key === key,
  );
  const relationDescriptor = descriptors.find(
    (descriptor) => descriptor.columnId === key,
  );
  const relation =
    relationDescriptor === undefined
      ? undefined
      : relationOf(relationDescriptor, entity);
  const bound =
    derived[key] ??
    (relation?.provenance.kind === "local-path"
      ? compileVia(entity, relation.key, byKey, where)
      : undefined);
  /**
   * The value filter on the same path: the field's own filter, or for a
   * one-step reference, the filter on that foreign key. Derived aliases match
   * their compiled path so a stored reference and its related preview share
   * the same drill-down binding.
   */
  const filterOn = (value: GroupValue | null) => {
    const edge =
      value !== null && (value.kind === "record" || value.kind === "field")
        ? value.steps.length === 1 && value.steps[0]?.direction === "outgoing"
          ? value.steps[0].edge.split(".").at(-1)
          : undefined
        : undefined;
    const keys = [
      key,
      ...entity.fieldModel.storage
        .filter((column) => edge !== undefined && column.column === edge)
        .map((column) => column.key),
    ];
    return descriptors.find((candidate) => {
      // Aliases decode into another field's state and are skipped by the
      // filter builder. Group actions must bind the editable owner.
      if (candidate.aliasOf !== null) return false;
      const dateRange = dateRangeBounds(candidate);
      const alias = candidate.derived ? derived[candidate.derived] : undefined;
      const samePath =
        value !== null &&
        (value.kind === "record" || value.kind === "field") &&
        alias?.shape === "via" &&
        alias.target === value.target &&
        JSON.stringify(alias.steps) === JSON.stringify(value.steps) &&
        (value.kind === "record"
          ? alias.terminal.kind === "record"
          : alias.terminal.kind === "field" &&
            alias.terminal.column === value.column);
      // A date alias can name a window's effective end, not this field's
      // stored start. Its columnId alone cannot prove the same range binding.
      return (
        (candidate.kind === "multiselect" ||
          candidate.kind === "idMulti" ||
          candidate.kind === "boolean" ||
          (candidate.kind === "presence" &&
            bound?.shape === "value" &&
            bound.type === "boolean") ||
          dateRange !== null) &&
        (samePath ||
          candidate.derived === key ||
          ((dateRange === null || candidate.derived === null) &&
            (keys.includes(candidate.columnId) ||
              (candidate.field !== null && keys.includes(candidate.field)) ||
              (candidate.stored?.columns.length === 1 &&
                keys.includes(candidate.stored.columns[0]!)))))
      );
    });
  };
  if (field === undefined && bound === undefined)
    throw new EntityDeclarationError(
      `${where} names no model.fields or model.derived key.`,
    );
  const labelFilter = filterOn(null);
  const label =
    (labelFilter && dateRangeBounds(labelFilter) !== null
      ? labelFilter.label
      : undefined) ??
    field?.label ??
    entity.relations.find(
      (relation) =>
        relation.key === key ||
        key === `related:${entity.key}.${relation.view?.key ?? relation.key}` ||
        (bound?.shape === "via" && relation.key === bound.path),
    )?.label ??
    (key.startsWith("related:") && labelFilter !== undefined
      ? filterFieldLabel(labelFilter)
      : undefined) ??
    (bound?.shape === "via"
      ? byKey.get(bound.target)?.inspector.singular
      : bound?.shape === "rows" && bound.terminal.kind === "record"
        ? byKey.get(bound.terminal.target)?.inspector.singular
        : undefined) ??
    humanizeAttributeLabel(key);
  /**
   * The levels a section key can group at: a related record whose entity
   * declares `model.hierarchy` groups under its ancestor at a level.
   */
  const levelsOf = (
    value: GroupValue | null,
    reason: string | null,
  ): Pick<CompiledGroupChoice, "levels" | "levelReason"> => {
    if (value === null)
      return { levels: 0, levelReason: reason ?? `${label} cannot group.` };
    if (
      value.kind !== "record" &&
      value.kind !== "projectedRecord" &&
      value.kind !== "rowRecord" &&
      value.kind !== "relatedRecord"
    )
      return {
        levels: 0,
        levelReason: `${label} is a value, not a record with parents, so it has no levels.`,
      };
    const target = byKey.get(value.target);
    const hierarchy = target?.fieldModel.hierarchy ?? null;
    if (target === undefined || hierarchy === null)
      return {
        levels: 0,
        levelReason: `${target === undefined ? humanize(value.target) : pluralOf(target)} don't nest, so ${label} has no levels.`,
      };
    return {
      levels: Math.min(hierarchy.maxDepth + 1, GROUP_LEVEL_CHOICES),
      levelReason: null,
    };
  };
  const choice = (
    value: GroupValue | null,
    reason: string | null,
  ): CompiledGroupChoice => {
    const dateKind =
      field?.kind === "timestamp" ||
      (bound?.shape === "via" &&
        bound.terminal.kind === "field" &&
        bound.terminal.fieldKind === "timestamp")
        ? "timestamp"
        : field?.kind === "date" ||
            (bound?.shape === "value" && bound.type === "date") ||
            (bound?.shape === "via" &&
              bound.terminal.kind === "field" &&
              bound.terminal.fieldKind === "date")
          ? "date"
          : null;
    const descriptor = reason === null ? filterOn(value) : undefined;
    return {
      key,
      listed:
        key === PHASE_GROUPING_KEY ||
        entity.fieldModel.grouping.includes(key) ||
        listedGroupField(entity, field, labelFilter !== undefined) ||
        ((bound?.shape === "via" || bound?.shape === "rows") &&
          bound.terminal.kind === "record"),
      label,
      // Stamped from `compileFieldPresentation` after all choices and filters are resolved.
      icon: "choice",
      section: "core",
      noValueLabel: field?.display.emptyLabel ?? "Unassigned",
      multiple:
        value?.kind !== "derived" &&
        (field?.kind === "text-array" ||
          field?.reference?.multiple === true ||
          bound?.shape === "rows" ||
          (bound?.shape === "via" &&
            (bound.many ||
              (bound.terminal.kind === "field" &&
                bound.terminal.fieldKind === "text-array")))),
      dateKind,
      buckets:
        dateKind === null ? [] : ["day", "week", "month", "quarter", "year"],
      reason,
      value,
      filter: groupFilterBinding(descriptor),
      ...levelsOf(value, reason),
    };
  };
  const viaValue = (via: Extract<CompiledListField, { shape: "via" }>) => {
    if (byKey.get(via.target)?.table === null)
      return choice(null, `${label} has no stored records to group.`);
    if (via.terminal.kind === "field") {
      const target = byKey.get(via.target);
      const terminalColumn = via.terminal.column;
      return choice(
        {
          kind: "field",
          steps: via.steps,
          target: via.target,
          column: terminalColumn,
          options: enumOptions(
            target?.fieldModel.fields.find(
              (candidate) =>
                target.fieldModel.storage.find(
                  (column) => column.key === candidate.key,
                )?.column === terminalColumn,
            ),
          ),
        },
        null,
      );
    }
    if (relation !== undefined && key.startsWith("related:"))
      return choice(
        {
          kind: "relatedRecord",
          relationKey: key.slice("related:".length),
          target: via.target,
          titleColumn: via.terminal.titleColumn,
        },
        null,
      );
    return choice(
      {
        kind: "record",
        steps: via.steps,
        target: via.target,
        titleColumn: via.terminal.titleColumn,
      },
      null,
    );
  };
  const projected = projectedRecordValue(
    field,
    bound,
    byKey,
    key,
    !stored &&
      !field?.storedPath &&
      bound?.shape === "value" &&
      bound.type === "text",
  );
  if (projected) return choice(projected, null);
  if (bound?.shape === "via") return viaValue(bound);
  if (bound?.shape === "rows" && bound.terminal.kind === "record")
    return choice(
      bound.group === null
        ? {
            kind: "rowRecord",
            rows: bound.rows,
            path: bound.path,
            target: bound.terminal.target,
            column: bound.terminal.column,
            titleColumn: bound.terminal.titleColumn,
          }
        : null,
      bound.group,
    );
  // A predicate, or a value with no single section key (a date span).
  if (bound !== undefined && bound.group !== null)
    return choice(null, bound.group);
  const derivedGroupValue = (useFieldLabels: boolean) => {
    if (
      bound?.shape !== "value" ||
      !["enum", "text", "boolean", "date"].includes(bound.type)
    )
      return null;
    const labels =
      descriptors.find((candidate) => candidate.derived === key)?.options ??
      (useFieldLabels && field !== undefined
        ? enumOptions(field, labelFilter)
        : null);
    return choice(
      {
        kind: "derived",
        options:
          bound.options?.map((value) => ({
            value,
            label:
              labels?.find((option) => option.value === value)?.label ??
              value[0]!.toUpperCase() + value.slice(1),
          })) ?? null,
      },
      null,
    );
  };
  const rawDerived = entity.fieldModel.derived[key];
  if (
    rawDerived !== undefined &&
    "groupFromDerived" in rawDerived &&
    rawDerived.groupFromDerived === true
  ) {
    const derivedChoice = derivedGroupValue(true);
    if (derivedChoice !== null) return derivedChoice;
  }
  if (stored !== undefined && field !== undefined) {
    if (field.reference !== null) {
      const relation = entity.relations.find((candidate) => {
        const steps =
          candidate.provenance.kind === "local-path"
            ? candidate.provenance.steps
            : undefined;
        return (
          candidate.cardinality === "one" &&
          steps?.length === 1 &&
          steps[0]?.direction === "outgoing" &&
          steps[0].edge.endsWith(`.${stored.column}`)
        );
      });
      if (relation === undefined)
        return choice(
          null,
          `${label} has no declared relation that SQL can expand.`,
        );
      const via = compileVia(entity, relation.key, byKey, where);
      if (via.shape !== "via")
        throw new EntityDeclarationError(
          `${where}: ${relation.key} is not a related path.`,
        );
      return viaValue(via);
    }
    if (
      ["enum", "text", "text-array", "boolean", "date", "timestamp"].includes(
        field.kind,
      )
    )
      return choice(
        {
          kind: "column",
          column: stored.column,
          options: enumOptions(field, labelFilter),
        },
        null,
      );
  }
  const derivedChoice = derivedGroupValue(false);
  if (derivedChoice !== null) return derivedChoice;
  throw new EntityDeclarationError(
    `${where} is not an enum, text, reference or groupable related field.`,
  );
};

// Derived SQL reads the choice key; identical option lists do not make two
// derived expressions aliases of one another.
const groupValueIdentity = (choice: CompiledGroupChoice): string =>
  JSON.stringify(
    choice.value?.kind === "derived"
      ? { ...choice.value, key: choice.key }
      : choice.value,
  );

/** Preserve accepted aliases while selecting one menu entry per SQL value. */
const chooseGroupingMenuEntries = (
  entity: CompiledEntity,
  grouping: CompiledGroupChoice[],
  derived: Readonly<Record<string, CompiledListField>>,
): void => {
  // Keep accepted keys for existing links and supplied views, but offer one
  // choice per SQL value. Prefer authored choices, then the filter's own key.
  const menuValues = new Map<string, number>();
  for (const [index, choice] of grouping.entries()) {
    if (!choice.listed) continue;
    const value = derived[choice.key];
    const identity =
      choice.value !== null
        ? groupValueIdentity(choice)
        : JSON.stringify(
            value?.shape === "via"
              ? { steps: value.steps, terminal: value.terminal }
              : { key: choice.key },
          );
    const previousIndex = menuValues.get(identity);
    const previous =
      previousIndex === undefined ? undefined : grouping[previousIndex];
    if (previous === undefined) {
      menuValues.set(identity, index);
      continue;
    }
    const authored = entity.fieldModel.grouping;
    const preferCurrent =
      !authored.includes(previous.key) &&
      (authored.includes(choice.key) ||
        (choice.filter?.columnId === choice.key &&
          previous.filter?.columnId !== previous.key));
    if (preferCurrent) {
      grouping[previousIndex!] = { ...previous, listed: false };
      menuValues.set(identity, index);
    } else {
      grouping[index] = { ...choice, listed: false };
    }
  }
};

const ACRONYM_WORDS = new Set([
  "ai",
  "api",
  "csv",
  "gtin",
  "html",
  "id",
  "iso",
  "json",
  "mcp",
  "pdf",
  "r2",
  "sku",
  "upc",
  "url",
  "usda",
]);

/** Sentence-case fallback for undeclared attribute labels, preserving acronyms. */
const humanizeAttributeLabel = (key: string): string => {
  const words = humanize(key).split(/\s+/u).filter(Boolean);
  return words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (ACRONYM_WORDS.has(lower)) return lower.toUpperCase();
      return index === 0
        ? `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`
        : lower;
    })
    .join(" ");
};

const VALUE_TYPE_ICON: Readonly<
  Record<GeneratedListFieldPresentation["valueType"], CrossPlatformIconName>
> = {
  record: "link",
  text: "text",
  choice: "choice",
  boolean: "boolean",
  date: "date",
  number: "number",
  money: "money",
  count: "number",
  structured: "structured",
  images: "image",
};

/**
 * Compiler-synthesized kernel and well-known cross-entity attribute concepts.
 * Explicit `display.icon` / `derived.icon` / `filter.icon` overrides take
 * precedence, followed by entity target icons, then this table, then valueType.
 */
const KERNEL_ATTRIBUTE_ICON: Readonly<Record<string, CrossPlatformIconName>> = {
  createdAt: "created",
  updatedAt: "history",
  lastSeenAt: "history",
  deletedAt: "delete",
  id: "identifier",
  shortcode: "identifier",
  externalId: "identifier",
  messageId: "identifier",
  threadId: "identifier",
  historyId: "identifier",
  checksum: "identifier",
  orderId: "identifier",
  fingerprint: "identifier",
  importFingerprint: "identifier",
  dataQuality: "quality",
  dataStatus: "quality",
  dataGaps: "warning",
  dataGap: "warning",
  dataScore: "breakdown",
  dataScoreBand: "breakdown",
  machineryStage: "automation",
  machineryActor: "agent",
  tags: "tags",
  notes: "note",
  description: "note",
  summary: "note",
  memo: "note",
  whyLine: "note",
  aliases: "alias",
  status: "inProgress",
  phase: "inProgress",
  state: "inProgress",
  reconciliation: "inProgress",
  linkState: "inProgress",
  valuationStatus: "inProgress",
  renderStatus: "inProgress",
  completion: "inProgress",
  outcome: "inProgress",
  verdict: "inProgress",
  kind: "kind",
  type: "kind",
  role: "kind",
  trade: "kind",
  spendingProfile: "kind",
  purpose: "kind",
  dateKind: "kind",
  identityKind: "kind",
  bundle: "kind",
  platform: "kind",
  classification: "kind",
  classificationStage: "kind",
  placement: "kind",
  images: "photos",
  image: "photos",
  photos: "photos",
  hasImages: "photos",
  url: "web",
  website: "web",
  href: "web",
  domain: "web",
  email: "email",
  fromEmail: "email",
  toEmail: "email",
  mailboxId: "email",
  emoji: "emoji",
  priority: "flagged",
  flagged: "flagged",
  attention: "flagged",
  primaryGtin: "scanBarcode",
  upc: "scanBarcode",
  upcPresence: "scanBarcode",
  barcode: "scanBarcode",
  priced: "money",
  cost: "money",
  amount: "money",
  price: "money",
  total: "money",
  statedTotal: "money",
  unitCost: "money",
  subtotal: "money",
  tax: "money",
  shipping: "money",
  weight: "weight",
  weightGrams: "weight",
  volume: "volume",
  volumeMl: "volume",
  calories: "calories",
  kcal: "calories",
  protein: "protein",
  proteinGrams: "protein",
  carbs: "carbs",
  carbsGrams: "carbs",
  fat: "fat",
  fatGrams: "fat",
  fiber: "fiber",
  fiberGrams: "fiber",
  source: "sources",
  sources: "sources",
  provider: "sources",
  origin: "sources",
  dueDate: "scheduled",
  scheduledAt: "scheduled",
  plannedDate: "scheduled",
  dateRange: "scheduled",
  completedAt: "approve",
  completed: "approve",
  verifiedAt: "verified",
  verified: "verified",
  q: "search",
  searchQuery: "search",
  duration: "time",
  prepMinutes: "time",
  cookMinutes: "time",
  totalMinutes: "time",
  quantityVarianceState: "adjust",
  quantityVariance: "adjust",
  acquisitionOrigin: "acquisitionOrigin",
  packageForm: "packageForm",
  commodity: "commodity",
  stockTracked: "inventory",
  stockTrackedSource: "inventory",
  usdaUnavailable: "usdaFood",
  usdaKey: "usdaFood",
  usdaFdcId: "usdaFood",
  categoryFeature: "productCategory",
  linked: "link",
  locationRole: "location",
  spendingCategoryOrigin: "rules",
  itemizationExpectation: "rules",
  productExpectation: "rules",
  completionYear: "date",
  brandName: "brand",
  sourceType: "sources",
  isStaple: "primary",
  meals: "meal",
  usuallyOnHand: "inventory",
  nutritionMode: "calories",
  derivedPart: "branch",
  ownershipMode: "person",
  mealType: "food",
  mealKind: "kind",
  defaultTrade: "project",
  estimateMode: "money",
  orderEvidence: "evidence",
  mailSearch: "email",
  lifecycleDisposition: "handled",
  disposition: "handled",
  dispositionReason: "info",
  retirementReason: "handled",
  fxStatus: "money",
  costType: "money",
  economicRole: "money",
  financialReconciliation: "equals",
  matchState: "equals",
  inventoryOwnerDefaultEnabled: "person",
  standingMailPurchaser: "person",
  proofTier: "security",
  itemization: "receipt",
  lineKind: "kind",
  lineBasis: "kind",
  feature: "kind",
  future: "scheduled",
  metadataOutcome: "fileImport",
  importOutcome: "fileImport",
  storageStatus: "server",
  useOriginal: "camera",
  captureAttribution: "camera",
  spendingCategoryMode: "spendingCategory",
  trigger: "automation",
  automaticWork: "automation",
  routine: "sync",
  cause: "info",
  stalled: "waiting",
  displayStatus: "inProgress",
  reviewState: "inProgress",
  providerStatus: "inProgress",
  remotePaused: "paused",
  appleIntelligenceAvailable: "ai",
  backgroundAlerts: "notification",
  breeding: "plant",
  reviewConflict: "warning",
  current: "verified",
  purchaseAssociationReviewed: "verified",
  primaryPlacement: "location",
  captureLocation: "location",
  category: "productCategory",
  unitMappings: "adjust",
  inferredUnitMappings: "adjust",
  labelNutrition: "calories",
  nutritionInfo: "calories",
  pendingImagePurposes: "image",
  labelImages: "image",
  vendorLogo: "image",
  representations: "image",
  pricing: "money",
  unitPrice: "money",
  costTotal: "money",
  fundingPeriods: "money",
  fundingPeriodItems: "money",
  owners: "person",
  effectiveOwnership: "person",
  authorizedUsers: "person",
  authorizedUserItems: "person",
  effectiveBeneficiaries: "person",
  beneficiaries: "person",
  funders: "person",
  descriptionConfirmationOwner: "person",
  stockStatusItems: "inventory",
  meta: "link",
  yield: "number",
  sections: "stack",
  totals: "breakdown",
  rollup: "breakdown",
  report: "breakdown",
  recipes: "recipe",
  foodEntries: "food",
  sourceClaims: "evidence",
  sourceRefs: "evidence",
  provenanceEvidence: "evidence",
  sourceEvidence: "evidence",
  identityProof: "evidence",
  dateWindow: "date",
  agentHints: "ai",
  aiSummary: "ai",
  orderEmailSenderPolicies: "email",
  outcomeCounts: "email",
  coverage: "inProgress",
  workProgress: "work",
  progressMeter: "inProgress",
  openItems: "work",
  waitingOn: "waiting",
  spendingCategorySummary: "spendingCategory",
  spendingCategoryAllocations: "spendingCategory",
  spendingCategoryMapping: "spendingCategory",
  allocationItems: "spendingCategory",
  projectAllocations: "project",
  cardNumbers: "financialAccount",
  bookingCorrectionReceipt: "receipt",
  vendorInference: "vendor",
  brandedFoodInfo: "usdaFood",
  foodInfo: "usdaFood",
  legacyFoodInfo: "usdaFood",
  portionInfoRaw: "usdaFood",
  sourceFingerprint: "identifier",
  identityResolution: "identifier",
  sightings: "camera",
  path: "branch",
  availableCommands: "info",
  commandRefusals: "info",
  pushRegistration: "notification",
  purchaseLinks: "purchase",
  importOutcomeDetail: "fileImport",
  historicalTransactionIds: "financialTransaction",
  extraTrackingNumbers: "shipment",
  // Choice / mode / coverage / status attributes
  aiDescription: "ai",
  valuation: "money",
  locationsMode: "location",
  assigneeMode: "person",
  primaryCardholderMode: "person",
  portfolioUrl: "link",
  projectMode: "project",
  subjectProductMode: "product",
  logo: "image",
  bookingCoverage: "financialTransaction",
  documentCoverage: "receipt",
  itemizationCoverage: "receipt",
  productsCoverage: "product",
  deliveryStatus: "shipment",
  effectiveDeliveryStatus: "shipment",
  identity: "identifier",
  network: "financialAccount",
  sourceAliases: "alias",
  gardenGuideKey: "plant",
  reviewedClassification: "verified",
  // Boolean presence / status attributes
  modelPresence: "identifier",
  notesPresence: "edit",
  needsReextract: "sync",
  purchasePresence: "purchase",
  updateRequired: "sync",
  inactive: "paused",
  pushRegistered: "notification",
  ownedByViewer: "person",
  // Numeric / measurement / count attributes
  fdc_id: "usdaFood",
  tareGrams: "weight",
  usableCapacityMl: "volume",
  expectedQuantity: "inventory",
  ledgerExpectedQuantity: "inventory",
  onHandUnits: "inventory",
  productQuantity: "inventory",
  itemImageCount: "image",
  labelImageCount: "image",
  photoEmbedAttempts: "image",
  componentCount: "stack",
  expenseCount: "expense",
  unpricedExpenseCount: "expense",
  principalLineCount: "expense",
  servings: "food",
  caloriesTotal: "calories",
  activeMinutes: "time",
  durationMs: "time",
  eventSpanHours: "time",
  capturedAtOffsetMinutes: "time",
  recipeCount: "recipe",
  sourceRecipeCount: "recipe",
  subtaskCount: "task",
  doneSubtaskCount: "task",
  unknownCategoryLineCount: "productCategory",
  brandCategoryCount: "productCategory",
  returnWindowDays: "date",
  daysFromSowMin: "date",
  daysFromSowMax: "date",
  daysFromTransplantMin: "date",
  daysFromTransplantMax: "date",
  purchasedBrandProductCount: "product",
  brandedProductCount: "product",
  productCount: "product",
  documentedPurchaseCount: "purchase",
  purchaseCount: "purchase",
  missingItemizationCount: "receipt",
  documentCount: "receipt",
  sourceStatedTotalMinor: "money",
  fxRate: "money",
  sourceCostMinor: "money",
  transactionCount: "financialTransaction",
  width: "length",
  height: "length",
  chargedUnpricedCount: "ai",
  ordersSeen: "shopOrder",
  imported: "fileImport",
  updated: "history",
  skipped: "paused",
  installCount: "deviceInstall",
  activeInstallCount: "deviceInstall",
  failures: "error",
  eventCount: "shipment",
  rowCountDeclared: "table",
  rowCountStored: "table",
  // Physical / wardrobe attributes
  color: "appearance",
  size: "length",
  sizeSystem: "length",
  fit: "length",
  materialComposition: "apparel",
  careInstructions: "apparel",
  model: "identifier",
};

const QUALITY_SECTION_KEYS = new Set([
  "dataQuality",
  "dataStatus",
  "dataGaps",
  "dataGap",
  "dataScore",
  "dataScoreBand",
  "machineryStage",
  "machineryActor",
  "deletedAt",
]);

const CORE_TARGET_KEYS = new Set([
  "categoryId",
  "category",
  "brandId",
  "spendingCategoryId",
  "defaultSpendingCategoryId",
  "parentId",
  "cookbook",
  "cookbookId",
  "projectId",
  "accountId",
]);

const resolveAttributeIcon = ({
  entityKey,
  key,
  declaredIcon,
  target,
  valueType,
  filter,
  byKey,
}: {
  entityKey: string;
  key: string;
  declaredIcon: string | null | undefined;
  target: string | null;
  valueType: GeneratedListFieldPresentation["valueType"];
  filter: FilterDescriptor | undefined;
  byKey: ReadonlyMap<string, CompiledEntity>;
}): CrossPlatformIconName => {
  if (declaredIcon)
    return assertCrossPlatformIcon(declaredIcon, `${entityKey}.${key}.icon`);
  if (key.startsWith("includeSub") || key.endsWith("IncludeDescendants"))
    return "hierarchy";
  if (target !== null)
    return assertCrossPlatformIcon(
      entityIconName(target),
      `${entityKey}.${key}.target`,
    );
  if (key.endsWith("PresenceFilter")) {
    const prefix = key.slice(0, -"PresenceFilter".length);
    if (filter?.brandRef?.entity)
      return assertCrossPlatformIcon(
        entityIconName(filter.brandRef.entity),
        `${entityKey}.${key}.presence`,
      );
    if (byKey.has(prefix))
      return assertCrossPlatformIcon(
        entityIconName(prefix),
        `${entityKey}.${key}.presence`,
      );
    return "valuePresent";
  }
  const semantic = KERNEL_ATTRIBUTE_ICON[key];
  if (semantic) return semantic;
  return VALUE_TYPE_ICON[valueType];
};

const resolveAttributeSection = ({
  key,
  target,
  valueType,
}: {
  key: string;
  target: string | null;
  valueType: GeneratedListFieldPresentation["valueType"];
}): AttributeSection => {
  if (QUALITY_SECTION_KEYS.has(key)) return "quality";
  if (valueType === "date" || key === "completionYear") return "dates";
  if (
    key.startsWith("related:") ||
    (target !== null && !CORE_TARGET_KEYS.has(key))
  )
    return "related";
  return "core";
};

const presentationValueType = ({
  field,
  filter,
  kind,
  target,
}: {
  field: CompiledEntity["fieldModel"]["fields"][number] | undefined;
  filter: FilterDescriptor | undefined;
  kind: string | undefined;
  target: string | null;
}): GeneratedListFieldPresentation["valueType"] => {
  if (field?.display.value) return field.display.value.kind;
  if (field?.display.standard === "image") return "images";
  if (
    field?.display.format === "currency" ||
    field?.display.format === "signedCurrency" ||
    field?.control?.renderer === "money"
  )
    return "money";
  if (
    kind === "boolean" ||
    (field === undefined &&
      (filter?.kind === "boolean" || filter?.kind === "presence"))
  )
    return "boolean";
  if (kind === "date" || kind === "timestamp" || filter?.range?.kind === "date")
    return "date";
  if (kind === "number" || filter?.range?.kind === "number")
    return field?.display.format === "count" ||
      field?.display.format === "arrayCount"
      ? "count"
      : "number";
  if (target !== null) return "record";
  if (
    kind === "enum" ||
    field?.display.valueOptions?.length ||
    filter?.options?.length
  )
    return "choice";
  return kind === "json" ? "structured" : "text";
};

const presentationCardinality = ({
  field,
  value,
  group,
  relation,
  kind,
}: {
  field: CompiledEntity["fieldModel"]["fields"][number] | undefined;
  value: CompiledListField | undefined;
  group: CompiledGroupChoice | undefined;
  relation: CompiledEntity["relations"][number] | undefined;
  kind: string | undefined;
}): GeneratedListFieldPresentation["cardinality"] =>
  group?.multiple ||
  field?.display.standard === "image" ||
  field?.display.value?.kind === "images" ||
  (field?.display.value?.kind === "record" && field.display.value.multiple) ||
  (field?.kind !== "number" && field?.reference?.multiple) ||
  kind === "text-array" ||
  (value?.shape === "via" && value.many) ||
  value?.shape === "rows" ||
  relation?.cardinality === "many"
    ? "many"
    : "one";

const presentationTarget = ({
  field,
  value,
  relation,
  filter,
}: {
  field: CompiledEntity["fieldModel"]["fields"][number] | undefined;
  value: CompiledListField | undefined;
  relation: CompiledEntity["relations"][number] | undefined;
  filter: FilterDescriptor | undefined;
}): string | null =>
  (field?.display.value?.kind === "record"
    ? field.display.value.entity
    : null) ??
  field?.reference?.entity ??
  (value?.shape === "via" && value.terminal.kind === "record"
    ? value.target
    : null) ??
  (value?.shape === "rows" && value.terminal.kind === "record"
    ? value.terminal.target
    : null) ??
  relation?.target ??
  filter?.brandRef?.entity ??
  null;

/** Group marks follow the grouped SQL value, independently of a linked cell. */
const groupPresentation = ({
  field,
  filter,
  kind,
  group,
  value,
  cellValueType,
}: Omit<Parameters<typeof presentationValueType>[0], "target"> & {
  group: CompiledGroupChoice | undefined;
  value: CompiledListField | undefined;
  cellValueType: GeneratedListFieldPresentation["valueType"];
}) => {
  const grouped = group?.value;
  const target =
    grouped &&
    (grouped.kind === "record" ||
      grouped.kind === "projectedRecord" ||
      grouped.kind === "rowRecord" ||
      grouped.kind === "relatedRecord")
      ? grouped.target
      : null;
  const valueType = presentationValueType({
    field: grouped?.kind === "derived" ? undefined : field,
    filter,
    kind:
      grouped?.kind === "derived" && value?.shape === "value"
        ? value.type
        : kind,
    target,
  });
  return {
    valueType,
    target,
    description: group?.multiple
      ? "Records may appear in several groups. Filters select whole records and retain their other memberships."
      : valueType === "boolean" && cellValueType === "count"
        ? "Groups by the yes / no predicate. The column shows a count."
        : null,
  };
};

const listFieldPresentationKind = (
  field: CompiledEntity["fieldModel"]["fields"][number] | undefined,
  value: CompiledListField | undefined,
) => {
  if (field?.kind) return field.kind;
  if (value?.shape === "value") return value.type;
  if (value?.shape === "via" && value.terminal.kind === "field")
    return value.terminal.fieldKind;
  return undefined;
};

const listFieldDeclaredIcon = ({
  entity,
  key,
  field,
  filter,
}: {
  entity: CompiledEntity;
  key: string;
  field: CompiledEntity["fieldModel"]["fields"][number] | undefined;
  filter: FilterDescriptor | undefined;
}): CrossPlatformIconName | undefined => {
  if (field?.display.icon) return field.display.icon;
  const declaredDerived = entity.fieldModel.derived[key];
  if (declaredDerived && "icon" in declaredDerived && declaredDerived.icon)
    return declaredDerived.icon;
  return filter?.columnId === key ? filter.icon : undefined;
};

const listFieldPresentationLabel = ({
  entity,
  key,
  field,
  group,
  relation,
  filter,
}: {
  entity: CompiledEntity;
  key: string;
  field: CompiledEntity["fieldModel"]["fields"][number] | undefined;
  group: CompiledGroupChoice | undefined;
  relation: CompiledEntity["relations"][number] | undefined;
  filter: FilterDescriptor | undefined;
}): string => {
  if (key === "machineryStage") return machineryColumnLabel("stage");
  if (key === "machineryActor") return machineryColumnLabel("actor");
  if (key === entity.inspector.titleField)
    return `${entity.inspector.singular} name`;
  return (
    field?.label ??
    group?.label ??
    relation?.label ??
    (filter?.columnId === key ? filterFieldLabel(filter) : undefined) ??
    filter?.label ??
    humanizeAttributeLabel(key)
  );
};

const compileFieldPresentation = (
  entity: CompiledEntity,
  derived: Readonly<Record<string, CompiledListField>>,
  grouping: readonly CompiledGroupChoice[],
  descriptors: readonly FilterDescriptor[],
  byKey: ReadonlyMap<string, CompiledEntity>,
): CompiledEntityListFields["presentation"] => {
  const menuGroup = (choice: CompiledGroupChoice | undefined) => {
    if (!choice || choice.listed || choice.value === null) return choice;
    return (
      grouping.find(
        (candidate) =>
          candidate.listed &&
          groupValueIdentity(candidate) === groupValueIdentity(choice),
      ) ?? choice
    );
  };
  const operation = (
    key: string | undefined,
    reason: string,
    description: string | null = null,
  ): GeneratedListOperation =>
    key === undefined
      ? { supported: false, reason }
      : { supported: true, key, description };
  const sorts: readonly string[] = entity.fieldModel.sort?.fields ?? [];
  const keys = new Set([
    ...entity.fieldModel.fields.map(({ key }) => key),
    ...Object.keys(derived),
    ...sorts,
    ...descriptors.map(({ columnId }) => columnId),
    ...grouping.map(({ key }) => key),
  ]);
  return Object.fromEntries(
    [...keys].map((key) => {
      const field = entity.fieldModel.fields.find((field) => field.key === key);
      const value = derived[key];
      const group = menuGroup(grouping.find((choice) => choice.key === key));
      const filter =
        descriptors.find(
          (candidate) =>
            candidate.columnId === key ||
            candidate.derived === key ||
            candidate.field === key,
        ) ??
        descriptors.find(
          (candidate) => candidate.columnId === group?.filter?.columnId,
        );
      const relation = entity.relations.find(
        (relation) =>
          key ===
            `related:${entity.key}.${relation.view?.key ?? relation.key}` ||
          (value?.shape === "via" && relation.key === value.path),
      );
      const relatedViewSort = key.startsWith("related:");
      const target = presentationTarget({ field, value, relation, filter });
      if (target !== null && !byKey.has(target))
        throw new EntityDeclarationError(
          `${entity.key}.${key}.display.value names unknown entity ${target}.`,
        );
      const kind = listFieldPresentationKind(field, value);
      const valueType = presentationValueType({ field, filter, kind, target });
      const groupFacts = groupPresentation({
        field,
        filter,
        kind,
        group,
        value,
        cellValueType: valueType,
      });
      const declaredIcon = listFieldDeclaredIcon({
        entity,
        key,
        field,
        filter,
      });
      const icon = resolveAttributeIcon({
        entityKey: entity.key,
        key,
        declaredIcon,
        target,
        valueType,
        filter,
        byKey,
      });
      const groupIcon = resolveAttributeIcon({
        entityKey: entity.key,
        key,
        declaredIcon,
        target: groupFacts.target,
        valueType: groupFacts.valueType,
        filter,
        byKey,
      });
      const section = resolveAttributeSection({
        key,
        target: groupFacts.target ?? target,
        valueType: group?.reason === null ? groupFacts.valueType : valueType,
      });
      const presentation: GeneratedListFieldPresentation<string> = {
        label: listFieldPresentationLabel({
          entity,
          key,
          field,
          group,
          relation,
          filter,
        }),
        description: field?.description ?? null,
        icon,
        section,
        target,
        valueType,
        cardinality: presentationCardinality({
          field,
          value,
          group,
          relation,
          kind,
        }),
        sort: operation(
          sorts.includes(key) ? key : undefined,
          value?.sort ?? "Sorting is unavailable for this field.",
          relatedViewSort
            ? "Sorts by the first related record shown in the cell."
            : null,
        ),
        group: {
          ...operation(
            group?.reason === null ? group.key : undefined,
            group?.reason ??
              value?.group ??
              "Grouping is unavailable for this field.",
            groupFacts.description,
          ),
          icon: groupIcon,
          valueType: groupFacts.valueType,
          target: groupFacts.target,
        },
        filter: {
          ...operation(
            filter?.columnId,
            "Filtering is unavailable for this field.",
            filter?.schemaDescription ?? null,
          ),
          label: filter
            ? filterFieldLabel(filter)
            : (field?.label ?? humanizeAttributeLabel(key)),
        },
      };
      return [key, presentation];
    }),
  );
};

/** Validate a list of group dimensions against compiled grouping choices. */
const validateGroupDimensions = (
  dimensions: readonly {
    readonly key: string;
    readonly level?: number;
    readonly bucket?: CompiledGroupChoice["buckets"][number];
  }[],
  grouping: readonly CompiledGroupChoice[],
  prefix: string,
) => {
  for (const dimension of dimensions) {
    const choice = grouping.find(({ key }) => key === dimension.key);
    const where = `${prefix} ${dimension.key}`;
    if (choice === undefined || choice.reason !== null)
      throw new EntityDeclarationError(
        `${where} cannot group: ${choice?.reason ?? "unknown field"}.`,
      );
    if (
      dimension.level !== undefined &&
      (choice.levelReason !== null || dimension.level > choice.levels)
    )
      throw new EntityDeclarationError(
        `${where}: ${choice.levelReason ?? `offers levels 1–${choice.levels}`}.`,
      );
    if (
      dimension.bucket !== undefined &&
      !choice.buckets.includes(dimension.bucket)
    )
      throw new EntityDeclarationError(
        `${where} does not support date buckets.`,
      );
  }
};

/** Supplied views and `defaultGroupBy` use the same dimensions as list requests. */
const validateSavedViewGrouping = (
  entity: CompiledEntity,
  grouping: readonly CompiledGroupChoice[],
  context: string,
) => {
  validateGroupDimensions(
    entity.inspector.list.defaultGroupBy,
    grouping,
    `${context}.presentation.list.defaultGroupBy`,
  );
  for (const view of entity.inspector.list.savedViews) {
    validateGroupDimensions(
      view.groupBy,
      grouping,
      `${context}.presentation.list.savedViews[${view.id}].groupBy`,
    );
  }
};

/**
 * Each `model.derived` member of a text filter's `anyOf` must read text: a
 * `via` path to a text field or a titled record, or a `type: "text"` value.
 */
const validateAnyOfMembers = (
  descriptor: FilterDescriptor,
  derived: Readonly<Record<string, CompiledListField>>,
  context: string,
): void => {
  for (const member of descriptor.anyOf ?? []) {
    const entry = member.source === "derived" ? derived[member.key] : null;
    if (entry === null || entry === undefined) continue;
    const text =
      entry.shape === "via"
        ? entry.terminal.kind === "record"
          ? entry.terminal.titleColumn !== null
          : entry.terminal.fieldKind === "text"
        : entry.shape === "value" && entry.type === "text";
    if (!text)
      throw new EntityDeclarationError(
        `${context}.filters ${descriptor.columnId} anyOf ${member.key} is not text: name a via path to a text field or a titled record, or a type "text" value.`,
      );
  }
};

const validateDerivedReference = (
  entity: CompiledEntity,
  key: string,
  projection: CompiledListField,
  context: string,
): void => {
  const field = entity.fieldModel.fields.find((field) => field.key === key);
  if (
    projection.shape === "via" &&
    !projection.many &&
    projection.terminal.kind === "record" &&
    field?.reference &&
    field.readKey !== null &&
    !entity.fieldModel.storage.some((stored) => stored.key === key) &&
    field.reference.entity !== projection.target
  )
    throw new EntityDeclarationError(
      `${context} targets ${projection.target}, but the read field references ${field.reference.entity}.`,
    );
};

/** Compile one declared derived entry, including its source-result contract. */
const compileDerivedEntry = (
  entity: CompiledEntity,
  key: string,
  entry: CompiledEntity["fieldModel"]["derived"][string],
  byKey: Parameters<typeof compileVia>[2],
  rows: Parameters<typeof compileVia>[4],
): CompiledListField => {
  const derivedContext = `${entity.key}.model.derived.${key}`;
  const requiredDerived =
    "requiresResult" in entry && entry.requiresResult
      ? entity.fieldModel.derived[entry.requiresResult]
      : undefined;
  if (
    "requiresResult" in entry &&
    entry.requiresResult &&
    !entity.fieldModel.stored[entry.requiresResult] &&
    !(requiredDerived && "stored" in requiredDerived && requiredDerived.stored)
  )
    throw new EntityDeclarationError(
      `${derivedContext}.requiresResult names missing stored result ${entry.requiresResult}.`,
    );
  const requiresResult =
    "requiresResult" in entry && entry.requiresResult
      ? { requiresResult: entry.requiresResult }
      : {};
  const compiled: CompiledListField =
    "rollup" in entry
      ? compileRollup(entity, entry, byKey, derivedContext)
      : "via" in entry
        ? {
            ...compileVia(entity, entry.via, byKey, derivedContext, rows),
            ...requiresResult,
          }
        : "type" in entry
          ? {
              shape: "value",
              type: entry.type,
              ...(entry.fromResult ? { fromResult: entry.fromResult } : {}),
              ...requiresResult,
              options: entry.options ?? null,
              sort: null,
              group:
                entry.type === "dateInterval"
                  ? `${humanize(key)} is a date span, so a record has no single date to group under.`
                  : null,
            }
          : (() => {
              const filterOnly = `Filter only: ${entry.reason.replace(/\.$/, "")}.`;
              return {
                shape: "predicate",
                predicate: entry.predicate,
                options: entry.options ?? null,
                reason: entry.reason,
                ...requiresResult,
                sort: filterOnly,
                group: filterOnly,
              };
            })();
  validateDerivedReference(entity, key, compiled, derivedContext);
  return compiled;
};

const validateEvidenceMetrics = (
  entity: CompiledEntity,
  rows: Readonly<Record<string, CompiledRowSet>>,
  grouping: readonly CompiledGroupChoice[],
  metrics: readonly { key: string; format: string | null }[],
): void => {
  const context = entity.key;
  const metricKeys = new Set<string>();
  for (const metric of entity.inspector.list.evidenceMetrics) {
    if (metricKeys.has(metric.key))
      throw new EntityDeclarationError(
        `${context}: duplicate list metric ${metric.key}.`,
      );
    metricKeys.add(metric.key);
    const scalar = metrics.find(({ key }) => key === metric.key);
    if (
      scalar &&
      (metric.format === "currency") !==
        ["currency", "signedCurrency"].includes(scalar.format ?? "")
    )
      throw new EntityDeclarationError(
        `${context}.${metric.key}: evidence and scalar metrics must use compatible monetary formats.`,
      );
    const storage = rows[metric.rows]?.storage;
    if (storage?.kind !== "repository")
      throw new EntityDeclarationError(
        `${context}.${metric.key}: evidence metrics require a typed repository row set.`,
      );
    if (
      storage.columns[metric.identity] == null ||
      storage.types[metric.value] !== "number" ||
      (metric.where !== undefined && storage.types[metric.where] !== "boolean")
    )
      throw new EntityDeclarationError(
        `${context}.${metric.key}: evidence needs an identity, numeric value and optional boolean predicate.`,
      );
    if (
      metric.format === "currency" &&
      storage.columns[metric.identity] !== "expense"
    )
      throw new EntityDeclarationError(
        `${context}.${metric.key}: monetary evidence must identify canonical Expense contributors.`,
      );
    for (const [groupKey, column] of Object.entries(metric.bindings)) {
      const choice = grouping.find(({ key }) => key === groupKey);
      const value = choice?.value;
      const target =
        value !== null && value !== undefined && "target" in value
          ? value.target
          : undefined;
      if (target === undefined || storage.columns[column] !== target)
        throw new EntityDeclarationError(
          `${context}.${metric.key}: binding ${groupKey} must reference the same entity as its group.`,
        );
    }
  }
};

/**
 * The `PHASE_GROUPING_KEY` value `presentation.state` implies: the state
 * field's option values split by `optionPhase`, plus the `stalled` and
 * finished-window keys, each a stored column or a `model.derived` value.
 */
const compilePhase = (
  entity: CompiledEntity,
  derived: Readonly<Record<string, CompiledListField>>,
) => {
  const state = entity.inspector.state;
  if (state === null) return {};
  const context = `${entity.key}.presentation.state`;
  if (
    PHASE_GROUPING_KEY in derived ||
    entity.fieldModel.fields.some((field) => field.key === PHASE_GROUPING_KEY)
  )
    throw new EntityDeclarationError(
      `${context} compiles the ${PHASE_GROUPING_KEY} field, which ${entity.key} already declares.`,
    );
  const scalar = (key: string, where: string) => {
    if (
      derived[key]?.shape !== "value" &&
      !entity.fieldModel.storage.some((column) => column.key === key)
    )
      throw new EntityDeclarationError(
        `${context}.${where} ${key} must be a stored field or a model.derived value.`,
      );
    return key;
  };
  const field = entity.fieldModel.fields.find(({ key }) => key === state.field);
  const options = field?.control?.options ?? field?.display.valueOptions ?? [];
  const valuesIn = (phase: EntityPhase) =>
    options.flatMap((option) =>
      optionPhase(option) === phase ? [option.value] : [],
    );
  const value: CompiledListField = {
    shape: "value",
    type: "enum",
    options: LIST_PHASES.filter(
      (phase) => phase !== "older" || state.recentBy !== undefined,
    ),
    sort: null,
    group: null,
    phase: {
      state: state.field,
      needs: valuesIn("needs"),
      active: valuesIn("active"),
      stalled:
        state.stalled === undefined ? null : scalar(state.stalled, "stalled"),
      recentBy:
        state.recentBy === undefined
          ? null
          : scalar(state.recentBy, "recentBy"),
      recentDays: state.recentDays ?? null,
    },
  };
  return { [PHASE_GROUPING_KEY]: value };
};

/**
 * The Inherited / Set here value each `resolution.inherit` field implies; the
 * list kernel compiles it from the field's own-decision predicate.
 */
const compileInheritanceSources = (
  entity: CompiledEntity,
  derived: Readonly<Record<string, CompiledListField>>,
): Record<string, CompiledListField> =>
  Object.fromEntries(
    entity.fieldModel.fields.flatMap((field) => {
      if (!field.resolution?.inherit) return [];
      const key = inheritanceSourceKey(field.key);
      if (
        key in derived ||
        entity.fieldModel.fields.some((other) => other.key === key)
      )
        throw new EntityDeclarationError(
          `${entity.key}.${field.key}.resolution.inherit compiles the ${key} field, which ${entity.key} already declares.`,
        );
      const value: CompiledListField = {
        shape: "value",
        type: "enum",
        options: [...INHERITANCE_SOURCES],
        sort: null,
        group: null,
        inheritance: { field: field.key },
      };
      return [[key, value]];
    }),
  );

/**
 * The list kernel reads the state field and a batch's `by` field through
 * their single-valued group key, and a batch's `when` through the entity's
 * own filters.
 */
const validateStateGrouping = (
  entity: CompiledEntity,
  grouping: readonly CompiledGroupChoice[],
  descriptors: readonly FilterDescriptor[],
): void => {
  const single = (key: string, where: string) => {
    const choice = grouping.find((candidate) => candidate.key === key);
    const kind = choice?.value?.kind;
    if (
      choice === undefined ||
      choice.multiple ||
      (kind !== "column" && kind !== "derived" && kind !== "field")
    )
      throw new EntityDeclarationError(
        `${entity.key}.${where} ${key} needs a single-valued group key (a stored column or a model.derived value): ${choice?.reason ?? "it has none"}.`,
      );
  };
  const state = entity.inspector.state;
  if (state !== null) single(state.field, "presentation.state.field");
  const batch = entity.inspector.list.tree?.batch ?? null;
  if (batch === null) return;
  single(batch.by, "list.tree.batch.by");
  for (const filter of batch.when)
    if (!descriptors.some((descriptor) => descriptor.columnId === filter.id))
      throw new EntityDeclarationError(
        `${entity.key}.list.tree.batch.when ${filter.id} names no list filter.`,
      );
};

/**
 * The cross-entity half of the list-field compiler: resolves `via` paths
 * through declared relations, derives each sort/group rejection reason,
 * binds filter descriptors to derived fields, and generates the
 * "Include sub-…" toggle for every compiled filter over a reference to an
 * entity with `model.hierarchy`.
 */
export const compileListFields = (
  entities: readonly CompiledEntity[],
): CompiledEntity[] => {
  const byKey = new Map(entities.map((entity) => [entity.key, entity]));
  const inherit = new Map(
    entities.map((entity) => [entity.key, compileInherit(entity, byKey)]),
  );
  assertAcyclicInherit(entities, inherit);
  return entities.map((entity) => {
    const context = entity.key;
    const rows = compileRowSets(entity, byKey);
    const derived: Record<string, CompiledListField> = {};
    for (const [key, entry] of Object.entries(entity.fieldModel.derived)) {
      derived[key] = compileDerivedEntry(entity, key, entry, byKey, rows);
    }
    Object.assign(derived, compilePhase(entity, derived));
    Object.assign(derived, compileInheritanceSources(entity, derived));
    const sort = entity.fieldModel.sort;
    for (const key of sort?.fields ?? []) {
      const reason = derived[key]?.sort;
      if (reason)
        throw new EntityDeclarationError(
          `${context}.model.sort.fields ${key}: ${reason}`,
        );
    }
    const subtree: Record<string, { key: string; default: boolean }> = {};
    const toggles: FilterDescriptor[] = [];
    const compiled: FilterDescriptor[] = [];
    for (const unbound of entity.filterDescriptors) {
      const declared = withInferredDerived(unbound, derived);
      const bound =
        declared.derived === null ? undefined : derived[declared.derived];
      if (declared.derived !== null && bound === undefined)
        throw new EntityDeclarationError(
          `${context}.filters ${declared.columnId} is derived but names no model.derived entry ${declared.derived}.`,
        );
      validateAnyOfMembers(declared, derived, context);
      const descriptor = withDerivedOptions(
        withExcludeKey(
          withReferencePresence(
            withViaKeys(declared, derived, byKey, context),
            entity,
            byKey,
          ),
          bound,
        ),
        bound,
      );
      compiled.push(descriptor);
      if (
        bound !== undefined &&
        !compatibleKinds(bound).includes(descriptor.kind)
      )
        throw new EntityDeclarationError(
          `${context}.filters ${descriptor.columnId} is a ${descriptor.kind} filter over derived ${bound.shape} field; expected ${compatibleKinds(bound).join(" | ")}.`,
        );
      assertRowSetRange(descriptor, bound, context);
      if (descriptor.kind !== "idMulti") {
        if (descriptor.subtree !== null)
          throw new EntityDeclarationError(
            `${context}.filters ${descriptor.columnId}: subtreeParam requires an idMulti reference filter.`,
          );
        continue;
      }
      // A declared idMulti predicate (an inherited reference) targets its
      // brand's entity.
      const referenced =
        bound?.shape === "via" && bound.terminal.kind === "record"
          ? bound.target
          : bound?.shape === "rows" && bound.terminal.kind === "record"
            ? bound.terminal.target
            : bound?.shape === "predicate" || descriptor.stored === null
              ? (descriptor.brandRef?.entity ?? null)
              : (entity.fieldModel.storage.find(
                  ({ key }) => key === descriptor.stored?.columns[0],
                )?.reference ?? null);
      const target = referenced === null ? undefined : byKey.get(referenced);
      if (target?.fieldModel.hierarchy == null) {
        if (descriptor.subtree !== null)
          throw new EntityDeclarationError(
            `${context}.filters ${descriptor.columnId}: subtreeParam requires a hierarchical target.`,
          );
        continue;
      }
      const subtreeDefault = bound !== undefined || descriptor.stored !== null;
      const toggle = toggleDescriptor(target, descriptor, subtreeDefault);
      subtree[descriptor.field ?? descriptor.columnId] = {
        key: toggle.columnId,
        default: subtreeDefault,
      };
      compiled[compiled.length - 1] = {
        ...descriptor,
        subtree: toggle.columnId,
        ...(subtreeDefault ? {} : { subtreeDefault: false }),
        schemaDescription: [
          descriptor.schemaDescription,
          subtreeDefault
            ? `Includes selected ${pluralOf(target).toLowerCase()} and their live descendants by default. Set ${toggle.columnId} to false to match only selected records.`
            : `Matches only selected ${pluralOf(target).toLowerCase()} by default. Set ${toggle.columnId} to true to include their live descendants.`,
        ]
          .filter(Boolean)
          .join(" "),
      };
      if (!toggles.some(({ columnId }) => columnId === toggle.columnId))
        toggles.push(toggle);
    }
    // A term expander is server-only: it leaves the client descriptor.
    const terms: Record<string, string> = {};
    const withoutTerms = compiled.map(({ terms: expander, ...descriptor }) => {
      if (expander === undefined) return descriptor;
      if (descriptor.kind !== "text" || descriptor.derived === null)
        throw new EntityDeclarationError(
          `${context}.filters ${descriptor.columnId} declares terms, which only a derived text filter reads.`,
        );
      terms[descriptor.field ?? descriptor.columnId] = expander;
      return descriptor;
    });
    const filterDescriptors = [
      ...withAliases(
        withDistinctMenuLabels(withoutTerms, entity, byKey),
        entity,
      ),
      ...toggles,
    ];
    const urlKeys = filterDescriptors.flatMap(({ urlKey, exclude }) =>
      exclude === null ? [urlKey] : [urlKey, exclude.field],
    );
    if (new Set(urlKeys).size !== urlKeys.length)
      throw new EntityDeclarationError(
        `${context}.filters: a generated hierarchy toggle or Exclude key repeats a declared URL key.`,
      );
    const hierarchy = entity.fieldModel.hierarchy;
    const parentColumn =
      hierarchy === null
        ? undefined
        : entity.fieldModel.storage.find(
            ({ key }) => key === hierarchy.parentField,
          )?.column;
    if (hierarchy !== null && parentColumn === undefined)
      throw new EntityDeclarationError(
        `${context}.model.hierarchy.parentField ${hierarchy.parentField} is not stored.`,
      );
    if (
      new Set(entity.fieldModel.grouping).size !==
      entity.fieldModel.grouping.length
    )
      throw new EntityDeclarationError(
        `${context}.model.grouping repeats a field.`,
      );
    const inferred = entity.fieldModel.fields
      .filter(
        (field) =>
          field.reference !== null ||
          ["enum", "boolean", "date", "timestamp"].includes(field.kind),
      )
      .filter((field) =>
        entity.fieldModel.storage.some(({ key }) => key === field.key),
      )
      .map(({ key }) => key);
    // An inheritance source is a filter only: it never adds a Group by choice.
    const inferredDerived = Object.entries(derived)
      .filter(([, field]) =>
        field.shape === "value"
          ? !field.inheritance &&
            ["enum", "boolean", "date"].includes(field.type)
          : field.shape === "rows"
            ? field.terminal.kind === "record"
            : field.shape === "via" &&
              (field.terminal.kind === "record" ||
                ["enum", "boolean", "date", "timestamp"].includes(
                  field.terminal.fieldKind,
                )),
      )
      .map(([key]) => key);
    // Related previews already declare their label, traversal and record
    // filter. Reuse that path instead of requiring a second derived alias.
    const relatedGroups = filterDescriptors.flatMap((descriptor) => {
      const relation = relationOf(descriptor, entity);
      return descriptor.kind === "idMulti" &&
        relation?.provenance.kind === "local-path"
        ? [descriptor.columnId]
        : [];
    });
    const grouping = [
      ...new Set([
        ...entity.fieldModel.grouping,
        ...inferred,
        ...inferredDerived,
        ...relatedGroups,
      ]),
    ].map((key) =>
      compileGroupChoice(
        entity,
        key,
        derived,
        filterDescriptors,
        byKey,
        context,
      ),
    );
    chooseGroupingMenuEntries(entity, grouping, derived);
    validateStateGrouping(entity, grouping, filterDescriptors);
    if (
      new Set(entity.inspector.list.metrics).size !==
      entity.inspector.list.metrics.length
    )
      throw new EntityDeclarationError(
        `${context}.presentation.list.totals groups a field twice.`,
      );
    const metricAggregateFor = (key: string): "sum" | "avg" => {
      const declared = new Set<"sum" | "avg">([
        ...entity.inspector.list.totals
          .filter((total) => total.keys.includes(key))
          .map((total) => total.aggregate),
        ...entity.inspector.list.rail
          .filter(
            (column): column is typeof column & { total: "sum" | "avg" } =>
              column.field === key && column.total !== undefined,
          )
          .map((column) => column.total),
      ]);
      if (declared.size > 1)
        throw new EntityDeclarationError(
          `${context}.presentation.list mixes sum and avg aggregates for ${key}.`,
        );
      return declared.has("avg") ? "avg" : "sum";
    };
    const metrics = entity.inspector.list.metrics.map((key) => {
      const field = entity.fieldModel.fields.find((field) => field.key === key);
      const value = derived[key];
      const stored = entity.fieldModel.storage.find(
        (field) => field.key === key,
      );
      if (
        !(value?.shape === "value" && value.type === "number") &&
        !(stored && field?.kind === "number")
      )
        throw new EntityDeclarationError(
          `${context}.presentation.list.totals group ${key} needs a scalar numeric SQL field.`,
        );
      const format = field?.display.format ?? null;
      const aggregate = metricAggregateFor(key);
      if (format === "amount")
        throw new EntityDeclarationError(
          `${context}.presentation.list.totals group ${key} cannot ${aggregate === "avg" ? "average" : "sum"} quantities with record-specific units.`,
        );
      if (format === "currency" || format === "signedCurrency") {
        if (aggregate === "avg") {
          if (
            moneySummaryForField(field?.provenance, field?.display.summary) !==
            "avg"
          )
            throw new EntityDeclarationError(
              `${context}.presentation.list.totals group ${key} uses aggregate "avg" without display.summary: "avg".`,
            );
        } else if (
          !(entity.key === "expense" && stored?.key === "cost") &&
          !(
            field?.provenance?.kind === "derived" &&
            field.provenance.sources.some(
              (source) => source.entity === "expense",
            )
          )
        ) {
          throw new EntityDeclarationError(
            `${context}.presentation.list.totals group ${key} must use Expense.cost or an Expense-derived SQL value for money.`,
          );
        }
      }
      return {
        key,
        label: field?.label ?? humanize(key),
        format,
        ...(aggregate === "avg" ? { aggregate } : {}),
      };
    });
    validateEvidenceMetrics(entity, rows, grouping, metrics);
    validateSavedViewGrouping(entity, grouping, context);
    const presentation = compileFieldPresentation(
      entity,
      derived,
      grouping,
      filterDescriptors,
      byKey,
    );
    const resolvedGrouping: CompiledGroupChoice[] = grouping.map((choice) => {
      const entry = presentation[choice.key]!;
      return {
        ...choice,
        icon: entry.group.icon,
        section: entry.section,
      };
    });
    const listFields: CompiledEntityListFields = {
      evidenceMetrics: entity.inspector.list.evidenceMetrics,
      presentation,
      derived,
      rows,
      terms,
      inherit: inherit.get(entity.key)!,
      chains: compileChains(entity, byKey),
      hierarchy:
        hierarchy === null || parentColumn === undefined
          ? null
          : { ...hierarchy, column: parentColumn },
      subtree,
      grouping: resolvedGrouping,
      metrics,
      ...compileListScopes(entity, byKey, rows, urlKeys),
    };
    return {
      ...entity,
      filterDescriptors,
      filterUrlKeys: urlKeys,
      listFields,
    };
  });
};
