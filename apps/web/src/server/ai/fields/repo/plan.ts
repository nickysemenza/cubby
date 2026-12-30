import type { AuditFieldChange } from "@cubby/schemas/audit";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  shortcodeEntities,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
/**
 * Which columns the `fields` scope reads and writes, from the manifest's
 * `control.suggest` declarations (ADR 0029 section 2, ADR 0028 item 1).
 *
 * A field takes part when it is a declared target with a physical column on its
 * entity's table. Only `apply: "auto"` columns are written; `review` and
 * `offer` columns are read, so the scope can show their answers. Spending
 * questions can produce answers, but only the finance writers may apply them.
 * A prune target proposes the remaining array and always requires a member decision. A field with an inheritance mode column (Task project) stays
 * authored: the assignment channel has no `inherit` kind to record a
 * person's choice to inherit. A NOT NULL column without a default (Location
 * type, Purchase vendor, Expense cost type) stays authored: its creator
 * always supplies it, and only the kernel may write a column it owns. A
 * reference column is repointed only through the kernel during merge/removal.
 * Purchase and FinancialTransaction itemization is reviewed only when a sweep
 * names the field, and only the member's ordinary edit writes it.
 */
import type { DecisionKind } from "@cubby/schemas/field-provenance";
import {
  financeReviewContext,
  suggestApplyPolicy,
  type SuggestApplyPolicy,
} from "@cubby/schemas/field-suggestion-policy";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";

/** One record's row by column property name. */
export type FieldsRow = Record<string, unknown>;

/** An audited write's column diff. */
export type FieldsChanges = Readonly<Record<string, AuditFieldChange>>;

export type FieldPlan = {
  readonly key: string;
  readonly mode: "fill" | "prune";
  readonly apply: SuggestApplyPolicy;
  /** Asked only by a job that names it; no edit or record sweep schedules it. */
  readonly scoped?: boolean;
  /** Other records inherit it: Cubby fills it once and never revises it. */
  readonly fillOnly: boolean;
  /** The stored placeholder that records no decision, when the column declares one. */
  readonly undecided: string | null;
  /** The entity a reference field points at, or null. */
  readonly reference: ShortcodeEntity | null;
  /** Basis keys stored as columns of the record's own table. */
  readonly basis: readonly string[];
  /** Reference-valued basis columns: records sharing one are its precedents. */
  readonly parents: readonly string[];
};

export type EntityFieldsPlan = {
  readonly entity: ShortcodeEntity;
  readonly table: PgTable & { id: PgTable["_"]["columns"][string] };
  readonly tableName: string;
  readonly fields: readonly FieldPlan[];
  /** Columns the scope reads: every field's basis and the fields themselves. */
  readonly reads: readonly string[];
  /** The `apply: "auto"` columns the scope writes. */
  readonly writes: readonly string[];
  /** The column a precedent is named by, when the table has one. */
  readonly label: string | null;
  readonly hasDeletedAt: boolean;
};

const shortcodeEntitySet = new Set<string>(shortcodeEntities);
const isShortcodeEntity = (value: unknown): value is ShortcodeEntity =>
  typeof value === "string" && shortcodeEntitySet.has(value);

const MONEY_LANE_ENTITIES = new Set<string>([
  "purchase",
  "expense",
  "financialTransaction",
]);

export const ITEMIZATION_FIELD = "itemizationExpectation";
const itemizationReviewEntities = ["purchase", "financialTransaction"] as const;
export type ItemizationReviewEntity =
  (typeof itemizationReviewEntities)[number];

/** The money record whose own itemization override this field is, or null. */
export const itemizationReviewEntity = (
  entity: string,
  field: string,
): ItemizationReviewEntity | null =>
  field === ITEMIZATION_FIELD
    ? (itemizationReviewEntities.find((candidate) => candidate === entity) ??
      null)
    : null;

function planFor(entity: ShortcodeEntity): EntityFieldsPlan | null {
  const table = SHORTCODE_TABLE[entity];
  const columns = getTableColumns(table);
  const has = (key: string) => Object.hasOwn(columns, key);
  const models = entityFieldModels[entity].fields;
  const reference = (key: string): ShortcodeEntity | null => {
    const model = models.find((field) => field.key === key);
    const target = model && "reference" in model ? model.reference : undefined;
    const name =
      target && typeof target === "object" && "entity" in target
        ? target.entity
        : undefined;
    return isShortcodeEntity(name) ? name : null;
  };
  const fields: FieldPlan[] = models.flatMap((field) => {
    const suggest = field.control?.suggest;
    if (!suggest || !has(field.key)) return [];
    // SAFETY: `has(field.key)` just proved `field.key` is an own key of `columns`.
    const column = columns[field.key as keyof typeof columns];
    if (column.notNull && !column.hasDefault) return [];
    const review = financeReviewContext(entity, field.key);
    const apply = suggestApplyPolicy(entity, field.key);
    // Any other declared policy keeps the field out, so nothing here can write
    // a money record's override.
    const scoped =
      itemizationReviewEntity(entity, field.key) !== null && apply === "review";
    if (!review && !scoped && MONEY_LANE_ENTITIES.has(entity)) return [];
    const resolution: object | null | undefined =
      "resolution" in field ? field.resolution : null;
    if (resolution && "inheritMode" in resolution && resolution.inheritMode)
      return [];
    // Writers schedule work from `basis`. A scoped field lists none: its
    // question reads `itemization-evidence.ts` instead.
    const basis = scoped
      ? []
      : [
          ...new Set([
            ...suggest.basis,
            ...(suggest.mode === "prune" ? [field.key] : []),
          ]),
        ].filter(has);
    return [
      {
        key: field.key,
        mode: suggest.mode,
        apply: suggest.mode === "prune" ? "review" : apply,
        scoped,
        fillOnly: "fillOnly" in suggest && suggest.fillOnly,
        undecided:
          "undecided" in suggest && typeof suggest.undecided === "string"
            ? suggest.undecided
            : null,
        reference: reference(field.key),
        basis,
        // A prune question judges only its own entries against its own basis.
        // With parents, one accepted prune would rerun every record of the
        // entity and re-ask each sibling's unchanged proposal under a new Ask.
        parents:
          review || suggest.mode === "prune"
            ? []
            : basis.filter((key) => reference(key) !== null),
      },
    ];
  });
  if (!fields.length && entity !== "run" && entity !== "location") return null;
  return {
    entity,
    table,
    tableName: getTableName(table),
    fields,
    reads: [
      ...new Set([
        ...fields.flatMap((field) => [...field.basis, field.key]),
        ...(entity === "location" ? ["name", "updatedAt", "deletedAt"] : []),
        ...(entity === "run"
          ? [
              "purpose",
              "routine",
              "trigger",
              "status",
              "failureCode",
              "startedAt",
              "endedAt",
              "updatedAt",
              "deletedAt",
            ]
          : []),
      ]),
    ],
    writes: fields
      .filter((field) => field.apply === "auto")
      .map((field) => field.key),
    label: has("name") ? "name" : has("displayLabel") ? "displayLabel" : null,
    hasDeletedAt: has("deletedAt"),
  };
}

let plans: ReadonlyMap<ShortcodeEntity, EntityFieldsPlan> | null = null;

/**
 * Every entity whose records have a `fields` scope, by entity. Built on first
 * use: entity writers import this module while the table modules initialize.
 */
function fieldsPlans(): ReadonlyMap<ShortcodeEntity, EntityFieldsPlan> {
  plans ??= new Map(
    shortcodeEntities.flatMap((entity) => {
      const plan = planFor(entity);
      return plan ? [[entity, plan] as const] : [];
    }),
  );
  return plans;
}

/** The plan for a job that names its fields, scoped ones included. */
export const namedFieldsPlanOf = (
  entity: string,
): EntityFieldsPlan | undefined =>
  isShortcodeEntity(entity) ? fieldsPlans().get(entity) : undefined;

/**
 * One entity's plan, or undefined when its records have no `fields` scope.
 * Record sweeps queue every record of an entity with a fillable field, so an
 * entity with only scoped fields has no plan here.
 */
export function fieldsPlanOf(entity: string): EntityFieldsPlan | undefined {
  const plan = namedFieldsPlanOf(entity);
  if (!plan?.fields.some((field) => field.scoped)) return plan;
  // Ordinary edits also use this plan to record assignment decisions.
  const fields = plan.fields.filter((field) => !field.scoped);
  if (!fields.length) return undefined;
  const reads = [
    ...new Set(fields.flatMap((field) => [...field.basis, field.key])),
  ];
  return { ...plan, fields, reads };
}

/** Pickers can offer fields that a background fill must never schedule. */
export const canFillInBackground = (field: FieldPlan) =>
  field.mode === "fill" && field.apply !== "offer";

/** The plan of one field, or null when the `fields` scope does not cover it. */
export function fieldPlan(
  entity: string,
  field: string,
): { entity: EntityFieldsPlan; field: FieldPlan } | null {
  const plan = namedFieldsPlanOf(entity);
  const found = plan?.fields.find((candidate) => candidate.key === field);
  return plan && found ? { entity: plan, field: found } : null;
}

/** The physical target of a field decision, including authored producer proposals. */
export function fieldReviewPlan(
  entity: string,
  field: string,
): ReturnType<typeof fieldPlan> {
  const owned = fieldPlan(entity, field);
  if (owned && !financeReviewContext(entity, field)) return owned;
  if (!isShortcodeEntity(entity)) return null;
  const table = SHORTCODE_TABLE[entity];
  if (
    !Object.hasOwn(getTableColumns(table), field) ||
    ["id", "shortcode", "createdAt", "updatedAt", "deletedAt"].includes(field)
  )
    return null;
  const model = entityFieldModels[entity].fields.find(
    (model) => model.key === field,
  );
  if (!model) return null;
  const ref = "reference" in model ? model.reference : null;
  const reference =
    ref && "entity" in ref && isShortcodeEntity(ref.entity) ? ref.entity : null;
  const descriptor: FieldPlan = {
    key: field,
    mode: model.control?.suggest?.mode ?? "fill",
    apply: "offer",
    fillOnly: false,
    undecided: null,
    reference,
    basis: [],
    parents: [],
  };
  return {
    entity: fieldsPlanOf(entity) ?? {
      entity,
      table,
      tableName: getTableName(table),
      fields: [descriptor],
      reads: [field],
      writes: [],
      label: null,
      hasDeletedAt: "deletedAt" in table,
    },
    field: descriptor,
  };
}

// Category clears mean Reset. A cleared quantity unit means the measurement
// basis is unknown again, so later explicit receipt evidence can supply it.
export function assignmentKind(
  entity: ShortcodeEntity,
  field: string,
  kind: DecisionKind,
): DecisionKind {
  return kind === "none" &&
    (financeReviewContext(entity, field) ||
      (entity === "product" && field === "categoryId") ||
      (entity === "expense" && field === "productQuantityUnit"))
    ? "release"
    : kind;
}
