import { z } from "zod";

/**
 * What a classification says about one field of the record it classifies:
 * `required` makes a missing value a data-quality gap, `not_expected` and
 * `unknown` raise no generic classification gap, and `not_allowed` is `not_expected` plus a refusal —
 * the record may not carry a value at all. One vocabulary for manifest-declared
 * policies (`capabilities.classificationPolicies`) and per-row policy columns
 * (SpendingCategory `productExpectation`); see
 * `classification-field-policy.ts`.
 * Purchase evidence separately admits unclassified principal item lines to
 * Product-resolution research; unknown classification is not an exemption.
 */
export const fieldPolicyValues = [
  "unknown",
  "required",
  "not_expected",
  "not_allowed",
] as const;
export const fieldPolicyValue = z.enum(fieldPolicyValues);
export type FieldPolicyValue = z.infer<typeof fieldPolicyValue>;

export type DeclaredClassificationPolicy = Readonly<{
  owner: string;
  classifier: string;
  readPath: string;
  column: string;
  values: readonly string[];
  target: Readonly<{ entity: string; reference: string | null }>;
  enforced: boolean;
  fields: readonly Readonly<{
    field: string;
    byValue: Readonly<Record<string, FieldPolicyValue>>;
    otherwise: FieldPolicyValue;
    relation: boolean;
    refusal?: string;
    gap?: string;
  }>[];
}>;
