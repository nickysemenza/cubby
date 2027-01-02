import {
  colorTokenSchema,
  enumIconSchema,
  enumRoles,
} from "@cubby/schemas/values/enum-palette";
import { z } from "zod";
import { plainDate } from "../../base-entity";
import {
  moneySummaryKind,
  recordStage as kernelStage,
} from "../../field-provenance";
import { sortDirection } from "../../pagination";
import {
  columnPrioritiesList as COLUMN_PRIORITIES,
  columnWidthsList as columnWidths,
  displayFormatsList as displayFormats,
  entityFieldControlKinds,
  entityFieldKinds,
  entityPhasesList as ENTITY_PHASES,
  entityStorageDefaultKindsList as entityStorageDefaultKinds,
  flag,
  orNull,
  type EntityFieldKind,
  type SchemaPrimitives,
} from "./primitives";

const unwrapZod = (schema: z.ZodType): z.ZodType => {
  let current: z.ZodType = schema;
  while (true) {
    if (
      current instanceof z.ZodOptional ||
      current instanceof z.ZodNullable ||
      current instanceof z.ZodDefault
    ) {
      current = current.unwrap() as z.ZodType;
    } else if (current instanceof z.ZodPipe) {
      current = current._zod.def.in as z.ZodType;
    } else {
      return current;
    }
  }
};

/** Inspect the Zod AST for nullability (never `safeParse(null)`, which false-positives `z.coerce.date()`). */
const isZodNullable = (schema: z.ZodType): boolean => {
  let current: z.ZodType = schema;
  while (true) {
    if (current instanceof z.ZodNullable) return true;
    if (current instanceof z.ZodOptional || current instanceof z.ZodDefault) {
      current = current.unwrap() as z.ZodType;
    } else if (current instanceof z.ZodUnion) {
      return current.options.some(
        (opt) => opt instanceof z.ZodNull || isZodNullable(opt as z.ZodType),
      );
    } else if (current instanceof z.ZodPipe) {
      current = current._zod.def.in as z.ZodType;
    } else {
      return false;
    }
  }
};

const inferFieldKind = (field: {
  reference: unknown;
  dateRange: unknown;
  column?: true | { specialized?: string | null };
  validation: { read: z.ZodType | null };
}): EntityFieldKind => {
  if (field.reference !== null) return "identifier";
  if (field.dateRange !== null) return "dateRange";
  if (typeof field.column === "object" && field.column !== null) {
    const spec = field.column.specialized;
    if (
      spec === "minor-unit-money" ||
      spec === "bigint" ||
      spec === "double-precision"
    )
      return "number";
    if (spec === "text-array") return "text-array";
  }
  const read = field.validation.read;
  if (!read)
    throw new Error("Field without validation.read must declare kind.");
  const inner = unwrapZod(read);
  if (inner === plainDate) return "date";
  const def = (inner as unknown as { _zod?: { def?: Record<string, unknown> } })
    ._zod?.def;
  const type = def?.type;
  if (type === "boolean") return "boolean";
  if (type === "number") return "number";
  if (type === "enum") return "enum";
  if (type === "date") return "timestamp";
  if (type === "lazy") return "json";
  if (type === "array") {
    const elemType = (
      def?.element as { _zod?: { def?: { type?: string } } } | undefined
    )?._zod?.def?.type;
    return elemType === "string" ? "text-array" : "json";
  }
  if (
    type === "object" ||
    type === "record" ||
    type === "union" ||
    type === "discriminatedUnion"
  )
    return "json";
  if (type === "string") {
    if (def?.format === "date") return "date";
    if (def?.format === "datetime") return "timestamp";
    const checks =
      (def?.checks as Array<{ _zod?: { def?: { format?: string } } }>) ?? [];
    for (const check of checks) {
      if (check?._zod?.def?.format === "date") return "date";
      if (check?._zod?.def?.format === "datetime") return "timestamp";
    }
    return "text";
  }
  throw new Error(`Cannot infer kind from Zod type ${String(type)}.`);
};

const defaultControlForField = (
  kind: EntityFieldKind,
  reference: { multiple: boolean } | null,
  column?: true | { specialized?: string | null },
): {
  kind: (typeof entityFieldControlKinds)[number];
  renderer: string | null;
} => {
  if (reference && !reference.multiple)
    return { kind: "specialized", renderer: "entity-select" };
  if (kind === "enum") return { kind: "select", renderer: null };
  if (kind === "boolean") return { kind: "checkbox", renderer: null };
  if (kind === "date") return { kind: "date", renderer: null };
  if (kind === "dateRange") return { kind: "dateRange", renderer: null };
  if (kind === "text-array")
    return { kind: "specialized", renderer: "tag-list" };
  if (kind === "number") {
    return typeof column === "object" &&
      column !== null &&
      column.specialized === "minor-unit-money"
      ? { kind: "number", renderer: "money" }
      : { kind: "number", renderer: null };
  }
  return { kind: "text", renderer: null };
};

export const buildFieldModelSchemas = <InlineFilter = unknown>(
  p: SchemaPrimitives,
) => {
  const {
    declaredZodSchema,
    nonEmptyString,
    bool,
    optText,
    list,
    sourceRefMetadataSchema,
    derivedKey,
  } = p;

  const entityFieldValidationMetadataSchema = z.strictObject({
    read: orNull(declaredZodSchema),
    publicRead: declaredZodSchema.optional(),
    create: orNull(declaredZodSchema),
    update: orNull(declaredZodSchema),
  });

  const entityFieldReferenceMetadataSchema = z.strictObject({
    entity: nonEmptyString(),
    multiple: flag(false),
    /**
     * Values from the owning record that constrain a dependent reference
     * picker.  `sourceField` is read from the editor form and `targetField`
     * is the corresponding field/filter on the referenced entity.
     */
    scope: z
      .array(
        z.strictObject({
          sourceField: nonEmptyString(),
          targetField: nonEmptyString(),
        }),
      )
      .optional()
      .default([]),
    filters: z
      .array(
        z.strictObject({
          field: nonEmptyString(),
          values: z.array(nonEmptyString()).min(1),
        }),
      )
      .optional()
      .default([]),
  });

  /** Option facts shared by select controls and display rosters. */
  const enumOptionStateFields = {
    /** The state phase this option places its record in; see `ENTITY_PHASES`. */
    phase: z.enum(ENTITY_PHASES).optional(),
    /** The stage word a state option draws as (ADR 0029 section 10); `StateBadge` never reads colour. */
    stage: kernelStage.optional(),
    /** What choosing a kind does, shown where the record explains its kind. */
    explanation: z
      .strictObject({
        targets: nonEmptyString(),
        exclusions: nonEmptyString(),
        effects: nonEmptyString(),
        dependencies: nonEmptyString(),
        cost: nonEmptyString(),
        recovery: nonEmptyString(),
      })
      .optional(),
  };

  const entityFieldControlObjectSchema = z.strictObject({
    kind: z.enum(entityFieldControlKinds).optional(),
    renderer: orNull(nonEmptyString()),
    options: orNull(
      z.array(
        z.strictObject({
          value: nonEmptyString(),
          label: nonEmptyString(),
          /** What choosing this option means, shown where it is displayed. */
          description: nonEmptyString().optional(),
          /** Named design token; compilation emits the client color. */
          color: colorTokenSchema.optional(),
          /** Contextual glyph, or the explicitly selected status tone's default. */
          glyph: enumIconSchema.optional(),
          /** Explicit option role, otherwise the declared roster role. */
          role: z.enum(enumRoles).optional(),
          /** The expected value native rows leave unsaid; one per roster. */
          quiet: z.literal(true).optional(),
          /** A terminal value (a task's Done): the record's work is over, so a passed
           * deadline no longer reads as overdue. */
          closed: z.literal(true).optional(),
          ...enumOptionStateFields,
        }),
      ),
    ),
    /** A short field the generic editor pairs with the next consecutive
     * `"half"` field on one row (`SideBySideFields`), instead of the
     * default full-width control. */
    width: orNull(z.literal("half")),
    /** Editor placeholder text, generic-editor only. */
    placeholder: orNull(nonEmptyString()),
    /**
     * A create-only initial value the generic editor uses at draft time
     * instead of the field's record/schema default: `"today"` (the
     * household's local calendar date) or a literal `{ value }`.
     */
    initial: orNull(
      z.union([
        z.literal("today"),
        z.strictObject({
          value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
        }),
      ]),
    ),
    /**
     * Whether the editor refuses a blank value. `null` derives it from the
     * create schema (required there means required here); `true` requires
     * a value the schema merely allows (a brandName); `false` exempts a
     * value the schema requires but a more specific validator reports.
     */
    required: orNull(bool()),
    /**
     * A field whose value the decision tier infers from the named
     * sibling fields (`basis`, model field keys of the same entity).
     * Defaults to `apply: "review"`; only an explicit `apply: "auto"`
     * auto-fills it while untouched in create mode or writes it in the
     * background, and any proposal can be applied explicitly.
     *
     * `mode: "fill"` (default) proposes a value for an enum, singular
     * reference, or nullable text target. `mode: "prune"` targets a
     * text-array and proposes *removals* — entries that restate sibling
     * fields; the target itself is then an implicit basis (its current
     * entries are the thing being judged), which the compiler allows only
     * for prune.
     */
    suggest: orNull(
      z.strictObject({
        basis: z.array(nonEmptyString()).min(1),
        backedBy: z
          .array(
            z.union([
              z.strictObject({ column: nonEmptyString() }),
              z.strictObject({
                entity: nonEmptyString(),
                column: nonEmptyString(),
                via: nonEmptyString(),
              }),
            ]),
          )
          .optional(),
        rules: z.array(nonEmptyString()).optional(),
        allowNone: flag(false),
        mode: z.enum(["fill", "prune"]).optional().default("fill"),
        /**
         * Who decides once Cubby is confident. `review` (default): it waits
         * in the queue for a member. `offer`: it waits as the picker's guess
         * and is never written automatically. `auto`: Cubby saves it.
         */
        apply: z.enum(["auto", "review", "offer"]).optional().default("review"),
        /**
         * Other records inherit this value, so Cubby fills it when empty
         * but never replaces its own earlier value: one flip would move
         * every inheriting record at once.
         */
        fillOnly: flag(false),
        /**
         * A stored value that records no decision, such as a required
         * enum's placeholder default. Cubby treats it as empty when it
         * decides whether the field is open to automatic fill.
         */
        undecided: nonEmptyString().optional(),
        /**
         * Saved-record spending review: the proposal carries an evidence
         * fingerprint and applies through the fenced finance writer.
         * `finance` reviews a Purchase/Expense category from its lines;
         * `vendor` reviews a Vendor's defaults from its purchases.
         */
        financeReview: z
          .strictObject({ context: z.enum(["finance", "vendor"]) })
          .optional(),
      }),
    ),
  });

  const entityFieldControlMetadataSchema = z.union([
    z.literal(true),
    entityFieldControlObjectSchema,
  ]);

  const entityFieldDisplayMetadataSchema = z
    .strictObject({
      list: bool().optional(),
      detail: bool().optional(),
      columnId: orNull(nonEmptyString()),
      standard: orNull(z.enum(["name", "image"])),
      /**
       * Orders generated list columns independently of model order (which
       * also drives form field order, so it cannot be re-sequenced). Ordered
       * columns come first, ascending; the rest keep model order.
       */
      listOrder: orNull(z.number().int().nonnegative()),
      /**
       * List column width bucket; the shared table maps it to a class and the
       * Mac table to a width range. `xl` is for long prose such as notes.
       */
      width: orNull(z.enum(columnWidths)),
      /** Native list column budget; see `COLUMN_PRIORITIES`. */
      priority: orNull(z.enum(COLUMN_PRIORITIES)),
      /**
       * Where a field with no flat read key (`readKey: null`) is read
       * from on a list or detail row: a dotted path with `[n]` indexing and
       * an optional `[]` projection over an array (`quantityLedger.locationCount`,
       * `sourceRefs[].source`, `category.path[0].name`).
       */
      readPath: orNull(nonEmptyString()),
      /** Additional canonical envelopes consumed by the list renderer. */
      readFields: z.array(nonEmptyString()).optional(),
      /**
       * Where a list row carries the human-readable text of this field's
       * value, in `readPath`'s grammar (a `[]` projection joins its strings
       * with ", "). A server-composed figure (`quantityLedger.expectedLabel`)
       * or the display name of a reference (`recipes[].recipe.name`): clients
       * print it instead of re-deriving the figure, so a computed cell has one
       * rule. The field's own value stays the sort and filter value.
       */
      labelPath: orNull(nonEmptyString()),
      /** An explained absence may be Unknown rather than an undifferentiated dash. */
      emptyLabel: orNull(nonEmptyString()),
      /**
       * Where the detail record carries this field's human-readable text, in
       * `readPath`'s grammar: the detail-surface twin of `labelPath` for a
       * structured value whose list cell stays a count or a chip (the text may
       * span lines). Clients print it instead of re-deriving the sentence from
       * the structure.
       */
      detailLabelPath: orNull(nonEmptyString()),
      /**
       * Where the detail record carries a list of display items
       * (`displayItems`: a record each, or plain text) the field shows as rows,
       * each linking to its record when it names one. The server composes the
       * titles and figures, so a client draws a reference list without
       * restating the structure.
       */
      itemsPath: orNull(nonEmptyString()),
      /** List cell formatter chosen by the shared column compiler. */
      format: orNull(z.enum(displayFormats)),
      /**
       * Declarative list cell renderer metadata for recurring column patterns
       * across web and native lists. Optional: omitted fields keep existing
       * `format` / `value` / `renderer` behavior.
       */
      cell: z
        .discriminatedUnion("kind", [
          z.strictObject({
            kind: z.literal("money"),
            signed: bool().optional(),
            tooltipPath: nonEmptyString().optional(),
          }),
          z.strictObject({
            kind: z.literal("badge"),
            tone: z
              .enum(["positive", "warning", "destructive", "muted"])
              .optional(),
          }),
          z.strictObject({
            kind: z.literal("chips"),
            limit: z.number().int().positive().optional(),
          }),
          z.strictObject({
            kind: z.literal("entityRef"),
            entity: nonEmptyString().optional(),
            thumbnail: bool().optional(),
            limit: z.number().int().positive().optional(),
          }),
          z.strictObject({
            kind: z.literal("count"),
            noun: nonEmptyString().optional(),
            denominatorPath: nonEmptyString().optional(),
          }),
          z.strictObject({
            kind: z.literal("date"),
            relative: bool().optional(),
          }),
          z.strictObject({
            kind: z.literal("code"),
          }),
        ])
        .optional(),
      /** Cell semantics can differ from storage and from a presence filter. */
      value: z
        .discriminatedUnion("kind", [
          z.strictObject({
            kind: z.literal("record"),
            entity: nonEmptyString(),
            multiple: flag(false),
          }),
          z.strictObject({
            kind: z.enum([
              "text",
              "choice",
              "boolean",
              "date",
              "number",
              "money",
              "count",
              "images",
              "structured",
            ]),
          }),
        ])
        .optional(),
      /**
       * Semantic renderer ids for values whose presentation cannot be derived
       * from kind/reference/format alone. The manifest chooses the renderer;
       * each platform keeps the executable component in its typed registry.
       */
      renderer: orNull(
        z.strictObject({
          list: optText().default(null),
          detail: optText().default(null),
        }),
      ),
      /** Mobile card placement for the list column. */
      mobile: orNull(
        z.strictObject({
          slot: nonEmptyString(),
          priority: z.number().int().nonnegative(),
          interactive: bool().optional(),
        }),
      ),
      /**
       * Hidden by default in the generated column's initial visibility, but
       * still toggleable via the View menu — the one per-field fact the old
       * per-page `initialColumnVisibility` literal actually carried; everything
       * else in those objects was a plain columnId echo of `display.list`.
       */
      referencePreviewLimit: orNull(z.number().int().positive()),
      listHidden: flag(false),
      /** `false` keeps a simple field out of native tap-to-edit on detail. */
      inlineEdit: z.literal(false).nullable().optional().default(null),
      /**
       * A table header's short form when the label is longer than its
       * column's values ("Itemized" for "Itemization coverage"). The label
       * stays the header's accessible name and tooltip, and names the field
       * everywhere else.
       */
      columnLabel: orNull(nonEmptyString().max(14)),
      /** Optional thematic column band; identical labels form one movable group. */
      columnGroup: orNull(nonEmptyString()),
      /** Supplement the numeric value with a shared loaded-row magnitude scale. */
      columnBar: flag(false),
      /**
       * How tables and relation headings summarize this money column across
       * rows. Omitted defaults to `"sum"` for own fields and `"none"` for
       * relation-derived rollups. Set `"avg"` for unit prices or asking prices
       * and `"none"` for reconciliation cues or raw bank observations.
       */
      summary: orNull(moneySummaryKind),
      /**
       * Roster (label, tone) for the enum-like value this field renders when
       * it has no select control of its own: a derived status, or the
       * `kind`/`status` member of a JSON field. Enum fields with a select
       * control keep declaring `control.options`.
       */
      valueOptions: orNull(
        z.array(
          z.strictObject({
            value: nonEmptyString(),
            label: nonEmptyString(),
            color: colorTokenSchema.optional(),
            glyph: enumIconSchema.optional(),
            /** Explicit option role, otherwise the declared roster role. */
            role: z.enum(enumRoles).optional(),
            /** The expected value native rows leave unsaid; one per roster. */
            quiet: z.literal(true).optional(),
            /** A terminal value (a task's Done): the record's work is over, so a passed
             * deadline no longer reads as overdue. */
            closed: z.literal(true).optional(),
            ...enumOptionStateFields,
          }),
        ),
      ),
      /**
       * Whether this field's roster reads as states (`status`: tinted fill and
       * a glyph) or kinds (`category`: quiet tint and semantic glyph). Every
       * roster declares this here or on its shared options.
       */
      optionRole: orNull(z.enum(enumRoles)),
      /** Explicit defaults shared by this field's choices; individual options may override. */
      optionColor: orNull(colorTokenSchema),
      optionGlyph: orNull(enumIconSchema),
      /**
       * Optional explicit attribute icon (from `packages/schemas/src/values/icons.ts`)
       * overriding target-entity, kernel, and value-type resolution.
       */
      icon: orNull(enumIconSchema),
      /**
       * A fact on the entity's hover preview card. An entity that declares
       * any shows exactly those, in model order; one that declares none falls
       * back to its hero stats and first detail section.
       */
      preview: flag(false),
    })
    .transform(({ columnId, listOrder, ...display }) => ({
      ...display,
      columnId: columnId,
      listOrder: listOrder,
    }));

  const entityFieldProvenanceSourceMetadataSchema = z.union([
    z.strictObject({
      entity: nonEmptyString(),
      relation: orNull(nonEmptyString()),
    }),
    z.strictObject({ label: nonEmptyString() }),
  ]);

  const entityFieldProvenanceMetadataSchema = z.union([
    nonEmptyString().transform((label) => ({
      kind: "derived" as const,
      sources: [{ label }],
    })),
    z
      .array(nonEmptyString())
      .min(1)
      .transform((labels) => ({
        kind: "derived" as const,
        sources: labels.map((label) => ({ label })),
      })),
    z.strictObject({
      kind: z.enum(["relation", "derived"]),
      sources: z.array(entityFieldProvenanceSourceMetadataSchema).min(1),
    }),
  ]);

  const columnOptions = z.strictObject({
    nullableOverride: bool().optional(),
    defaultOverride: z.enum(entityStorageDefaultKinds).optional(),
    defaultValue: z
      .union([z.string(), z.number(), z.boolean(), z.null()])
      .optional(),
    reference: optText(),
    referenceOptions: z
      .strictObject({
        column: nonEmptyString(),
        onDelete: z
          .enum(["cascade", "restrict", "no action", "set null", "set default"])
          .optional(),
        onUpdate: z
          .enum(["cascade", "restrict", "no action", "set null", "set default"])
          .optional(),
      })
      .optional(),
    defaultSql: nonEmptyString().optional(),
    /** The stored value type; array wraps the referenced item type once. */
    type: sourceRefMetadataSchema
      .extend({ array: z.literal(true).optional() })
      .optional(),
    enum: z
      .strictObject({ values: z.array(nonEmptyString()).min(1) })
      .optional(),
    specialized: optText(),
  });

  const storageColumn = (
    key: string,
    options: z.output<typeof columnOptions> = {},
  ) => {
    const { nullableOverride, defaultOverride, ...column } = options;
    return {
      key,
      ...column,
      nullable: nullableOverride,
      default: defaultOverride,
    };
  };

  const entityFieldMetadataSchema = z
    .strictObject({
      key: nonEmptyString(),
      kind: z.enum(entityFieldKinds).optional(),
      /** Store this field on the entity row. Write permissions come only from validation. */
      column: z.union([z.literal(true), columnOptions]).optional(),
      /** Include this public text column in the search document's keywords. */
      searchKeyword: z.literal(true).optional(),
      /** Raw record membership; storage-only and write-only fields explicitly opt out. */
      output: flag(true),
      /** Writable fields audit by default; retained source facts can opt in explicitly. */
      audit: z.boolean().optional(),
      /** One public value backed by existing calendar-date columns. */
      dateRange: orNull(
        z.strictObject({
          start: nonEmptyString(),
          end: nonEmptyString(),
          semantics: z.enum(["deadline", "period"]),
        }),
      ),
      /** Identity or owned-resource semantics; these values cannot be shared by bulk assignment. */
      semanticRole: z.enum(["externalIdentifier", "attachment"]).optional(),
      /** `false` keeps an updateable field out of bulk edit. */
      bulk: z.literal(false).optional(),
      nullable: bool().optional(),
      label: nonEmptyString().optional(),
      description: orNull(nonEmptyString()),
      readKey: optText(),
      /** Existing DerivedValue key supplying this public field snapshot. */
      storedKey: nonEmptyString().optional(),
      /** Typed object or scalar member of the stored snapshot supplying this field. */
      storedPath: z.array(nonEmptyString()).min(1).optional(),
      /** A cheap scope projection supplies its value with the owning result revision. */
      storedProjection: z.literal(true).optional(),
      reference: orNull(entityFieldReferenceMetadataSchema),
      provenance: orNull(entityFieldProvenanceMetadataSchema),
      /**
       * A collection field `entity.update` can patch item by item
       * (`@cubby/schemas/entity-collection`). `key` names the item identity:
       * `"value"` for whole-item equality, or the
       * identity fields of a record collection (the entity repository
       * applies normal patches, keeping its slot and uniqueness rules). Bulk
       * list patches are resolved generically. `readPath` supplies their
       * authoritative value when detail and input use different shapes.
       */
      collection: orNull(
        z.strictObject({
          key: z.union([z.literal("value"), z.array(nonEmptyString()).min(1)]),
          readPath: nonEmptyString().optional(),
          primary: z
            .strictObject({
              key: nonEmptyString(),
              scope: z.array(nonEmptyString()).min(1),
            })
            .optional(),
        }),
      ),
      explanation: orNull(
        z.strictObject({
          /** Selects reusable source/contributor evidence behavior for lazy explanations. */
          evidence: z
            .object({
              kind: z.enum([
                "ownership",
                "acquisitionPurchase",
                "yield",
                "policy",
                "category",
                "contextProject",
                "contextTrade",
                "owners",
                "price",
                "policyAggregate",
                "scalar",
              ]),
              inheritField: nonEmptyString().optional(),
              allocated: z.boolean().optional(),
            })
            .optional(),
          ruleId: nonEmptyString(),
          version: z.number().int().positive().default(1),
          description: nonEmptyString(),
          readPath: nonEmptyString().optional(),
          resolver: z
            .enum([
              "field",
              "productValuation",
              "imageRepresentation",
              "imageCapture",
              "productQuantity",
              "recipeTotals",
              "locationValuation",
              "merchantVendorInference",
              "expenseAttribution",
            ])
            .default("field"),
          projections: z
            .strictObject({
              list: nonEmptyString().optional(),
              detail: nonEmptyString().optional(),
              summary: nonEmptyString().optional(),
            })
            .optional(),
          /** Map a contextual record kind to its existing singular list filter. */
          scopeFilters: z.record(z.string(), nonEmptyString()).optional(),
          sourceDependencies: z
            .array(
              z.strictObject({
                path: nonEmptyString(),
                label: nonEmptyString(),
              }),
            )
            .optional(),
        }),
      ),
      /** Declarative assignment semantics for fields whose effective read value
       * may differ from stored intent. UI cleanup actions execute these exact
       * ordinary update patches; `inherit` declares the effective value that
       * reads, filters, sorts and groups compile (`effectiveFieldSql`), and
       * repositories own internal resolver evidence. */
      resolution: z
        .strictObject({
          /** Absent for a field that only inherits: clients get no actions. */
          reset: z.record(z.string(), z.json()).optional(),
          /** Canonical resolution evaluated over the declared reset patch. */
          resetSource: z
            .enum([
              "vendorEvidence",
              "purchaseEvidence",
              "transactionEvidence",
              "expenseCategory",
              "expenseInheritance",
              "inventoryOwnership",
              "inventoryAcquisitionPurchase",
              "recipeYield",
            ])
            .optional(),
          /**
           * The fallback chain. Without `mode`, NULL inherits. With `mode`,
           * the row's stored value wins unless the mode field holds
           * `inherit`; a `none` mode value reads as NULL, and
           * `explicitIfSet` lets a non-NULL stored value win in any mode.
           * `from` is ordered and the first source that decides (a value or
           * an explicit None) ends the chain: `"hierarchy"` is the nearest
           * live ancestor whose own value decides (cycle-guarded, capped at
           * `model.hierarchy.maxDepth`); `{ hierarchy: { whileSame } }` is
           * that walk, stopped at the first ancestor whose effective
           * `whileSame` field differs from the row's; `{ path }` is the
           * effective value of the field a to-one path ends at. A reference
           * along a path that is itself inherited reads effective.
           */
          inherit: z
            .strictObject({
              mode: z
                .strictObject({
                  field: nonEmptyString(),
                  inherit: nonEmptyString(),
                  none: z.array(nonEmptyString()).min(1).optional(),
                  explicitIfSet: z.literal(true).optional(),
                })
                .optional(),
              from: z
                .array(
                  z.union([
                    z.literal("hierarchy"),
                    z.strictObject({
                      hierarchy: z.strictObject({
                        whileSame: nonEmptyString(),
                      }),
                    }),
                    z.strictObject({
                      path: nonEmptyString(),
                      when: z
                        .strictObject({
                          field: nonEmptyString(),
                          value: nonEmptyString(),
                        })
                        .optional(),
                    }),
                  ]),
                )
                .min(1),
            })
            .optional(),
          /**
           * A guarded policy chain: the ordered rungs a repository resolver
           * reads when a plain fallback (`inherit`) cannot express its
           * eligibility rules. The first rung that decides wins. Each rung
           * names the record it reads (`reads`: `"self"`, or a dotted path of
           * to-one references, optionally walking the last record's
           * `hierarchy`), the stored `field` it reads there. A `blocks` rung reads a boolean that,
           * when true, decides a deliberate empty value. `explain` picks the
           * record an explanation names: the record read, or the record the
           * field references.
           * The generator compiles the paths; runtime helpers render the
           * precedence, the record an explanation names, and the set
           * of rows a change to any record on a path can reach. Eligibility
           * guards stay in the repository and may read only records on a
           * declared path.
           */
          chain: z
            .strictObject({
              rungs: z
                .array(
                  z.strictObject({
                    key: nonEmptyString(),
                    reads: nonEmptyString(),
                    hierarchy: z.literal(true).optional(),
                    field: nonEmptyString(),
                    blocks: z.literal(true).optional(),
                    explain: z.enum(["record", "reference"]).optional(),
                  }),
                )
                .min(1),
            })
            .optional(),
          none: orNull(z.record(z.string(), z.json())),
          redundancy: z.enum(["eligible", "intentional"]).default("eligible"),
          /** "Keep this value" pins the selected effective value: this patch plus
           * the current result under the field key. Absent = no action. */
          confirm: orNull(z.record(z.string(), z.json())),
          /** What a null value reads as, per resolution mode (`none` is a
           * deliberate empty; `unresolved` an inherit with no fallback). */
          labels: orNull(
            z.strictObject({
              none: nonEmptyString().optional(),
              unresolved: nonEmptyString().optional(),
              /** Names a default value whose source is not a record. */
              default: nonEmptyString().optional(),
            }),
          ),
        })
        .nullable()
        .optional()
        .default(null),
      control: orNull(entityFieldControlMetadataSchema),
      filter: z
        .custom<true | InlineFilter>((value) => {
          if (value === true) return true;
          if (typeof value !== "object" || value === null) return false;
          const proto = Object.getPrototypeOf(value);
          return proto === Object.prototype || proto === null;
        })
        .optional(),
      display: entityFieldDisplayMetadataSchema.prefault({}),
      validation: entityFieldValidationMetadataSchema.prefault({}),
    })
    .transform(
      ({ key, kind, nullable, label, description, readKey, ...field }) => {
        const resolvedKind =
          kind ??
          inferFieldKind({
            reference: field.reference,
            dateRange: field.dateRange,
            column: field.column,
            validation: field.validation,
          });
        const resolvedNullable =
          nullable ??
          (field.validation.read !== null
            ? isZodNullable(field.validation.read)
            : false);
        const resolvedControl = (() => {
          if (field.control === null) return null;
          if (field.control === true) {
            const base = defaultControlForField(
              resolvedKind,
              field.reference,
              field.column,
            );
            return {
              kind: base.kind,
              ...entityFieldControlObjectSchema.parse({}),
              renderer: base.renderer,
            };
          }
          if (field.control.kind !== undefined) {
            return { ...field.control, kind: field.control.kind };
          }
          const base = defaultControlForField(
            resolvedKind,
            field.reference,
            field.column,
          );
          return {
            kind: base.kind,
            ...field.control,
            renderer: field.control.renderer ?? base.renderer,
          };
        })();
        return {
          key,
          kind: resolvedKind,
          nullable: resolvedNullable,
          label: label,
          description,
          readKey: readKey,
          ...field,
          control: resolvedControl,
        };
      },
    );

  /**
   * `fields` names model fields, `model.derived` keys, or `related:<view>`
   * related-view columns.
   */
  const entityFieldModelSortMetadataSchema = z
    .strictObject({
      fields: z.array(nonEmptyString()).min(1),
      /** Defaults to `createdAt` when sortable, otherwise the first field. */
      defaultOverride: nonEmptyString().optional(),
      /** Text and enum defaults open ascending; other fields open descending. */
      directionOverride: sortDirection.optional(),
    })
    .transform(({ defaultOverride, directionOverride, ...sort }) => ({
      ...sort,
      default: defaultOverride,
      direction: directionOverride,
    }));

  /**
   * Editing intents: named field fragments the browser editor exposes, plus
   * the ordered intent names each operation accepts (the first is the
   * default). `editorFields` lists editor-only pseudo fields (for example a
   * flattened discriminated identity) that intents may name without a model
   * field.
   */
  const entityFieldModelIntentsMetadataSchema = z.strictObject({
    fields: z.record(
      nonEmptyString(),
      z.union([z.literal("all-updates"), z.array(nonEmptyString()).min(1)]),
    ),
    create: z.array(nonEmptyString()),
    update: z.array(nonEmptyString()).min(1),
    editorFields: list(nonEmptyString()),
    /**
     * Fields an intent's editor refuses to leave blank although the
     * canonical contract allows it (`schedule` needs its `dueDate`).
     */
    required: z
      .record(nonEmptyString(), z.array(nonEmptyString()).min(1))
      .optional()
      .default({}),
  });

  /**
   * A list field that is not a table column, or the value a stored field
   * orders and groups by. `via` is a related path of relation keys,
   * optionally ending in a field of the last entity, or a `model.rows` row
   * set and one terminal (its column, or an entity its row references); the
   * list compiler builds it. A `rollup` is a correlated aggregate over a
   * relation path that the compiler also builds. `type` is a value whose SQL the repository passes to `listScaffold`;
   * a `dateInterval` is the two-part `[start, end]` (NULL `end` is open)
   * that range filters test for overlap and a one-date filter for
   * containment.
   * `predicate` is a filter-only declared exception and carries its reason;
   * it reads only the values it receives, so a value filter's generated
   * Exclude key is its negation.
   */
  /**
   * A stored derived value (ADR 0021): the drain recomputes it through the
   * server compute adapter `compute` and lists read it from `DerivedValue`.
   * `inputs` are the rows whose changes mark it dirty: `match` pairs one
   * column of `table` with the entity column it equals (`{ id: "id" }` is
   * the entity's own row; `{ productId: "id" }` marks the referenced record;
   * `{ id: "productId" }` marks every record whose `productId` is the changed
   * row, expanded by the drain, never inside the save). `columns` limits the
   * columns that matter; absent, any change except `updatedAt` does.
   * `dependsOn` names other stored values it reads, matched the same way.
   */
  const derivedMatchSchema = z
    .record(nonEmptyString(), nonEmptyString())
    .refine((match) => Object.keys(match).length === 1, "one column pair");
  const derivedTargetWhereSchema = z
    .record(nonEmptyString(), nonEmptyString().nullable())
    .refine(
      (where) => Object.keys(where).length > 0,
      "targetWhere needs at least one column",
    );
  /**
   * A join path the drain walks from changed values to the records to mark:
   * each step selects `to` from `table` rows whose `from` is in the previous
   * step's values. Walked set-based outside the save, never in a trigger.
   */
  const derivedPathSchema = z
    .array(
      z
        .strictObject({
          table: nonEmptyString(),
          from: nonEmptyString(),
          to: nonEmptyString(),
          /** Read a UUID from this key of the `to` JSON object. */
          jsonKey: nonEmptyString().optional(),
          /** Compare a UUID from this key of the `from` JSON object. */
          fromJsonKey: nonEmptyString().optional(),
          /** Only rows holding these column values continue the path. */
          where: z.record(nonEmptyString(), nonEmptyString()).optional(),
          /** Only rows whose column starts with this text continue; matches a partial index. */
          prefix: z.record(nonEmptyString(), nonEmptyString()).optional(),
          recursive: z
            .strictObject({ maxDepth: z.number().int().positive() })
            .optional(),
        })
        .refine(
          (step) => !step.recursive || (!step.jsonKey && !step.fromJsonKey),
          "recursive paths require ordinary UUID columns",
        ),
    )
    .min(1);
  const derivedInputSchema = z
    .strictObject({
      table: nonEmptyString(),
      match: derivedMatchSchema,
      columns: z.array(nonEmptyString()).min(1).optional(),
      /** Only rows whose column holds this value count (a link kind). */
      where: z.record(nonEmptyString(), nonEmptyString()).optional(),
      /**
       * Without `columns`: columns whose change never matters besides
       * `updatedAt`, such as a value's own output column on its own row.
       */
      except: z.array(nonEmptyString()).min(1).optional(),
      /** From the matched column's value to this entity's ids; `match` then names `{ column: "id" }`. */
      path: derivedPathSchema.optional(),
      paths: z.array(derivedPathSchema).min(1).optional(),
      targetWhere: derivedTargetWhereSchema.optional(),
      /** The compute adapter's `peers` narrows `targetWhere` to what a write reaches. */
      peers: z.literal(true).optional(),
      /** Pre-write column values to capture on UPDATE/DELETE for `peers` resolution. */
      previous: z.array(nonEmptyString()).min(1).optional(),
      capture: z.literal(false).optional(),
      selection: z
        .strictObject({
          key: nonEmptyString(),
          path: derivedPathSchema.optional(),
          retained: z.strictObject({
            array: z.array(nonEmptyString()).min(1),
            key: nonEmptyString(),
          }),
        })
        .optional(),
      /**
       * The matched column is JSON: read `key` from the object, from each
       * element at `array` (a mail-import Run's `input.sources`), or directly
       * from each primitive string element (`{ elements: true }`, e.g. `orderKeys`).
       */
      json: z
        .union([
          z.strictObject({
            array: z.array(nonEmptyString()).min(1).optional(),
            key: nonEmptyString(),
          }),
          z.strictObject({
            elements: z.literal(true),
          }),
        ])
        .optional(),
    })
    .refine(
      (input) => !input.paths || (!input.path && !input.targetWhere),
      "paths cannot be combined with path or targetWhere",
    )
    .refine(
      (input) =>
        !input.selection || (input.targetWhere && !input.path && !input.paths),
      "selection requires targetWhere and cannot be combined with path or paths",
    );
  const derivedStoreSchema = z.strictObject({
    compute: nonEmptyString(),
    reconciler: nonEmptyString().optional(),
    snapshotSource: z
      .strictObject({
        table: nonEmptyString(),
        value: z.union([
          nonEmptyString(),
          z.record(nonEmptyString(), nonEmptyString()),
        ]),
        computedAt: nonEmptyString(),
        decidedBy: nonEmptyString().optional(),
        sort: nonEmptyString().optional(),
        storage: z.enum(["json", "number", "text"]).optional(),
        view: z.boolean().optional(),
      })
      .optional(),
    rebuildPhase: z
      .enum(["facts", "quality", "search", "diagnostics"])
      .optional(),
    clock: z.literal("householdDay").optional(),
    inputs: z.array(derivedInputSchema).min(1),
    dependsOn: z
      .array(
        z.union([
          z.strictObject({
            entity: nonEmptyString(),
            key: derivedKey,
            targetWhere: derivedTargetWhereSchema,
          }),
          z.strictObject({
            entity: nonEmptyString(),
            key: derivedKey,
            match: derivedMatchSchema,
          }),
          /** From the changed record's id along a join path to the records to mark. */
          z.strictObject({
            entity: nonEmptyString(),
            key: derivedKey,
            path: derivedPathSchema,
          }),
          /** Through a link table: `source` holds the changed record, `dependent` the record to mark. */
          z.strictObject({
            entity: nonEmptyString(),
            key: derivedKey,
            through: z.strictObject({
              table: nonEmptyString(),
              source: nonEmptyString(),
              dependent: nonEmptyString(),
              where: z.record(nonEmptyString(), nonEmptyString()).optional(),
            }),
          }),
        ]),
      )
      .optional()
      .default([]),
  });
  const entityDerivedFieldMetadataSchema = z.union([
    z.strictObject({
      via: nonEmptyString(),
      icon: enumIconSchema.optional(),
      /** An unmatched row set is unresolved until this result is available. */
      requiresResult: derivedKey.optional(),
    }),
    /**
     * A correlated aggregate the list compiler builds from a declared
     * relation path: `count` of the related records, or `sum`/`min`/`max` of
     * the path's terminal stored field (`"expenses.cost"`). Every step reads
     * live rows; `absent` keeps only related rows whose listed stored fields
     * are NULL (an unpriced line count), and `unset` those whose listed
     * boolean fields are false (`future`). The repository passes no SQL.
     */
    z.strictObject({
      // Literals, not z.enum: aggregate names are SQL words, not schema
      // vocabulary for no-raw-enum-literal-in-sql.
      rollup: z.union([
        z.literal("count"),
        z.literal("sum"),
        z.literal("min"),
        z.literal("max"),
      ]),
      via: nonEmptyString(),
      icon: enumIconSchema.optional(),
      absent: z.array(nonEmptyString()).min(1).optional(),
      unset: z.array(nonEmptyString()).min(1).optional(),
      stored: derivedStoreSchema.optional(),
    }),
    z.strictObject({
      type: z.enum([
        "text",
        "number",
        "date",
        "dateInterval",
        "boolean",
        "enum",
      ]),
      icon: enumIconSchema.optional(),
      options: z.array(nonEmptyString()).min(1).optional(),
      stored: derivedStoreSchema.optional(),
      /** A scalar projection of one atomically published typed result. */
      fromResult: z
        .strictObject({
          key: derivedKey,
          path: z.array(nonEmptyString()).min(1),
        })
        .optional(),
      /** A contextual SQL value whose membership needs this published result. */
      requiresResult: derivedKey.optional(),
      /** Group list views by this derived SQL value even when a physical column shares the key. */
      groupFromDerived: z.boolean().optional(),
    }),
    z.strictObject({
      predicate: z.enum([
        "text",
        "multiselect",
        "idMulti",
        "boolean",
        "presence",
        "range",
      ]),
      icon: enumIconSchema.optional(),
      options: z.array(nonEmptyString()).min(1).optional(),
      reason: nonEmptyString(),
      /** The predicate returns SQL NULL while its required result is unavailable. */
      requiresResult: derivedKey.optional(),
    }),
  ]);

  /**
   * A self-reference that makes the entity a tree. Filters on a reference to
   * it include every descendant (cycle-guarded, not depth-capped). `maxDepth`
   * is the depth a well-formed tree reaches: it bounds tree displays and the
   * hierarchy levels Group by offers.
   */
  const entityHierarchyMetadataSchema = z.strictObject({
    parentField: nonEmptyString(),
    maxDepth: z.number().int().positive(),
  });

  /**
   * A to-many set of rows a `via` may start at (`<row>.<column>`, or
   * `<row>.<entity>` for a reference the row holds). It is not an entity: it
   * has no shortcode, manifest entry, or relation section. `path` walks
   * foreign-key edges to a child or shared table, narrowed by `where` column
   * equalities on the row table; `json` reads a JSONB array of records on the
   * row; `repository` is a relation the repository passes to `listScaffold`
   * as SQL selecting `"owner"` (the list row's id) and each declared column
   * (a reference column holds the referenced record's id), optionally from a
   * `listPrepare`. `relation` names a stored-path relation to an entity, whose
   * stored fields are the row's columns, so its filters share one related
   * record. Every include filter through one row set matches the same row;
   * independent matching needs a second row set over the same storage.
   */
  const entityRowSetMetadataSchema = z.union([
    z.strictObject({
      label: nonEmptyString(),
      path: z
        .array(
          z.strictObject({
            edge: nonEmptyString(),
            direction: z.enum(["incoming", "outgoing"]),
          }),
        )
        .min(1),
      where: z.record(nonEmptyString(), nonEmptyString()).optional(),
    }),
    z.strictObject({ label: nonEmptyString(), json: nonEmptyString() }),
    z.strictObject({ label: nonEmptyString(), relation: nonEmptyString() }),
    z.strictObject({
      label: nonEmptyString(),
      repository: z.record(
        derivedKey,
        z.union([
          z.enum(["text", "number", "date", "boolean"]),
          z.strictObject({
            reference: nonEmptyString(),
            connection: z.boolean().optional(),
          }),
        ]),
      ),
    }),
  ]);

  const entityFieldModelMetadataSchema = z
    .strictObject({
      fields: z.array(entityFieldMetadataSchema),
      /** Evidence-backed research may fill these ordinary editable fields. */
      research: z
        .strictObject({ fillFields: z.array(nonEmptyString()).min(1) })
        .optional(),
      sort: entityFieldModelSortMetadataSchema.optional(),
      derived: z
        .record(derivedKey, entityDerivedFieldMetadataSchema)
        .optional()
        .default({}),
      /**
       * Stored derived values that are not list fields (ADR 0021): outputs a
       * sink adapter writes to its own table, or a published value without a column.
       */
      stored: z
        .record(
          derivedKey,
          derivedStoreSchema.extend({
            /** Checked at generation; adapters validate the same payload before publication. */
            resultSchema: declaredZodSchema.optional(),
            /** A sink publication already stored on the entity's own row. */
            recordSource: z
              .strictObject({
                value: nonEmptyString(),
                computedAt: nonEmptyString(),
                freshAt: nonEmptyString().optional(),
              })
              .optional(),
            publishes: z
              .enum(["derivedValue", "ownTable"])
              .optional()
              .default("ownTable"),
          }),
        )
        .optional()
        .default({}),
      rows: z
        .record(derivedKey, entityRowSetMetadataSchema)
        .optional()
        .default({}),
      hierarchy: entityHierarchyMetadataSchema.optional(),
      /** Explicit menu order and opt-in text choices; bounded scalar and reference choices are inferred. */
      grouping: list(nonEmptyString()),
      intents: entityFieldModelIntentsMetadataSchema.optional(),
    })
    .transform((model) => {
      const update = model.fields
        .filter((field) => field.validation.update !== null)
        .map((field) => field.key);
      return {
        ...model,
        storage: model.fields.flatMap(({ key, column }) =>
          column ? [storageColumn(key, column === true ? {} : column)] : [],
        ),
        create: model.fields
          .filter((field) => field.validation.create !== null)
          .map((field) => field.key),
        update,
        intents: model.intents && {
          ...model.intents,
          fields: Object.fromEntries(
            Object.entries(model.intents.fields).map(([name, keys]) => [
              name,
              keys === "all-updates" ? update : keys,
            ]),
          ),
        },
        output: model.fields
          .filter((field) => field.output)
          .map((field) => field.key),
        audit: model.fields
          .filter(
            (field) =>
              field.audit ??
              (field.validation.create !== null ||
                field.validation.update !== null),
          )
          .map((field) => field.key),
      };
    });

  /**
   * Browser route ownership. `list` / `detail` `true` generates the page
   * module (`routes/_authenticated/<stem>.index.tsx` / `.$<detailParam>.tsx`)
   * over the generic list/detail renderers; `null` keeps that file
   * hand-written. `detail.query` is `(shortcode: string) => queryOptions` for
   * an entity outside the kernel detail roster (image). `create` is how a
   * record is made from the list: a create contract and capture intent infer
   * `"dialog"`, putting `?create=true` in the list's search schema.
   * `createOverride: "page"` links a hand-written `<stem>.new.tsx` as
   * `routes.new`; `createOverride: null` omits the generic entry point.
   * `basePath` is one or more lowercase slug segments joined by `/`
   * (`garden/plantings`); route module filenames join them with `.`.
   */

  return {
    entityFieldMetadataSchema,
    entityFieldDisplayMetadataSchema,
    entityFieldModelMetadataSchema,
    storageColumn,
    derivedInputSchema,
  };
};
