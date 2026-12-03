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

type CompiledFiltersSchema<
  FilterFields extends z.ZodRawShape | null,
  Searchable extends boolean,
> = FilterFields extends z.ZodRawShape
  ? Searchable extends true
    ? z.ZodObject<
        {
          [K in keyof FilterFields]: FilterFields[K];
        } & typeof searchQueryFilterField
      >
    : z.ZodObject<FilterFields>
  : typeof emptyFilters;

type CompiledBulkUpdateSchema<
  SUpdate extends z.ZodType | null,
  BulkFields extends readonly BulkUpdateFieldSpec[] | null,
> = BulkFields extends readonly BulkUpdateFieldSpec[]
  ? SUpdate extends z.ZodObject
    ? ReturnType<typeof compileBulkUpdateInputSchema<SUpdate, BulkFields>>
    : null
  : null;

const entitySchema = <
  const E extends ShortcodeEntity,
  SFilters extends z.ZodObject,
  SCreate extends z.ZodType | null,
  SUpdate extends z.ZodType | null,
  SBulkUpdate extends z.ZodType | null,
  SOutput extends z.ZodType,
  SDetail extends z.ZodType,
  SList extends z.ZodType,
  SMcpOutput extends z.ZodType,
  SMcpDetail extends z.ZodType,
  SMcpList extends z.ZodType,
  Public extends Readonly<{
    output: z.ZodType;
    detail: z.ZodType;
    list: z.ZodType;
    mcpOutput: z.ZodType;
    mcpDetail: z.ZodType;
    mcpList: z.ZodType;
  }>,
>(
  entity: E,
  schemas: {
    filters: SFilters;
    createInput: SCreate;
    updateInput: SUpdate;
    bulkUpdateInput: SBulkUpdate;
    output: SOutput;
    detail: SDetail;
    list: SList;
    mcpOutput: SMcpOutput;
    mcpDetail: SMcpDetail;
    mcpList: SMcpList;
  },
  publicReads: Public,
) => ({
  entity,
  id: shortcodeSchema(entity),
  ...schemas,
  ...publicReads,
  repositoryOutput: schemas.output,
  repositoryDetail: schemas.detail,
  repositoryList: schemas.list,
});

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
}) => {
  // SAFETY: branches match `CompiledFiltersSchema<FilterFields, Searchable>`.
  const filters = (spec.filterFields === null
    ? emptyFilters
    : spec.searchable
      ? z.object(spec.filterFields).extend(searchQueryFilterField)
      : z.object(spec.filterFields)) as unknown as CompiledFiltersSchema<
    FilterFields,
    Searchable
  >;
  // SAFETY: branches match `CompiledBulkUpdateSchema<SUpdate, BulkFields>`.
  const bulkUpdateInput = (
    spec.bulkUpdateFields !== null && spec.updateInput instanceof z.ZodObject
      ? compileBulkUpdateInputSchema(spec.updateInput, spec.bulkUpdateFields)
      : null
  ) as CompiledBulkUpdateSchema<SUpdate, BulkFields>;
  return entitySchema(
    spec.entity,
    {
      filters,
      createInput: spec.createInput,
      updateInput: spec.updateInput,
      bulkUpdateInput,
      output: spec.output,
      detail: spec.detail,
      list: spec.list,
      mcpOutput: spec.mcpOutput,
      mcpDetail: spec.mcpDetail,
      mcpList: spec.mcpList,
    },
    spec.envelopes,
  );
};
