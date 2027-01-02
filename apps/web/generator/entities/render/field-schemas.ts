import { CURRENT_MEMBER_FILTER } from "@cubby/schemas/values/filter";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { tsModule, tsReference } from "../../artifacts.ts";
import { entityContractName } from "../contracts.ts";
import { EntityDeclarationError, declarationModules } from "../declarations.ts";
import type {
  CompiledEntity,
  EntityArtifacts,
  EntityField,
  FilterDescriptor,
  SourceRef,
} from "../declarations.ts";

/**
 * Filter fields derived from descriptors flagged `deriveSchema`: the Zod for a
 * filter key is spelled once, next to the column it filters. Enum values come
 * from the model field's read schema (`schemaFromRead`), a named export
 * (`schemaRef`), or the descriptor's static options; ranges expand to the
 * shared min/max or from/to builders.
 */
const compileDerivedFilterSpec = (
  entity: CompiledEntity,
  fields: readonly EntityField[],
) => {
  const refs = new Map<string, { ref: SourceRef; alias: string }>();
  const refAlias = (ref: SourceRef) => {
    const key = `${ref.module}#${ref.export}`;
    const existing = refs.get(key);
    if (existing) return existing.alias;
    const alias = `filterSchema${refs.size}`;
    refs.set(key, { ref, alias });
    return alias;
  };
  const assertReadField = (descriptor: FilterDescriptor) => {
    const index = fields.findIndex(
      (field) => field.key === descriptor.columnId,
    );
    if (index < 0)
      throw new EntityDeclarationError(
        `${entity.key} filter ${descriptor.columnId} has no model field for schemaFromRead.`,
      );
    return descriptor.columnId;
  };
  const entries: [string, Record<string, unknown>][] = [];
  const pushValueEntries = (
    descriptor: FilterDescriptor,
    as?: Readonly<{ name: string; description: string; noValue?: boolean }>,
  ) => {
    const name = as?.name ?? descriptor.field ?? descriptor.columnId;
    const description = as?.description ?? descriptor.schemaDescription;
    const desc = description === null ? {} : { description };
    switch (descriptor.kind) {
      case "text": {
        entries.push([
          name,
          {
            kind: "text",
            ...(descriptor.schemaFromRead
              ? { readKey: assertReadField(descriptor) }
              : descriptor.schemaRef !== null
                ? { schema: tsReference(refAlias(descriptor.schemaRef)) }
                : {}),
            ...desc,
          },
        ]);
        break;
      }
      case "boolean":
        entries.push([name, { kind: "boolean", ...desc }]);
        break;
      case "presence":
        entries.push([name, { kind: "presence", ...desc }]);
        break;
      case "multiselect": {
        entries.push([
          name,
          {
            kind: "multiselect",
            ...(descriptor.schemaFromRead
              ? { readKey: assertReadField(descriptor) }
              : descriptor.schemaRef !== null
                ? { schema: tsReference(refAlias(descriptor.schemaRef)) }
                : descriptor.options !== null
                  ? {
                      options: descriptor.options.map((option) => option.value),
                    }
                  : {}),
            ...(as?.noValue ? { noValue: true } : {}),
            ...desc,
          },
        ]);
        break;
      }
      case "range": {
        const range = descriptor.range;
        if (range === null)
          throw new EntityDeclarationError(
            `${entity.key} filter ${descriptor.columnId} range was not resolved.`,
          );
        if (range.kind === "date") {
          entries.push(
            [
              `${name}From`,
              {
                kind: "dateBound",
                ...(range.describe
                  ? { description: range.describe.lower }
                  : {}),
              },
            ],
            [
              `${name}To`,
              {
                kind: "dateBound",
                ...(range.describe
                  ? { description: range.describe.upper }
                  : {}),
              },
            ],
          );
        } else {
          const flags = {
            ...(range.int ? { int: true } : {}),
            ...(range.nonnegative ? { nonnegative: true } : {}),
          };
          entries.push(
            [
              `${name}Min`,
              {
                kind: "numericBound",
                ...flags,
                ...(range.describe
                  ? { description: range.describe.lower }
                  : {}),
              },
            ],
            [
              `${name}Max`,
              {
                kind: "numericBound",
                ...flags,
                ...(range.describe
                  ? { description: range.describe.upper }
                  : {}),
              },
            ],
          );
        }
        // A range's declared Any value / No value key rides beside its bounds.
        if (descriptor.wire.kind === "range" && descriptor.wire.presence) {
          entries.push([descriptor.wire.presence, { kind: "presence" }]);
        }
        break;
      }
      // The referenced entity's branded shortcode — never the field's
      // read schema, which is nullable for an optional foreign key.
      case "idMulti": {
        const target = descriptor.brandRef?.entity;
        if (target === undefined)
          throw new EntityDeclarationError(
            `${entity.key} filter ${descriptor.columnId} derives an id schema without brandRef.`,
          );
        // `@me` (declared `currentMember`) and declared sentinels are
        // public tokens beside the shortcodes.
        const tokens = [
          ...(as?.noValue ? [FILTER_NONE] : []),
          ...(descriptor.currentMember ? [CURRENT_MEMBER_FILTER] : []),
          ...(descriptor.sentinels ?? []).map(({ value }) => value),
        ];
        entries.push([
          name,
          {
            kind: "idMulti",
            target,
            ...(tokens.length > 0 ? { tokens } : {}),
            ...desc,
          },
        ]);
        break;
      }
    }
  };

  for (const descriptor of entity.filterDescriptors) {
    // A compiled filter's generated keys reach its schema even when the value
    // key is hand-written.
    if (!(
      descriptor.deriveSchema ||
      descriptor.stored !== null ||
      descriptor.anyOf !== null ||
      descriptor.derived !== null
    ))
      continue;
    if (descriptor.deriveSchema) pushValueEntries(descriptor);
    if (descriptor.nullable !== null) {
      entries.push([
        descriptor.nullable.field,
        {
          kind: "presence",
          description: "has/none, ORed with picked values",
        },
      ]);
    }
    if (descriptor.match !== null) {
      entries.push([descriptor.match.field, { kind: "match" }]);
    }
    // Nullable Exclude keys add one reserved missing-value token.
    if (descriptor.exclude !== null) {
      pushValueEntries(descriptor, {
        name: descriptor.exclude.field,
        noValue: descriptor.nullable !== null,
        description:
          descriptor.nullable !== null
            ? `Exclude any listed value; ${FILTER_NONE} excludes records matching the missing-value predicate`
            : "Exclude any listed value; keep rows with no value",
      });
    }
  }

  return {
    imports: [...refs.values()].map(({ ref, alias }) => ({
      from: ref.module,
      names: [`${ref.export} as ${alias}`],
    })),
    spec: Object.fromEntries(entries),
  };
};

export const renderFieldSchemaArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const fieldByKey = (entity: CompiledEntity, key: string) => {
    const field = entity.fieldModel.fields.find(
      (candidate) => candidate.key === key,
    );
    if (field === undefined)
      throw new EntityDeclarationError(
        `${entity.key}.model is missing field ${key}.`,
      );
    return field;
  };
  const validationComplete = (
    entity: CompiledEntity,
    mode: "create" | "update" | "read",
    keys: readonly string[],
  ) => keys.every((key) => fieldByKey(entity, key).validation[mode] !== null);

  return entities.flatMap((entity) => {
    if (entity.contract === null) return [];
    const { fieldModel } = entity;
    if (
      fieldModel.create.length +
        fieldModel.update.length +
        fieldModel.output.length ===
      0
    )
      return [];
    for (const [mode, keys] of [
      ["create", fieldModel.create],
      ["update", fieldModel.update],
      ["read", fieldModel.output],
    ] as const)
      if (!validationComplete(entity, mode, keys))
        throw new EntityDeclarationError(
          `${entity.key}.${mode} roster has missing schemas.`,
        );
    const declaration = declarationModules.get(entity.key);
    if (!declaration)
      throw new EntityDeclarationError(
        `${entity.key} has no declaration module.`,
      );
    const prefix = `generated${entity.inspector.singular.replaceAll(" ", "")}`;
    const filterFields = compileDerivedFilterSpec(entity, fieldModel.fields);
    const name = entityContractName(entity.key);
    const pascal = `${name[0]?.toUpperCase()}${name.slice(1)}`;
    const hasCreate = fieldModel.create.length > 0;
    const hasUpdate = fieldModel.update.length > 0;
    // Domain write refinements keep their declared owner; only ordinary
    // contracts publish standard write input types under entity-contracts.
    const ordinaryInput = (operation: "create" | "update") =>
      entity.contract?.[operation]?.module ===
      `@cubby/schemas/entity-contracts/${entity.key}`;
    const ordinaryCreate = hasCreate && ordinaryInput("create");
    const ordinaryUpdate = hasUpdate && ordinaryInput("update");
    const hasUpdateInputType = ordinaryUpdate && entity.shortcode !== null;
    const mergeFactory = entity.filterAudit
      ? "mergeAuditFilterFields"
      : "mergeFilterFields";

    const rawSpecs = [
      { val: `${name}RawOut`, type: `${pascal}RawOut`, prop: "output" },
      {
        val: `${name}RawListItemOut`,
        type: `${pascal}RawListItemOut`,
        prop: "list",
      },
      {
        val: `${name}RawDetailOut`,
        type: `${pascal}RawDetailOut`,
        prop: "detail",
      },
    ] as const;

    const contractConsts = rawSpecs.map((spec) => ({
      name: spec.val,
      value: tsReference("definition", "readSchemas", spec.prop),
    }));
    const contractTypes = [
      ...rawSpecs.map((spec) => ({
        name: spec.type,
        target: `SchemaOutput<typeof ${spec.val}>`,
      })),
      ...(ordinaryCreate
        ? [
            {
              name: `${pascal}CreateInput`,
              target: `SchemaOutput<typeof ${name}CreateInput>`,
            },
          ]
        : []),
      ...(ordinaryUpdate
        ? [
            {
              name: `${pascal}UpdateData`,
              target: `SchemaOutput<typeof ${name}UpdateData>`,
            },
          ]
        : []),
      ...(hasUpdateInputType
        ? [
            {
              name: `${pascal}UpdateInput`,
              target: `UpdateInput<${JSON.stringify(entity.key)}, typeof ${name}UpdateData>`,
            },
          ]
        : []),
    ];

    const wantWrites = hasCreate || hasUpdate;
    const contractBindings = [
      ...(hasCreate
        ? [
            {
              name: `${name}CreateInput`,
              factory: "objectSchema",
              args: [tsReference(`${prefix}FieldSchemas`, "create")],
            },
          ]
        : []),
      ...(hasUpdate
        ? [
            {
              name: `${name}UpdateData`,
              factory: "objectSchema",
              args: [tsReference(`${prefix}FieldSchemas`, "update")],
            },
          ]
        : []),
      {
        name: `${name}FilterFields`,
        factory: mergeFactory,
        args: [
          tsReference("relatedFilterFieldsByEntity", entity.key),
          tsReference(`${prefix}FilterFields`),
        ],
      },
    ];

    const helperNames = [mergeFactory, ...(wantWrites ? ["objectSchema"] : [])];
    const fieldSchemaImportNames = [
      `${prefix}FilterFields`,
      ...(wantWrites ? [`${prefix}FieldSchemas`] : []),
    ];

    return [
      {
        relativePath: `packages/schemas/src/generated/entity-contracts.${entity.key}.gen.ts`,
        source: tsModule({
          imports: [
            { from: declaration.path, default: "definition" },
            {
              from: "../entity-contract-helpers",
              names: helperNames,
            },
            {
              from: "../entity-contract-helpers",
              typeOnly: true,
              names: [
                "SchemaOutput",
                ...(hasUpdateInputType ? ["UpdateInput"] : []),
              ],
            },
            {
              from: `./entity-field-schemas.${entity.key}.gen`,
              names: fieldSchemaImportNames,
            },
            {
              from: "./related-view-filters.gen",
              names: ["relatedFilterFieldsByEntity"],
            },
          ],
          consts: contractConsts,
          bindings: contractBindings,
          types: contractTypes,
        }),
      },
      {
        relativePath: `packages/schemas/src/generated/entity-field-schemas.${entity.key}.gen.ts`,
        source: tsModule({
          imports: [
            { from: declaration.path, default: "definition" },
            {
              from: "../entity-definitions/definition",
              names: ["fieldSchemasOf"],
            },
            {
              from: "../entity-contract-helpers",
              names: ["compileDerivedFilterFields"],
            },
            ...filterFields.imports,
          ],
          consts: [
            {
              name: "filterFieldSpec",
              exported: false,
              value: filterFields.spec,
            },
          ],
          bindings: [
            {
              name: `${prefix}FieldSchemas`,
              exported: wantWrites,
              factory: "fieldSchemasOf",
              args: [tsReference("definition")],
            },
            {
              name: `${prefix}FilterFields`,
              factory: "compileDerivedFilterFields",
              args: [
                tsReference(`${prefix}FieldSchemas`),
                tsReference("filterFieldSpec"),
              ],
            },
          ],
          exports: declaration.enumExports.length
            ? [{ from: declaration.path, names: declaration.enumExports }]
            : [],
        }),
      },
    ];
  });
};
