import {
  type BulkUpdateFieldSpec,
  compileBulkUpdateInputSchema,
} from "./entity-collection";
import type { ShortcodeEntity } from "./entity-manifest";
import { shortcodeSchema } from "./identifier-fields";
import type { ParseableSchema } from "./parseable-schema";
import { z } from "zod";

const searchQueryFilterField = {
  searchQuery: z.string().trim().min(1).max(100).optional(),
};

const emptyFilters = z.object({});

/** Widen a concrete Zod schema AST to its output/input contract while preserving `null`. */
type ErasedSchema<S extends ParseableSchema | null> = S extends ParseableSchema
  ? z.ZodType<z.output<S>, z.input<S>>
  : null;

const eraseSchema = <S extends ParseableSchema | null>(
  schema: S,
): ErasedSchema<S> =>
  // SAFETY: upcast of a Zod schema to `z.ZodType<output, input>` (or `null`); TS cannot prove conditional assignability on an unconstrained generic `S`.
  schema as unknown as ErasedSchema<S>;

const eraseRequiredSchema = <S extends ParseableSchema>(
  schema: S,
): ParseableSchema<z.output<S>, z.input<S>> =>
  // SAFETY: upcast of a concrete Zod schema to its own `ParseableSchema<output, input>` contract.
  schema as unknown as ParseableSchema<z.output<S>, z.input<S>>;

type CompiledBulkUpdateSchema<
  SUpdate extends ParseableSchema | null,
  BulkFields extends readonly BulkUpdateFieldSpec[] | null,
> = BulkFields extends readonly BulkUpdateFieldSpec[]
  ? SUpdate extends z.ZodObject
    ? ReturnType<typeof compileBulkUpdateInputSchema<SUpdate, BulkFields>>
    : null
  : null;

export interface EntitySchemaBinding<
  E extends ShortcodeEntity,
  SCreate extends ParseableSchema | null,
  SUpdate extends ParseableSchema | null,
  SBulkUpdate extends ParseableSchema | null,
  SDetail extends ParseableSchema,
  SList extends ParseableSchema,
  Public extends Readonly<{
    output: ParseableSchema;
    detail: ParseableSchema;
    list: ParseableSchema;
    mcpOutput: ParseableSchema;
    mcpDetail: ParseableSchema;
    mcpList: ParseableSchema;
  }>,
> {
  readonly entity: E;
  readonly id: ReturnType<typeof shortcodeSchema<E>>;
  /** Per-entity filter keys are intentionally erased at the binding boundary; runtime parsing still validates the concrete object schema. */
  readonly filters: z.ZodObject;
  readonly createInput: ErasedSchema<SCreate>;
  readonly updateInput: ErasedSchema<SUpdate>;
  readonly bulkUpdateInput: ErasedSchema<SBulkUpdate>;
  readonly output: ParseableSchema<z.output<Public["output"]>>;
  readonly detail: ParseableSchema<z.output<Public["detail"]>>;
  readonly list: ParseableSchema<z.output<Public["list"]>>;
  readonly mcpOutput: ParseableSchema<z.output<Public["mcpOutput"]>>;
  readonly mcpDetail: ParseableSchema<z.output<Public["mcpDetail"]>>;
  readonly mcpList: ParseableSchema<z.output<Public["mcpList"]>>;
  readonly repositoryDetail: ParseableSchema<
    z.output<SDetail>,
    z.input<SDetail>
  >;
  readonly repositoryList: ParseableSchema<z.output<SList>, z.input<SList>>;
}

/** Build one canonical per-entity schema binding from data-only generated refs. */
export const compileEntitySchemaBinding = <
  const E extends ShortcodeEntity,
  const SCreate extends ParseableSchema | null,
  const SUpdate extends ParseableSchema | null,
  const BulkFields extends readonly BulkUpdateFieldSpec[] | null,
  const SDetail extends ParseableSchema,
  const SList extends ParseableSchema,
  const Public extends Readonly<{
    output: ParseableSchema;
    detail: ParseableSchema;
    list: ParseableSchema;
    mcpOutput: ParseableSchema;
    mcpDetail: ParseableSchema;
    mcpList: ParseableSchema;
  }>,
>(spec: {
  readonly entity: E;
  readonly filterFields: z.ZodRawShape | null;
  readonly searchable: boolean;
  readonly createInput: SCreate;
  readonly updateInput: SUpdate;
  readonly bulkUpdateFields: BulkFields;
  readonly output: ParseableSchema;
  readonly detail: SDetail;
  readonly list: SList;
  readonly mcpOutput: ParseableSchema;
  readonly mcpDetail: ParseableSchema;
  readonly mcpList: ParseableSchema;
  readonly envelopes: Public;
}): EntitySchemaBinding<
  E,
  SCreate,
  SUpdate,
  CompiledBulkUpdateSchema<SUpdate, BulkFields>,
  SDetail,
  SList,
  Public
> => {
  const filters: z.ZodObject =
    spec.filterFields === null
      ? emptyFilters
      : spec.searchable
        ? z.object(spec.filterFields).extend(searchQueryFilterField)
        : z.object(spec.filterFields);
  // SAFETY: branches match `CompiledBulkUpdateSchema<SUpdate, BulkFields>`.
  const bulkUpdateInput = (
    spec.bulkUpdateFields !== null && spec.updateInput instanceof z.ZodObject
      ? compileBulkUpdateInputSchema(spec.updateInput, spec.bulkUpdateFields)
      : null
  ) as CompiledBulkUpdateSchema<SUpdate, BulkFields>;
  return {
    entity: spec.entity,
    id: shortcodeSchema(spec.entity),
    filters,
    createInput: eraseSchema(spec.createInput),
    updateInput: eraseSchema(spec.updateInput),
    bulkUpdateInput: eraseSchema(bulkUpdateInput),
    output: eraseRequiredSchema<Public["output"]>(spec.envelopes.output),
    detail: eraseRequiredSchema<Public["detail"]>(spec.envelopes.detail),
    list: eraseRequiredSchema<Public["list"]>(spec.envelopes.list),
    mcpOutput: eraseRequiredSchema<Public["mcpOutput"]>(
      spec.envelopes.mcpOutput,
    ),
    mcpDetail: eraseRequiredSchema<Public["mcpDetail"]>(
      spec.envelopes.mcpDetail,
    ),
    mcpList: eraseRequiredSchema<Public["mcpList"]>(spec.envelopes.mcpList),
    repositoryDetail: eraseRequiredSchema<SDetail>(spec.detail),
    repositoryList: eraseRequiredSchema<SList>(spec.list),
  };
};
