import {
  classificationValue,
  classificationFieldRefusal,
} from "@cubby/schemas/classification-field-policy";
import {
  type ClassifiedField,
  columnClassificationPolicy,
  classificationReference,
  classificationValuesWhere,
  type DeclaredClassificationPolicyId,
  type ClassificationPolicyId,
  declaredPoliciesGoverning,
  declaredClassificationPolicies,
  type FieldPolicyValue,
  isFieldAllowed,
} from "@cubby/schemas/classification-field-policy";
import type { ProductCategoryFeature } from "@cubby/schemas/product-category-fields";
import { inArray, sql, type SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { categoryFeatureInSql } from "~/server/domains/product-category/repo/category-feature";
import { createAppError } from "~/server/errors/app-error";

type Db = Database | DrizzleTransaction;

/**
 * How each declared classification resolves its effective value — the typed
 * hook the generic evaluator cannot derive: ProductCategory `feature` is
 * inherited from the nearest bound ancestor (`productCategory.effective-feature`).
 */
type ClassificationSource = {
  /** Effective values for live references. An absent key is unresolvable. */
  resolve(
    db: Db,
    codes: readonly string[],
  ): Promise<ReadonlyMap<string, string | null>>;
  /** SQL: the referenced record's effective value is one of `values`. */
  valueInSql(reference: SQL, values: readonly string[]): SQL<boolean>;
};

const classificationSources = {
  "productCategory.feature": {
    // Late import: data-quality checks read this module, and the category
    // repository imports the list scaffold that loads those checks.
    resolve: async (db, codes) => {
      const { getCategoryFeaturesByShortcode } =
        await import("~/server/domains/product-category/repo/product-category");
      return getCategoryFeaturesByShortcode(db, codes);
    },
    valueInSql: (reference, values) => {
      // SAFETY: generator validation restricts this source to productCategory.feature values.
      return categoryFeatureInSql(
        reference,
        values as ProductCategoryFeature[],
      );
    },
  },
} satisfies Partial<
  Record<DeclaredClassificationPolicyId, ClassificationSource>
>;
const classificationSource = (id: DeclaredClassificationPolicyId) =>
  id === "productCategory.feature"
    ? classificationSources["productCategory.feature"]
    : undefined;

/** SQL: the record's classification sets `policy` for `field`. */
export const classificationPolicySql = <Id extends ClassificationPolicyId>(
  id: Id,
  field: Id extends DeclaredClassificationPolicyId
    ? ClassifiedField<Id>
    : string,
  policy: FieldPolicyValue,
  reference: SQL,
): SQL<boolean> => {
  if (id === "spendingCategory.productExpectation") {
    const columnPolicy = columnClassificationPolicy(id);
    if (columnPolicy.target.field !== field) return sql<boolean>`false`;
    return sql<boolean>`EXISTS (
      SELECT 1 FROM ${sql.identifier(columnPolicy.table)} classification_policy
      WHERE classification_policy.id = ${reference}
        AND classification_policy.${sql.identifier(columnPolicy.column)} = ${policy}
        AND ${notDeleted("classification_policy")}
    )`;
  }
  // SAFETY: column policies returned above, so both values are a declared id and field.
  const values = classificationValuesWhere(
    id as DeclaredClassificationPolicyId,
    field as ClassifiedField<DeclaredClassificationPolicyId>,
    policy,
  );
  if (classificationReference(id) === null)
    return values.length
      ? sql<boolean>`${inArray(reference, values)}`
      : sql<boolean>`false`;
  const source = classificationSource(id);
  if (!source)
    throw new Error(`No classification source registered for ${id}.`);
  return source.valueInSql(reference, values);
};

type SuggestionTarget = {
  entity: string;
  field: string;
  basis: Readonly<Record<string, string | null | undefined>>;
};

export type SuggestionClassification = (
  target: SuggestionTarget,
) => Promise<boolean>;

/**
 * Resolve classification once for a suggestion or one planning batch. A
 * projected basis may later supply a new reference, so shared lookups also
 * memoize those misses and in-flight reads for concurrent sibling targets.
 */
export async function prepareSuggestionClassification(
  db: Db,
  targets: readonly SuggestionTarget[] = [],
): Promise<SuggestionClassification> {
  const codesByPolicy = new Map<DeclaredClassificationPolicyId, Set<string>>();
  for (const { entity, field, basis } of targets) {
    for (const id of declaredPoliciesGoverning(entity, field)) {
      const reference = classificationReference(id);
      const code = reference === null ? undefined : basis[reference];
      if (!code) continue;
      const codes = codesByPolicy.get(id) ?? new Set<string>();
      codes.add(code);
      codesByPolicy.set(id, codes);
    }
  }

  const byPolicy = new Map<
    DeclaredClassificationPolicyId,
    Map<string, Promise<string | null | undefined>>
  >();
  const resolve = async (
    id: DeclaredClassificationPolicyId,
    codes: readonly string[],
  ) => {
    const source = classificationSource(id);
    if (!source)
      throw new Error(`No classification source registered for ${id}.`);
    return source.resolve(db, codes);
  };
  for (const [id, codes] of codesByPolicy) {
    const values = await resolve(id, [...codes]);
    byPolicy.set(
      id,
      new Map(
        [...codes].map((code) => [code, Promise.resolve(values.get(code))]),
      ),
    );
  }

  return async ({ entity, field, basis }) => {
    for (const id of declaredPoliciesGoverning(entity, field)) {
      const policy = declaredClassificationPolicies[id];
      const reference = classificationReference(id);
      if (reference === null) {
        if (!isFieldAllowed(id, classificationValue(policy, basis), field))
          return false;
        continue;
      }
      const code = basis[reference];
      if (!code) {
        // An unclassified record is not asked a field its policy would
        // refuse by default. Writes can still classify via their evidence.
        if (
          policy.fields.find((candidate) => candidate.field === field)
            ?.otherwise === "not_allowed"
        )
          return false;
        continue;
      }
      const values =
        byPolicy.get(id) ??
        new Map<string, Promise<string | null | undefined>>();
      byPolicy.set(id, values);
      const value =
        values.get(code) ??
        resolve(id, [code]).then((resolved) => resolved.get(code));
      values.set(code, value);
      const effective = await value;
      // An unresolvable code is distinct from a live unbound category.
      if (effective !== undefined && !isFieldAllowed(id, effective, field))
        return false;
    }
    return true;
  };
}

/** Enforce every same-record, database-enforced classification policy. */
export function assertClassificationPolicies(
  entity: string,
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- policy fields are manifest strings; this must read row[field] generically.
  row: Readonly<Record<string, unknown>>,
): void {
  for (const [id, policy] of Object.entries(declaredClassificationPolicies)) {
    if (
      !policy.enforced ||
      policy.target.entity !== entity ||
      policy.target.reference !== null
    )
      continue;
    const classifier = classificationValue(policy, row);
    for (const declaration of policy.fields) {
      const value = row[declaration.field];
      const status =
        (classifier === null || classifier === undefined
          ? undefined
          : Object.entries(declaration.byValue).find(
              ([value]) => value === String(classifier),
            )?.[1]) ?? declaration.otherwise;
      if (status === "not_allowed" && value !== null && value !== undefined) {
        if (!("refusal" in declaration) || !declaration.refusal)
          throw new Error(`Missing classification refusal for ${id}`);
        throw createAppError(
          "CLASSIFICATION_POLICY_REFUSED",
          declaration.refusal,
        );
      }
      if (status === "required" && (value === null || value === undefined)) {
        if (!("refusal" in declaration) || !declaration.refusal)
          throw new Error(`Missing classification refusal for ${id}`);
        throw createAppError(
          "CLASSIFICATION_POLICY_REFUSED",
          declaration.refusal,
        );
      }
    }
  }
}

/** Fields currently set that become forbidden after a same-record reclassification. */
export function classificationFieldsToClear(
  entity: string,
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- source and target fields are manifest-declared strings.
  current: Readonly<Record<string, unknown>>,
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- source and target fields are manifest-declared strings.
  update: Readonly<Record<string, unknown>>,
): string[] {
  const clear = new Set<string>();
  for (const policy of Object.values(declaredClassificationPolicies)) {
    if (
      !policy.enforced ||
      policy.target.entity !== entity ||
      policy.target.reference !== null
    )
      continue;
    const classifier = classificationValue(policy, { ...current, ...update });
    for (const declaration of policy.fields) {
      if (
        update[declaration.field] !== undefined ||
        current[declaration.field] == null
      )
        continue;
      const byValue: Readonly<Record<string, FieldPolicyValue>> =
        declaration.byValue;
      const status =
        (classifier == null ? undefined : byValue[String(classifier)]) ??
        declaration.otherwise;
      if (status === "not_allowed") clear.add(declaration.field);
    }
  }
  return [...clear];
}

/** Evaluate same-record declarations for a classifier basis. */
export function classificationAllowsField(
  entity: string,
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- classifier fields are manifest-declared strings.
  basis: Readonly<Record<string, unknown>>,
  field: string,
): boolean {
  return classificationFieldRefusal(entity, basis, field) === null;
}
