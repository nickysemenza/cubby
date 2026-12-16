import { enumIconSchema, enumRoles } from "@cubby/schemas/values/enum-palette";
import { z } from "zod";
import { recordStage as kernelStage } from "../../field-provenance";
import { relatedRecordSignalSchema } from "../../related-record-signals";
import { orNull, type SchemaPrimitives } from "./primitives";

export const buildStorageFilterSchemas = (p: SchemaPrimitives) => {
  const { nonEmptyString, bool, optText, sourceRefMetadataSchema } = p;

  const entityFilterDescriptorMetadataSchema = z.strictObject({
    columnId: nonEmptyString(),
    field: optText(),
    urlKey: optText(),
    /** A reference filter's independent descendant-mode parameter. */
    subtreeParam: nonEmptyString().optional(),
    kind: nonEmptyString(),
    placeholder: nonEmptyString(),
    options: z
      .array(
        z.strictObject({
          value: nonEmptyString(),
          label: nonEmptyString(),
          meta: bool().optional(),
          color: nonEmptyString().optional(),
          role: z.enum(enumRoles).optional(),
          /** A state roster's stage word; filters carry it with the option. */
          stage: kernelStage.optional(),
          glyph: enumIconSchema.optional(),
          /**
           * The filter fields this preset sets on a `range` descriptor
           * (`{ costMin: 500 }`); the generator turns the roster into the
           * descriptor's expander. Dynamic presets (today-relative dates,
           * open-ended counts) keep an `expandRef`.
           */
          expand: z
            .record(
              nonEmptyString(),
              z.union([z.string(), z.number(), z.boolean()]),
            )
            .optional(),
        }),
      )
      .nullable()
      .optional(),
    optionsRef: sourceRefMetadataSchema.nullable().optional(),
    optionsKey: optText(),
    /** Restricts a record roster to targets witnessed by this declared relation. */
    optionSource: z
      .strictObject({
        kind: z.literal("relation"),
        relationKey: nonEmptyString(),
      })
      .optional(),
    label: optText(),
    schemaDescription: optText(),
    deriveSchema: bool().optional(),
    schemaFromRead: bool().optional(),
    brandRef: z
      .strictObject({
        entity: nonEmptyString(),
        optionsKind: z
          .enum([
            "locationWithInventory",
            "ingredientWithProduct",
            "locationIdentityProduct",
          ])
          .optional(),
      })
      .nullable()
      .optional(),
    expandRef: sourceRefMetadataSchema.nullable().optional(),
    /** A named schema for select/multiselect values (an enum export). */
    schemaRef: sourceRefMetadataSchema.nullable().optional(),
    /**
     * The filter is the standard predicate over a stored column, so the
     * repository composes it from the declaration. A value filter that
     * derives its schema and whose `columnId` names a stored field gets
     * this binding without declaring it; declare it only for the object
     * form: `columns` names the stored field when the descriptor id is
     * virtual, `array` marks a multiselect over a `text-array` column
     * (overlap, not membership). A text filter declares `anyOf` instead.
     */
    stored: z
      .union([
        bool(),
        z.strictObject({
          columns: z.array(nonEmptyString()).min(1).optional(),
          array: bool().optional(),
        }),
      ])
      .optional(),
    /**
     * A text filter that matches when any of these list fields does: a
     * stored model field (its effective value when inherited, a `text[]`
     * field by element) or a `model.derived` key (a `via` path, to-many as
     * `EXISTS`, or a `type: "text"` value).
     */
    anyOf: z
      .array(
        nonEmptyString().regex(
          /^[A-Za-z_][A-Za-z0-9_]*$/,
          "must be an identifier",
        ),
      )
      .min(1)
      .optional(),
    /**
     * The filter compiles through a `model.derived` entry (a related path, a
     * repository value, or a declared predicate). An unbound value filter
     * binds to the entry keyed by its `columnId` without declaring it.
     * `true` names that entry where the inferred stored binding would win
     * (a stored field shares the key); a string names another entry when
     * the column's own key already orders by a different value.
     */
    derived: z
      .union([
        z.literal(true),
        nonEmptyString().regex(
          /^[A-Za-z_][A-Za-z0-9_]*$/,
          "must be an identifier",
        ),
      ])
      .optional(),
    /**
     * A text filter's term expander, an entry of the server's
     * `listTermExpanders`: the trimmed input becomes the terms the filter
     * ORs as contains-matches (a barcode in its other encodings).
     */
    terms: nonEmptyString().optional(),
    /** Range bounds; `kind` is inferred from the model field when omitted. */
    range: z
      .strictObject({
        kind: z.enum(["number", "date"]).optional(),
        int: bool().optional(),
        nonnegative: bool().optional(),
        /** MCP prose for the two bounds the range derives. */
        describe: z
          .strictObject({ lower: nonEmptyString(), upper: nonEmptyString() })
          .optional(),
      })
      .nullable()
      .optional(),
    /**
     * The Any value / No value request key of a hand-written value filter.
     * A compiled (`stored`/`derived`) filter over a nullable field gets it
     * generated (`<columnId>PresenceFilter`) and never declares it.
     */
    nullable: z
      .strictObject({ field: nonEmptyString(), label: nonEmptyString() })
      .nullable()
      .optional(),
    /**
     * A Ledger Party filter that also accepts `@me`, the signed-in member
     * (ADR 0018). Clients offer it as "Me"; the entity kernel resolves it.
     */
    currentMember: z.literal(true).optional(),
    /**
     * A declared exception to any-of: the filter accepts one value, and
     * `reason` says why (Email's scope record anchors `linkState`).
     * Clients pick one record. Filters naming the same `group` share that
     * one value: picking one clears the rest.
     */
    singleValue: z
      .strictObject({
        reason: nonEmptyString(),
        group: nonEmptyString().optional(),
      })
      .optional(),
    /**
     * Named states an `idMulti` filter accepts beside entity codes (an
     * Owner filter's `@household`). Clients offer each as a meta option;
     * the derived schema accepts each literal; the repository owns meaning.
     */
    sentinels: z
      .array(
        z.strictObject({ value: nonEmptyString(), label: nonEmptyString() }),
      )
      .min(1)
      .nullable()
      .optional(),
    /**
     * The list-route query parameter(s) the filter binds to. Compiled as
     * `field ?? columnId` (a range as `<columnId>From/To`); declared only
     * where the hand-written filter schema diverges from that rule.
     */
    wire: z
      .union([
        z.strictObject({ kind: z.literal("param"), name: nonEmptyString() }),
        z.strictObject({
          kind: z.literal("range"),
          from: nonEmptyString(),
          to: nonEmptyString(),
          presence: nonEmptyString().optional(),
        }),
      ])
      .nullable()
      .optional(),
  });

  /**
   * Everything about an entity's own table beyond its model columns, so the
   * generator emits canonical Drizzle `pgTable` definitions separately from
   * `relations()` (`generated/entity-table-definitions.gen.ts` and
   * `generated/entity-tables.gen.ts`). SQL strings
   * name columns as `{columnKey}`; the generator binds each to the table's
   * column (`${table.columnKey}`), so Drizzle renders them exactly as a
   * hand-written `sql` template would.
   *
   * Derived, never declared: the whole-table shortcode unique index, the
   * identity FK to `Entity(id, shortcode)`, and a `<Table>_<column>_idx` index
   * on every reference column that no declared full (non-partial) index
   * leads with (opt out with `unindexedReferences`).
   */
  const entityTableColumnMetadataSchema = z.strictObject({
    key: nonEmptyString(),
    kind: z.enum([
      "text",
      "text-array",
      "identifier",
      "integer",
      "timestamp",
      "timestamptz",
      "json",
    ]),
    notNull: z.literal(true).optional(),
    defaultValue: nonEmptyString().optional(),
    /** An entity key, declared child-table export, or `user`. */
    reference: nonEmptyString().optional(),
    /** The TypeScript type the column is narrowed to (`$type<T>()`). */
    type: sourceRefMetadataSchema.optional(),
  });

  const entityTableIndexMetadataSchema = z.union([
    /** `<Table>_<column>_gin_idx`: a trigram GIN index for ILIKE search. */
    z.strictObject({ trigram: nonEmptyString() }),
    z.strictObject({
      /** Defaults to `<Table>_<columns>_key` (unique) or `_idx`. */
      name: nonEmptyString().optional(),
      on: z
        .array(
          z.union([
            nonEmptyString().transform((column) => ({ column, desc: false })),
            z.strictObject({ column: nonEmptyString(), desc: z.literal(true) }),
            z.strictObject({ sql: nonEmptyString() }),
          ]),
        )
        .min(1),
      unique: z.literal(true).optional(),
      using: z.literal("gin").optional(),
      fastupdate: z.literal(false).optional(),
      where: nonEmptyString().optional(),
    }),
  ]);

  const entityTableCheckMetadataSchema = z.union([
    z.strictObject({ name: nonEmptyString(), sql: nonEmptyString() }),
    /**
     * `<Table>_<column>_check`: the column stays inside a closed value set.
     * Values default to the field's declared read enum. A CHECK already
     * admits NULL, so `nullClause` (a leading `col IS NULL OR`) and `bare`
     * (unqualified `"col"` rather than `"Table"."col"`) change only the
     * constraint's text — which Drizzle's snapshot compares, so existing
     * constraints keep the spelling they were created with.
     */
    z.strictObject({
      name: nonEmptyString().optional(),
      column: nonEmptyString(),
      values: z.array(nonEmptyString()).min(1).optional(),
      nullClause: z.literal(true).optional(),
      bare: z.literal(true).optional(),
    }),
  ]);

  /**
   * Drizzle relational-query relations, keyed by the name `with: {}` uses.
   * A string is a reference column: `one()` to the entity it references.
   * Targets name Drizzle table exports (`recipeSection`, `inventoryEntry`).
   */
  const entityTableRelationMetadataSchema = z.union([
    nonEmptyString().transform((field) => ({
      field,
      relationName: undefined,
    })),
    z.strictObject({ field: nonEmptyString(), relationName: nonEmptyString() }),
    z.strictObject({
      one: nonEmptyString(),
      field: nonEmptyString().optional(),
      references: nonEmptyString().optional(),
    }),
    z.strictObject({
      many: nonEmptyString(),
      relationName: nonEmptyString().optional(),
    }),
  ]);

  const tableIdentifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
  const foreignKeyActionSchema = z.enum([
    "cascade",
    "restrict",
    "no action",
    "set null",
    "set default",
  ]);
  const entityTableForeignKeySchema = z.strictObject({
    name: tableIdentifier,
    columns: z.array(tableIdentifier).min(1),
    table: tableIdentifier,
    references: z.array(tableIdentifier).min(1),
    onDelete: foreignKeyActionSchema.optional(),
    onUpdate: foreignKeyActionSchema.optional(),
  });

  const entityTableStorageMetadataSchema = z.strictObject({
    /** Operational columns no model field declares. */
    columns: z.array(entityTableColumnMetadataSchema).optional().default([]),
    indexes: z.array(entityTableIndexMetadataSchema).optional().default([]),
    checks: z.array(entityTableCheckMetadataSchema).optional().default([]),
    foreignKeys: z.array(entityTableForeignKeySchema).optional().default([]),
    uniqueKeys: z
      .array(
        z.strictObject({
          name: z.string().min(1),
          columns: z.array(z.string().min(1)).min(1),
        }),
      )
      .optional()
      .default([]),
    /** Reference column key → why it has no index of its own. */
    unindexedReferences: z
      .record(nonEmptyString(), nonEmptyString())
      .optional()
      .default({}),
    relations: z
      .record(nonEmptyString(), entityTableRelationMetadataSchema)
      .optional()
      .default({}),
  });

  const documentSearchPorts = {
    read: null,
    projection: {
      module: "~/server/generic/search/repo/search-document",
      export: "refreshSearchDocument",
    },
  };

  const entityExtensionsMetadataSchema = z.strictObject({
    relatednessSignals: z.array(relatedRecordSignalSchema).default([]),
    ports: z.strictObject({
      repository: orNull(sourceRefMetadataSchema),
      reports: orNull(sourceRefMetadataSchema),
      /** Pure final projection over selected envelopes and already loaded facts. */
      fieldEnvelope: orNull(
        sourceRefMetadataSchema.extend({
          dependencies: z
            .record(nonEmptyString(), z.array(nonEmptyString()))
            .default({}),
        }),
      ),
      references: z
        .strictObject({
          label: sourceRefMetadataSchema.nullable(),
          resolver: sourceRefMetadataSchema.nullable(),
        })
        .optional()
        .default({
          label: { module: "~/entity/entities", export: "entityLabel" },
          resolver: {
            module: "~/server/generic/shortcode/repo/shortcode-resolver",
            export: "resolveLiveShortcode",
          },
        }),
      filters: sourceRefMetadataSchema.nullable().optional().default({
        module: "~/entity/filter-manifest",
        export: "getEntityFilters",
      }),
      search: z
        .union([
          z.literal("document").transform(() => documentSearchPorts),
          z.strictObject({
            read: orNull(sourceRefMetadataSchema),
            projection: sourceRefMetadataSchema.nullable(),
          }),
        ])
        .optional()
        .default({
          read: null,
          projection: null,
        }),
      /** `(context, input) => EntityTimelineOut` for `capabilities.timeline: "custom"`. */
      timeline: orNull(sourceRefMetadataSchema),
    }),
  });

  /**
   * The compiler imports executable literals, so this schema covers every
   * stable declaration section before semantic cross-entity validation. The
   * relation, filter, and contract contents stay opaque here because their
   * diagnostic-rich semantic validation depends on the whole catalog.
   */

  return {
    entityFilterDescriptorMetadataSchema,
    entityTableStorageMetadataSchema,
    entityExtensionsMetadataSchema,
  };
};
