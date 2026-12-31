import { z } from "zod";
import {
  dataQualityCheckKind,
  dataQualityCheckTier,
  dataQualityFacetName,
} from "../../data-quality-facets";
import { fieldPolicyValue } from "../../field-policy-fields";
import {
  borrowedImageDisplaySourceClassValues,
  imageDisplayOrderingSchema,
  imageStorageSchema,
} from "../../image-summary";
import { photoCategoryKeys } from "../../photo-categories";
import {
  exceptionPoliciesList as exceptionPolicies,
  flag,
  orNull,
  timelineModesList as timelineModes,
  type SchemaPrimitives,
} from "./primitives";
import type { buildFieldModelSchemas } from "./field-model-schema";

export const buildCapabilitiesSchemas = (
  p: SchemaPrimitives,
  derivedInputSchema: ReturnType<
    typeof buildFieldModelSchemas
  >["derivedInputSchema"],
) => {
  const { nonEmptyString, bool, list, sourceRefMetadataSchema } = p;

  const entityDeleteMetadataSchema = z.strictObject({
    mode: z.enum(["soft", "hard"]),
    bulk: bool(),
  });

  /**
   * The kernel `resolve` action: names → live rows, matched case-insensitively
   * on the declared stored text columns (`text-array` columns by element).
   * `createMissing: false` refuses `create: true`; `candidates` is how many
   * contains-matches a miss offers; `scope` pins stored columns to NULL (an
   * ingredient resolves among standalone rows, never a recipe's own).
   */
  const entityResolveMetadataSchema = z.strictObject({
    match: z.array(nonEmptyString()).min(1),
    createMissing: bool(),
    candidates: z.number().int().positive().optional(),
    scope: list(nonEmptyString()),
  });

  /**
   * Image policy deliberately lives beside the entity declaration.  Storage,
   * display fallbacks and import routes are separate facts: a displayed image
   * must never become an implicit attachment or identity assertion.
   */
  const imageRelationPathSchema = z.array(nonEmptyString()).min(1);
  const imageDisplaySourceClassSchema = z.enum(
    borrowedImageDisplaySourceClassValues,
  );
  const imageDisplaySourceMetadataSchema = z.strictObject({
    ruleId: nonEmptyString().optional(),
    relationPath: imageRelationPathSchema,
    sourceClass: imageDisplaySourceClassSchema,
    ordering: imageDisplayOrderingSchema.default("declared"),
    orderByField: nonEmptyString().optional(),
    galleryEligible: z.boolean().optional(),
  });
  const imageVisualEvidenceMetadataSchema = z.strictObject({
    // An empty path is the record's own gallery images (no relation hop).
    relationPath: z.array(nonEmptyString()),
    priority: z.number().int().nonnegative(),
    ordering: imageDisplayOrderingSchema,
  });
  const imageIngressBindingValueSchema = z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
  ]);
  const imageIngressBindingMetadataSchema = z.discriminatedUnion("from", [
    z.strictObject({ field: nonEmptyString(), from: z.literal("source-id") }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("source-id-list"),
    }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("source-field"),
      sourceField: nonEmptyString(),
    }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("capture-date"),
    }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("constant"),
      value: imageIngressBindingValueSchema,
    }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("relation-items"),
      item: z.strictObject({
        field: nonEmptyString(),
        from: z.enum(["source-id", "source-field", "constant"]),
        sourceField: nonEmptyString().optional(),
        value: imageIngressBindingValueSchema.optional(),
      }),
    }),
  ]);
  /** `createSelf` has no source record, so its bindings may only draw from the photo itself. */
  const imageIngressSelfBindingMetadataSchema = z.discriminatedUnion("from", [
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("capture-date"),
    }),
    z.strictObject({
      field: nonEmptyString(),
      from: z.literal("constant"),
      value: imageIngressBindingValueSchema,
    }),
  ]);
  /**
   * A route's resolved order is normally a fixed enum. A conditional-primary route instead
   * promotes itself to primary only when a declared source-entity field matches one of a set
   * of values (e.g. a Location's `type`), falling back to `otherwise` when it does not. The
   * compiler enforces `field` is an enum field on the source entity and every value is a member
   * of it (`validateImageIngress` in `apps/web/generator/entities/compile.ts`).
   */
  const imageIngressConditionalChoiceMetadataSchema = z.strictObject({
    primary: z.strictObject({
      when: z.strictObject({
        field: nonEmptyString(),
        oneOf: z.array(nonEmptyString()).min(1),
      }),
    }),
    otherwise: z.enum(["alternate", "prompt"]),
  });
  const imageIngressChoiceMetadataSchema = z.union([
    z.enum(["primary", "alternate", "prompt"]),
    imageIngressConditionalChoiceMetadataSchema,
  ]);
  const imageIngressMetadataSchema = z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("self"),
      routeId: nonEmptyString(),
      /** How this storage route is resolved after the natural source record. */
      choice: imageIngressChoiceMetadataSchema.default("primary"),
    }),
    z.strictObject({
      kind: z.literal("existingRelated"),
      routeId: nonEmptyString(),
      relationPath: imageRelationPathSchema,
      choice: imageIngressChoiceMetadataSchema.default("alternate"),
    }),
    z.strictObject({
      kind: z.literal("createRelated"),
      routeId: nonEmptyString(),
      relationPath: imageRelationPathSchema,
      bindings: z.array(imageIngressBindingMetadataSchema).min(1),
      choice: imageIngressChoiceMetadataSchema.default("alternate"),
    }),
    z.strictObject({
      kind: z.literal("createSelf"),
      routeId: nonEmptyString(),
      /** Overrides the created record's own `imagePolicy.storage` for this route only; omit
       * to use the entity's declared storage (the common case — target === source here). */
      storage: imageStorageSchema.optional(),
      bindings: z.array(imageIngressSelfBindingMetadataSchema).default([]),
      enabled: bool(),
      /** Required exactly when `enabled` is false (`validateImageIngress` enforces this). */
      disabledReason: nonEmptyString().optional(),
      choice: imageIngressChoiceMetadataSchema.default("alternate"),
    }),
  ]);
  const imageRoutingMetadataSchema = z.strictObject({
    candidateFields: z.array(nonEmptyString()).default([]),
    temporalFields: z.array(nonEmptyString()).default([]),
    captureDayFilter: nonEmptyString().optional(),
    lifecycleFilters: z
      .array(
        z.union([
          z.strictObject({
            field: nonEmptyString(),
            equals: z.union([z.string(), z.boolean()]),
          }),
          z.strictObject({
            field: nonEmptyString(),
            oneOf: z.array(z.union([z.string(), z.boolean()])).min(1),
          }),
        ]),
      )
      .default([]),
    signals: z
      .strictObject({
        ocrFields: z.array(nonEmptyString()).default([]),
        classifierLabels: z.array(nonEmptyString()).default([]),
      })
      .default({ ocrFields: [], classifierLabels: [] }),
    /**
     * The photo category (`packages/schemas/src/photo-categories.ts`) this entity's
     * routing belongs to. Optional here — not because a routing entity may omit it, but
     * so a missing value reaches `validateImageRouting` (apps/web/generator/entities/compile.ts)
     * with the entity's key still in hand, for a message that names the entity instead of
     * a bare declaration index. An unrecognized value still fails here, at the enum.
     */
    category: z.enum(photoCategoryKeys).optional(),
    /**
     * Authoritative visual evidence for photo routing. This is deliberately
     * separate from borrowed display imagery, which can never become an
     * identity assertion by being displayed.
     */
    visualEvidence: z
      .array(imageVisualEvidenceMetadataSchema)
      .optional()
      .default([]),
    abstention: z.strictObject({
      minimumScore: z.number().min(0).max(1),
      minimumMargin: z.number().min(0).max(1),
    }),
  });
  const imagePolicyMetadataSchema = z
    .strictObject({
      storage: imageStorageSchema,
      /** Attachment purpose omitted from the ranked display chain. */
      excludedDisplayPurpose: orNull(z.literal("label")),
      /** The domain-shaped gallery keeps its own attachment fields. */
      preserveGalleryProjection: z.boolean().default(false),
      /**
       * Explicitly authorized, non-transitive related records whose own media
       * may be displayed or used as a cover fallback. Reaching a target never
       * inherits that target's own displaySources. Omitting defaults to [].
       */
      displaySources: z.array(imageDisplaySourceMetadataSchema).optional(),
      ingress: z.array(imageIngressMetadataSchema).optional().default([]),
      routing: orNull(imageRoutingMetadataSchema),
    })
    .transform(
      ({
        storage,
        displaySources,
        excludedDisplayPurpose,
        preserveGalleryProjection,
        ingress,
        routing,
      }) => ({
        storage,
        excludedDisplayPurpose,
        preserveGalleryProjection,
        displaySources: (displaySources ?? []).map((source, index) => ({
          ...source,
          orderByField: source.orderByField ?? null,
          galleryEligible:
            source.galleryEligible ?? source.sourceClass === "subject-evidence",
          // Directly owned images reserve rank zero in the shared resolver.
          priority: index + 1,
          // Borrowed display imagery can never become identity evidence.
          identityEvidence: false,
        })),
        ingress,
        routing:
          routing === null
            ? null
            : {
                ...routing,
                captureDayFilter: routing.captureDayFilter ?? null,
              },
      }),
    );

  const entityDataQualityCheckMetadataSchema = z.strictObject({
    /** Globally unique across entities; also the `dataGap` filter value. */
    id: z.string().regex(/^[a-z][a-z0-9_]*$/, "must be snake_case"),
    facet: dataQualityFacetName,
    kind: dataQualityCheckKind.optional().default("missing"),
    /** An `unscored` diagnostic alone never makes a record assessed. */
    scoring: z.enum(["weighted", "unscored"]).optional().default("weighted"),
    /** Quality tier for non-defect assessed checks (ADR 0039): essential (3x + halve), core (2x), polish (1x). */
    tier: dataQualityCheckTier.optional().default("core"),
    exceptions: z.enum(exceptionPolicies).optional().default("inherit"),
    /** Result wording when the check is satisfied, never the name of a defect. */
    satisfiedLabel: nonEmptyString(),
    /** One field or section owns the contribution; null keeps it in Quality. */
    placement: z
      .union([
        z.strictObject({ field: nonEmptyString() }),
        z.strictObject({ section: nonEmptyString() }),
      ])
      .nullable()
      .default(null),
    /** Filter-option label. */
    label: nonEmptyString(),
    /** `gap.message` shown beside the check. */
    message: nonEmptyString(),
    coverage: nonEmptyString().optional(),
  });

  const entityDataQualityMetadataSchema = z.strictObject({
    checks: z.array(entityDataQualityCheckMetadataSchema).min(1),
    /** Disable when quality measures evidence completeness independently of imagery. */
    displayImage: flag(true),
    /**
     * True where the entity may record `DataException` rows: durable member
     * waivers that hold until cleared.
     */
    exceptions: flag(false),
    /** Scored entities whose gaps roll up into this one (`relatedGaps`). */
    related: list(nonEmptyString()),
    /**
     * Rows the stored quality evaluation reads beyond the record's own row,
     * its waivers and its attachments (ADR 0021): a change marks the
     * record's stored quality for recompute.
     */
    inputs: z.array(derivedInputSchema).optional().default([]),
    /** Where the synthesized `dataQuality` list column sits; unordered = last. */
    listOrder: z.number().int().nonnegative().optional(),
    /** Leaves the `dataQuality` column out of the default columns; Display still offers it. */
    listHidden: flag(false),
  });

  const classificationFieldPolicyMetadataSchema = z.strictObject({
    /** A field of the classified (target) entity, or with `relation`, a
     * relation it may be linked through (a link kind or reference role). */
    field: nonEmptyString(),
    /**
     * `field` names a relation the classified record may take part in (a
     * Planting source, a project tool) rather than a stored field. Relation
     * entries never imply a classification.
     */
    relation: flag(false),
    /** The policy where the effective classifier value is a listed key. */
    byValue: z.record(z.string().min(1), fieldPolicyValue),
    /** The policy for every other value, and for no value at all. */
    otherwise: fieldPolicyValue,
    /** Actionable explanation shown when this policy refuses the field. */
    refusal: nonEmptyString().optional(),
    /** Public data-quality check id for same-record required/refused values. */
    gap: nonEmptyString().optional(),
  });

  /**
   * A fixed classification (an enum field on this entity) declares, per field
   * of the entity it classifies, whether a value is expected and whether it is
   * allowed. `fields` order is precedence: when evidence in two fields implies
   * different classifications, the earlier field wins.
   */
  const classificationPolicyMetadataSchema = z
    .strictObject({
      /** This entity's enum field whose (effective) value classifies. */
      classifier: nonEmptyString(),
      /** Omit target to classify fields on this same record. */
      target: z
        .strictObject({ entity: nonEmptyString(), reference: nonEmptyString() })
        .optional(),
      /**
       * Same-record policies only: generate a CHECK so every write path
       * refuses `not_allowed` and enforces `required`. Enabling it on existing
       * data needs a migration that first resolves violators.
       */
      enforced: flag(false),
      fields: z.array(classificationFieldPolicyMetadataSchema).min(1),
    })
    .superRefine((policy, ctx) => {
      if (policy.target) return;
      policy.fields.forEach((field, index) => {
        const statuses = [field.otherwise, ...Object.values(field.byValue)];
        if (
          !field.relation &&
          !field.refusal &&
          (statuses.includes("not_allowed") ||
            (policy.enforced && statuses.includes("required")))
        )
          ctx.addIssue({
            code: "custom",
            path: ["fields", index, "refusal"],
            message: "A refusal is required for this classification policy.",
          });
      });
    });

  const entityCapabilitiesMetadataSchema = z
    .strictObject({
      /** Writes land in the audit log; opt out with `false`. */
      auditable: flag(true),
      /** Member-facing creations eligible for unattended-result alerts. */
      backgroundResultAlert: z
        .object({
          amountField: z.string().optional(),
          group: z.object({ entity: z.string(), field: z.string() }).optional(),
        })
        .nullable()
        .optional()
        .default(null),
      /**
       * Direct image storage only. Display imagery is universal and resolved
       * independently from this storage declaration.
       */
      images: imagePolicyMetadataSchema,
      /** Contributes a live row count; opt out with `false`. */
      countable: flag(true),
      /** Rows carry `deletedAt`; opt out with `false`. */
      softDelete: flag(true),
      delete: entityDeleteMetadataSchema.nullable(),
      merge: bool(),
      /**
       * `specialized`: web merges through its own flow (a reviewed preview, a
       * domain merge operation or an extra rule) rather than the generic kernel
       * merge dialog, so native selections hand the merge to web instead of
       * running the kernel merge. Requires `merge`.
       */
      mergeFlow: z
        .enum(["generic", "specialized"])
        .optional()
        .default("generic"),
      /**
       * Whether merges of this entity record a transaction-scoped write
       * receipt and support generic `undoMerge`. Requires `merge`.
       */
      mergeUndo: flag(false),
      /**
       * Who serves delete and merge. Derived as `kernel` for each declared
       * capability; declare it only when a workflow owns one (cookbook).
       */
      operationOwners: z
        .strictObject({
          delete: z.enum(["kernel", "workflow"]).nullable(),
          merge: z.enum(["kernel", "workflow"]).nullable(),
        })
        .optional(),
      /**
       * MCP operations, only for an entity without a kernel repository (USDA).
       * A kernel entity exposes every kernel action except `mcpExclude`.
       */
      mcp: z.array(nonEmptyString()).optional(),
      /** Kernel actions kept off MCP, each with the reason. */
      mcpExclude: z
        .record(nonEmptyString(), nonEmptyString("must give a reason"))
        .optional()
        .default({}),
      /**
       * `resources.<entity>.timeline`: `default` is the audit log plus the
       * declared date fields; `custom` binds `extensions.ports.timeline`.
       */
      timeline: orNull(z.enum(timelineModes)),
      /**
       * Review families this entity owes beyond its fields' own `control.suggest`:
       * a detector produces pending Suggestions touching these records, and the
       * record scope of the Suggestions list reads this.
       */
      suggestions: z
        .array(z.enum(["transfer_pair"]))
        .optional()
        .default([]),
      /**
       * `readOnly`: the kernel serves get/list/search only, whatever the
       * other capabilities say; writes stay with the entity's own workflows.
       */
      lifecycle: z.enum(["mutable", "readOnly"]).optional().default("mutable"),
      resolve: orNull(entityResolveMetadataSchema),
      /**
       * Data-quality checks: the compiler synthesizes the `dataQuality` and
       * `dataGaps` model fields, the `dataStatus`/`dataGap` filter descriptors
       * and the `dataQualityScore` sort from this one block; the web repo binds
       * each check id to SQL in `server/generic/data-quality/repo/checks`.
       */
      dataQuality: orNull(entityDataQualityMetadataSchema),
      /**
       * Field policies keyed by this entity's classifier values; compiled to
       * `classification-field-policies.gen.ts` and read by one evaluator
       * (`@cubby/schemas/classification-field-policy`).
       */
      classificationPolicies: z
        .array(classificationPolicyMetadataSchema)
        .optional()
        .default([]),
    })
    .transform(({ operationOwners, ...capabilities }) => ({
      ...capabilities,
      operationOwners: operationOwners ?? {
        delete: capabilities.delete === null ? null : ("kernel" as const),
        merge: capabilities.merge ? ("kernel" as const) : null,
      },
    }));

  const entityContractMetadataSchema = z.strictObject({
    create: sourceRefMetadataSchema.nullable().optional(),
    update: sourceRefMetadataSchema.nullable().optional(),
    output: sourceRefMetadataSchema.optional(),
    list: sourceRefMetadataSchema.optional(),
    detail: sourceRefMetadataSchema.optional(),
    mcpOutput: sourceRefMetadataSchema.optional(),
    mcpList: sourceRefMetadataSchema.optional(),
    mcpDetail: sourceRefMetadataSchema.optional(),
    embedded: z
      .array(
        z.strictObject({
          path: z.array(nonEmptyString()).min(1),
          entity: nonEmptyString(),
          recursive: z.boolean().optional(),
          projections: z
            .array(
              z.enum([
                "output",
                "list",
                "detail",
                "mcpOutput",
                "mcpList",
                "mcpDetail",
              ]),
            )
            .min(1),
        }),
      )
      .optional(),
  });

  return {
    entityCapabilitiesMetadataSchema,
    entityContractMetadataSchema,
  };
};
