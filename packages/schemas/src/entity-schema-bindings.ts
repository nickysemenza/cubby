import {
  type BulkUpdateFieldSpec,
  compileBulkUpdateInputSchema,
} from "./entity-collection";
import type { ShortcodeEntity } from "./entity-manifest";
import { shortcodeSchema } from "./identifier-fields";
import { z } from "zod";

const searchQueryFilterField = {
  searchQuery: z.string().trim().min(1).max(100).optional(),
};

const emptyFilters = z.object({});

/** Widen a concrete Zod schema AST to its output/input contract while preserving `null`. */
type ErasedSchema<S extends z.ZodType | null> = S extends z.ZodType
  ? z.ZodType<z.output<S>, z.input<S>>
  : null;

const eraseSchema = <S extends z.ZodType | null>(schema: S): ErasedSchema<S> =>
  // SAFETY: upcast of a Zod schema to `z.ZodType<output, input>` (or `null`); TS cannot prove conditional assignability on an unconstrained generic `S`.
  schema as unknown as ErasedSchema<S>;

const eraseRequiredSchema = <S extends z.ZodType>(
  schema: S,
): z.ZodType<z.output<S>, z.input<S>> =>
  // SAFETY: upcast of a concrete Zod schema to its own `z.ZodType<output, input>` contract.
  schema as unknown as z.ZodType<z.output<S>, z.input<S>>;

type CompiledBulkUpdateSchema<
  SUpdate extends z.ZodType | null,
  BulkFields extends readonly BulkUpdateFieldSpec[] | null,
> = BulkFields extends readonly BulkUpdateFieldSpec[]
  ? SUpdate extends z.ZodObject
    ? ReturnType<typeof compileBulkUpdateInputSchema<SUpdate, BulkFields>>
    : null
  : null;

export interface EntitySchemaBinding<
  E extends ShortcodeEntity,
  SCreate extends z.ZodType | null,
  SUpdate extends z.ZodType | null,
  SBulkUpdate extends z.ZodType | null,
  SDetail extends z.ZodType,
  SList extends z.ZodType,
  Public extends Readonly<{
    output: z.ZodType;
    detail: z.ZodType;
    list: z.ZodType;
    mcpOutput: z.ZodType;
    mcpDetail: z.ZodType;
    mcpList: z.ZodType;
  }>,
> {
  readonly entity: E;
  readonly id: ReturnType<typeof shortcodeSchema<E>>;
  readonly filters: z.ZodObject;
  readonly createInput: ErasedSchema<SCreate>;
  readonly updateInput: ErasedSchema<SUpdate>;
  readonly bulkUpdateInput: ErasedSchema<SBulkUpdate>;
  readonly output: z.ZodType<
    z.output<Public["output"]>,
    z.input<Public["output"]>
  >;
  readonly detail: Public["detail"];
  readonly list: z.ZodType<z.output<Public["list"]>, z.input<Public["list"]>>;
  readonly mcpOutput: z.ZodType<
    z.output<Public["mcpOutput"]>,
    z.input<Public["mcpOutput"]>
  >;
  readonly mcpDetail: z.ZodType<
    z.output<Public["mcpDetail"]>,
    z.input<Public["mcpDetail"]>
  >;
  readonly mcpList: z.ZodType<
    z.output<Public["mcpList"]>,
    z.input<Public["mcpList"]>
  >;
  readonly repositoryDetail: z.ZodType<z.output<SDetail>, z.input<SDetail>>;
  readonly repositoryList: z.ZodType<z.output<SList>, z.input<SList>>;
}

/** Build one canonical per-entity schema binding from data-only generated refs. */
export const compileEntitySchemaBinding = <
  const E extends ShortcodeEntity,
  const FilterFields extends z.ZodRawShape | null,
  const Searchable extends boolean,
  const SCreate extends z.ZodType | null,
  const SUpdate extends z.ZodType | null,
  const BulkFields extends readonly BulkUpdateFieldSpec[] | null,
  const SOutput extends z.ZodType,
  const SDetail extends z.ZodType,
  const SList extends z.ZodType,
  const SMcpOutput extends z.ZodType,
  const SMcpDetail extends z.ZodType,
  const SMcpList extends z.ZodType,
  const Public extends Readonly<{
    output: z.ZodType;
    detail: z.ZodType;
    list: z.ZodType;
    mcpOutput: z.ZodType;
    mcpDetail: z.ZodType;
    mcpList: z.ZodType;
  }>,
>(spec: {
  readonly entity: E;
  readonly filterFields: FilterFields;
  readonly searchable: Searchable;
  readonly createInput: SCreate;
  readonly updateInput: SUpdate;
  readonly bulkUpdateFields: BulkFields;
  readonly output: SOutput;
  readonly detail: SDetail;
  readonly list: SList;
  readonly mcpOutput: SMcpOutput;
  readonly mcpDetail: SMcpDetail;
  readonly mcpList: SMcpList;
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
    detail: spec.envelopes.detail,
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
