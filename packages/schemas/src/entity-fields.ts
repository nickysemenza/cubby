import { generatedEntityFieldModels } from "./generated/entity-field-model.gen";
import type { GeneratedDateRangeFieldMap } from "./generated/entity-literal-types.gen";
export {
  entityFieldAssignmentKeys,
  entityFieldEnvelopeKeys,
  entityFieldEnvelopeDependencies,
} from "./generated/entity-field-envelope-assignments.gen";

export {
  moneySummaryForField,
  type MoneySummaryKind,
} from "./field-provenance";

export {
  generatedEntityFieldModels as entityFieldModels,
  suggestFieldKeys,
  type GeneratedEntityFieldModel as EntityFieldModel,
  type GeneratedEntityFieldProvenance as EntityFieldProvenance,
  type GeneratedSuggestFieldKey,
} from "./generated/entity-field-model.gen";

/** The fields of `E` stored as two date columns. */
export type DateRangeField<E extends FieldModelEntity> =
  GeneratedDateRangeFieldMap[E];

type FieldModelEntity = keyof typeof generatedEntityFieldModels;
type AnyEntityField =
  (typeof generatedEntityFieldModels)[FieldModelEntity]["fields"][number];

/** One manifest field by entity and key, for callers holding plain strings. */
export function entityFieldByKey(
  entity: FieldModelEntity,
  key: string,
): AnyEntityField | undefined {
  const fields: readonly AnyEntityField[] =
    generatedEntityFieldModels[entity].fields;
  return fields.find((field) => field.key === key);
}
