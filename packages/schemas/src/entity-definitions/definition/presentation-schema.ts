import { z } from "zod";
import { listGroupByDimensionsSchema, sortDirection } from "../../pagination";
import { listGroupMetricKeys } from "../list-group-metrics";
import {
  builtInListViewsList as BUILT_IN_LIST_VIEWS,
  flag,
  maxDetailLines as MAX_DETAIL_LINES,
  orNull,
  pivotSharesList as pivotShares,
  WAYFINDING_DOMAINS,
  type CompiledEditSection,
  type CompiledRecordGlyph,
  type SchemaPrimitives,
} from "./primitives";
import { buildSectionSchemas, type DeclaredSection } from "./sections-schema";
import type { ResolvedRecordPage } from "../../record-page";

const inventoryPresentationSchema = z.strictObject({
  layout: z.enum(["grid", "rows"]),
  facets: z.array(
    z.enum(["maker", "color", "type", "size", "tag", "category"]),
  ),
  cardFields: z.array(
    z.enum([
      "maker",
      "color",
      "size",
      "category",
      "location",
      "quantity",
      "valuation",
      "artists",
      "productTags",
      "owner",
    ]),
  ),
  quickAction: z.enum(["moveTo", "adjustAmount"]).optional(),
  features: z.array(z.enum(["outfits", "garment"])),
});

export const buildPresentationSchemas = (p: SchemaPrimitives) => {
  const sectionSchemas = buildSectionSchemas(p);
  const { nonEmptyString, bool, list, sourceRefMetadataSchema, derivedKey } = p;

  const entityRouteMetadataSchema = z
    .strictObject({
      basePath: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/u, {
          error: "must be lowercase slug segments joined by /",
        })
        .optional(),
      detailParamOverride: nonEmptyString().optional(),
      nativeRead: z.literal("usdaFood").optional(),
      /** Replaces the capture-dialog default; null opts out. */
      createOverride: z.enum(["dialog", "page"]).nullable().optional(),
      /**
       * Which list page renders: `true` the generated one (the default),
       * `null` a hand-written index route.
       */
      list: z.literal(true).nullable().optional().default(true),
      /** Specialist columns are imported only by this route component. */
      listColumns: sourceRefMetadataSchema.optional(),
      /** Pure list demand shared by SSR and a specialist browser roster. */
      listReadProjection: sourceRefMetadataSchema.optional(),
      /**
       * Which detail page renders: `true` the generic page over the kernel
       * `get` (the default), or `null` a hand-written detail route.
       */
      detail: z.literal(true).nullable().optional().default(true),
    })
    .transform(
      ({
        basePath,
        detailParamOverride,
        nativeRead,
        createOverride,
        list,
        listColumns,
        listReadProjection,
        detail,
      }) => ({
        basePath,
        detailParam: detailParamOverride,
        nativeRead,
        create: createOverride,
        list,
        listColumns,
        listReadProjection,
        detail,
      }),
    );

  const entityIdentifiersMetadataSchema = z.strictObject({
    brand: nonEmptyString().nullable().optional(),
    storageBrandOverride: nonEmptyString().optional(),
    shortcode: nonEmptyString().nullable().optional(),
    /** References to this entity may select the requesting member. */
    currentMember: z.literal(true).optional(),
  });

  const fieldKey = nonEmptyString("must name a declared field");
  const actionKey = nonEmptyString("must name an action verb");
  const sectionId = z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/u, { error: "must be a kebab-case id" });
  const boardListViewSchema = z.strictObject({
    kind: z.literal("board"),
    id: sectionId,
    label: nonEmptyString(),
    /** Web-only board: generated Swift omits it. */
    webOnly: z.boolean().optional(),
    groupBy: nonEmptyString(),
    groupings: z.array(nonEmptyString()).min(1),
    cardFields: z.array(fieldKey),
    filters: z.record(z.string(), z.unknown()).optional().default({}),
    pageSize: z.number().int().min(1).max(100).optional().default(50),
    caps: z
      .array(
        z.object({
          field: fieldKey,
          value: z.string(),
          limit: z.number().int().min(1).max(100),
          orderBy: fieldKey.optional(),
          direction: sortDirection.optional(),
        }),
      )
      .optional()
      .default([]),
    sort: z
      .array(z.object({ orderBy: fieldKey, direction: sortDirection }))
      .min(1),
    reorder: orNull(z.object({ operation: nonEmptyString() })),
  });
  const listViewSchema = z.union([
    boardListViewSchema,
    z.enum(BUILT_IN_LIST_VIEWS),
    z.strictObject({
      kind: z.literal("slot"),
      id: sectionId,
      label: nonEmptyString(),
      /** Route-only search keys the slot view reads (`urlStringParam`). */
      searchKeys: list(nonEmptyString()),
    }),
  ]);

  // Everything a generic surface needs to present an entity — and nothing a
  // surface computes. Kept data-only (strings and enums) so the eager client
  // roster and the Swift catalog can carry it verbatim; one declaration, two
  // renderers.
  const entityPresentationMetadataSchema = z.strictObject({
    titleField: nonEmptyString(),
    /** Ordered disambiguating list fields for Cmd+K and full search; no fallbacks. */
    searchFacts: z.array(nonEmptyString()).max(2).default([]),
    /**
     * The wayfinding line an entity's records live on, or `null` for one
     * that belongs to no line (image). Drives nav grouping, domain colours
     * and the native shell's sections.
     */
    domain: z.enum(WAYFINDING_DOMAINS).nullable(),
    /** One sentence for the records catalog and nav. */
    description: nonEmptyString(),
    /**
     * `false` keeps a web-only root (operator plumbing) out of native
     * Browse and the native sidebar; its records still open natively from
     * links. Web navigation ignores it.
     */
    nativeBrowse: flag(true),
    emptyState: z.strictObject({
      title: nonEmptyString(),
      description: nonEmptyString(),
      actionLabel: nonEmptyString().optional(),
    }),
    recordEmojiField: orNull(fieldKey),
    /**
     * A readable text field whose value this record's title usually repeats
     * as a prefix (an expense's vendor). Record pills cut it from the title
     * and draw it as the muted qualifier.
     */
    recordQualifierField: orNull(fieldKey),
    /** Read projection naming the entity whose standard glyph represents this record. */
    recordIconEntityField: orNull(fieldKey),
    /**
     * A record without an emoji or image takes the glyph of the `options`
     * enum option whose value the readable `field` holds.
     */
    recordGlyph: orNull(z.strictObject({ field: fieldKey, options: fieldKey })),
    /**
     * The record's state, drawn once as a badge in its list cell and detail
     * header and compiled into the `PHASE_GROUPING_KEY` grouping. `field` is a
     * status roster whose options declare `phase`; `reason` is muted text
     * after the label; `wait` is a run-wait value (kind, queue position,
     * estimate); a true `stalled` places the record in `needs`. `recentBy`
     * and `recentDays` bound the finished phase to that many days.
     */
    state: orNull(
      z.strictObject({
        field: fieldKey,
        reason: fieldKey.optional(),
        wait: fieldKey.optional(),
        stalled: fieldKey.optional(),
        recentBy: fieldKey.optional(),
        recentDays: z.number().int().positive().optional(),
      }),
    ),
    /** A `ProgressValue` field drawn as the record's progress, with an optional note. */
    progress: orNull(
      z.strictObject({ field: fieldKey, note: fieldKey.optional() }),
    ),
    /** The roster field naming what kind of record this is: a title tag, and its option `explanation`. */
    kind: orNull(z.strictObject({ field: fieldKey })),
    /**
     * The record page, in reading order. Guide: `SECTIONS.md`.
     */
    sections: sectionSchemas.sections,
    sameOutput: sectionSchemas.sameOutput,
    leftOut: sectionSchemas.leftOut,
    detail: z
      .strictObject({
        hero: z
          .strictObject({
            /** An enum or boolean field rendered as the title chip. */
            chip: orNull(fieldKey),
            /**
             * The field the detail read's `breadcrumb` projection walks: a
             * reference (a location's ancestry, else the one record), or a
             * placement object carrying `locationId`.
             */
            breadcrumb: orNull(fieldKey),
            /**
             * A date or timestamp field recording when the thing happened,
             * shown before the ingest `createdAt`. `label` defaults to the
             * field's label; `futureLabel` replaces it while the value is
             * still ahead of today (a meal is "Planned", then "Eaten").
             */
            when: orNull(
              z.strictObject({
                field: fieldKey,
                label: z.string().optional(),
                futureLabel: z.string().optional(),
              }),
            ),
            /** Workflow verbs after the derived `edit` (present with an update contract). */
            extraActions: list(actionKey),
          })
          .prefault({})
          .transform(({ chip, breadcrumb, when, extraActions }) => ({
            chip,
            breadcrumb,
            when,
            actions: extraActions,
          })),
        /**
         * Up to four `hero.extraActions` verbs every client offers as the
         * record's leading buttons, ahead of the More menu.
         */
        quickActions: z.array(actionKey).max(4).optional().default([]),
        /**
         * Updatable fields offered as tonal action-bar tiles after the quick
         * actions (four tiles in all); each opens the field's inline editor.
         */
        quickFields: list(fieldKey),
        /** Native phone hero image: a tile beside the title, or a full-width banner. */
        heroMedia: z.enum(["tile", "banner"]).optional().default("tile"),
        /** Only these relations contribute dated records to merged activity. */
        activityRelations: z
          .array(
            z.strictObject({
              relation: nonEmptyString(),
              dateField: fieldKey,
            }),
          )
          .optional()
          .default([]),
        /**
         * Labelled lines under the record's title, in order. Each `field` is a
         * text, `labelField` or `displayItem` value; references stay links.
         */
        lines: z
          .array(z.strictObject({ label: nonEmptyString(), field: fieldKey }))
          .max(MAX_DETAIL_LINES)
          .optional()
          .default([]),
        /** A stored AI-written summary of the record, drawn under the lines. */
        aiSummary: orNull(fieldKey),
        /** Ambiguous relation back-filters, keyed by relation name. */
        relationFilterOverrides: z
          .record(
            nonEmptyString(),
            z.strictObject({
              descriptor: nonEmptyString(),
              prefill: z
                .strictObject({
                  field: nonEmptyString(),
                  intent: nonEmptyString().optional(),
                })
                .nullable()
                .optional(),
            }),
          )
          .optional()
          .default({}),
        /**
         * `many` relations this page deliberately renders no table for,
         * each with the reason. Every other `many` relation onto a list
         * entity gets a derived relation section; a relation whose target
         * has no list is recorded here by the compiler.
         */
        omitRelations: z
          .record(nonEmptyString(), nonEmptyString("must give a reason"))
          .optional()
          .default({}),
      })
      .prefault({}),
    list: z
      .strictObject({
        /** The first view is the default; `table` when omitted. */
        views: z.array(listViewSchema).min(1).optional().default(["table"]),
        /** Switch between the list and its slot views in the header instead of Display › Layout. */
        viewSwitcher: flag(false),
        /** URL-compatible aliases for retired view ids, mapped before rendering. */
        viewAliases: z
          .record(nonEmptyString(), nonEmptyString())
          .optional()
          .default({}),
        /** Full-filter server aggregates to present on every list client. */
        evidenceMetrics: z
          .array(
            z.strictObject({
              key: nonEmptyString(),
              label: nonEmptyString(),
              description: nonEmptyString(),
              format: z.enum(["currency", "integer"]),
              /** The contributor grain, used in coverage and average guidance. */
              unit: nonEmptyString(),
              /** Visible in the compact totals; all metrics remain in details. */
              summary: flag(true),
              rows: derivedKey,
              identity: derivedKey,
              value: derivedKey,
              /** Optional boolean column admitting a contributor to this metric. */
              where: derivedKey.optional(),
              /** Group key → contributor reference column, matched on the same row. */
              bindings: z
                .record(nonEmptyString(), derivedKey)
                .optional()
                .default({}),
            }),
          )
          .optional()
          .default([]),
        totals: z
          .array(
            z
              .strictObject({
                id: nonEmptyString(),
                label: nonEmptyString(),
                keys: z.union([
                  z.tuple([nonEmptyString()]),
                  z.tuple([nonEmptyString(), nonEmptyString()]),
                ]),
                format: z.enum(["currency", "currencyRange", "integer"]),
                /**
                 * How matching records combine: `"sum"` (default) adds values;
                 * `"avg"` averages non-null values (e.g. asking prices).
                 */
                aggregate: z.enum(["sum", "avg"]).optional().default("sum"),
                /**
                 * Also compute the metric per list group, over distinct
                 * records. Summed money needs a canonical additive SQL value
                 * (Expense-derived); averaged money needs `display.summary: "avg"`.
                 */
                group: flag(false),
                /** Cached contributors required before this total is complete. */
                requiresResults: z.array(derivedKey).min(1).optional(),
              })
              .refine(
                (total) =>
                  (total.format === "currencyRange") ===
                  (total.keys.length === 2),
                "currencyRange requires two sum keys; other totals require one",
              )
              .refine(
                (total) =>
                  total.aggregate !== "avg" || total.format !== "currencyRange",
                "avg aggregate cannot be combined with currencyRange",
              ),
          )
          .optional()
          .default([]),
        /** Replaces the subtitle inferred from mobile card placement. */
        shelfSubtitleOverride: z.array(fieldKey).optional(),
        /**
         * The entity has a second row line: its `mobile.slot: "subtitle"`
         * fields. Native shows the first populated one; web single-line rows
         * draw only the name and two-line rows (Display › Rows) draw the
         * subtitle fields under it.
         */
        titleSubtitle: flag(false),
        /**
         * The grouping a fresh list opens with when the URL names none. An
         * empty URL `groupBy` still wins as explicit None.
         */
        defaultGroupBy: listGroupByDimensionsSchema.optional().default([]),
        /**
         * Quick-slice triage strip shown above the list table with live facet
         * counts (`All` + one pill per bucket). Omit to infer from the entity's
         * primary member, state, or bounded enum filter; pass `null` to disable.
         */
        triageStrip: z
          .strictObject({
            field: fieldKey,
            secondaryField: fieldKey.optional(),
          })
          .nullable()
          .optional(),
        /**
         * The filter a fresh list opens with, as column filters (`id` names a
         * declared filter, the value what its control would hold). Applies
         * only while the URL names no filter of its own; clearing it writes
         * `filters=none`, so the person's choice to see everything survives a
         * reload. Positive on purpose: to hide ephemeral runs, select the
         * triggers people start.
         */
        initialFilter: z
          .array(
            z.strictObject({
              id: fieldKey,
              value: z.union([z.string(), z.array(z.string()).min(1)]),
            }),
          )
          .optional()
          .default([]),
        /**
         * Named starting points for the list: pinned filters plus an
         * optional sort and curated column visibility. Applying one sets
         * real column-filter state, so a view and a shared link are the
         * same thing. The compiler checks every filter id and value against
         * `filters.descriptors` and every layout column against the
         * declared list columns. `problem` additionally publishes the view
         * as a Problems section.
         */
        savedViews: z
          .array(
            z.strictObject({
              id: nonEmptyString(),
              label: nonEmptyString(),
              description: nonEmptyString(),
              filters: z
                .array(
                  z.strictObject({
                    id: nonEmptyString(),
                    value: z.union([z.string(), z.array(z.string()).min(1)]),
                  }),
                )
                .min(1),
              /** A guided pass the view leads into. */
              flow: orNull(
                z.strictObject({
                  kind: z.literal("shelf-triage"),
                  label: nonEmptyString(),
                }),
              ),
              sort: orNull(
                z.array(
                  z.strictObject({
                    id: nonEmptyString(),
                    desc: bool(),
                  }),
                ),
              ),
              /** The list view (`table`, `shelf`, ...) the view opens in. */
              view: orNull(nonEmptyString()),
              /** Default layout and available controls in the inventory shelf. */
              inventoryPresentation: inventoryPresentationSchema.optional(),
              /** The `model.grouping` field the view opens grouped by. */
              groupBy: listGroupByDimensionsSchema.optional().default([]),
              /** The Pivot cell share (`?share=`) the view opens with. */
              share: orNull(z.enum(pivotShares)),
              /**
               * A shortcut on another surface. `home` lists the view in
               * the home "Your views" row on web and Apple, by `order`.
               */
              pin: orNull(
                z.strictObject({
                  surface: z.literal("home"),
                  order: z.number().int().nonnegative(),
                  links: z
                    .array(
                      z.strictObject({
                        entity: nonEmptyString(),
                        view: nonEmptyString(),
                        label: nonEmptyString(),
                      }),
                    )
                    .optional(),
                }),
              ),
              /** Columns the view reveals (or hides) when applied. */
              layout: orNull(
                z.strictObject({
                  columnVisibility: z.record(nonEmptyString(), bool()),
                }),
              ),
            }),
          )
          .optional()
          .default([]),
        /** A declared filter column promoted to search, or a custom transport parameter (for example USDA nameFilter). */
        primarySearch: orNull(
          z.strictObject({
            key: nonEmptyString(),
            placeholder: nonEmptyString(),
          }),
        ),
        /**
         * Stored fields pinned to NULL on every list and count read: the
         * list's static row scope (an ingredient list holds standalone rows,
         * never a recipe's own). It shows no chip, and a request cannot
         * lift it.
         */
        scope: list(fieldKey),
        /**
         * Related scopes: a request key whose value is the `filters`
         * entity's own list filter record, matched through `via` (a path or
         * a row-set terminal that leads to that entity). A project page
         * scopes its task and expense lists by the projects its filters
         * select. A scope is not a filter descriptor: no chip, Exclude,
         * any-of, sort or group.
         */
        scopes: z
          .record(
            nonEmptyString(),
            z.strictObject({
              via: nonEmptyString(),
              filters: nonEmptyString(),
            }),
          )
          .optional()
          .default({}),
        /**
         * Nest the table under the declared `model.hierarchy`: each row
         * sits under its parent. The server pages the roots and each
         * parent's children (`nesting` on every list read); a row whose
         * parent does not match the filters stays a root, so filtering
         * never hides it. `toggle` offers a nested/flat switch whose
         * opening state is `defaultNested`.
         */
        tree: orNull(
          z.strictObject({
            toggle: flag(false),
            defaultNested: flag(true),
            /**
             * Folds sibling rows into one batch row per `by` value when a
             * request asks for `nesting.batches`. A row joins only while
             * every `when` filter matches, it is not member-started, and
             * its phase is not `needs`; a value needs two such rows.
             */
            batch: orNull(
              z.strictObject({
                by: fieldKey,
                when: z
                  .array(
                    z.strictObject({
                      id: fieldKey,
                      value: z.union([z.string(), z.array(z.string()).min(1)]),
                    }),
                  )
                  .min(1),
              }),
            ),
          }),
        ),
        /**
         * Default columns for every embedded detail-page relation table
         * targeting this entity (the identity column is implied). Relation
         * sections without an explicit `columns` inherit this list minus their
         * `backReferenceColumn`.
         */
        embeddedColumns: orNull(z.array(nonEmptyString()).min(1)),
        /**
         * Bumped when a list's default layout changes enough that saved
         * native table layouts should start over; unset keeps them.
         */
        layoutRevision: orNull(z.number().int().positive()),
        /**
         * Workflow verbs from `action-verbs.ts`, ahead of the verbs derived
         * from eligible updates (`bulkEdit`) and capabilities (kernel `merge`, kernel `delete`).
         */
        extraActions: list(actionKey),
        /**
         * One or two `extraActions` verbs a row offers first: the leading
         * swipe and the first row-menu items.
         */
        quickActions: z.array(actionKey).max(2).optional().default([]),
        /**
         * Up to two aligned trailing columns on native rows (number, money,
         * amount or date fields), each with an optional secondary `sub` value.
         * `total: "sum" | "avg"` adds the field to grouped metrics so group
         * headers and selections show server totals or averages.
         */
        rail: z
          .array(
            z.strictObject({
              field: fieldKey,
              sub: fieldKey.optional(),
              total: z.enum(["sum", "avg"]).optional(),
            }),
          )
          .max(2)
          .optional()
          .default([]),
        /** A list verb drawn as the row's leading control (a task's Done). */
        rowCommand: actionKey.nullable().optional().default(null),
        /**
         * Replaces the derived native swipe actions with these list verbs, or
         * `false` for none. Unset derives them from quick and one-tap verbs.
         */
        swipe: z
          .union([
            z.literal(false),
            z.strictObject({
              leading: z.array(actionKey).optional(),
              trailing: z.array(actionKey).optional(),
            }),
          ])
          .nullable()
          .optional()
          .default(null),
        links: z
          .array(
            z.strictObject({
              label: nonEmptyString(),
              path: nonEmptyString(),
            }),
          )
          .optional()
          .default([]),
        timeline: orNull(
          z.strictObject({
            /** Date fields the default timeline emits `field:<key>` events for. */
            fields: list(fieldKey),
            lifecycle: z
              .strictObject({
                /**
                 * An ordered fallback: the first key with a non-null value
                 * on a record starts its interval (e.g. a nursery-bought
                 * planting starts at `transplantedOn`, not `sowedOn`).
                 */
                start: z.union([
                  fieldKey.transform((key) => [key]),
                  z.array(fieldKey).min(1),
                ]),
                milestones: list(fieldKey),
                end: fieldKey.nullable().optional().default(null),
              })
              .nullable()
              .optional()
              .default(null),
          }),
        ),
      })
      .prefault({})
      .transform(
        ({
          extraActions,
          quickActions,
          rail,
          rowCommand,
          swipe,
          views,
          viewSwitcher,
          viewAliases,
          totals,
          evidenceMetrics,
          shelfSubtitleOverride,
          titleSubtitle,
          defaultGroupBy,
          triageStrip,
          initialFilter,
          savedViews,
          primarySearch,
          scope,
          scopes,
          tree,
          embeddedColumns,
          layoutRevision,
          links,
          timeline,
        }) => ({
          savedViews,
          views,
          viewSwitcher,
          viewAliases,
          totals,
          evidenceMetrics,
          metrics: listGroupMetricKeys(totals, rail),
          shelf:
            shelfSubtitleOverride === undefined
              ? null
              : { subtitle: shelfSubtitleOverride },
          titleSubtitle,
          defaultGroupBy,
          triageStrip,
          initialFilter,
          primarySearch,
          scope,
          scopes,
          tree,
          embeddedColumns,
          layoutRevision,
          actions: extraActions,
          quickActions,
          rail,
          rowCommand,
          swipe,
          links,
          timeline,
        }),
      ),
    edit: z
      .strictObject({
        /**
         * Titled editor sections, in order. Every controlled field no
         * section names joins the untitled `main` section, which leads
         * unless a bare `{ id: "main" }` entry places it.
         */
        sections: z
          .array(
            z
              .strictObject({
                id: sectionId,
                title: nonEmptyString().optional(),
                fields: z.array(fieldKey).min(1).optional(),
              })
              .superRefine((section, context) => {
                const named =
                  section.title !== undefined || section.fields !== undefined;
                if (section.id === "main" && named)
                  context.addIssue({
                    code: "custom",
                    message:
                      'main is reserved for the untitled remainder; place it with a bare { id: "main" }',
                  });
                if (
                  section.id !== "main" &&
                  (section.title === undefined || section.fields === undefined)
                )
                  context.addIssue({
                    code: "custom",
                    message: "needs a title and fields",
                  });
              })
              .transform(({ id, title, fields }) =>
                title === undefined || fields === undefined
                  ? { id, title: null, fields: null }
                  : { id, title, fields },
              ),
          )
          .optional()
          .default([]),
        /**
         * Fields hidden from the generic editor while `field` is
         * present/absent in the **live form** (not the record), evaluated
         * reactively in create and update mode (e.g. hide `lineKind`
         * once `productId` is picked). "Present" means a non-empty
         * trimmed string / non-null id, mirroring `control.suggest`'s
         * basis-presence rule.
         */
        hiddenWhen: z
          .array(
            z.strictObject({
              field: fieldKey,
              present: bool(),
              fields: z.array(fieldKey).min(1),
            }),
          )
          .optional()
          .default([]),
      })
      .prefault({}),
  });

  return {
    entityRouteMetadataSchema,
    entityIdentifiersMetadataSchema,
    entityPresentationMetadataSchema,
  };
};

export type EntityPresentation =
  import("../definition").EntityDeclarationMetadata["presentation"];
type EntityListTimeline = NonNullable<EntityPresentation["list"]["timeline"]>;
type EntityTimelineLifecycle = NonNullable<EntityListTimeline["lifecycle"]>;

export type CompiledEntityPresentation = Omit<
  EntityPresentation,
  | "detail"
  | "list"
  | "edit"
  | "recordGlyph"
  | "sections"
  | "sameOutput"
  | "leftOut"
> & {
  /** The resolved record page every client and server read consumes. */
  page: ResolvedRecordPage;
  /**
   * The entity's icon is the `packages/schemas/src/values/icons.ts` entry named by
   * its key; `emoji` is that entry's text fallback, copied in at compile time.
   */
  icons: { emoji: string };
  recordGlyph: CompiledRecordGlyph | null;
  edit: Omit<EntityPresentation["edit"], "sections"> & {
    /** Every controlled roster field, each in exactly one section. */
    sections: readonly CompiledEditSection[];
  };
  detail: Omit<EntityPresentation["detail"], "hero"> & {
    /** Field keys declaring `display.preview`, in model order. */
    preview: readonly string[];
    hero: Omit<EntityPresentation["detail"]["hero"], "images" | "actions"> & {
      images: boolean;
      actions: readonly string[];
    };
  };
  // `scope` and `scopes` compile into the server's list fields only.
  list: Omit<
    EntityPresentation["list"],
    | "timeline"
    | "shelf"
    | "actions"
    | "tree"
    | "scope"
    | "scopes"
    | "triageStrip"
  > & {
    actions: readonly string[];
    /** Resolved quick-slice triage strip above the list table, or null when omitted. */
    triageStrip: {
      field: string;
      secondaryField: string | null;
    } | null;
    /** `list.tree` resolved against `model.hierarchy`. */
    tree:
      | (NonNullable<EntityPresentation["list"]["tree"]> & {
          parentField: string;
        })
      | null;
    /**
     * Every compiled list has a card presentation. Declarations may refine its
     * caption, while the compiler supplies a mobile-subtitle fallback.
     */
    shelf: { subtitle: readonly string[] };
    timeline:
      | (Omit<EntityListTimeline, "lifecycle"> & {
          lifecycle:
            | (Omit<EntityTimelineLifecycle, "start"> & {
                /** Ordered fallback: the first key with a non-null value starts the interval. */
                start: readonly string[];
              })
            | null;
        })
      | null;
  };
};
/** A declared section with its relation plan, before outputs are resolved. */
export type CompiledSection = DeclaredSection & {
  plan?: import("../relation-plan").CompiledRelationSectionPlan;
};
export type EntityListView = EntityPresentation["list"]["views"][number];
type EntitySlotListView = Extract<EntityListView, { kind: "slot" }>;
export type EntityBoardListView = Extract<EntityListView, { kind: "board" }>;

export const isSlotListView = (
  view: EntityListView,
): view is EntitySlotListView =>
  typeof view === "object" && view.kind === "slot";
/** The id a view is addressed by in `?view=`. */
export const listViewId = (view: EntityListView): string =>
  typeof view === "object" ? view.id : view;
