import { dataQualityLabel } from "@cubby/schemas/field-envelope-presentation";
import { displayImageQualityCheck } from "@cubby/schemas/compiler/entity-definitions/data-quality-image";
import {
  dataQuality,
  dataQualityScoreBand,
  dataQualityScoreBandLabel,
} from "@cubby/schemas/data-quality-shape";
import { defaultFieldDisplay } from "@cubby/schemas/entity-definitions/definition";
import { compiledFieldDisplay } from "./presentation.ts";
import {
  EntityDeclarationError,
  type CompiledEntity,
  type EntityField,
  type EntityFieldModel,
  type FilterDescriptor,
} from "./declaration-types.ts";

type CompiledDataQuality = NonNullable<CompiledEntity["dataQuality"]>;
/** What one declaration's block compiles to, beside the field model it extends. */
export interface CompiledDataQualityResult {
  dataQuality: CompiledDataQuality | null;
  fieldModel: EntityFieldModel;
  descriptors: readonly FilterDescriptor[];
}

const DATA_QUALITY_FIELD = "dataQuality";
const DATA_GAPS_FIELD = "dataGaps";
const DATA_SCORE_FIELD = "dataScore";
/**
 * The sort shares the column's id: a list column sorts by its own id, so the
 * one "Quality" column is what sorts by score (asc = defects, then lowest).
 */
const DATA_QUALITY_SORT = "dataQuality";
const DATA_QUALITY_LIST_RENDERER = "data-quality";

const STATUS_OPTIONS = [
  {
    value: "complete",
    label: dataQualityLabel("complete"),
    stage: "done",
    color: "var(--slate)",
  },
  {
    value: "complete_with_exceptions",
    label: dataQualityLabel("complete_with_exceptions"),
    stage: "done",
    color: "var(--plum)",
  },
  {
    value: "needs_data",
    label: dataQualityLabel("needs_data"),
    stage: "needs_you",
    color: "var(--warning)",
  },
  {
    value: "defect",
    label: dataQualityLabel("defect"),
    stage: "stuck",
    color: "var(--destructive)",
  },
  {
    value: "not_assessed",
    label: dataQualityLabel("not_assessed"),
    stage: "waiting",
    color: "var(--slate)",
  },
] as const;

const qualityField = (entityKey: string, listHidden = false): EntityField => ({
  key: DATA_QUALITY_FIELD,
  kind: "json",
  dateRange: null,
  nullable: false,
  label: "Quality",
  description: null,
  readKey: DATA_QUALITY_FIELD,
  storedKey: null,
  storedPath: null,
  reference: null,
  provenance: {
    kind: "derived",
    sources: [{ entity: entityKey, relation: null, label: null }],
  },
  explanation: {
    ruleId: `${entityKey}.data-quality`,
    version: 1,
    description:
      "Data-quality gaps are evaluated from the checks this entity declares.",
    resolver: "field",
    projections: {
      list: "dataQuality.status",
      summary: "dataQuality.status",
    },
    sourceDependencies: [{ path: "dataQuality.gaps", label: "Detected gaps" }],
  },
  resolution: null,
  control: null,
  display: compiledFieldDisplay(defaultFieldDisplay(), {
    list: true,
    columnId: DATA_QUALITY_FIELD,
    detailOrder: null,
    listOrder: -1,
    listHidden,
    renderer: { list: DATA_QUALITY_LIST_RENDERER, detail: null },
    valueOptions: [...STATUS_OPTIONS],
  }),
  validation: { read: dataQuality, create: null, update: null },
});

/**
 * One `capabilities.dataQuality` block expands into the two derived model
 * fields, the two filter descriptors and the score sort that Product and
 * Purchase used to spell by hand. A declaration that also spells any of them
 * is rejected: the block is the single source, the same way `filters.audit`
 * owns `createdAt`/`updatedAt`.
 */
export const compileDataQuality = (
  raw: CompiledEntity["dataQuality"],
  entityKey: string,
  fieldModel: EntityFieldModel,
  descriptors: readonly FilterDescriptor[],
  hasContract: boolean,
  hasFilterSchema: boolean,
  context: string,
  policyGapKinds: Readonly<Record<string, "missing" | "defect">> = {},
): CompiledDataQualityResult => {
  const reserved = [DATA_QUALITY_FIELD, DATA_GAPS_FIELD, DATA_SCORE_FIELD];
  const declaredReserved = fieldModel.fields.find((field) =>
    reserved.includes(field.key),
  );
  const reservedDescriptor = descriptors.find((descriptor) =>
    reserved.includes(descriptor.columnId),
  );
  const declaredSort = fieldModel.sort?.fields.includes(DATA_QUALITY_SORT);
  if (raw === null) {
    if (declaredReserved || reservedDescriptor || declaredSort)
      throw new EntityDeclarationError(
        `${context} spells ${DATA_QUALITY_FIELD}/${DATA_GAPS_FIELD}/${DATA_SCORE_FIELD}/${DATA_QUALITY_SORT} by hand; declare capabilities.dataQuality instead.`,
      );
    const field = qualityField(entityKey);
    return {
      dataQuality: null,
      fieldModel: {
        ...fieldModel,
        fields: [
          ...fieldModel.fields,
          {
            ...field,
            readKey: null,
            storedKey: null,
            storedPath: null,
            provenance: null,
            validation: { read: null, create: null, update: null },
            explanation: {
              ruleId: `${entityKey}.data-quality`,
              version: 1,
              resolver: "field",
              description:
                "No quality checks are declared for this entity. Not assessed is not a score of zero or a guarantee of completeness.",
            },
          },
        ],
      },
      descriptors,
    };
  }
  if (declaredReserved || reservedDescriptor || declaredSort)
    throw new EntityDeclarationError(
      `${context}.capabilities.dataQuality owns ${DATA_QUALITY_FIELD}, ${DATA_GAPS_FIELD}, ${DATA_SCORE_FIELD} and ${DATA_QUALITY_SORT}; remove the hand-declared copy.`,
    );
  if (!hasContract)
    throw new EntityDeclarationError(
      `${context}.capabilities.dataQuality needs a contract (quality is an output field).`,
    );
  if (fieldModel.sort === null)
    throw new EntityDeclarationError(
      `${context}.capabilities.dataQuality needs model.sort (quality is a sort).`,
    );
  const checks = [
    ...raw.checks.map((check) => ({
      ...check,
      kind: policyGapKinds[check.id] ?? check.kind,
    })),
    ...(raw.displayImage ? [displayImageQualityCheck(entityKey)] : []),
  ];
  const ids = checks.map((check) => check.id);
  if (new Set(ids).size !== ids.length)
    throw new EntityDeclarationError(
      `${context}.capabilities.dataQuality.checks contains duplicate ids.`,
    );
  if (raw.related.includes(entityKey))
    throw new EntityDeclarationError(
      `${context}.capabilities.dataQuality.related cannot name the entity itself.`,
    );
  const provenance = {
    kind: "derived" as const,
    sources: [{ entity: entityKey, relation: null, label: null }],
  };
  const dataQualityField = qualityField(entityKey, raw.listHidden);
  const dataGapsField: EntityField = {
    key: DATA_GAPS_FIELD,
    kind: "json",
    dateRange: null,
    nullable: false,
    label: "Data gaps",
    description: null,
    readKey: null,
    storedKey: null,
    storedPath: null,
    reference: null,
    provenance,
    explanation: {
      ruleId: `${entityKey}.data-gaps`,
      version: 1,
      description:
        "Data gaps are the current checks reported by this entity's data-quality evaluation.",
      resolver: "field",
      projections: { list: "dataQuality.gaps", summary: "dataQuality.gaps" },
      sourceDependencies: [
        { path: "dataQuality.gaps", label: "Detected gaps" },
      ],
    },
    resolution: null,
    control: null,
    // Hidden by default: it hosts the `dataGap` header filter and, when
    // shown, reads the gap check ids straight off the row's data quality.
    display: compiledFieldDisplay(defaultFieldDisplay(), {
      list: true,
      detailOrder: null,
      listOrder: raw.listOrder ?? null,
      width: "md",
      readPath: "dataQuality.gaps[].check",
      format: "join",
      listHidden: true,
      valueOptions: null,
    }),
    validation: { read: null, create: null, update: null },
  };
  const dataScoreField: EntityField = {
    ...dataGapsField,
    key: DATA_SCORE_FIELD,
    label: "Score band",
    explanation: {
      ruleId: `${entityKey}.data-score`,
      version: 1,
      description:
        "The record's completeness score (0–100); an unresolved defect outranks any score.",
      resolver: "field",
      projections: { list: "dataQuality.score", summary: "dataQuality.score" },
      sourceDependencies: [
        { path: "dataQuality.score", label: "Completeness score" },
      ],
    },
    // Hidden: it hosts the `dataScoreBand` header filter; the Quality column
    // already shows the score.
    display: compiledFieldDisplay(defaultFieldDisplay(), {
      list: true,
      detailOrder: null,
      listOrder: raw.listOrder ?? null,
      width: "sm",
      readPath: "dataQuality.score",
      listHidden: true,
      valueOptions: null,
    }),
  };
  const descriptorBase = {
    optionsRef: null,
    optionsKey: null,
    label: null,
    schemaDescription: null,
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
  } as const;
  const statusDescriptor: FilterDescriptor = {
    ...descriptorBase,
    columnId: DATA_QUALITY_FIELD,
    field: "dataStatus",
    urlKey: DATA_QUALITY_FIELD,
    kind: "multiselect",
    placeholder: "Filter data quality...",
    options: [...STATUS_OPTIONS],
    exclude: { field: `${DATA_QUALITY_FIELD}Exclude` },
    wire: { kind: "param", name: "dataStatus" },
  };
  const gapDescriptor: FilterDescriptor = {
    ...descriptorBase,
    columnId: DATA_GAPS_FIELD,
    field: "dataGap",
    urlKey: DATA_GAPS_FIELD,
    kind: "multiselect",
    placeholder: "Filter data gaps...",
    // Own checks only here; related checks are appended once every entity is
    // compiled (`validateDataQualityDeclarations`), because a related
    // entity's ids are not known while compiling this one.
    options: checks.map((check) => ({
      value: check.id,
      label: check.label,
    })),
    exclude: { field: `${DATA_GAPS_FIELD}Exclude` },
    wire: { kind: "param", name: "dataGap" },
  };
  const bandDescriptor: FilterDescriptor = {
    ...descriptorBase,
    columnId: DATA_SCORE_FIELD,
    field: "dataScoreBand",
    urlKey: DATA_SCORE_FIELD,
    kind: "multiselect",
    placeholder: "Filter score band...",
    options: dataQualityScoreBand.options.map((value) => ({
      value,
      label: dataQualityScoreBandLabel[value],
    })),
    exclude: { field: `${DATA_SCORE_FIELD}Exclude` },
    wire: { kind: "param", name: "dataScoreBand" },
  };
  const sort = fieldModel.sort;
  return {
    dataQuality: {
      checks: checks.map((check) => ({ ...check })),
      displayImage: raw.displayImage,
      exceptions: raw.exceptions,
      listHidden: raw.listHidden,
      related: [...raw.related],
      inputs: raw.inputs.map((input) => ({ ...input })),
    },
    fieldModel: {
      ...fieldModel,
      fields: [
        ...fieldModel.fields,
        dataQualityField,
        dataGapsField,
        dataScoreField,
      ],
      output: [...fieldModel.output, DATA_QUALITY_FIELD],
      sort: {
        ...sort,
        fields: [sort.fields[0], ...sort.fields.slice(1), DATA_QUALITY_SORT],
      },
    },
    // An entity with no `filters.schema` has no list-filter surface to bind
    // the descriptors to (cookbook's browser is not a kernel list), so it
    // gets the score and column without the two filters.
    descriptors: hasFilterSchema
      ? [...descriptors, statusDescriptor, gapDescriptor, bandDescriptor]
      : descriptors,
  };
};

/**
 * Cross-entity pass: check ids are one global enum (the `dataGap` filter and
 * `DataCheck` union), `related` names scored entities, and a related entity's
 * check ids become filterable on the rolling-up entity (a Purchase filters by
 * a linked Product's gap).
 */
export const validateDataQualityDeclarations = (
  entities: readonly CompiledEntity[],
): CompiledEntity[] => {
  const owners = new Map<string, string>();
  for (const entity of entities) {
    for (const check of entity.dataQuality?.checks ?? []) {
      const placement = check.placement;
      if (
        placement &&
        "field" in placement &&
        !entity.inspector.detail.sections.some(
          (section) =>
            section.kind === "fields" &&
            section.fields.includes(placement.field),
        )
      )
        throw new EntityDeclarationError(
          `${entity.key}.dataQuality.${check.id} places a check on a field absent from detail: ${placement.field}`,
        );
      if (
        placement &&
        "section" in placement &&
        !["images", "documents", "sources"].includes(placement.section) &&
        !entity.inspector.detail.sections.some(
          (section) => section.id === placement.section,
        )
      )
        throw new EntityDeclarationError(
          `${entity.key}.dataQuality.${check.id} places a check on an unknown section: ${placement.section}`,
        );

      const owner = owners.get(check.id);
      if (owner !== undefined)
        throw new EntityDeclarationError(
          `Data-quality check ${check.id} is declared by both ${owner} and ${entity.key}.`,
        );
      owners.set(check.id, entity.key);
    }
  }
  const byKey = new Map(entities.map((entity) => [entity.key, entity]));
  return entities.map((entity) => {
    if (entity.dataQuality === null) return entity;
    const relatedChecks = entity.dataQuality.related.flatMap((related) => {
      const target = byKey.get(related)?.dataQuality;
      if (!target)
        throw new EntityDeclarationError(
          `${entity.key}.capabilities.dataQuality.related names ${related}, which declares no data-quality checks.`,
        );
      // Roll-ups are one hop: hydration loads a related entity's own gaps
      // only, so a chain (or cycle) would silently drop the far end.
      if (target.related.length > 0)
        throw new EntityDeclarationError(
          `${entity.key}.capabilities.dataQuality.related names ${related}, which rolls up ${target.related.join(", ")} itself; related data quality is one hop.`,
        );
      return target.checks.map((check) => ({
        value: check.id,
        label: check.label,
      }));
    });
    if (relatedChecks.length === 0) return entity;
    return {
      ...entity,
      filterDescriptors: entity.filterDescriptors.map((descriptor) =>
        descriptor.columnId === DATA_GAPS_FIELD
          ? {
              ...descriptor,
              options: [...(descriptor.options ?? []), ...relatedChecks],
            }
          : descriptor,
      ),
    };
  });
};
