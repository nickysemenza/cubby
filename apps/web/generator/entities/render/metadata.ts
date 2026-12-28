import {
  compactBrowserFilterDescriptor,
  compactFieldModel,
  compactFilterDescriptor,
  compactListPresentation,
} from "@cubby/schemas/metadata-hydration";
import {
  assertCrossPlatformIcon,
  entityIconName,
  iconExportName,
  iconImportPath,
} from "../../icons.ts";
import { z } from "zod";
import { compileRelatedViews } from "./related-views.ts";

import { entitySchema } from "@cubby/schemas/entity-core";
import { CUTOUT_ELIGIBLE_ENTITY_KINDS } from "@cubby/schemas/image-summary";
import { createConnectionCatalog } from "@cubby/schemas/connected-view-definitions";
import { entityRelationshipSchema } from "@cubby/schemas/entity-integrity";

import { tsJsonString, tsModule, tsReference } from "../../artifacts.ts";
import { declarationModules, EntityDeclarationError } from "../declarations.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";
import { recordPageOf } from "../declaration-types.ts";
import { sectionsOn } from "@cubby/schemas/record-page";
import { browserRoutes } from "./routes.ts";
import {
  bulkUpdateFor,
  kernelEntitiesFor,
  resolvedPrimarySearch,
} from "./shared.ts";
import { entityProjectionMaps } from "./capabilities.ts";
import { kernelActionsFor } from "./capabilities.ts";
import { entityReadDependents } from "../read-dependencies.ts";
import { structuredSchemasForEntity } from "./structured-value-schemas.ts";
import { governedFields } from "./field-envelopes.ts";
import { scoredEntitiesFor } from "./data-quality.ts";

const filterExpandRules = {
  resolveDateRange: "dateRange",
  resolveExpenseCount: "expenseCount",
  resolveVendorPurchases: "vendorPurchases",
  resolveLatestPurchaseDate: "latestPurchaseDate",
  resolveVerifiedDate: "verifiedDate",
  resolveProductPurchaseDateFilter: "productPurchaseDate",
  resolveProductTaskFilter: "productTask",
  resolveTaskDueFilter: "taskDue",
  resolvePostedDate: "postedDate",
  resolveCreatedDate: "createdDate",
  resolveUpdatedDate: "updatedDate",
} as const;

const filterExpandRule = (name: string) => {
  const entry = Object.entries(filterExpandRules).find(([key]) => key === name);
  if (!entry)
    throw new EntityDeclarationError(
      `Unknown browser filter expansion ${name}`,
    );
  return entry[1];
};

/** The presentation as clients see it: the resolved page, not the generator's working lists. */
const presentationSummary = (entity: CompiledEntity) => {
  const {
    pageSections: _pageSections,
    pageFacts: _pageFacts,
    ...shared
  } = entity.inspector;
  return { ...shared, page: recordPageOf(entity) };
};

/**
 * A pill fact has no column header to explain it, so only the first rail
 * field whose value reads alone qualifies: money or a date. Counts and
 * quantities stay in their columns.
 */
export const recordFact = (entity: CompiledEntity) => {
  const rail = entity.inspector.list.rail[0];
  const field = entity.fieldModel.fields.find(({ key }) => key === rail?.field);
  if (!field || field.display.readPath !== null) return null;
  const format =
    field.display.format === "currency" ||
    field.display.format === "signedCurrency"
      ? ("currency" as const)
      : field.kind === "timestamp" || field.display.format === "timestamp"
        ? ("timestamp" as const)
        : field.kind === "date" ||
            field.kind === "dateRange" ||
            field.display.format === "plainDate"
          ? ("date" as const)
          : null;
  return format && field.readKey ? { field: field.readKey, format } : null;
};

const browserFilterDescriptors = (entity: CompiledEntity) =>
  entity.filterDescriptors.map(
    ({ optionsRef, expandRef, brandRef, ...descriptor }) => {
      const optionField =
        optionsRef?.export === "tradeOptions"
          ? "trade"
          : optionsRef?.export === "locationTypeOptionsWithTheme"
            ? "type"
            : null;
      if (optionsRef && optionField === null)
        throw new EntityDeclarationError(
          `Unknown browser filter options ${optionsRef.export}`,
        );
      const options =
        optionField === null
          ? descriptor.options
          : entity.fieldModel.fields.find(({ key }) => key === optionField)
              ?.control?.options;
      if (optionField !== null && !options)
        throw new EntityDeclarationError(
          `${entity.key}.${optionField} has no browser filter options`,
        );
      return {
        ...descriptor,
        icon:
          entity.listFields.presentation[descriptor.columnId]?.icon ?? "choice",
        options: options ?? null,
        expandRule: expandRef ? filterExpandRule(expandRef.export) : null,
        brand: brandRef,
        optionSource:
          descriptor.optionSource && brandRef
            ? { ...descriptor.optionSource, entity: brandRef.entity }
            : brandRef
              ? {
                  kind: "entity" as const,
                  entity: brandRef.entity,
                  ...(brandRef.optionsKind
                    ? { optionsKind: brandRef.optionsKind }
                    : {}),
                }
              : options
                ? { kind: "fixed" as const }
                : null,
      };
    },
  );

export const renderEntityMetadataArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const relationshipCatalog = entities.map((entity) => ({
    key: entitySchema.parse(entity.key),
    plural: entity.inspector.plural ?? entity.key,
    relationships: z
      .array(entityRelationshipSchema)
      .parse(entity.descriptor.relationships),
  }));
  const connectionCatalog = createConnectionCatalog(relationshipCatalog);
  const relatedViews = compileRelatedViews(entities);
  for (const entity of entities) {
    for (const filter of entity.filterDescriptors) {
      if (!filter.optionSource) continue;
      const view = relatedViews.find(
        ({ key }) => key === filter.optionSource?.relationKey,
      );
      if (
        !view ||
        view.source !== entity.key ||
        view.target !== filter.brandRef?.entity
      )
        throw new EntityDeclarationError(
          `${entity.key}.${filter.columnId} option source must name a relation to its reference entity.`,
        );
      if (filter.options || filter.optionsRef)
        throw new EntityDeclarationError(
          `${entity.key}.${filter.columnId} cannot combine a relation roster with fixed options.`,
        );
    }
  }
  const projections = entityProjectionMaps(entities);
  const browserIcons = projections.routes
    .map((entity) => entityIconName(entity.key))
    .sort();
  const resultEntities = entities.filter((entity) =>
    Object.values(entity.fieldModel.stored).some(
      (stored) => stored.resultSchema,
    ),
  );
  const crudEntitySpecs = projections.crud;
  const browserCrudEntities = crudEntitySpecs.map(({ key }) => key);
  const kernelEntities = kernelEntitiesFor(entities);
  const kernelEntityKeys = kernelEntities.map(({ key }) => key);
  const kernelContractCases = Object.fromEntries(
    kernelEntities.map((entity) => {
      return [
        entity.key,
        {
          actions: kernelActionsFor(entity),
          filterUrlKeys: entity.filterUrlKeys,
        },
      ];
    }),
  );
  const entitiesForAction = (action: string) =>
    Object.entries(kernelContractCases)
      .filter(([, contractCase]) => contractCase.actions.includes(action))
      .map(([key]) => key);
  const mcpKernelContractCases = Object.fromEntries(
    kernelEntities.map((entity) => {
      const declared = entity.mcpActions;
      const executable = kernelActionsFor(entity);
      const unsupported = declared.filter(
        (action) => !executable.includes(action),
      );
      if (unsupported.length > 0) {
        throw new EntityDeclarationError(
          `${entity.key}.capabilities.mcp declares unbound actions: ${unsupported.join(", ")}.`,
        );
      }
      return [entity.key, { actions: declared }];
    }),
  );
  const mcpEntitiesForAction = (action: string) =>
    Object.entries(mcpKernelContractCases)
      .filter(([, contractCase]) => contractCase.actions.includes(action))
      .map(([key]) => key);
  const kernelFacts = Object.fromEntries(
    entities.map((entity) => {
      const kernelActions = kernelEntityKeys.includes(entity.key)
        ? kernelActionsFor(entity)
        : [];
      const mcpOperations = Array.isArray(entity.descriptor.mcp)
        ? entity.descriptor.mcp
        : [];
      const mcpOwner =
        mcpOperations.length === 0
          ? null
          : kernelEntityKeys.includes(entity.key)
            ? "kernel"
            : "workflow";
      return [
        entity.key,
        {
          singular: entity.inspector.singular,
          plural: entity.inspector.plural,
          recordEmojiField: entity.inspector.recordEmojiField,
          kernelActions,
          mcpOwner,
          repositoryPort: entity.ports.repository,
          operationOwners: {
            delete: entity.operationOwners.delete,
            merge: entity.operationOwners.merge,
          },
          bulkUpdateFields: bulkUpdateFor(entity)?.fields ?? null,
          // Option presets stay: Problems compile their server filters from
          // these descriptors (`problem-filter-semantics.ts`).
          filterDescriptors: entity.filterDescriptors.map((descriptor) =>
            compactFilterDescriptor({
              ...descriptor,
              icon:
                entity.listFields.presentation[descriptor.columnId]?.icon ??
                "choice",
            }),
          ),
        },
      ];
    }),
  );
  // An inherit-only resolution has no client actions.
  const withoutInherit = (
    resolution: CompiledEntity["fieldModel"]["fields"][number]["resolution"],
  ) => {
    if (resolution?.reset === undefined) return null;
    const { inherit: _inherit, chain: _chain, ...rest } = resolution;
    return {
      ...rest,
      ...(resolution.inherit?.mode
        ? { inheritMode: resolution.inherit.mode }
        : {}),
    };
  };
  const fieldModels = Object.fromEntries(
    entities.map(({ key, fieldModel, listFields }) => {
      // `derived`/`rows`/`hierarchy`/`grouping` are emitted compiled, in
      // entity-list-fields.gen.ts; `stored` in entity-stored-derived.gen.ts.
      const {
        sort: _sort,
        intents: _intents,
        derived: _derived,
        stored: _stored,
        rows: _rows,
        hierarchy: _hierarchy,
        grouping: _grouping,
        ...rest
      } = fieldModel;
      return [
        key,
        {
          ...rest,
          storage: fieldModel.storage.map(
            ({
              referenceOptions: _referenceOptions,
              defaultSql: _defaultSql,
              type: _type,
              enumValues: _enumValues,
              ...storage
            }) => storage,
          ),
          fields: fieldModel.fields.map(({ validation, ...field }) => ({
            ...field,
            icon: listFields.presentation[field.key]?.icon ?? "text",
            storedKey: field.storedKey ?? null,
            storedPath: field.storedPath ?? null,
            // `resolution.inherit` is emitted compiled, as list fields' `inherit`.
            resolution: withoutInherit(field.resolution),
            // A field is required on create when it declares a create schema
            // that rejects `undefined` — a field with no create schema at all
            // is never required (it is not part of the create roster).
            requiredOnCreate:
              validation.create !== null &&
              !validation.create.safeParse(undefined).success,
          })),
        },
      ];
    }),
  );
  // Every `"entity.field"` whose control declares `suggest`, across all
  // entities, in declaration order — the decision-tier field-suggest
  // registry keys off this list (`GeneratedSuggestFieldKey`).
  const suggestFieldKeys = entities.flatMap(({ key, fieldModel }) =>
    fieldModel.fields
      .filter((field) => field.control?.suggest != null)
      .map((field) => `${key}.${field.key}`),
  );
  const entitySortEntries = entities.flatMap(({ key, fieldModel }) =>
    fieldModel.sort === null
      ? []
      : [
          [
            key,
            {
              fields: fieldModel.sort.fields,
              default: fieldModel.sort.default,
              direction: fieldModel.sort.direction,
            },
          ] as const,
        ],
  );
  const entitySort = Object.fromEntries(entitySortEntries);
  const metadataDependencies = Object.fromEntries(
    entities.map((entity) => [
      entity.key,
      entities
        .filter(
          ({ key }) =>
            key !== entity.key &&
            (entity.relations.some(({ target }) => target === key) ||
              entity.fieldModel.fields.some(
                ({ reference }) => reference?.entity === key,
              )),
        )
        .map(({ key }) => key),
    ]),
  );
  const entityEditIntents = Object.fromEntries(
    entities.flatMap(({ key, fieldModel }) =>
      fieldModel.intents === null
        ? []
        : [
            [
              key,
              {
                fields: fieldModel.intents.fields,
                create: fieldModel.intents.create,
                update: fieldModel.intents.update,
                required: fieldModel.intents.required,
              },
            ] as const,
          ],
    ),
  );
  const artifact = (
    relativePath: string,
    module: Parameters<typeof tsModule>[0],
  ): EntityArtifacts => ({ relativePath, source: tsModule(module) });
  const typeImport = (names: string[]) => ({
    from: "../entity-metadata-types",
    names,
    typeOnly: true,
  });
  // Catalogs and full slices share these data-only leaves. Neither a catalog
  // nor admitting one slice needs to evaluate another entity's full metadata.
  const metadataProjections = [
    {
      property: "descriptor",
      name: "generatedEntityManifest",
      type: "EntityDescriptor",
      from: "../entity-manifest",
      values: Object.fromEntries(
        entities.map((entity) => [entity.key, entity.descriptor]),
      ),
    },
    {
      property: "summary",
      name: "entitySummary",
      type: "EntitySummary",
      from: "../entity-summary-types",
      values: Object.fromEntries(
        entities.map((entity) => [
          entity.key,
          {
            ...presentationSummary(entity),
            primarySearch: resolvedPrimarySearch(entity),
            bulkUpdate: bulkUpdateFor(entity),
            merge: entity.operationOwners.merge === "kernel",
          },
        ]),
      ),
    },
    {
      property: "fields",
      name: "generatedEntityFieldModels",
      type: "GeneratedEntityFieldModel",
      from: "../entity-projection-types",
      values: fieldModels,
    },
  ] as const;
  const projectionPath = (property: string, key: string) =>
    `./entity-metadata-${property}.${key}.gen`;
  const projection = (
    property: (typeof metadataProjections)[number]["property"],
  ) => {
    const definition = metadataProjections.find(
      (entry) => entry.property === property,
    );
    if (!definition)
      throw new EntityDeclarationError(
        `Unknown metadata projection ${property}`,
      );
    return {
      imports: entities.map(({ key }, index) => ({
        from: projectionPath(property, key),
        names: [`${property} as projection${index}`],
      })),
      consts: [
        {
          name: definition.name,
          value: Object.fromEntries(
            entities.map(({ key }, index) => [
              key,
              tsReference(`projection${index}`),
            ]),
          ),
        },
      ],
    };
  };
  const unionType = (values: readonly string[]) =>
    values.length === 0
      ? "never"
      : [...new Set(values)]
          .sort()
          .map((value) => JSON.stringify(value))
          .join(" | ");
  const entityMapType = (entryType: (entity: CompiledEntity) => string) =>
    `TypeMap<{${entities.map((entity) => `${JSON.stringify(entity.key)}:${entryType(entity)}`).join(";")}}>`;
  const controlRendererIds = entities.flatMap((entity) =>
    entity.fieldModel.fields.flatMap((field) =>
      field.control?.renderer ? [field.control.renderer] : [],
    ),
  );
  const hierarchyEntities = entities
    .filter((entity) => entity.listFields.hierarchy !== null)
    .map((entity) => entity.key);
  const sortableEntities = entities
    .filter((entity) => entity.fieldModel.sort !== null)
    .map((entity) => entity.key);
  const editableEntities = entities
    .filter((entity) => entity.fieldModel.intents !== null)
    .map((entity) => entity.key);
  const pluralEntities = entities
    .filter((entity) => entity.inspector.plural !== null)
    .map((entity) => entity.key);
  const listTermKeys = [
    ...new Set(
      entities.flatMap(({ listFields }) => Object.values(listFields.terms)),
    ),
  ].sort();

  const projectionHydrator = {
    descriptor: "hydrateEntityDescriptor",
    summary: "hydrateEntitySummary",
    fields: "hydrateEntityFieldModel",
  } as const;
  const projectionPayload = (
    property: (typeof metadataProjections)[number]["property"],
    value: unknown,
  ) =>
    tsJsonString(
      property === "fields" && typeof value === "object" && value !== null
        ? compactFieldModel(
            // SAFETY: projection("fields") values are always plain field-model records.
            value as Readonly<Record<string, unknown>>,
          )
        : value,
    );

  const listFieldsData = Object.fromEntries(
    entities.map((entity) => {
      // Web presentation belongs to the per-entity metadata slice;
      // repository readers need only the compiled query vocabulary.
      const { presentation: _presentation, ...listFields } = entity.listFields;
      return [
        entity.key,
        {
          ...listFields,
          filterUrlKeys: [
            ...new Set([
              ...(resolvedPrimarySearch(entity)
                ? [resolvedPrimarySearch(entity)!.key]
                : []),
              ...entity.filterUrlKeys,
            ]),
          ],
        },
      ];
    }),
  );

  return [
    artifact("packages/schemas/src/generated/entity-literal-types.gen.ts", {
      imports: [typeImport(["TypeMap"])],
      types: [
        {
          name: "GeneratedControlRendererId",
          target: `TypeMap<${unionType(controlRendererIds)}>`,
        },
        {
          name: "GeneratedListRendererIdMap",
          target: entityMapType((entity) =>
            unionType(
              entity.fieldModel.fields.flatMap((field) =>
                field.display.renderer?.list
                  ? [field.display.renderer.list]
                  : [],
              ),
            ),
          ),
        },
        {
          name: "GeneratedDetailRendererIdMap",
          target: entityMapType((entity) =>
            unionType(
              entity.fieldModel.fields.flatMap((field) =>
                field.display.renderer?.detail
                  ? [field.display.renderer.detail]
                  : [],
              ),
            ),
          ),
        },
        {
          name: "GeneratedDetailSlotIdMap",
          target: entityMapType((entity) =>
            unionType(
              recordPageOf(entity).sections.flatMap((section) =>
                section.body.kind === "custom" ? [section.id] : [],
              ),
            ),
          ),
        },
        {
          // Link targets: the sections of the resolved record page.
          name: "GeneratedRecordSectionIdMap",
          target: entityMapType((entity) =>
            unionType(
              sectionsOn(recordPageOf(entity), "page").map(({ id }) => id),
            ),
          ),
        },
        {
          name: "GeneratedListSlotIdMap",
          target: entityMapType((entity) =>
            unionType(
              entity.inspector.list.views.flatMap((view) =>
                typeof view === "object" && view.kind === "slot"
                  ? [view.id]
                  : [],
              ),
            ),
          ),
        },
        {
          name: "GeneratedDerivedValueKeyMap",
          target: entityMapType((entity) =>
            unionType(
              Object.entries(entity.listFields.derived).flatMap(
                ([key, field]) =>
                  field.shape === "value" &&
                  !("rollup" in field && field.rollup) &&
                  !("fromResult" in field && field.fromResult) &&
                  !("phase" in field && field.phase) &&
                  !("inheritance" in field && field.inheritance)
                    ? [key]
                    : [],
              ),
            ),
          ),
        },
        {
          name: "GeneratedRepositoryRowSetKeyMap",
          target: entityMapType((entity) =>
            unionType(
              Object.entries(entity.listFields.rows).flatMap(([key, rowSet]) =>
                rowSet.storage.kind === "repository" ? [key] : [],
              ),
            ),
          ),
        },
        {
          name: "GeneratedListScopeTargetMap",
          target: entityMapType(
            (entity) =>
              `{${Object.entries(entity.listFields.scopes)
                .map(
                  ([scopeKey, scope]) =>
                    `${JSON.stringify(scopeKey)}:${JSON.stringify(scope.filters)}`,
                )
                .join(";")}}`,
          ),
        },
        {
          name: "GeneratedDerivedPredicateKindMap",
          target: entityMapType(
            (entity) =>
              `{${Object.entries(entity.listFields.derived)
                .flatMap(([key, field]) =>
                  field.shape === "predicate"
                    ? [
                        `${JSON.stringify(key)}:${JSON.stringify(field.predicate)}`,
                      ]
                    : [],
                )
                .join(";")}}`,
          ),
        },
        {
          name: "GeneratedHierarchyEntity",
          target: `TypeMap<${unionType(hierarchyEntities)}>`,
        },
        {
          name: "GeneratedChainRungKeyMap",
          target: entityMapType(
            (entity) =>
              `{${Object.entries(entity.listFields.chains)
                .map(
                  ([fieldKey, chain]) =>
                    `${JSON.stringify(fieldKey)}:${unionType(chain.rungs.map((rung) => rung.key))}`,
                )
                .join(";")}}`,
          ),
        },
        {
          name: "GeneratedAuditFieldMap",
          target: entityMapType((entity) => unionType(entity.fieldModel.audit)),
        },
        {
          name: "GeneratedSortableEntity",
          target: `TypeMap<${unionType(sortableEntities)}>`,
        },
        {
          name: "GeneratedEditableEntity",
          target: `TypeMap<${unionType(editableEntities)}>`,
        },
        {
          name: "GeneratedPluralEntity",
          target: `TypeMap<${unionType(pluralEntities)}>`,
        },
        {
          name: "GeneratedListTermKey",
          target: `TypeMap<${unionType(listTermKeys)}>`,
        },
      ],
    }),
    ...metadataProjections.flatMap(({ property, values }) =>
      entities.map(({ key }) =>
        artifact(
          `packages/schemas/src/generated/entity-metadata-${property}.${key}.gen.ts`,
          {
            imports: [
              {
                from: "../metadata-hydration",
                names: [projectionHydrator[property]],
              },
            ],
            consts: [
              {
                name: "payload",
                value: projectionPayload(property, values[key]),
                exported: false,
              },
            ],
            bindings: [
              {
                name: property,
                factory: projectionHydrator[property],
                ...(property === "fields"
                  ? { typeArgs: [JSON.stringify(key)] }
                  : {}),
                args: [tsReference("payload")],
              },
            ],
          },
        ),
      ),
    ),
    ...entities.map((entity) =>
      artifact(
        `packages/schemas/src/generated/entity-metadata.${entity.key}.gen.ts`,
        {
          imports: [
            {
              from: "../metadata-hydration",
              names: ["hydrateEntityMetadataSlice"],
            },
            ...metadataProjections.map(({ property }) => ({
              from: projectionPath(property, entity.key),
              names: [property],
            })),
          ],
          consts: [
            {
              name: "payload",
              value: tsJsonString({
                entity: entity.key,
                dependencies: metadataDependencies[entity.key],
                envelopeFields: governedFields(entity).map(
                  ({ readKey, key }) => readKey ?? key,
                ),
                relatedViews: relatedViews.filter(
                  (view) => view.source === entity.key,
                ),
                connections: {
                  views: connectionCatalog.views(entity.key),
                  context: connectionCatalog.views(entity.key, "context"),
                },
                filterDescriptors: browserFilterDescriptors(entity).map(
                  (descriptor) => compactBrowserFilterDescriptor(descriptor),
                ),
                createDefaults: Object.fromEntries(
                  entity.fieldModel.fields.flatMap((field) =>
                    field.validation.create instanceof z.ZodDefault
                      ? [
                          [
                            field.key,
                            z
                              .json()
                              .parse(field.validation.create.def.defaultValue),
                          ],
                        ]
                      : [],
                  ),
                ),
                structuredSchemas: structuredSchemasForEntity(entity, entities),
                listFields: {
                  presentation: compactListPresentation(
                    entity.listFields.presentation,
                  ),
                  grouping: entity.listFields.grouping,
                  hierarchy: entity.listFields.hierarchy,
                  subtree: entity.listFields.subtree,
                  metrics: entity.listFields.metrics,
                },
                sort: entity.fieldModel.sort,
                editIntents: entity.fieldModel.intents,
              }),
              exported: false,
            },
          ],
          bindings: [
            {
              name: "metadata",
              factory: "hydrateEntityMetadataSlice",
              typeArgs: [JSON.stringify(entity.key)],
              args: [
                tsReference("payload"),
                tsReference("descriptor"),
                tsReference("summary"),
                tsReference("fields"),
              ],
            },
          ],
        },
      ),
    ),
    // The freshness Durable Object loads at Worker startup. Keep its count
    // schema independent of the full entity roster and UI metadata.
    artifact("packages/schemas/src/generated/countable-entities.gen.ts", {
      consts: [
        {
          name: "countableEntities",
          value: entities
            .filter(({ descriptor }) => descriptor.countable === true)
            .map(({ key }) => key),
        },
      ],
    }),
    artifact("packages/schemas/src/generated/entity-roster.gen.ts", {
      // A leaf type: `identifiers.ts` reads this roster, and the full
      // metadata types would pull the entity manifest into every importer.
      imports: [
        {
          from: "../entity-roster-types",
          names: ["EntityRosterData"],
          typeOnly: true,
        },
      ],
      consts: [
        { name: "entityMetadataDependencies", value: metadataDependencies },
        {
          name: "entityRoster",
          value: Object.fromEntries(
            entities.map((entity) => [
              entity.key,
              {
                singular: entity.inspector.singular,
                plural: entity.inspector.plural,
                icon: assertCrossPlatformIcon(
                  entityIconName(entity.key),
                  `entity ${entity.key}`,
                ),
                icons: entity.inspector.icons,
                domain: entity.inspector.domain,
                titleField: entity.inspector.titleField,
                recordIconEntityField: entity.inspector.recordIconEntityField,
                recordEmojiField: entity.inspector.recordEmojiField,
                recordQualifierField: entity.inspector.recordQualifierField,
                recordFact: recordFact(entity),
                recordGlyph: entity.inspector.recordGlyph,
                merge: entity.operationOwners.merge === "kernel",
                mergeFlow: entity.mergeFlow,
                graph:
                  entity.descriptor.dbTable !== null &&
                  "shortcodePrefix" in entity.descriptor,
                shortcodePrefix: entity.shortcode,
                browserRoutes: entity.descriptor.browserRoutes !== false,
                hasImages: entity.descriptor.hasImages,
                imageStorage: entity.descriptor.imageStorage,
                suggestionFamilies: entity.suggestionFamilies,
                searchable: entity.descriptor.searchable,
                embeddable: entity.descriptor.embeddable,
                auditable: entity.descriptor.auditable,
                countable: entity.descriptor.countable,
                displayImages: entity.descriptor.displayImages,
              },
            ]),
          ),
          satisfies: "EntityRosterData",
        },
        {
          name: "entityReadDependents",
          value: entityReadDependents(entities),
        },
        { name: "allEntities", value: entities.map(({ key }) => key) },
        {
          name: "backgroundResultAlertEntities",
          value: entities
            .filter(
              ({ descriptor }) => descriptor.backgroundResultAlert != null,
            )
            .map(({ key }) => key),
        },
        {
          name: "backgroundResultAlertPolicies",
          value: Object.fromEntries(
            entities
              .filter(
                ({ descriptor }) => descriptor.backgroundResultAlert != null,
              )
              .map(({ key, descriptor }) => [
                key,
                descriptor.backgroundResultAlert,
              ]),
          ),
        },
        {
          name: "suggestionEntities",
          value: entities
            .filter(({ fieldModel }) =>
              fieldModel.fields.some(({ control }) => control?.suggest != null),
            )
            .map(({ key }) => key),
        },
        {
          name: "scoredEntities",
          value: scoredEntitiesFor(entities).map(({ key }) => key),
        },
        {
          name: "shortcodeEntities",
          value: entities
            .filter(({ shortcode }) => shortcode !== null)
            .map(({ key }) => key),
        },
        {
          name: "browserRoutedEntities",
          value: entities
            .filter(({ descriptor }) => descriptor.browserRoutes !== false)
            .map(({ key }) => key),
        },
        {
          name: "homePinnedViews",
          value: entities.flatMap((entity) =>
            entity.inspector.list.savedViews.flatMap((view) =>
              view.pin?.surface === "home"
                ? [{ entity: entity.key, view }]
                : [],
            ),
          ),
        },
        ...(["auditable", "searchable", "embeddable"] as const).map(
          (trait) => ({
            name: `${trait}Entities`,
            value: entities
              .filter(({ descriptor }) => descriptor[trait] === true)
              .map(({ key }) => key),
          }),
        ),
        ...["gallery", "cover", "logo"].map((storage) => ({
          name: `${storage}Entities`,
          value: entities
            .filter(({ descriptor }) => descriptor.imageStorage === storage)
            .map(({ key }) => key),
        })),
      ],
      exports: [
        {
          from: "@cubby/schemas/values/entity-identities",
          names: ["ENTITY_KEYS as entityKeys"],
        },
      ],
    }),
    artifact("apps/web/src/entity/generated/entity-metadata-types.gen.ts", {
      imports: [
        {
          from: "@cubby/schemas/entity",
          names: ["Entity"],
          typeOnly: true,
        },
        {
          from: "@cubby/schemas/entity-metadata-types",
          names: ["EntityMetadataSlice", "TypeMap"],
          typeOnly: true,
        },
      ],
      types: [
        {
          name: "EntityMetadataByEntity",
          target: "TypeMap<{ [E in Entity]: EntityMetadataSlice<E> }>",
        },
      ],
      exports: [
        {
          from: "@cubby/schemas/entity-metadata-types",
          names: ["EntityMetadataSlice"],
          typeOnly: true,
        },
      ],
    }),
    artifact("packages/schemas/src/generated/entity-manifest-data.gen.ts", {
      ...projection("descriptor"),
    }),
    artifact("packages/schemas/src/generated/entity-summary.gen.ts", {
      imports: projection("summary").imports,
      consts: [...projection("summary").consts],
      exports: [
        {
          from: "../entity-summary-types",
          typeOnly: true,
          names: [
            "EntitySummary",
            "DetailSlotId",
            "ListSlotId",
            "RecordSectionId",
          ],
        },
        {
          from: "../entity-definitions/definition/presentation-schema",
          typeOnly: true,
          names: ["EntityListView"],
        },
        {
          from: "../entity-definitions/definition/primitives",
          typeOnly: true,
          names: ["WayfindingDomain"],
        },
        {
          from: "@cubby/schemas/values/entity-identities",
          names: ["ENTITY_KEYS as entityKeys"],
        },
      ],
    }),
    artifact("packages/schemas/src/generated/entity-field-model.gen.ts", {
      imports: [
        ...projection("fields").imports,
        typeImport(["GeneratedEntityFieldModelMap"]),
      ],
      consts: [
        ...projection("fields").consts.map((entry) => ({
          ...entry,
          type: "GeneratedEntityFieldModelMap",
        })),
        { name: "suggestFieldKeys", value: suggestFieldKeys },
      ],
      exports: [
        {
          from: "../entity-field-model-types",
          typeOnly: true,
          names: [
            "ControlRendererId",
            "ListRendererId",
            "DetailRendererId",
            "GeneratedSuggestFieldKey",
          ],
        },
        {
          from: "../entity-projection-types",
          typeOnly: true,
          names: [
            "GeneratedEntityFieldModel",
            "GeneratedEntityFieldProvenance",
          ],
        },
      ],
    }),
    artifact(
      "packages/schemas/src/generated/entity-field-suggestion-policy.gen.ts",
      {
        consts: [
          {
            name: "generatedFieldSuggestionPolicies",
            value: entities.flatMap(({ key, fieldModel }) =>
              fieldModel.fields.flatMap((field) => {
                const suggest = field.control?.suggest;
                return suggest
                  ? [
                      {
                        entity: key,
                        field: field.key,
                        apply: suggest.apply,
                        mode: suggest.mode,
                        undecided: suggest.undecided ?? null,
                        financeContext: suggest.financeReview?.context ?? null,
                      },
                    ]
                  : [];
              }),
            ),
          },
        ],
      },
    ),
    artifact("packages/schemas/src/generated/entity-edit-intents.gen.ts", {
      consts: [
        {
          name: "generatedEntityEditIntents",
          value: entityEditIntents,
        },
      ],
    }),
    artifact("packages/schemas/src/generated/entity-stored-derived.gen.ts", {
      imports: [
        {
          from: "../metadata-hydration",
          names: ["hydrateStoredDerived"],
        },
      ],
      consts: [
        {
          name: "storedDerivedPayload",
          exported: false,
          value: tsJsonString(
            entities.flatMap((entity) => [
              ...Object.entries(entity.fieldModel.derived).flatMap(
                ([key, entry]) =>
                  "stored" in entry && entry.stored
                    ? [
                        {
                          entity: entity.key,
                          key,
                          table: entity.descriptor.dbTable ?? null,
                          type: "type" in entry ? entry.type : "number",
                          publishes: "derivedValue",
                          stored: entry.stored,
                        },
                      ]
                    : [],
              ),
              ...Object.entries(entity.fieldModel.stored).map(
                ([key, { resultSchema: _resultSchema, ...stored }]) => ({
                  entity: entity.key,
                  key,
                  table: entity.descriptor.dbTable ?? null,
                  type: "text",
                  // Non-list values may publish to the cache without a list column.
                  publishes: stored.publishes,
                  stored,
                }),
              ),
              // Search documents (ADR 0021): the record's own row, its
              // attachments and attached images, plus declared related rows.
              ...(entity.descriptor.searchable === true &&
              typeof entity.descriptor.dbTable === "string"
                ? [
                    {
                      entity: entity.key,
                      key: "searchDocument",
                      table: entity.descriptor.dbTable,
                      type: "text",
                      publishes: "ownTable",
                      stored: {
                        compute: `search.${entity.key}`,
                        rebuildPhase: "search",
                        inputs: [
                          {
                            table: entity.descriptor.dbTable,
                            match: { id: "id" },
                            // Publication bookkeeping cannot change searchable content.
                            except: Object.values(
                              entity.fieldModel.stored,
                            ).flatMap((stored) =>
                              stored.recordSource
                                ? [
                                    stored.recordSource.computedAt,
                                    ...(stored.recordSource.freshAt
                                      ? [stored.recordSource.freshAt]
                                      : []),
                                  ]
                                : [],
                            ),
                          },
                          {
                            table: "EntityAttachment",
                            match: { entityId: "id" },
                            where: { entityKind: entity.key },
                          },
                          {
                            table: "Image",
                            match: { id: "id" },
                            columns: [
                              "deletedAt",
                              "shortcode",
                              "renderStatus",
                              "storageStatus",
                              "detectedContentType",
                              ...(CUTOUT_ELIGIBLE_ENTITY_KINDS.has(entity.key)
                                ? ["useOriginal", "sha256"]
                                : []),
                            ],
                            path: [
                              {
                                table: "EntityAttachment",
                                from: "imageId",
                                to: "entityId",
                                where: { entityKind: entity.key },
                              },
                            ],
                          },
                          ...(CUTOUT_ELIGIBLE_ENTITY_KINDS.has(entity.key) &&
                          entity.imagePolicy.storage !== false
                            ? [
                                {
                                  table: "ImageDerivative",
                                  match: { imageId: "id" },
                                  columns: [
                                    "key",
                                    "status",
                                    "sourceContentHash",
                                    "processorRevision",
                                  ],
                                  where: {
                                    purpose: "transparent",
                                    status: "ready",
                                  },
                                  path: [
                                    {
                                      table: "EntityAttachment",
                                      from: "imageId",
                                      to: "entityId",
                                      where: { entityKind: entity.key },
                                    },
                                  ],
                                },
                              ]
                            : []),
                          ...entity.searchInputs,
                        ],
                      },
                    },
                  ]
                : []),
              // Stored quality (ADR 0021): the record's own row, its waivers and
              // its attachments, plus the declared reads of its evaluator.
              ...(entity.dataQuality && entity.descriptor.dbTable
                ? [
                    {
                      entity: entity.key,
                      key: "dataQuality",
                      table: entity.descriptor.dbTable,
                      type: "number",
                      publishes: "ownTable",
                      stored: {
                        compute: `quality.${entity.key}`,
                        rebuildPhase: "quality",
                        snapshotSource: {
                          table: "QualitySnapshot",
                          value: {
                            rulesVersion: "rulesVersion",
                            checks: "checks",
                          },
                          computedAt: "computedAt",
                        },
                        inputs: [
                          {
                            table: entity.descriptor.dbTable,
                            match: { id: "id" },
                          },
                          {
                            table: "DataException",
                            match: { entityId: "id" },
                            where: { entityKind: entity.key },
                          },
                          {
                            table: "EntityAttachment",
                            match: { entityId: "id" },
                            where: { entityKind: entity.key },
                          },
                          // An attached image's integrity changes the
                          // displayable-image checks of every record it is on.
                          {
                            table: "Image",
                            match: { id: "id" },
                            columns: [
                              "renderStatus",
                              "storageStatus",
                              "detectedContentType",
                              "deletedAt",
                            ],
                            path: [
                              {
                                table: "EntityAttachment",
                                from: "imageId",
                                to: "entityId",
                                where: { entityKind: entity.key },
                              },
                            ],
                          },
                          ...entity.dataQuality.inputs,
                        ],
                      },
                    },
                  ]
                : []),
            ]),
          ),
        },
      ],
      bindings: [
        {
          name: "generatedStoredDerived",
          factory: "hydrateStoredDerived",
          args: [tsReference("storedDerivedPayload")],
        },
      ],
    }),
    artifact(
      "packages/schemas/src/generated/entity-stored-result-schemas.gen.ts",
      {
        imports: [
          typeImport(["StoredResultSchemas"]),
          ...resultEntities.map((entity, index) => {
            const declaration = declarationModules.get(entity.key);
            if (!declaration)
              throw new EntityDeclarationError(
                `${entity.key} has no result schema declaration module.`,
              );
            return {
              from: declaration.path,
              names: [`default as resultDefinition${index}`],
            };
          }),
        ],
        consts: [
          {
            name: "generatedStoredResultSchemas",
            value: Object.fromEntries(
              resultEntities.flatMap((entity, index) =>
                Object.entries(entity.fieldModel.stored).flatMap(
                  ([key, stored]) =>
                    stored.resultSchema
                      ? [
                          [
                            `${entity.key}.${key}`,
                            tsReference(
                              `resultDefinition${index}`,
                              "model",
                              "stored",
                              key,
                              "resultSchema",
                            ),
                          ],
                        ]
                      : [],
                ),
              ),
            ),
            satisfies: "StoredResultSchemas",
          },
        ],
      },
    ),
    artifact("packages/schemas/src/generated/entity-list-fields.gen.ts", {
      imports: [
        {
          from: "../metadata-hydration",
          names: ["hydrateEntityListFields"],
        },
      ],
      consts: [
        {
          name: "listFieldsPayload",
          exported: false,
          value: tsJsonString(listFieldsData),
        },
      ],
      bindings: [
        {
          name: "generatedEntityListFields",
          factory: "hydrateEntityListFields",
          args: [tsReference("listFieldsPayload")],
        },
      ],
      exports: [
        {
          from: "./entity-literal-types.gen",
          typeOnly: true,
          names: ["GeneratedListTermKey"],
        },
        {
          from: "../entity-list-fields-types",
          typeOnly: true,
          names: [
            "GeneratedDerivedValueKey",
            "GeneratedRepositoryRowSetKey",
            "GeneratedListScopeKey",
            "GeneratedListScopeTarget",
            "GeneratedDerivedPredicateKey",
            "GeneratedDerivedPredicateKind",
            "GeneratedHierarchyEntity",
            "GeneratedChainField",
            "GeneratedChainRungKey",
          ],
        },
        {
          from: "../entity-projection-types",
          typeOnly: true,
          names: [
            "GeneratedListField",
            "GeneratedRowSet",
            "GeneratedChainRung",
            "GeneratedInherit",
            "GeneratedGroupChoice",
          ],
        },
      ],
    }),
    artifact("packages/schemas/src/generated/entity-sort.gen.ts", {
      consts: [
        {
          name: "generatedEntitySort",
          value: entitySort,
        },
      ],
      exports: [
        {
          from: "../entity-sort-types",
          typeOnly: true,
          names: ["GeneratedEntitySortField"],
        },
      ],
    }),
    artifact("packages/schemas/src/generated/entity-kernel-facts.gen.ts", {
      imports: [
        {
          from: "../metadata-hydration",
          names: ["hydrateEntityKernelFacts"],
        },
      ],
      consts: [
        {
          name: "kernelFactsPayload",
          value: tsJsonString(kernelFacts),
          exported: false,
        },
      ],
      bindings: [
        {
          name: "entityKernelFacts",
          factory: "hydrateEntityKernelFacts",
          args: [tsReference("kernelFactsPayload")],
        },
      ],
      exports: [
        {
          from: "../entity-projection-types",
          typeOnly: true,
          names: ["EntityKernelAction", "EntityKernelFacts"],
        },
      ],
    }),
    // Keyed by icon name; each entity's glyph loads eagerly with the shell.
    artifact("apps/web/src/entity/generated/entity-icon-data.gen.ts", {
      imports: browserIcons.map((name) => ({
        from: iconImportPath(name),
        names: [iconExportName(name)],
      })),
      consts: [
        {
          name: "ENTITY_ICONS",
          value: Object.fromEntries(
            browserIcons.map((name) => [
              name,
              tsReference(iconExportName(name)),
            ]),
          ),
        },
      ],
    }),
    // Core type and kernel attribute icons load eagerly so cold/embedded surfaces
    // never wait on a chunk; domain-specific attribute icons load per entity.
    (() => {
      const coreAttributeIcons = [
        "agent",
        "automation",
        "boolean",
        "breakdown",
        "choice",
        "created",
        "date",
        "delete",
        "hierarchy",
        "history",
        "identifier",
        "image",
        "inProgress",
        "info",
        "kind",
        "link",
        "money",
        "note",
        "number",
        "person",
        "photos",
        "quality",
        "search",
        "structured",
        "tags",
        "text",
        "valuePresent",
        "warning",
        "work",
      ] as const;
      return artifact(
        "apps/web/src/entity/generated/core-attribute-icons.gen.ts",
        {
          imports: [
            { from: "~/ui/icon", names: ["Icon"], typeOnly: true },
            ...coreAttributeIcons.map((name) => ({
              from: iconImportPath(name),
              names: [iconExportName(name)],
            })),
          ],
          consts: [
            {
              name: "CORE_ATTRIBUTE_ICONS",
              type: "Readonly<Record<string, Icon>>",
              value: Object.fromEntries(
                coreAttributeIcons.map((name) => [
                  name,
                  tsReference(iconExportName(name)),
                ]),
              ),
            },
          ],
        },
      );
    })(),
    // One attribute-icon chunk per entity, loaded in parallel with its metadata slice.
    ...entities.map((entity) => {
      const names = [
        ...new Set([
          ...Object.values(entity.listFields.presentation).flatMap((entry) => [
            entry.icon,
            entry.group.icon,
          ]),
          ...entity.listFields.grouping.map((choice) => choice.icon),
        ]),
      ].sort();
      return artifact(
        `apps/web/src/entity/generated/attribute-icon-data.${entity.key}.gen.ts`,
        {
          imports: [
            { from: "~/ui/icon", names: ["Icon"], typeOnly: true },
            ...names.map((name) => ({
              from: iconImportPath(name),
              names: [iconExportName(name)],
            })),
          ],
          consts: [
            {
              name: "attributeIcons",
              type: "Readonly<Record<string, Icon>>",
              value: Object.fromEntries(
                names.map((name) => [name, tsReference(iconExportName(name))]),
              ),
            },
          ],
        },
      );
    }),
    artifact("apps/web/src/entity/generated/entity-routes.gen.ts", {
      consts: [
        {
          name: "generatedBrowserRoutes",
          value: Object.fromEntries(
            projections.routes.map((entity) => {
              const { basePath, routes } = browserRoutes(entity);
              return [entity.key, { basePath, routes }];
            }),
          ),
        },
        { name: "generatedBrowserCrudEntities", value: browserCrudEntities },
      ],
    }),
    artifact("apps/web/src/server/generated/entity-kernel-entities.gen.ts", {
      consts: [
        { name: "generatedEntityKernelEntities", value: kernelEntityKeys },
        {
          name: "generatedEntityKernelContractCases",
          value: kernelContractCases,
        },

        {
          name: "generatedMcpEntityActionEntities",
          value: Object.fromEntries(
            [
              "get",
              "list",
              "search",
              "create",
              "update",
              "delete",
              "bulkUpdate",
              "merge",
            ].map((action) => [action, mcpEntitiesForAction(action)]),
          ),
        },
        {
          name: "generatedSearchEntityKernelEntities",
          value: entitiesForAction("search"),
        },
        {
          name: "generatedEntityResolveCapabilities",
          value: Object.fromEntries(
            kernelEntities.flatMap((entity) =>
              entity.resolve === null ? [] : [[entity.key, entity.resolve]],
            ),
          ),
        },
        {
          name: "generatedResolveEntityKernelEntities",
          value: entitiesForAction("resolve"),
        },
        {
          name: "generatedMergeEntityKernelEntities",
          value: entitiesForAction("merge"),
        },
      ],
    }),
  ];
};
