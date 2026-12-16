import { presenceOptions, relatedFilterTriplet } from "./filter-helpers";
import { fkEdge } from "./edges";
import { galleryImagesField, galleryWriteFields } from "./image-fields";
import {
  defaultVal,
  entitySelect,
  hiddenField,
  idField,
  optionalVal,
  readField,
  requiredVal,
  timestampField,
} from "./field-policy";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { dateRangeSchema, storedDateRangeSchema } from "../date-range";
import { defineEntity, defineEntityModel } from "./definition.js";
import { MAX_PROJECT_TREE_DEPTH } from "../project-fields.js";
import { selectControlOptions } from "./select-control-options.js";
import {
  ledgerPartyShortcode,
  productShortcode,
  projectShortcode,
  taskShortcode,
} from "../identifier-fields.js";
import {
  taskStatusSchema,
  taskStatusValues,
  tradeSchema,
  TRADE_SUGGEST_RULE,
} from "@cubby/schemas/task-fields";
import { imageOut } from "./field-primitives.js";
import { CURRENT_MEMBER_FILTER } from "@cubby/schemas/values/filter";
import { FILTER_NONE } from "../filter-sentinel-fields.js";
import { z } from "zod";
import { plainDate } from "../base-entity";
const inheritanceModeSchema = z.enum(["inherit", "explicit"]);
/** A parent's subtasks; subtasks have none of their own. */
const SUBTASKS = { table: "Task", from: "parentTaskId", to: "id" } as const;

export const { definition, readSchemas } = defineEntityModel({
  key: "task",
  edges: [
    fkEdge({
      column: "Task.parentTaskId",
      from: "task",
      to: "task",
      toEnd: {
        role: "hierarchy",
        label: "sub-tasks",
        description: "A child task nested under this one.",
      },
      order: 0,
      onDelete: {
        code: "cascade-live-child",
        effect: "soft-delete",
        description:
          "A deleted task's live subtasks are soft-deleted alongside it — they're checklist items with no independent existence.",
        expand: {
          module: "~/domains/task/server/repo/crud",
          export: "expandTaskRemoval",
        },
      },
    }),
    fkEdge({
      column: "Planting.taskId",
      from: "planting",
      to: "task",
      toEnd: {
        role: "history",
        label: "plantings",
        description:
          "A planting retains the task whose completion produced it.",
      },
      order: 1,
      onDelete: {
        code: "clear-live-fk-with-audit",
        effect: "detach",
        description: "A planting outlives the task that produced it.",
      },
    }),
    fkEdge({
      column: "EntityAttachment.entityId",
      from: "row:EntityAttachment",
      to: "task",
      partitioned: true,
      toEnd: {
        role: "media",
        label: "task photos",
        description: "A photo attached to this task.",
      },
      order: 2,
      onDelete: {
        code: "soft-delete-association",
        effect: "soft-delete",
        description:
          "Image associations are soft-deleted with the task, and each file is\n      deleted too unless something else still references it.",
      },
    }),
  ],

  names: { singular: "Task", plural: "Tasks" },
  route: {
    listColumns: {
      module: "~/domains/task/ui/list-columns",
      export: "taskListOverride",
    },
    basePath: "tasks",
  },
  table: "Task",
  identifiers: { brand: "TaskId", shortcode: "TSK-" },
  presentation: {
    searchFacts: ["due", "status"],
    edit: {
      // Keep Trade in the main group so quick-add can set it before a project exists.
      sections: [
        {
          id: "connections",
          title: "Connections",
          fields: [
            "projectId",
            "subjectProductId",
            "parentTaskId",
            "blockedByIds",
          ],
        },
        {
          id: "schedule",
          title: "Schedule",
          fields: ["due", "completedOn"],
        },
        {
          id: "ordering",
          title: "Ordering",
          fields: ["sortOrder"],
        },
      ],
    },
    titleField: "name",
    domain: "house",
    description: "Concrete work, schedules, and completion state.",
    emptyState: {
      title: "No tasks yet",
      description:
        "Break a project down into steps, or jot down a one-off to get to later.",
      actionLabel: "New Task",
    },
    detail: {
      summary: [
        {
          kind: "fields",
          id: "due",
          title: "Due",
          fields: ["due"],
        },
        {
          kind: "records",
          // Web already links these four references in Key facts. Keep the native glance.
          id: "project",
          title: "Project",
          viewKey: "relation:project",
          surfaces: ["native"],
        },
        {
          kind: "records",
          id: "assignee",
          title: "Assignee",
          viewKey: "relation:assignee",
          surfaces: ["native"],
        },
        {
          kind: "records",
          id: "blocked-by",
          title: "Blocked by",
          viewKey: "relation:blocked-by",
          surfaces: ["native"],
        },
        {
          kind: "records",
          id: "subject-product",
          title: "Subject Product",
          viewKey: "relation:subject",
          surfaces: ["native"],
        },
        {
          kind: "records",
          id: "subtasks",
          title: "Subtasks",
          viewKey: "relation:subtasks",
        },
      ],

      activityRelations: [
        { relation: "subtasks", dateField: "dueDate" },
        { relation: "blocked-by", dateField: "dueDate" },
        { relation: "images", dateField: "capturedAt" },
        { relation: "plantings", dateField: "sowedOn" },
      ],
      relationFilterOverrides: {
        subtasks: { descriptor: "parentTaskId" },
      },
      omitRelations: {
        "blocked-by":
          "The Dependencies section edits Blocked by and Blocking in place.",
      },
      hero: {
        chip: "status",
        extraActions: ["complete", "bulkEdit", "delete"],
      },
      quickActions: ["complete"],
      quickFields: ["status", "assigneeId"],
      sections: [
        {
          kind: "fields",
          id: "overview",
          title: "Record",
          fields: [
            "name",
            "status",
            "assigneeId",
            "projectId",
            "subjectProductId",
            "parentTaskId",
            "trade",
          ],
        },
        {
          kind: "fields",
          id: "schedule",
          title: "Schedule",
          fields: ["due", "completedOn"],
        },
        {
          kind: "fields",
          id: "dependencies",
          title: "Dependencies",
          fields: ["blockedByIds", "blockingIds"],
        },
      ],
    },
    list: {
      // A project page's embedded task list: tasks whose effective project
      // its project filters select.
      scopes: { projectScope: { via: "project", filters: "project" } },
      savedViews: [
        {
          id: "maintenance",
          label: "Maintenance",
          description: "Household upkeep, history, and allocated spending",
          filters: [{ id: "maintenanceProjectSearch", value: "maintenance" }],
          view: "maintenance",
          pin: { surface: "home", order: 6 },
        },
        {
          id: "my-tasks",
          label: "My tasks",
          description: "Open tasks assigned to your linked member",
          filters: [
            {
              id: "status",
              value: taskStatusValues.filter((status) => status !== "done"),
            },
            { id: "assigneeId", value: [CURRENT_MEMBER_FILTER] },
          ],
          pin: { surface: "home", order: 2 },
        },
        {
          id: "unassigned",
          label: "Unassigned",
          description: "Open tasks with no effective assignee",
          filters: [
            {
              id: "status",
              value: taskStatusValues.filter((status) => status !== "done"),
            },
            { id: "assigneeId", value: [FILTER_NONE] },
          ],
        },
        {
          id: "inbox",
          label: "Inbox",
          description: "Open top-level tasks with no project",
          filters: [
            {
              id: "status",
              value: taskStatusValues.filter((status) => status !== "done"),
            },
            { id: "projectId", value: [FILTER_NONE] },
            { id: "parentTaskId", value: [FILTER_NONE] },
          ],
        },
        {
          id: "completed",
          label: "Completed",
          description: "Finished tasks, including subtasks",
          filters: [{ id: "status", value: ["done"] }],
          sort: [{ id: "updatedAt", desc: true }],
        },
      ],
      views: [
        "table",
        {
          kind: "slot",
          id: "calendar",
          label: "Calendar",
          searchKeys: ["period", "calendarDate"],
        },
        { kind: "slot", id: "agenda", label: "Next" },
        {
          kind: "slot",
          id: "maintenance",
          label: "Maintenance",
          searchKeys: ["maintenanceYear"],
        },
        {
          kind: "board",
          id: "board",
          label: "Board",
          groupBy: "status",
          groupings: ["status", "projectId", "trade"],
          cardFields: ["projectId", "trade", "due", "status", "dataQuality"],
          filters: { topLevelOnly: true },
          pageSize: 50,
          caps: [
            {
              field: "status",
              value: "done",
              limit: 20,
              orderBy: "updatedAt",
              direction: "desc",
            },
          ],
          sort: [
            { orderBy: "sortOrder", direction: "asc" },
            { orderBy: "createdAt", direction: "desc" },
          ],
          reorder: { operation: "task.bulkReorder" },
        },
        "timeline",
      ],
      extraActions: ["complete"],
      quickActions: ["complete"],
      rowCommand: "complete",
      rail: [{ field: "due" }],
      timeline: {
        fields: ["due.start", "due.end"],
        lifecycle: {
          start: "createdAt",
          milestones: ["due.start"],
          end: "due.end",
        },
      },
    },
  },
  model: {
    hierarchy: {
      parentField: "parentTaskId",
      maxDepth: MAX_PROJECT_TREE_DEPTH,
    },
    fields: [
      {
        key: "name",
        column: true,
        kind: "text",
        control: { kind: "text", placeholder: "What needs doing?" },
        display: {
          standard: "name",
          readFields: ["subtaskCount", "doneSubtaskCount"],
        },
        validation: requiredVal(z.string().min(1)),
      },
      {
        key: "status",
        column: {
          defaultValue: "'not_started'",
          specialized: "enum:status",
        },
        kind: "enum",
        control: {
          kind: "select",
          width: "half",
          options: selectControlOptions.taskStatus,
        },
        display: {
          columnGroup: "Work",
          mobile: { slot: "subtitle", priority: 10 },
        },
        validation: defaultVal(taskStatusSchema, "not_started"),
      },
      {
        key: "assigneeId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: {
          entity: "ledgerParty",
          filters: [{ field: "kind", values: ["member"] }],
        },
        control: entitySelect({ width: "half" }),
        display: {
          columnGroup: "Assignment",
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
            from: ["hierarchy", { path: "project.assigneeId" }],
          },
        },
        explanation: {
          ruleId: "task.effective-assignee",
          description:
            "An explicit assignee or None wins; otherwise follow the parent task, then the effective project default.",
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
        column: {
          defaultValue: "'inherit'",
          specialized: "enum:inheritance-mode",
        },
        kind: "enum",
        validation: {
          read: null,
          create: inheritanceModeSchema.optional(),
          update: inheritanceModeSchema.optional(),
        },
        display: {
          optionRole: "category",
          optionColor: "domain-house",
          optionGlyph: "inherited",
          valueOptions: [
            { value: "inherit", label: "Inherit" },
            { value: "explicit", label: "Explicit" },
          ],
        },
      },
      hiddenField("assigneeName", "text", z.string().nullable()),
      {
        key: "projectId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "project" },
        control: entitySelect({ suggest: { basis: ["name", "due"] } }),
        display: {
          columnGroup: "Assignment",
          width: "md",
          mobile: { slot: "meta", priority: 30, interactive: true },
        },
        resolution: {
          reset: { projectMode: "inherit", projectId: null },
          none: { projectMode: "explicit", projectId: null },
          redundancy: "eligible",
          inherit: {
            mode: {
              field: "projectMode",
              inherit: "inherit",
              explicitIfSet: true,
            },
            from: ["hierarchy"],
          },
        },
        explanation: {
          ruleId: "task.effective-project",
          description:
            "An explicit project choice wins; otherwise the task follows its parent.",
          projections: {
            list: "projectId",
            detail: "projectId",
            summary: "projectId",
          },
          sourceDependencies: [
            {
              path: "fields.projectId.result.decision.provenance.source",
              label: "Source",
            },
            {
              path: "fields.projectId.current.assignment.value",
              label: "Stored override",
            },
            {
              path: "fields.projectId.current.controls.reset.preview.result.decision.outcome.value",
              label: "Inherited value",
            },
          ],
        },
        validation: defaultVal(projectShortcode.nullable(), null),
      },
      {
        output: false,
        key: "projectMode",
        column: {
          defaultValue: "'inherit'",
          specialized: "enum:inheritance-mode",
        },
        kind: "enum",
        validation: {
          read: null,
          create: inheritanceModeSchema.optional(),
          update: inheritanceModeSchema.optional(),
        },
        display: {
          optionRole: "category",
          optionColor: "domain-house",
          optionGlyph: "inherited",
          valueOptions: [
            { value: "inherit", label: "Inherit" },
            { value: "explicit", label: "Explicit" },
          ],
        },
      },
      {
        key: "subjectProductId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "product" },
        // Not suggested: a title shares words with materials, not with the
        // one Product a task is about.
        control: entitySelect(),
        display: {
          columnGroup: "Assignment",
          columnLabel: "Product",
          // Empty except for tasks about one product.
          listHidden: true,
          width: "md",
          mobile: { slot: "meta", priority: 35, interactive: true },
        },
        resolution: {
          reset: { subjectProductMode: "inherit", subjectProductId: null },
          none: { subjectProductMode: "explicit", subjectProductId: null },
          redundancy: "eligible",
          inherit: {
            mode: {
              field: "subjectProductMode",
              inherit: "inherit",
              explicitIfSet: true,
            },
            from: ["hierarchy"],
          },
        },
        explanation: {
          ruleId: "task.effective-subject-product",
          description:
            "An explicit product choice wins; otherwise the task follows its parent.",
          projections: {
            list: "subjectProductId",
            detail: "subjectProductId",
            summary: "subjectProductId",
          },
          sourceDependencies: [
            {
              path: "fields.subjectProductId.result.decision.provenance.source",
              label: "Source",
            },
            {
              path: "fields.subjectProductId.current.assignment.value",
              label: "Stored override",
            },
            {
              path: "fields.subjectProductId.current.controls.reset.preview.result.decision.outcome.value",
              label: "Inherited value",
            },
          ],
        },
        validation: defaultVal(productShortcode.nullable(), null),
      },
      {
        output: false,
        key: "subjectProductMode",
        column: {
          defaultValue: "'inherit'",
          specialized: "enum:inheritance-mode",
        },
        kind: "enum",
        validation: {
          read: null,
          create: inheritanceModeSchema.optional(),
          update: inheritanceModeSchema.optional(),
        },
        display: {
          optionRole: "category",
          optionColor: "domain-house",
          optionGlyph: "inherited",
          valueOptions: [
            { value: "inherit", label: "Inherit" },
            { value: "explicit", label: "Explicit" },
          ],
        },
      },
      {
        key: "parentTaskId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "task" },
        control: entitySelect(),
        // Empty except for subtasks.
        display: { columnGroup: "Dependencies", listHidden: true },
        validation: defaultVal(taskShortcode.nullable(), null),
      },
      {
        key: "due",
        kind: "dateRange",
        nullable: true,
        dateRange: {
          start: "dueDate",
          end: "dueEndDate",
          semantics: "deadline",
        },
        control: { kind: "dateRange" },
        display: {
          columnGroup: "Schedule",
          columnId: "dueDate",
          mobile: { slot: "meta", priority: 40, interactive: true },
        },
        validation: {
          read: storedDateRangeSchema.nullable(),
          create: dateRangeSchema.nullable().default(null),
          update: dateRangeSchema.nullable().optional(),
        },
      },
      {
        key: "completedOn",
        column: true,
        kind: "date",
        nullable: true,
        control: { kind: "date", required: false },
        display: { columnGroup: "Work", format: "plainDate" },
        validation: optionalVal(plainDate.nullable()),
      },
      {
        output: false,
        key: "dueDate",
        column: true,
        kind: "date",
        nullable: true,
      },
      {
        output: false,
        key: "dueEndDate",
        column: true,
        kind: "date",
        nullable: true,
      },
      {
        key: "trade",
        column: { specialized: "enum:trade" },
        kind: "enum",
        // Storage is an override; the read projection stays null when no
        // override, same-project ancestor or Project default supplies one.
        nullable: true,
        control: {
          kind: "select",
          options: selectControlOptions.trade,
          suggest: {
            basis: ["name", "projectId"],
            rules: [TRADE_SUGGEST_RULE],
          },
        },
        display: {
          columnGroup: "Work",
          width: "sm",
          emptyLabel: "Unassigned",
          mobile: { slot: "meta", priority: 50 },
        },
        resolution: {
          reset: { trade: null },
          redundancy: "eligible",
          inherit: {
            from: [
              { hierarchy: { whileSame: "projectId" } },
              { path: "project.defaultTrade" },
            ],
          },
        },
        explanation: {
          ruleId: "task.effective-trade",
          description:
            "A task trade override wins; otherwise the nearest ancestor task on the same effective project, then that project's default trade, supplies it.",
          projections: {
            list: "trade",
            detail: "trade",
            summary: "trade",
          },
          sourceDependencies: [
            {
              path: "fields.trade.result.decision.provenance.source",
              label: "Source",
            },
            {
              path: "fields.trade.current.assignment.value",
              label: "Stored override",
            },
            {
              path: "fields.trade.current.controls.reset.preview.result.decision.outcome.value",
              label: "Inherited value",
            },
          ],
        },
        validation: defaultVal(tradeSchema.nullable(), null),
      },
      {
        audit: false,
        key: "sortOrder",
        column: { specialized: "double-precision" },
        kind: "number",
        nullable: true,
        control: { kind: "number" },
        display: { detail: false, listHidden: true },
        validation: defaultVal(z.number().nullable(), null),
      },
      {
        audit: false,
        key: "blockedByIds",
        label: "Blocked by",
        kind: "identifier",
        reference: { entity: "task", multiple: true },
        control: { kind: "specialized", renderer: "entity-multi-select" },
        display: { list: false },
        validation: {
          read: z.array(taskShortcode),
          create: null,
          update: z.array(taskShortcode).optional(),
        },
      },
      ...galleryWriteFields(),
      galleryImagesField("task", "Task", z.array(imageOut)),
      idField(taskShortcode),
      hiddenField("projectName", "text", z.string().nullable(), {
        nullable: true,
      }),
      hiddenField("subjectProductName", "text", z.string().nullable(), {
        nullable: true,
      }),
      hiddenField("parentTaskName", "text", z.string().nullable(), {
        nullable: true,
      }),
      readField("blockingIds", "identifier", z.array(taskShortcode), {
        label: "Blocking",
        reference: { entity: "task", multiple: true },
        display: { list: false },
      }),
      hiddenField("subtaskCount", "number", z.number().int()),
      hiddenField("doneSubtaskCount", "number", z.number().int()),
      timestampField("createdAt", { detail: false, list: false }),
      timestampField("updatedAt", { detail: false, list: false }),
      { output: false, key: "shortcode", kind: "text" },
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
    ],

    derived: {
      // Effective references, inherited from a parent task, by name.
      projectId: { via: "project" },
      subjectProductId: { via: "subject" },
      assigneeId: { via: "assignee" },
      // Trade and due date, inherited from the parent task.
      effectiveTrade: { type: "text" },
      effectiveDueDate: { type: "date" },
      completion: { type: "enum", options: ["open", "done"] },
      topLevel: { type: "boolean" },
      subjectName: { via: "subject.name" },
      maintenanceProjectName: { via: "project.name" },
    },
    sort: {
      // "All" opens on the work moving now: the most recently touched tasks
      // first. `sortOrder` is the board's manual order; descending it put
      // the last-dragged card on top of an unrelated list.
      defaultOverride: "updatedAt",
      fields: [
        "sortOrder",
        "name",
        "status",
        "dueDate",
        "completedOn",
        "trade",
        "projectId",
        "subjectProductId",
        "assigneeId",
        "createdAt",
        "updatedAt",
      ],
    },
    grouping: ["status", "completion", "projectId", "trade"],
    intents: {
      fields: {
        capture: [
          "name",
          "status",
          "projectId",
          "projectMode",
          "subjectProductId",
          "subjectProductMode",
          "assigneeId",
          "assigneeMode",
          "trade",
          "due",
          "completedOn",
          "pendingImageIds",
        ],
        full: [
          "name",
          "status",
          "projectId",
          "projectMode",
          "subjectProductId",
          "subjectProductMode",
          "assigneeId",
          "assigneeMode",
          "trade",
          "due",
          "completedOn",

          "notes",
          "pendingImageIds",
          "removeImageIds",
          "imageOrder",
        ],
        schedule: ["name", "status", "due"],
        status: ["status"],
        project: ["projectId"],
        subject: ["subjectProductId"],
      },
      create: ["capture", "full"],
      update: ["full", "schedule", "status", "project", "subject"],
      // `notes` is accepted by the canonical task inputs but is not a scalar
      // model field yet; the editor addresses it through the input contract.
      editorFields: ["notes"],
      // Rescheduling is the point of the schedule editor, so a date is
      // required there even though a task may be unscheduled.
      required: { schedule: ["due"] },
    },
  },
  fields: {
    list: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawTaskListItemOut",
    },
    detail: { module: "@cubby/schemas/work-raw-read", export: "rawTaskOut" },

    mcpList: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawTaskListItemOut",
    },
    mcpDetail: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawTaskOut",
    },
  },
  storage: {
    indexes: [{ on: ["status"] }, { on: ["dueDate"] }],
    relations: {
      assignee: "assigneeId",
      project: "projectId",
      subjectProduct: "subjectProductId",
      parentTask: { field: "parentTaskId", relationName: "TaskToTask" },
      subtasks: { many: "task", relationName: "TaskToTask" },
      images: { many: "entityAttachment" },
    },
  },
  filters: {
    audit: true,
    schema: { module: "@cubby/schemas/project", export: "taskFilterFields" },
    descriptors: [
      {
        columnId: "maintenanceProjectSearch",
        field: "maintenanceProjectSearch",
        kind: "text",
        deriveSchema: true,
        anyOf: ["maintenanceProjectName"],
        placeholder: "Search maintenance project names...",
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
        columnId: "name",
        field: "search",
        kind: "text",
        placeholder: "Search tasks...",
        deriveSchema: true,
        anyOf: ["name", "subjectName"],
      },
      {
        columnId: "status",
        kind: "multiselect",
        placeholder: "Filter by status...",
        deriveSchema: true,
        schemaRef: {
          module: "@cubby/schemas/task-fields",
          export: "taskStatusSchema",
        },
        options: [
          {
            value: "not_started",
            label: "Not started",
            color: "var(--chart-neutral)",
          },
          { value: "later", label: "Later", color: "var(--chart-2)" },
          {
            value: "in_progress",
            label: "In progress",
            color: "var(--chart-1)",
          },
          {
            value: "blocked",
            label: "Blocked",
            color: "var(--chart-negative)",
          },
          { value: "done", label: "Done", color: "var(--chart-positive)" },
        ],
      },
      {
        columnId: "trade",
        kind: "multiselect",
        placeholder: "Filter by trade...",
        deriveSchema: true,
        derived: "effectiveTrade",
        // No trade: neither the task nor its project decides one.
        nullable: { field: "tradePresenceFilter", label: "trade" },
        schemaRef: {
          module: "@cubby/schemas/task-fields",
          export: "tradeSchema",
        },
        optionsRef: {
          module: "~/entity/presentation/trade-options",
          export: "tradeOptions",
        },
      },
      {
        columnId: "dueDate",
        label: "Due deadline",
        kind: "range",
        wire: {
          kind: "range",
          from: "dueFrom",
          to: "dueTo",
          presence: "duePresenceFilter",
        },
        derived: "effectiveDueDate",
        placeholder: "Filter by due date...",
        options: [
          { value: "has", label: "Has due date", meta: true },
          { value: "none", label: "(none)", meta: true },
          { value: "overdue", label: "Overdue" },
          { value: "week", label: "Due this week" },
          { value: "30d", label: "Due in 30 days" },
        ],
        expandRef: {
          module: "~/entity/filter-behavior",
          export: "resolveTaskDueFilter",
        },
      },
      {
        // The stored due date (a window's start). `dueDate` above filters the
        // effective deadline, `dueEndDate ?? dueDate`.
        columnId: "dueStart",
        label: "Due window start",
        kind: "range",
        deriveSchema: true,
        stored: { columns: ["dueDate"] },
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "dueStartFrom",
          to: "dueStartTo",
          presence: "dueStartPresenceFilter",
        },
        placeholder: "Filter by due window start...",
        options: presenceOptions("Has due date"),
      },
      {
        columnId: "dueEnd",
        label: "Due window end",
        kind: "range",
        deriveSchema: true,
        stored: { columns: ["dueEndDate"] },
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "dueEndFrom",
          to: "dueEndTo",
          presence: "dueEndPresenceFilter",
        },
        placeholder: "Filter by due window end...",
        options: presenceOptions("Has due window end"),
      },
      {
        columnId: "completedOn",
        label: "Completed on",
        kind: "range",
        deriveSchema: true,
        stored: true,
        wire: {
          kind: "range",
          from: "completedOnFrom",
          to: "completedOnTo",
          presence: "completedOnPresenceFilter",
        },
        placeholder: "Filter by completion date...",
        options: presenceOptions("Completed"),
      },
      {
        columnId: "completion",
        kind: "multiselect",
        placeholder: "Filter task completion...",
        options: [
          { value: "open", label: "Open" },
          { value: "done", label: "Done" },
        ],
      },
      {
        columnId: "projectId",
        urlKey: "project",
        field: "projectId",
        kind: "idMulti",
        placeholder: "Filter by project...",
        optionsKey: "project",
        brandRef: { entity: "project" },
      },
      {
        columnId: "productId",
        field: "subjectProductId",
        urlKey: "productId",
        kind: "idMulti",
        placeholder: "Filter by product id...",
        brandRef: { entity: "product" },
      },
      {
        columnId: "subjectProductId",
        urlKey: "subjectProduct",
        field: "subjectProductId",
        kind: "idMulti",
        placeholder: "Filter by product...",
        optionsKey: "taskProducts",
        brandRef: { entity: "product" },
      },
      {
        columnId: "parentTaskId",
        urlKey: "parentTask",
        field: "parentTaskId",
        kind: "idMulti",
        placeholder: "Filter by parent task...",
        optionsKey: "parentTask",
        brandRef: { entity: "task" },
        nullable: { field: "parentTaskPresenceFilter", label: "parent task" },
      },
      {
        // The task board and actionable list read top-level tasks only.
        columnId: "topLevelOnly",
        kind: "boolean",
        placeholder: "Top-level tasks only",
        derived: "topLevel",
      },
      ...relatedFilterTriplet({
        columnId: "related:task.blockedBy",
        field: "blockedByTaskSearch",
        urlKey: "related-blockedByTask",
        entity: "task",
        label: "related blocked by",
        idColumnId: "blockedByTaskId",
        presenceColumnId: "blockedByTaskPresenceFilter",
      }),
      {
        columnId: "related:task.parent",
        field: "parentTaskSearch",
        urlKey: "related-parentTask",
        kind: "text",
        placeholder: "Search related parent task...",
      },
      {
        columnId: "relatedParentTaskId",
        field: "parentTaskId",
        urlKey: "parentTaskId",
        wire: { kind: "param", name: "parentTaskId" },
        kind: "idMulti",
        placeholder: "Filter by related parent task id...",
        brandRef: { entity: "task" },
      },
      {
        columnId: "parentTaskPresenceFilter",
        kind: "presence",
        placeholder: "Filter related parent task presence...",
      },
    ],
  },

  // Related rows the search document reads (ADR 0021).
  search: {
    mode: "semantic",
    // Subtasks (one level) inherit their parent's project and subject.
    inputs: [
      ...imageDescriptionInputs("task"),

      { table: "Task", match: { id: "id" }, path: [SUBTASKS] },
      { table: "Project", match: { id: "projectId" } },
      {
        table: "Project",
        match: { id: "id" },
        path: [{ table: "Task", from: "projectId", to: "id" }, SUBTASKS],
      },
      { table: "Product", match: { id: "subjectProductId" } },
      {
        table: "Product",
        match: { id: "id" },
        path: [{ table: "Task", from: "subjectProductId", to: "id" }, SUBTASKS],
      },
    ],
  },
  capabilities: {
    backgroundResultAlert: {},
    timeline: "default",
    images: {
      storage: "gallery",
      displaySources: [
        {
          relationPath: ["subject"],
          sourceClass: "catalog-reference",
        },
        {
          relationPath: ["subject", "brand"],
          sourceClass: "brand-mark",
        },
        {
          relationPath: ["project"],
          sourceClass: "context",
        },
      ],
      ingress: [
        { kind: "self", routeId: "task-self", choice: "primary" },
        { kind: "createSelf", routeId: "task-new", enabled: true },
      ],
      routing: {
        category: "home",
        candidateFields: ["name"],
        temporalFields: ["due.start", "due.end"],
        captureDayFilter: "dueDate",
        lifecycleFilters: [
          {
            field: "status",
            oneOf: ["not_started", "later", "in_progress", "blocked"],
          },
        ],
        signals: {
          ocrFields: ["name"],
          classifierLabels: ["sticky_note"],
        },
        abstention: { minimumScore: 0.72, minimumMargin: 0.12 },
      },
    },
    delete: { mode: "soft", bulk: true },
    merge: false,
    dataQuality: {
      // A task is work, not a thing to picture.
      displayImage: false,
      inputs: [
        {
          table: "Purchase",
          match: { defaultProjectId: "id" },
          columns: ["defaultProjectId", "deletedAt"],
          path: [{ table: "Task", from: "projectId", to: "id" }],
        },
        {
          table: "Purchase",
          match: { id: "id" },
          columns: ["vendorId", "defaultProjectId", "deletedAt"],
          path: [
            { table: "Expense", from: "purchaseId", to: "projectId" },
            { table: "Task", from: "projectId", to: "id" },
          ],
        },
        {
          table: "ProductCategory",
          match: { id: "id" },
          columns: ["feature", "parentId", "deletedAt"],
          path: [
            { table: "Product", from: "categoryId", to: "id" },
            { table: "Expense", from: "productId", to: "projectId" },
            { table: "Task", from: "projectId", to: "id" },
          ],
        },

        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Task", from: "subjectProductId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Task", from: "subjectProductId", to: "id" },
          { table: "Task", from: "parentTaskId", to: "id" },
        ]),
        {
          table: "Project",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Project", from: "id", to: "id" },
          { table: "Task", from: "projectId", to: "id" },
          { table: "Task", from: "parentTaskId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [
            { table: "Task", from: "subjectProductId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Product", from: "brandId", to: "id" },
            { table: "Task", from: "subjectProductId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Task", from: "subjectProductId", to: "id" },
          { table: "Task", from: "parentTaskId", to: "id" },
        ]),
        {
          table: "Task",
          match: { projectId: "id" },
          columns: ["deletedAt", "subjectProductId"],
          path: [
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Task", from: "subjectProductId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Task", from: "subjectProductId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
          { table: "Task", from: "projectId", to: "id" },
          { table: "Task", from: "parentTaskId", to: "id" },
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
          path: [
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Expense", from: "productId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Expense", from: "productId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
          { table: "Task", from: "projectId", to: "id" },
          { table: "Task", from: "parentTaskId", to: "id" },
        ]),
        {
          table: "EntityLink",
          match: { fromEntityId: "id" },
          columns: ["deletedAt", "toEntityId"],
          path: [
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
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
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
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
          { table: "Task", from: "projectId", to: "id" },
          { table: "Task", from: "parentTaskId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [
            { table: "Task", from: "subjectProductId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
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
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Task", from: "subjectProductId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
          { table: "Task", from: "projectId", to: "id" },
          { table: "Task", from: "parentTaskId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [
            { table: "Expense", from: "productId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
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
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Expense", from: "productId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
          { table: "Task", from: "projectId", to: "id" },
          { table: "Task", from: "parentTaskId", to: "id" },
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
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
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
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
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
          { table: "Task", from: "projectId", to: "id" },
          { table: "Task", from: "parentTaskId", to: "id" },
        ]),

        {
          table: "Task",
          match: { id: "id" },
          columns: [
            "trade",
            "projectId",
            "subjectProductId",
            "parentTaskId",
            "deletedAt",
          ],
          path: [{ table: "Task", from: "parentTaskId", to: "id" }],
        },
        {
          table: "Project",
          match: { id: "projectId" },
          columns: ["defaultTrade", "parentProjectId", "deletedAt"],
        },
        {
          table: "Project",
          match: { id: "id" },
          columns: ["defaultTrade", "parentProjectId", "deletedAt"],
          path: [
            { table: "Task", from: "projectId", to: "id" },
            { table: "Task", from: "parentTaskId", to: "id" },
          ],
        },

        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [{ table: "Task", from: "subjectProductId", to: "id" }],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Task", from: "subjectProductId", to: "id" },
        ]),
        {
          table: "Project",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [{ table: "Task", from: "projectId", to: "id" }],
        },
        ...attachedImageInputs([
          { table: "Project", from: "id", to: "id" },
          { table: "Task", from: "projectId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [{ table: "Task", from: "subjectProductId", to: "id" }],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Product", from: "brandId", to: "id" },
            { table: "Task", from: "subjectProductId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Task", from: "subjectProductId", to: "id" },
        ]),
        {
          table: "Task",
          match: { projectId: "id" },
          columns: ["deletedAt", "subjectProductId"],
          path: [
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
          ],
        },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Task", from: "subjectProductId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Task", from: "subjectProductId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
          { table: "Task", from: "projectId", to: "id" },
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
          path: [
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
          ],
        },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Expense", from: "productId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Expense", from: "productId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
          { table: "Task", from: "projectId", to: "id" },
        ]),
        {
          table: "EntityLink",
          match: { fromEntityId: "id" },
          columns: ["deletedAt", "toEntityId"],
          path: [
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
          ],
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
            { table: "Task", from: "projectId", to: "id" },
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
          { table: "Task", from: "projectId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [
            { table: "Task", from: "subjectProductId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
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
            { table: "Task", from: "projectId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Task", from: "subjectProductId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
          { table: "Task", from: "projectId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [
            { table: "Expense", from: "productId", to: "projectId" },
            { table: "Project", from: "id", to: "id" },
            { table: "Task", from: "projectId", to: "id" },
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
            { table: "Task", from: "projectId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Expense", from: "productId", to: "projectId" },
          { table: "Project", from: "id", to: "id" },
          { table: "Task", from: "projectId", to: "id" },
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
            { table: "Task", from: "projectId", to: "id" },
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
            { table: "Task", from: "projectId", to: "id" },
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
          { table: "Task", from: "projectId", to: "id" },
        ]),
      ],

      checks: [
        {
          id: "task_due_range",
          satisfiedLabel: "Due window in order",
          placement: { field: "due" },
          facet: "integrity",
          kind: "defect",
          label: "Due window",
          message: "The due window ends before it starts.",
        },
        {
          id: "task_trade",
          satisfiedLabel: "Trade recorded",
          placement: { field: "trade" },
          facet: "identity",
          label: "Trade",
          message: "No trade is recorded or inherited for this task.",
        },
        {
          id: "task_completed_on",
          satisfiedLabel: "Completion date recorded",
          placement: { field: "completedOn" },
          facet: "paperwork",
          label: "Completion date",
          message: "No completion date is recorded for a done task.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      reports: true,
      repository: "~/domains/task/server/repo/repository",
    },
  },
  analytics: {
    measures: [
      {
        id: "completed",
        label: "Tasks completed",
        shortLabel: "Tasks done",
        domain: "household",
        description:
          "Completed tasks over time, optionally grouped by project.",
        dateField: "completedOn",
        value: "count",
        defaultChart: "bar",
        countNoun: ["task", "tasks"],
        dimensions: [
          { groupBy: "project", field: "projectId", filterId: "projectId" },
        ],
        filters: [{ key: "project", filterId: "projectId" }],
        supportsCompare: true,
      },
    ],
  },
});

export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
        r.field("assigneeId").named("assignee", "Assignee"),
        "ledgerParty.tasks",
      ),
      r.declare(
        r
          .path("task", "many", [
            { edge: "Task.parentTaskId", direction: "incoming" },
          ])
          .named("subtasks", "Subtasks"),
        "task.parent",
      ),
      r.declare(
        r.field("projectId").named("project", "Project"),
        "project.tasks",
      ),
      r.declare(
        r.field("subjectProductId").named("subject", "Subject product"),
        "product.tasks",
      ),
      r.declare(
        r.field("parentTaskId").named("parent", "Parent task", {
          view: {
            columnGroup: "Dependencies",
            order: "task",
            filterPrefix: "parentTask",
          },
        }),
        "task.subtasks",
      ),
      r.declare(
        r.link("taskDependency", "outgoing").named("blocked-by", "Blocked by", {
          view: {
            key: "blockedBy",
            columnGroup: "Dependencies",
            order: "task",
            filterPrefix: "blockedByTask",
            defaultVisible: true,
          },
        }),
        "task.task.blocked-by",
      ),
      r.declare(r.images(), "image.task.images"),
    ],
  }),
  readSchemas,
);
