import { presenceOptions, relatedFilterTriplet } from "./filter-helpers";
import { fkEdge } from "./edges";
import {
  defaultVal,
  entitySelect,
  hiddenField,
  idField,
  optionalVal,
  readField,
  readOnly,
  requiredVal,
  timestampField,
} from "./field-policy";
import { workDiagnosticFacts } from "../work-diagnostic-facts";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import {
  historicalDateRangePresets,
  dateRangeSchema,
  storedDateRangeSchema,
} from "../date-range";
import { recordEmojiField } from "../emoji";
import {
  type DerivedStoredInput,
  defineEntity,
  defineEntityModel,
} from "./definition.js";
import { selectControlOptions } from "./select-control-options.js";
import {
  ledgerPartyShortcode,
  projectShortcode,
} from "../identifier-fields.js";
import { positiveMoneyNullable } from "@cubby/schemas/money";
import {
  googleDriveFolderUrl,
  portfolioUrl,
  projectKindSchema,
  projectStatusSchema,
} from "@cubby/schemas/project-fields";
import {
  projectDateWindow,
  projectRollup,
  projectRollupResult,
} from "@cubby/schemas/project-output-fields";
import {
  MAX_PROJECT_TREE_DEPTH,
  HOUSEHOLD_PROJECT_SHORTCODE,
  projectStatusValues,
} from "../project-fields.js";
import { z } from "zod";
import { TRADE_SUGGEST_RULE, tradeSchema } from "@cubby/schemas/task-fields";

/** Rows a project's folded dates read (stored derived inputs, ADR 0021). */
const PROJECT_DATE_INPUTS: DerivedStoredInput[] = [
  {
    table: "Project",
    match: { id: "id" },
    columns: ["startDate", "endDate", "status", "parentProjectId", "deletedAt"],
  },
  {
    table: "Project",
    match: { parentProjectId: "id" },
    columns: ["startDate", "endDate", "status", "parentProjectId", "deletedAt"],
  },
  {
    table: "Task",
    match: { projectId: "id" },
    columns: [
      "dueDate",
      "dueEndDate",
      "status",
      "projectId",
      "projectMode",
      "deletedAt",
    ],
  },
  {
    table: "Expense",
    match: { projectId: "id" },
    columns: ["date", "projectId", "purchaseId", "deletedAt"],
  },
  {
    table: "Purchase",
    match: { defaultProjectId: "id" },
    columns: ["date", "defaultProjectId", "deletedAt"],
  },
  {
    table: "Product",
    match: { id: "id" },
    columns: ["categoryId", "deletedAt"],
    path: [{ table: "Expense", from: "productId", to: "projectId" }],
  },
  {
    table: "ProductCategory",
    match: { id: "id" },
    columns: ["feature", "parentId", "deletedAt"],
    path: [
      { table: "Product", from: "categoryId", to: "id" },
      { table: "Expense", from: "productId", to: "projectId" },
    ],
  },
  {
    table: "SpendingCategory",
    match: { id: "id" },
    columns: ["deletedAt"],
    path: [
      {
        table: "Expense",
        from: "spendingCategoryId",
        to: "projectId",
      },
    ],
  },
  // A subtask's effective project belongs to its parent, not its null projectId.
  {
    table: "Task",
    match: { parentTaskId: "id" },
    columns: [
      "dueDate",
      "dueEndDate",
      "status",
      "parentTaskId",
      "projectId",
      "projectMode",
      "deletedAt",
    ],
    path: [{ table: "Task", from: "id", to: "projectId" }],
  },
  {
    table: "Task",
    match: { id: "id" },
    columns: [
      "dueDate",
      "dueEndDate",
      "status",
      "parentTaskId",
      "projectId",
      "projectMode",
      "deletedAt",
    ],
    path: [
      { table: "Task", from: "id", to: "parentTaskId" },
      { table: "Task", from: "id", to: "projectId" },
    ],
  },
];
/** Allocations include complete Purchase siblings, defaults and food fallback. */
const PROJECT_ROLLUP_INPUTS: DerivedStoredInput[] = [
  ...PROJECT_DATE_INPUTS,
  {
    table: "Project",
    match: { id: "id" },
    columns: ["costEstimate", "deletedAt", "parentProjectId"],
  },
  {
    table: "Expense",
    match: { projectId: "id" },
    columns: [
      "cost",
      "future",
      "lineKind",
      "date",
      "purchaseId",
      "projectId",
      "productId",
      "deletedAt",
    ],
  },
  {
    table: "Expense",
    match: { purchaseId: "id" },
    path: [{ table: "Expense", from: "purchaseId", to: "projectId" }],
  },
  {
    table: "Expense",
    match: { purchaseId: "id" },
    path: [{ table: "Purchase", from: "id", to: "defaultProjectId" }],
  },
  {
    table: "Purchase",
    match: { id: "id" },
    path: [{ table: "Expense", from: "purchaseId", to: "projectId" }],
  },
  {
    table: "Project",
    match: { id: "id" },
    columns: ["deletedAt"],
    path: [
      { table: "Expense", from: "projectId", to: "purchaseId" },
      { table: "Expense", from: "purchaseId", to: "projectId" },
    ],
  },
  {
    table: "Project",
    match: { id: "id" },
    columns: ["deletedAt"],
    path: [
      { table: "Expense", from: "projectId", to: "purchaseId" },
      { table: "Purchase", from: "id", to: "defaultProjectId" },
    ],
  },
  {
    table: "Project",
    match: { id: "id" },
    columns: ["deletedAt"],
    path: [
      { table: "Purchase", from: "defaultProjectId", to: "id" },
      { table: "Expense", from: "purchaseId", to: "projectId" },
    ],
  },
  {
    table: "LedgerParty",
    match: { id: "id" },
    columns: ["name", "kind", "deletedAt"],
    path: [{ table: "Project", from: "assigneeId", to: "id" }],
  },
  // Food fallback has a fixed canonical target even when every source FK is null.
  ...["Expense", "Purchase", "Product", "ProductCategory"].map((table) => ({
    table,
    match: { id: "id" },
    targetWhere: { shortcode: HOUSEHOLD_PROJECT_SHORTCODE },
  })),
  {
    table: "Project",
    match: { id: "id" },
    columns: ["deletedAt", "shortcode"],
    targetWhere: { shortcode: HOUSEHOLD_PROJECT_SHORTCODE },
  },
];
const inheritanceModeSchema = z.enum(["inherit", "explicit"]);
export const { definition, readSchemas } = defineEntityModel({
  key: "project",
  edges: [
    fkEdge({
      column: "Project.parentProjectId",
      from: "project",
      to: "project",
      toEnd: {
        role: "hierarchy",
        label: "sub-projects",
        description:
          "A project nested under this one; sub-project dates and totals roll up into the parent's derived window.",
      },
      order: 0,
      onDelete: {
        code: "block-live-child",
        effect: "block",
        description:
          "A project with live sub-projects can't be deleted — delete or reparent them first.",
      },
    }),
    fkEdge({
      column: "Task.projectId",
      from: "task",
      to: "project",
      toEnd: {
        role: "owned-child",
        label: "tasks",
        description:
          "A task filed under this project; deleting the project takes its tasks with it.",
      },
      order: 1,
      onDelete: {
        code: "block-live-task",
        effect: "block",
        description:
          "A project with live tasks can't be deleted — delete or reassign them first.",
        handler: {
          module: "~/server/domains/project/repo/crud",
          export: "refuseProjectTaskMembership",
        },
      },
    }),
    fkEdge({
      column: "Purchase.defaultProjectId",
      from: "purchase",
      to: "project",
      toEnd: {
        role: "ledger",
        label: "purchase defaults",
        description:
          "The default project inherited by purchase items without an override.",
      },
      order: 2,
      onDelete: {
        code: "block-live-purchase-default",
        effect: "block",
        description:
          "A project selected as a live purchase default cannot be deleted until the purchase is reassigned.",
      },
    }),
    fkEdge({
      column: "Expense.projectId",
      from: "expense",
      to: "project",
      toEnd: {
        role: "ledger",
        label: "expenses",
        description:
          "A spend-ledger line rolled up under this project — all money lives on Expense, so this is the source of the project's cost total.",
      },
      order: 3,
      onDelete: {
        code: "block-live-expense",
        effect: "block",
        description:
          "A project with live expenses can't be deleted — delete or reassign them first.",
        handler: {
          module: "~/server/domains/project/repo/crud",
          export: "refuseProjectExpenseMembership",
        },
      },
    }),
    fkEdge({
      column: "EntityAttachment.entityId",
      from: "row:EntityAttachment",
      to: "project",
      partitioned: true,
      toEnd: {
        role: "media",
        label: "project photos",
        description: "A photo or document attached to this project.",
      },
      order: 4,
      onDelete: {
        code: "soft-delete-association",
        effect: "soft-delete",
        description:
          "Image associations are soft-deleted with the project, and each file is\n      deleted too unless something else still references it.",
      },
    }),
    fkEdge({
      column: "EntityExternalId.entityId",
      from: "row:EntityExternalId",
      to: "project",
      partitioned: true,
      toEnd: {
        role: "metadata",
        label: "external ids",
        description:
          "An identifier another system gives this record (an ASIN, a barcode, a Drive folder); says nothing about ownership or spend.",
      },
      order: 5,
      onDelete: {
        code: "soft-delete-metadata",
        effect: "soft-delete",
        description:
          "Outside identifiers (such as a Drive folder) are soft-deleted with the record, releasing them to be recorded again.",
      },
    }),
  ],

  names: { singular: "Project", plural: "Projects" },
  route: { basePath: "projects" },
  table: "Project",
  identifiers: { brand: "ProjectId", shortcode: "PRJ-" },
  presentation: {
    searchFacts: ["dates", "spent"],
    edit: {
      sections: [
        {
          id: "defaults",
          title: "Defaults",
          fields: ["locations", "assigneeId", "defaultTrade"],
        },
        {
          id: "budget",
          title: "Budget",
          fields: ["costEstimate"],
        },
        {
          id: "schedule",
          title: "Schedule",
          fields: ["dates"],
        },
        {
          id: "details",
          title: "Details",
          fields: ["notes", "googleDriveFolderUrl", "portfolioUrl"],
        },
      ],
    },
    recordEmojiField: "emoji",
    titleField: "name",
    domain: "house",
    description: "Household work grouped into durable projects.",
    emptyState: {
      title: "No projects yet",
      description:
        "Track household projects from planning to done \u2014 budget, timeline, and every task and expense along the way.",
      actionLabel: "New Project",
    },
    icons: { phosphor: "Hammer", sfSymbol: "hammer", emoji: "🛠️" },
    detail: {
      quickFields: ["status", "assigneeId"],
      summary: [
        {
          kind: "fields",
          id: "progress",
          title: "Progress",
          fields: ["taskProgress"],
        },
        {
          kind: "report",
          id: "budget-coverage",
          title: "Budget",
          slot: "project.budget",
        },
        {
          kind: "chart",
          id: "monthly-spend",
          title: "Spend, 12 mo",
          viewKey: "relation:expenses",
        },
        {
          kind: "records",
          id: "blockers",
          title: "Blockers",
          viewKey: "relation:blocked-by",
        },
        {
          kind: "fields",
          id: "dates",
          title: "Dates",
          fields: ["dates"],
        },
        {
          kind: "records",
          id: "purchased-products",
          title: "Bought",
          viewKey: "relation:purchased-products",
        },
      ],

      activityRelations: [
        { relation: "purchases", dateField: "date" },
        { relation: "defaultPurchases", dateField: "date" },
        { relation: "tasks", dateField: "dueDate" },
        { relation: "expenses", dateField: "date" },
        { relation: "images", dateField: "capturedAt" },
      ],
      relationFilterOverrides: {
        purchases: { descriptor: "related:purchase.projects" },
        "purchased-products": { descriptor: "related:product.projects" },
        resources: { descriptor: "usedOnProjectId" },
      },
      omitRelations: {
        "blocked-by":
          "The Dependencies section edits Blocked by and Blocking in place.",
        "task-products":
          "The Tasks table shows each task's subject product; Resources and Purchased products cover the rest.",
        defaultPurchases:
          "A subset of the Purchases table; each purchase shows its default project as a field.",
      },
      hero: {
        chip: "status",

        extraActions: ["setStatus"],
      },
      sections: [
        {
          kind: "relation",
          id: "tasks",
          title: "Tasks",
          relation: "tasks",
          filter: { descriptor: "projectId" },
          groupBy: "status",
          sort: { field: "dueDate", direction: "desc" },
        },
        {
          kind: "fields",
          id: "overview",
          title: "Record",
          fields: ["emoji", "name", "status", "kind", "parentProjectId"],
        },
        {
          kind: "fields",
          id: "notes",
          title: "Notes",
          fields: ["notes"],
        },
        {
          kind: "slot",
          id: "schedule",
          title: "Schedule",
          group: "standalone",
        },
        {
          kind: "fields",
          id: "schedule-dates",
          title: "Schedule",
          fields: ["dates"],
        },
        { kind: "slot", id: "budget", title: "Budget" },
        {
          kind: "fields",
          id: "budget-estimate",
          title: "Budget",
          fields: ["costEstimate"],
        },
        {
          kind: "fields",
          id: "dependencies",
          title: "Dependencies",
          fields: ["blockedByIds", "blockingIds"],
        },
        {
          kind: "fields",
          id: "defaults",
          title: "Defaults",
          fields: ["locations", "assigneeId", "defaultTrade"],
        },
        {
          kind: "fields",
          id: "resource-links",
          title: "Resources",
          fields: ["googleDriveFolderUrl", "portfolioUrl"],
        },
        {
          kind: "slot",
          id: "contribution",
          title: "Contribution",
        },
        {
          kind: "slot",
          id: "analytics",
          title: "Analytics",
        },
        {
          kind: "fields",
          id: "coverage",
          title: "Coverage and summaries",
          fields: ["updatedAt"],
        },
      ],
    },
    list: {
      rail: [{ field: "spent" }, { field: "costEstimate" }],
      quickActions: ["setStatus"],
      savedViews: [
        {
          id: "active",
          label: "Active",
          description: "Projects that have not been completed",
          filters: [
            {
              id: "status",
              value: projectStatusValues.filter((status) => status !== "done"),
            },
          ],
        },
        {
          id: "completed",
          label: "Completed",
          description: "Finished projects, including sub-projects",
          filters: [{ id: "status", value: ["done"] }],
        },
      ],
      totals: [
        {
          id: "costEstimate",
          label: "Estimates",
          keys: ["costEstimate"],
          format: "currency",
        },
      ],
      views: [
        "table",
        {
          kind: "board",
          id: "board",
          label: "Board",
          webOnly: true,
          groupBy: "status",
          groupings: ["status"],
          cardFields: ["dates", "taskProgress"],
          pageSize: 50,
          sort: [{ orderBy: "updatedAt", direction: "desc" }],
        },
        {
          kind: "slot",
          id: "calendar",
          label: "Calendar",
          searchKeys: ["period", "calendarDate"],
        },
        {
          kind: "slot",
          id: "schedule",
          label: "Schedule",
          searchKeys: ["rows"],
        },
        {
          kind: "slot",
          id: "overview",
          label: "Overview",
          searchKeys: ["rows"],
        },
        { kind: "slot", id: "analytics", label: "Analytics" },
      ],
      viewAliases: { gallery: "shelf" },
      extraActions: ["setStatus"],
    },
  },
  model: {
    hierarchy: {
      parentField: "parentProjectId",
      maxDepth: MAX_PROJECT_TREE_DEPTH,
    },
    fields: [
      {
        audit: false,
        ...recordEmojiField,
        control: {
          ...recordEmojiField.control,
          suggest: {
            ...recordEmojiField.control.suggest,
            basis: ["name", "notes", "kind"],
          },
        },
      },
      {
        key: "name",
        kind: "text",
        control: { kind: "text", placeholder: "What are you working on?" },
        display: { standard: "name" },
        validation: requiredVal(z.string().min(1)),
      },
      {
        key: "status",
        kind: "enum",
        control: {
          kind: "select",
          options: selectControlOptions.projectStatus,
        },
        display: {
          columnGroup: "Plan",
          mobile: { slot: "subtitle", priority: 10 },
        },
        validation: defaultVal(projectStatusSchema, "planning"),
      },
      {
        key: "kind",
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          options: selectControlOptions.projectKind,
          suggest: {
            basis: ["name", "notes"],
            rules: [
              `You are a project classification assistant. Given a project name and notes, determine the most appropriate kind.

Rules:
1. Match the primary subject of the project, not incidental tasks within it.
2. Remodeling a room or structure is "renovation". Standalone home maintenance, repair, or replacement, such as replacing a ceiling light or furnace, is "household", even when the name mentions a room.
3. Building or restoring furniture is "furniture", except shop fixtures such as workbenches, jigs, and tool storage, which are "workshop".
4. Growing plants and caring for them is "garden". Permanent outdoor construction, including paving, retaining walls, and irrigation infrastructure, is "renovation".`,
            ],
          },
        },
        display: { columnGroup: "Plan" },
        validation: defaultVal(projectKindSchema.nullable(), null),
      },
      {
        key: "locations",
        kind: "text-array",
        collection: { key: "value" },
        control: { kind: "specialized", renderer: "tag-list" },
        display: { list: false },
        resolution: {
          reset: { locationsMode: "inherit", locations: [] },
          none: { locationsMode: "explicit", locations: [] },
          redundancy: "eligible",
          inherit: {
            mode: { field: "locationsMode", inherit: "inherit" },
            from: ["hierarchy"],
          },
        },
        explanation: {
          ruleId: "project.effective-locations",
          description:
            "Explicit project locations win; otherwise the nearest parent project with explicit locations supplies them.",
          projections: {
            list: "locations",
            detail: "locations",
            summary: "locations",
          },
          sourceDependencies: [
            {
              path: "fields.locations.result.decision.provenance.source",
              label: "Source",
            },
            {
              path: "fields.locations.current.assignment.value",
              label: "Stored override",
            },
            {
              path: "fields.locations.current.controls.reset.preview.result.decision.outcome.value",
              label: "Inherited value",
            },
          ],
        },
        validation: {
          read: z.array(z.string()).describe("House/site names, free-form"),
          create: z.array(z.string()).default([]),
          update: z.array(z.string()).optional(),
        },
      },
      {
        output: false,
        key: "locationsMode",
        kind: "enum",
        validation: {
          read: null,
          create: inheritanceModeSchema.optional(),
          update: inheritanceModeSchema.optional(),
        },
        display: {
          optionRole: "category",
          optionColor: "domain-house",
          optionGlyph: {
            phosphor: "ArrowBendDownRight",
            sfSymbol: "arrow.turn.down.right",
          },
          valueOptions: [
            { value: "inherit", label: "Inherit" },
            { value: "explicit", label: "Explicit" },
          ],
        },
      },
      {
        key: "assigneeId",
        label: "Default assignee",
        kind: "identifier",
        nullable: true,
        reference: {
          entity: "ledgerParty",
          filters: [{ field: "kind", values: ["member"] }],
        },
        control: entitySelect(),
        display: {
          columnGroup: "Responsibility",
          columnLabel: "Assignee",
          width: "md",
          mobile: { slot: "meta", priority: 40, interactive: true },
        },
        resolution: {
          reset: { assigneeMode: "inherit", assigneeId: null },
          none: { assigneeMode: "explicit", assigneeId: null },
          redundancy: "eligible",
          inherit: {
            mode: { field: "assigneeMode", inherit: "inherit" },
            from: ["hierarchy"],
          },
        },
        explanation: {
          ruleId: "project.effective-assignee",
          description:
            "An explicit default assignee or None wins; otherwise follow the parent project default.",
          projections: {
            list: "assigneeId",
            detail: "assigneeId",
            summary: "assigneeId",
          },
          sourceDependencies: [
            {
              path: "fields.assigneeId.result.decision.provenance.source",
              label: "Source",
            },
            {
              path: "fields.assigneeId.current.assignment.value",
              label: "Stored override",
            },
            {
              path: "fields.assigneeId.current.controls.reset.preview.result.decision.outcome.value",
              label: "Inherited value",
            },
          ],
        },
        validation: optionalVal(ledgerPartyShortcode.nullable()),
      },
      {
        output: false,
        key: "assigneeMode",
        kind: "enum",
        validation: {
          read: null,
          create: inheritanceModeSchema.optional(),
          update: inheritanceModeSchema.optional(),
        },
        display: {
          optionRole: "category",
          optionColor: "domain-house",
          optionGlyph: {
            phosphor: "ArrowBendDownRight",
            sfSymbol: "arrow.turn.down.right",
          },
          valueOptions: [
            { value: "inherit", label: "Inherit" },
            { value: "explicit", label: "Explicit" },
          ],
        },
      },
      hiddenField("assigneeName", "text", z.string().nullable()),
      {
        key: "defaultTrade",
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          options: selectControlOptions.trade,
          // Project has no vendor field, unlike `expense.trade`/
          // `purchase.defaultTrade` — `name`/`notes`/`kind` are the only
          // signal available.
          suggest: {
            fillOnly: true,
            basis: ["name", "notes", "kind"],
            rules: [TRADE_SUGGEST_RULE],
          },
        },
        display: { list: false },
        resolution: {
          reset: { defaultTrade: null },
          redundancy: "eligible",
          inherit: { from: ["hierarchy"] },
        },
        explanation: {
          ruleId: "project.effective-default-trade",
          description:
            "A project trade override wins; otherwise the nearest parent project with a default trade supplies it.",
          projections: {
            list: "defaultTrade",
            detail: "defaultTrade",
            summary: "defaultTrade",
          },
          sourceDependencies: [
            {
              path: "fields.defaultTrade.result.decision.provenance.source",
              label: "Source",
            },
            {
              path: "fields.defaultTrade.current.assignment.value",
              label: "Stored override",
            },
            {
              path: "fields.defaultTrade.current.controls.reset.preview.result.decision.outcome.value",
              label: "Inherited value",
            },
          ],
        },
        validation: defaultVal(tradeSchema.nullable(), null),
      },
      {
        key: "costEstimate",
        kind: "number",
        nullable: true,
        control: {
          kind: "number",
          renderer: "money",
          placeholder: "e.g. 500",
        },
        display: {
          columnGroup: "Plan",
          columnBar: true,
          mobile: { slot: "trailing", priority: 10 },
          columnLabel: "Estimate",
          preview: true,
        },
        validation: {
          read: positiveMoneyNullable
            .describe("Budget estimate in dollars")
            .nullable(),
          create: positiveMoneyNullable.default(null),
          update: positiveMoneyNullable.optional(),
        },
      },
      {
        key: "parentProjectId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "project" },
        control: entitySelect(),
        display: { columnGroup: "Dependencies", columnLabel: "Parent" },
        validation: defaultVal(projectShortcode.nullable(), null),
      },
      {
        key: "dates",
        kind: "dateRange",
        nullable: true,
        dateRange: {
          start: "startDate",
          end: "endDate",
          semantics: "period",
        },
        control: { kind: "dateRange" },
        display: { columnGroup: "Plan", columnId: "startDate" },
        validation: {
          read: storedDateRangeSchema.nullable(),
          create: dateRangeSchema.nullable().default(null),
          update: dateRangeSchema.nullable().optional(),
        },
      },
      { output: false, key: "startDate", kind: "date", nullable: true },
      { output: false, key: "endDate", kind: "date", nullable: true },

      {
        key: "notes",
        kind: "text",
        nullable: true,
        control: { kind: "textarea" },
        display: { columnGroup: "Plan", width: "xl" },
        validation: {
          read: z.string().describe("Freeform markdown").nullable(),
          create: z.string().nullable().default(null),
          update: z.string().nullable().optional(),
        },
      },
      {
        key: "googleDriveFolderUrl",
        kind: "text",
        nullable: true,
        // Stored as a `(google-drive, folder)` EntityExternalId.
        provenance: {
          kind: "relation",
          sources: [{ label: "Google Drive folder identifier" }],
        },
        control: { kind: "text", renderer: "url" },
        display: { columnGroup: "References", columnLabel: "Drive folder" },
        validation: defaultVal(googleDriveFolderUrl, null),
      },
      {
        key: "portfolioUrl",
        kind: "text",
        nullable: true,
        control: { kind: "text", renderer: "url" },
        display: { columnGroup: "References", columnLabel: "Portfolio" },
        validation: defaultVal(portfolioUrl, null),
      },
      {
        audit: false,
        key: "blockedByIds",
        kind: "identifier",
        reference: { entity: "project", multiple: true },
        control: { kind: "specialized", renderer: "entity-multi-select" },
        display: { columnGroup: "Dependencies", columnLabel: "Blocked by" },
        validation: {
          read: z.array(projectShortcode),
          create: null,
          update: z
            .array(projectShortcode)
            .describe("Full replacement set of blocking-project ids")
            .optional(),
        },
      },
      idField(projectShortcode),
      {
        key: "parentProjectName",
        kind: "text",
        nullable: true,
        display: { columnGroup: "Dependencies", detail: false },
        provenance: {
          kind: "derived",
          sources: [{ entity: "project", relation: "parent" }],
        },
        explanation: {
          ruleId: "project.parentProjectName",
          description:
            "The parent project name is read from the current live parent project selected by this project's parent link.",
          readPath: "parentProjectName",
          sourceDependencies: [
            { path: "parentProjectId", label: "Parent project" },
          ],
        },
        validation: readOnly(z.string().nullable()),
      },
      readField("childProjectIds", "identifier", z.array(projectShortcode), {
        reference: { entity: "project", multiple: true },
        display: {
          columnGroup: "Dependencies",
          detail: false,
          columnLabel: "Subprojects",
        },
      }),
      readField("blockingIds", "identifier", z.array(projectShortcode), {
        reference: { entity: "project", multiple: true },
        display: { columnGroup: "Dependencies" },
      }),
      timestampField("createdAt", { detail: false, list: false }),
      timestampField("updatedAt"),
      hiddenField("rollup", "json", projectRollup.nullable(), {
        provenance: {
          kind: "derived",
          sources: [{ label: "Project activity and descendants" }],
        },
        storedKey: "rollups",
        storedPath: ["rollup"],
      }),
      // Preview projections of `rollup`: the numbers a hover asks for.
      {
        key: "spent",
        provenance: {
          kind: "derived",
          sources: [{ label: "Project expense allocations" }],
        },
        kind: "number",
        display: {
          detail: false,
          list: false,
          preview: true,
          format: "currency",
        },
        validation: readOnly(
          z
            .number()
            .describe("`rollup.spent`: the project's own net spend")
            .nullable(),
        ),
      },
      {
        key: "taskProgress",
        label: "Tasks",
        kind: "text",
        provenance: {
          kind: "derived",
          sources: [{ label: "Own task completion rollup" }],
        },
        display: {
          columnGroup: "Work",
          detail: false,
          preview: true,
          labelPath: "taskProgress",
          readFields: ["rollup"],
          renderer: { list: "task-progress" },
        },
        validation: readOnly(
          z
            .string()
            .describe("Done over total own tasks, e.g. `3/5`")
            .nullable(),
        ),
      },
      hiddenField("dateWindow", "json", projectDateWindow.nullable(), {
        provenance: {
          kind: "derived",
          sources: [{ label: "Project dates and activity" }],
        },
        storedKey: "rollups",
        storedPath: ["dateWindow"],
      }),
      { output: false, key: "shortcode", kind: "text" },
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
    ],
    storage: [
      "emoji",
      {
        key: "id",
        specialized: "primary-key:ProjectId",
      },
      { key: "shortcode", specialized: "shortcode" },
      "name",
      {
        key: "status",
        defaultValue: "'planning'",
        specialized: "enum:status",
      },
      { key: "kind", specialized: "enum:kind" },
      {
        key: "locations",
        defaultValue: "'{}'::text[]",
        specialized: "text-array",
      },
      {
        key: "locationsMode",
        defaultValue: "'inherit'",
        specialized: "enum:inheritance-mode",
      },
      "assigneeId",
      {
        key: "assigneeMode",
        defaultValue: "'inherit'",
        specialized: "enum:inheritance-mode",
      },
      { key: "defaultTrade", specialized: "enum:defaultTrade" },
      { key: "costEstimate", specialized: "double-precision" },
      "parentProjectId",
      "startDate",
      "endDate",
      "notes",
      "portfolioUrl",
      { key: "createdAt" },
      { key: "updatedAt", specialized: "updated-at" },
      "deletedAt",
    ],

    rows: {
      attentionItems: {
        label: "Attention items",
        repository: { type: "text" },
      },
    },
    stored: {
      workDiagnosticFacts: {
        compute: "project.workDiagnosticFacts",
        snapshotSource: {
          table: "ProjectReadSnapshot",
          value: "workDiagnosticFacts",
          computedAt: "workDiagnosticFactsComputedAt",
          decidedBy: "workDiagnosticFactsDecision",
          storage: "json",
          sort: "workDiagnosticFactsSort",
        },
        // This phase is hourly-only; source changes cannot admit legacy fan-out tickets.
        rebuildPhase: "diagnostics",
        publishes: "derivedValue",
        resultSchema: workDiagnosticFacts,
        clock: "householdDay",
        inputs: [
          // Global identity/connectivity diagnostics read physical graph sources
          // and retained matching evidence. Saves only defer fixed-anchor fanout.
          ...[
            "AiAnalysis",
            "Suggestion",
            "Cookbook",
            "Device",
            "Email",
            "EntityAttachment",
            "EntityExternalId",
            "EntityLink",
            "Expense",
            "ExpenseAttribution",
            "FinancialAccount",
            "FinancialTransaction",
            "FinancialTransactionAllocation",
            "GardenEntry",
            "Image",
            "ImageDerivative",
            "ImageSighting",
            "ImportSourceClaim",
            "ImportSourceOrder",
            "ImportSourceProduct",
            "Ingredient",
            "InventoryEntry",
            "LedgerParty",
            "LedgerTransfer",
            "Location",
            "Meal",
            "MealFoodEntry",
            "MealRecipe",
            "MealRecipePortion",
            "PhotoGroupProposal",
            "PhotoRunImage",
            "Plant",
            "Planting",
            "Product",
            "ProductCategory",
            "ProductUnitMapping",
            "Project",
            "Purchase",
            "PurchasePaymentEvidence",
            "Recipe",
            "RecipeSection",
            "RecipeSectionIngredient",
            "Shipment",
            "SourceTransactionRecord",
            "SpendingCategory",
            "Task",
            "TransactionImport",
            "Vendor",
            "VendorAccount",
          ].map((table) => ({
            table,
            match: { id: "id" },
            targetWhere: { shortcode: HOUSEHOLD_PROJECT_SHORTCODE },
          })),
          {
            table: "Entity",
            match: { id: "id" },
            columns: ["kind", "shortcode", "deletedAt"],
            targetWhere: { shortcode: HOUSEHOLD_PROJECT_SHORTCODE },
          },
          {
            table: "ProductConversionCoverage",
            match: { productId: "id" },
            targetWhere: { shortcode: HOUSEHOLD_PROJECT_SHORTCODE },
          },
          {
            table: "TransactionImportRecord",
            match: { importId: "id" },
            targetWhere: { shortcode: HOUSEHOLD_PROJECT_SHORTCODE },
          },
          // Run progress cannot change connectivity; only its Vendor edge and liveness can.
          {
            table: "Run",
            match: { id: "id" },
            columns: ["vendorId", "deletedAt"],
            targetWhere: { shortcode: HOUSEHOLD_PROJECT_SHORTCODE },
          },
          // Connectivity uses structural image-job references, never job progress.
          {
            table: "ImageProcessingJob",
            match: { id: "id" },
            columns: ["imageId"],
            targetWhere: { shortcode: HOUSEHOLD_PROJECT_SHORTCODE },
          },
          {
            table: "ExternalSource",
            match: { vendorId: "id" },
            columns: ["slug", "vendorId", "issuer"],
            targetWhere: { shortcode: HOUSEHOLD_PROJECT_SHORTCODE },
          },
        ],
        dependsOn: [
          { entity: "project", key: "rollups" },
          { entity: "product", key: "dataQuality" },
          { entity: "cookbook", key: "dataQuality" },
        ].map((upstream) => ({
          ...upstream,
          targetWhere: { shortcode: HOUSEHOLD_PROJECT_SHORTCODE },
        })),
      },
      rollups: {
        compute: "project.rollups",
        snapshotSource: {
          table: "ProjectReadSnapshot",
          value: "rollups",
          computedAt: "rollupsComputedAt",
          decidedBy: "rollupsDecision",
          storage: "json",
          sort: "rollupsSort",
        },
        publishes: "derivedValue",
        resultSchema: projectRollupResult,
        inputs: PROJECT_ROLLUP_INPUTS,
        dependsOn: [
          {
            entity: "project",
            key: "rollups",
            match: { parentProjectId: "id" },
          },
        ],
      },
    },
    derived: {
      spent: {
        type: "number",
        fromResult: { key: "rollups", path: ["rollup", "spent"] },
      },
      taskProgress: {
        type: "text",
        fromResult: { key: "rollups", path: ["taskProgress"] },
      },
      // Orders by the effective assignee's name.
      assigneeId: { via: "assignee" },
      // The effective start: the stored date, else the earliest task or
      // expense date in the subtree below an unset start. The view reuses the
      // hourly rollup date fold; retain the old target until the reader cutover
      // is verified and its source triggers and tickets can retire separately.
      startDate: {
        type: "date",
        stored: {
          compute: "project.startDate",
          snapshotSource: {
            table: "ProjectStartDateView",
            value: "value",
            computedAt: "computedAt",
            decidedBy: "decidedBy",
            sort: "sortDate",
            view: true,
          },
          inputs: PROJECT_DATE_INPUTS,
          dependsOn: [
            { entity: "project", key: "rollups", match: { id: "id" } },
            {
              entity: "project",
              key: "startDate",
              match: { parentProjectId: "id" },
            },
          ],
        },
      },
      // A displayable image (PDF attachments don't count).
      image: { type: "boolean" },
      // Tracker membership, from the attention rules over tasks and budgets.
      attention: { via: "attentionItems.type", requiresResult: "rollups" },
      dateRange: {
        predicate: "range",
        reason:
          "A project matches by its own dates or by any dated task or expense under it",
      },
      // The year of the subtree's effective end, folded in TS and stored.
      completionYear: {
        type: "text",
        stored: {
          compute: "project.completionYear",
          snapshotSource: {
            table: "ProjectReadSnapshot",
            value: "completionYear",
            computedAt: "completionYearComputedAt",
            decidedBy: "completionYearDecision",
            storage: "text",
            sort: "completionYearSort",
          },
          inputs: PROJECT_DATE_INPUTS,
          dependsOn: [
            {
              entity: "project",
              key: "completionYear",
              match: { parentProjectId: "id" },
            },
          ],
        },
      },
    },
    sort: {
      fields: [
        "assigneeId",
        "name",
        "status",
        "kind",
        "startDate",
        "costEstimate",
        "completionYear",
        "createdAt",
        "updatedAt",
      ],
    },
    grouping: ["completionYear", "status"],
    intents: {
      fields: {
        capture: [
          "emoji",
          "name",
          "status",
          "kind",
          "costEstimate",
          "parentProjectId",
          "locations",
          "locationsMode",
          "assigneeId",
          "assigneeMode",
          "defaultTrade",
          "dates",
        ],
        full: [
          "emoji",
          "name",
          "status",
          "kind",
          "parentProjectId",
          "dates",

          "costEstimate",
          "locations",
          "locationsMode",
          "assigneeId",
          "assigneeMode",
          "defaultTrade",
          "googleDriveFolderUrl",
          "portfolioUrl",
          "blockedByIds",
          "notes",
        ],
        status: ["emoji", "status"],
        kind: ["emoji", "kind"],
        dates: ["emoji", "dates"],
        parent: ["emoji", "parentProjectId"],
      },
      create: ["capture", "full"],
      update: ["full", "status", "kind", "dates", "parent"],
    },
  },
  fields: {
    list: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawProjectListItemOut",
    },
    detail: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawProjectOut",
    },

    mcpList: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawProjectListItemOut",
    },
    mcpDetail: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawProjectOut",
    },
  },
  storage: {
    indexes: [
      { on: ["status"] },
      { on: ["kind"] },
      { on: ["startDate"] },
      { trigram: "name" },
      {
        name: "Project_name_active_idx",
        on: ["name"],
        where: "{deletedAt} IS NULL",
      },
    ],
    relations: {
      assignee: "assigneeId",
      tasks: { many: "task" },
      expenses: { many: "expense" },
      images: { many: "entityAttachment" },
      parentProject: {
        field: "parentProjectId",
        relationName: "ProjectToProject",
      },
      childProjects: { many: "project", relationName: "ProjectToProject" },
    },
  },
  filters: {
    audit: true,
    schema: {
      module: "@cubby/schemas/project",
      export: "projectFilterFields",
    },
    descriptors: [
      {
        columnId: "defaultTrade",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter by default trade...",
      },
      {
        columnId: "assigneeId",
        urlKey: "assignee",
        field: "assigneeId",
        kind: "idMulti",
        placeholder: "Filter by assignee...",
        optionsKey: "ledgerParty",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
      },

      {
        columnId: "image",
        deriveSchema: true,
        schemaDescription:
          "Filter to projects that do / don't have at least one image (PDF attachments don't count).",
        field: "imagePresenceFilter",
        kind: "presence",
        placeholder: "Filter images...",
        options: presenceOptions("Has image"),
      },
      {
        columnId: "portfolioUrl",
        deriveSchema: true,
        schemaDescription:
          "Filter to projects that do / don't link to a portfolio page.",
        field: "portfolioUrlPresenceFilter",
        kind: "presence",
        placeholder: "Filter portfolio link...",
        options: presenceOptions("Has portfolio link"),
      },
      {
        columnId: "name",
        field: "search",
        kind: "text",
        placeholder: "Filter by project name...",
        deriveSchema: true,
        anyOf: ["name", "notes", "locations"],
      },
      {
        columnId: "status",
        urlKey: "statuses",
        kind: "multiselect",
        placeholder: "Filter by status...",
        deriveSchema: true,
        schemaRef: {
          module: "@cubby/schemas/project-fields",
          export: "projectStatusSchema",
        },
        options: [
          { value: "planning", label: "Planning", color: "var(--chart-5)" },
          {
            value: "not_started",
            label: "Not started",
            color: "var(--chart-neutral)",
          },
          {
            value: "in_progress",
            label: "In progress",
            color: "var(--chart-1)",
          },
          { value: "done", label: "Done", color: "var(--chart-positive)" },
        ],
      },
      {
        columnId: "kind",
        urlKey: "kinds",
        kind: "multiselect",
        placeholder: "Filter by kind...",
        deriveSchema: true,
        schemaRef: {
          module: "@cubby/schemas/project-fields",
          export: "projectKindSchema",
        },
        options: [
          { value: "furniture", label: "Furniture" },
          { value: "workshop", label: "Workshop" },
          { value: "household", label: "Household" },
          { value: "renovation", label: "Renovation" },
          { value: "garden", label: "Garden" },
          { value: "trip", label: "Trip" },
        ],
      },
      {
        columnId: "attention",
        deriveSchema: true,
        kind: "multiselect",
        placeholder: "Filter tracker attention...",
        options: [
          { value: "stalled", label: "Stalled" },
          { value: "missing_budget", label: "Missing budget" },
          { value: "spend_below_estimate", label: "Spend below estimate" },
          {
            value: "blocked_no_next_action",
            label: "Blocked with no next action",
          },
        ],
      },
      {
        columnId: "locations",
        field: "location",
        urlKey: "locations",
        kind: "multiselect",
        placeholder: "Filter by location...",
        deriveSchema: true,
        schemaDescription:
          "Any exact match against the effective (possibly inherited) locations",
        stored: { array: true },
        optionsKey: "projectLocations",
      },
      {
        columnId: "dateRange",
        derived: true,
        urlKey: "date",
        kind: "range",
        wire: { kind: "range", from: "dateFrom", to: "dateTo" },
        placeholder: "Filter by project activity...",
        options: [...historicalDateRangePresets],
        expandRef: {
          module: "~/lib/date-range-presets",
          export: "resolveDateRange",
        },
      },
      {
        // The project's own start, not the start rolled up from its tasks or
        // expenses (`dateRange` matches activity).
        columnId: "start",
        label: "Start date",
        kind: "range",
        deriveSchema: true,
        stored: { columns: ["startDate"] },
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "startFrom",
          to: "startTo",
          presence: "startPresenceFilter",
        },
        placeholder: "Filter by start date...",
        options: presenceOptions("Has start date"),
      },
      {
        columnId: "end",
        label: "End date",
        kind: "range",
        deriveSchema: true,
        stored: { columns: ["endDate"] },
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "endFrom",
          to: "endTo",
          presence: "endPresenceFilter",
        },
        placeholder: "Filter by end date...",
        options: presenceOptions("Has end date"),
      },
      {
        columnId: "completionYear",
        urlKey: "completed",
        kind: "multiselect",
        placeholder: "Filter by completion year...",
        optionsKey: "projectCompletionYears",
      },
      {
        columnId: "parent",
        field: "parentProjectId",
        kind: "idMulti",
        placeholder: "Filter by parent project...",
        optionsKey: "project",
        brandRef: { entity: "project" },
        label: "Parent project",
        deriveSchema: true,
        stored: { columns: ["parentProjectId"] },
      },
      ...relatedFilterTriplet({
        columnId: "related:project.blockedBy",
        field: "projectSearch",
        urlKey: "related-project",
        entity: "project",
        label: "related blocked by",
        idColumnId: "projectId",
        presenceColumnId: "projectPresenceFilter",
      }),
      ...relatedFilterTriplet({
        columnId: "related:project.tasks",
        field: "taskSearch",
        urlKey: "related-task",
        entity: "task",
        label: "related tasks",
        idColumnId: "taskId",
        presenceColumnId: "taskPresenceFilter",
      }),
      ...relatedFilterTriplet({
        columnId: "related:project.expenses",
        field: "expenseSearch",
        urlKey: "related-expense",
        entity: "expense",
        label: "related expenses",
        idColumnId: "expenseId",
        presenceColumnId: "expensePresenceFilter",
      }),
      ...relatedFilterTriplet({
        columnId: "related:project.taskProducts",
        field: "taskProductSearch",
        urlKey: "related-taskProduct",
        entity: "product",
        label: "related task products",
        idColumnId: "taskProductId",
        presenceColumnId: "taskProductPresenceFilter",
      }),
      ...relatedFilterTriplet({
        columnId: "related:project.purchasedProducts",
        field: "purchasedProductSearch",
        urlKey: "related-purchasedProduct",
        entity: "product",
        label: "related purchased products",
        idColumnId: "purchasedProductId",
        presenceColumnId: "purchasedProductPresenceFilter",
      }),
      ...relatedFilterTriplet({
        columnId: "related:project.usedTools",
        field: "usedToolSearch",
        urlKey: "related-usedTool",
        entity: "product",
        label: "related reusable resources",
        idColumnId: "usedToolId",
        presenceColumnId: "usedToolPresenceFilter",
      }),
      ...relatedFilterTriplet({
        columnId: "related:project.vendors",
        field: "vendorSearch",
        urlKey: "related-vendor",
        entity: "vendor",
        label: "related vendors",
        idColumnId: "vendorId",
        presenceColumnId: "vendorPresenceFilter",
      }),
    ],
  },

  search: {
    mode: "semantic",
    inputs: [...imageDescriptionInputs("project")],
  },
  capabilities: {
    images: {
      storage: "gallery",
      displaySources: [
        {
          relationPath: ["tasks"],
          sourceClass: "subject-evidence",
          ordering: "newest",
          galleryEligible: true,
        },
        {
          relationPath: ["task-products"],
          sourceClass: "catalog-reference",
        },
        {
          relationPath: ["purchased-products"],
          sourceClass: "catalog-reference",
        },
        {
          relationPath: ["resources"],
          sourceClass: "catalog-reference",
        },
      ],
      ingress: [
        { kind: "self", routeId: "project-self", choice: "primary" },
        {
          kind: "createSelf",
          routeId: "project-new",
          enabled: false,
          disabledReason:
            "Projects need a plan before photos; create one in Projects first",
        },
      ],
      routing: {
        category: "home",
        candidateFields: ["name", "notes"],
        temporalFields: ["dates.start", "dates.end"],
        captureDayFilter: "dateRange",
        lifecycleFilters: [
          {
            field: "status",
            oneOf: ["planning", "not_started", "in_progress"],
          },
        ],
        signals: {
          ocrFields: ["name", "notes"],
          classifierLabels: ["toolbox"],
        },
        abstention: { minimumScore: 0.72, minimumMargin: 0.12 },
      },
    },
    delete: { mode: "soft", bulk: true },
    merge: false,
    dataQuality: {
      inputs: [
        {
          table: "Purchase",
          match: { defaultProjectId: "id" },
          columns: ["defaultProjectId", "deletedAt"],
        },
        {
          table: "Purchase",
          match: { id: "id" },
          columns: ["vendorId", "defaultProjectId", "deletedAt"],
          path: [{ table: "Expense", from: "purchaseId", to: "projectId" }],
        },
        {
          table: "ProductCategory",
          match: { id: "id" },
          columns: ["feature", "parentId", "deletedAt"],
          path: [
            { table: "Product", from: "categoryId", to: "id" },
            { table: "Expense", from: "productId", to: "projectId" },
          ],
        },

        {
          table: "Task",
          match: { projectId: "id" },
          columns: ["deletedAt", "id"],
          path: [{ table: "Project", from: "id", to: "id" }],
        },
        ...attachedImageInputs([
          { table: "Task", from: "id", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
        ]),
        {
          table: "Task",
          match: { projectId: "id" },
          columns: ["deletedAt", "subjectProductId"],
          path: [{ table: "Project", from: "id", to: "id" }],
        },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Task", from: "subjectProductId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Task", from: "subjectProductId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
        ]),
        {
          table: "Expense",
          match: { projectId: "id" },
          columns: [
            "deletedAt",
            "productId",
            "purchaseId",
            "projectId",
            "lineKind",
          ],
          path: [{ table: "Project", from: "id", to: "id" }],
        },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Expense", from: "productId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Expense", from: "productId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
        ]),
        {
          table: "EntityLink",
          match: { fromEntityId: "id" },
          columns: ["deletedAt", "toEntityId"],
          path: [{ table: "Project", from: "id", to: "id" }],
          where: { kind: "projectTool" },
        },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            {
              table: "EntityLink",
              from: "toEntityId",
              to: "fromEntityId",
              where: { kind: "projectTool" },
            },
            { table: "Project", from: "id", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          {
            table: "EntityLink",
            from: "toEntityId",
            to: "fromEntityId",
            where: { kind: "projectTool" },
          },
          { table: "Project", from: "id", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [
            { table: "Task", from: "subjectProductId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
          ],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Product", from: "brandId", to: "id" },
            { table: "Task", from: "subjectProductId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Task", from: "subjectProductId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [
            { table: "Expense", from: "productId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
          ],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Product", from: "brandId", to: "id" },
            { table: "Expense", from: "productId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Expense", from: "productId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [
            {
              table: "EntityLink",
              from: "toEntityId",
              to: "fromEntityId",
              where: { kind: "projectTool" },
            },
            { table: "Project", from: "id", to: "id" },
          ],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Product", from: "brandId", to: "id" },
            {
              table: "EntityLink",
              from: "toEntityId",
              to: "fromEntityId",
              where: { kind: "projectTool" },
            },
            { table: "Project", from: "id", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          {
            table: "EntityLink",
            from: "toEntityId",
            to: "fromEntityId",
            where: { kind: "projectTool" },
          },
          { table: "Project", from: "id", to: "id" },
        ]),
      ],

      checks: [
        {
          id: "project_kind",
          satisfiedLabel: "Kind recorded",
          placement: { field: "kind" },
          facet: "identity",
          label: "Kind",
          message: "No project kind is recorded.",
        },
        {
          id: "project_start_date",
          satisfiedLabel: "Start date recorded",
          placement: { field: "dates" },
          facet: "paperwork",
          label: "Start date",
          message: "No start date is recorded for a project that has begun.",
        },
        {
          id: "project_date_order",
          satisfiedLabel: "Dates in order",
          placement: { field: "dates" },
          facet: "integrity",
          kind: "defect",
          label: "Date order",
          message: "The end date is before the start date.",
        },
      ],
    },
  },
  extensions: {
    relatednessSignals: [
      { kind: "semantic", label: "Similar meaning", weight: 1, limit: 8 },
    ],
    ports: {
      reports: {
        module: "~/server/domains/project/repo/report-bindings",
        export: "reportBindings",
      },
      repository: {
        module: "~/server/domains/project/repo/repository",
        export: "projectRepository",
      },
      search: "document",
    },
  },
});

export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
        r.field("assigneeId").named("assignee", "Default assignee"),
        "ledgerParty.projects",
      ),
      r.declare(
        r
          .path("project", "many", [
            { edge: "Project.parentProjectId", direction: "incoming" },
          ])
          .named("sub-projects", "Sub-projects"),
        "project.parent",
      ),
      r.declare(
        r
          .path("purchase", "many", [
            { edge: "Expense.projectId", direction: "incoming" },
            { edge: "Expense.purchaseId", direction: "outgoing" },
          ])
          .named("purchases", "Purchases"),
        "purchase.projects",
      ),
      r.declare(
        r.field("parentProjectId").named("parent", "Parent project"),
        "project.sub-projects",
      ),
      r.declare(
        r
          .link("projectDependency", "outgoing")
          .named("blocked-by", "Blocked by", {
            view: {
              key: "blockedBy",
              columnGroup: "Dependencies",
              // The editable blockedByIds column already reads "Blocked by".
              defaultVisible: false,
            },
          }),
        "project.project.blocked-by",
      ),
      r.declare(
        r
          .link("projectTool", "outgoing")
          .named("resources", "Reusable resources", {
            view: {
              key: "usedTools",
              columnGroup: "Work",
              filterPrefix: "usedTool",
              inverseKey: "product.usedOnProjects",
              defaultVisible: true,
            },
            sourceKey: "explicit",
            mutation: {
              source: "explicit",
              itemSchema: {
                module: "@cubby/schemas/common",
                export: "entityRelationReferenceItemSchema",
              },
              rowSchema: {
                module: "@cubby/schemas/project",
                export: "projectResourceOut",
              },
              adapter: {
                module: "~/server/domains/project/repo/tools",
                export: "projectResourcesRelationAdapter",
              },
              audiences: ["browser", "mcp"],
            },
          }),
        "product.usedOnProjects",
      ),
      r.declare(
        r
          .path("purchase", "many", [
            { edge: "Purchase.defaultProjectId", direction: "incoming" },
          ])
          .named("defaultPurchases", "Purchases using this default"),
        "purchase.defaultProject",
      ),
      r.declare(
        r
          .path("task", "many", [
            { edge: "Task.projectId", direction: "incoming" },
          ])
          .named("tasks", "Tasks", {
            view: { columnGroup: "Work", order: "task" },
          }),
        "task.project",
      ),
      r.declare(
        r
          .path("expense", "many", [
            { edge: "Expense.projectId", direction: "incoming" },
          ])
          .named("expenses", "Expenses", {
            view: { columnGroup: "Purchasing", order: "newest" },
          }),
        "expense.project",
      ),
      r.declare(
        r
          .path("product", "many", [
            { edge: "Task.projectId", direction: "incoming" },
            { edge: "Task.subjectProductId", direction: "outgoing" },
          ])
          .named("task-products", "Task products", {
            view: {
              key: "taskProducts",
              columnGroup: "Work",
              filterPrefix: "taskProduct",
            },
          }),
        "product.project.task-products",
      ),
      r.declare(
        r
          .path("product", "many", [
            { edge: "Expense.projectId", direction: "incoming" },
            { edge: "Expense.productId", direction: "outgoing" },
          ])
          .named("purchased-products", "Purchased products", {
            view: {
              key: "purchasedProducts",
              columnGroup: "Purchasing",
              filterPrefix: "purchasedProduct",
              inverseKey: "product.projects",
            },
          }),
        "product.projects",
      ),
      r.declare(
        r
          .path("vendor", "many", [
            { edge: "Expense.projectId", direction: "incoming" },
            { edge: "Expense.purchaseId", direction: "outgoing" },
            { edge: "Purchase.vendorId", direction: "outgoing" },
          ])
          .named("vendors", "Vendors", {
            view: {
              columnGroup: "Purchasing",
              inverseKey: "vendor.projects",
            },
          }),
        "vendor.projects",
      ),
      r.declare(r.images(), "image.project.images"),
    ],
  }),
  readSchemas,
);
