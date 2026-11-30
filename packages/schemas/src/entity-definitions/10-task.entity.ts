import { defineEdge } from "./edges";
import { galleryImagesField, galleryWriteFields } from "./image-fields";
import { idField, readOnly, timestampField } from "./field-policy";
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
import { CURRENT_MEMBER_FILTER } from "@cubby/shared";
import { FILTER_NONE } from "../filter-sentinel-fields.js";
import { z } from "zod";
import { plainDate } from "../base-entity";
const inheritanceModeSchema = z.enum(["inherit", "explicit"]);
/** A parent's subtasks; subtasks have none of their own. */
const SUBTASKS = { table: "Task", from: "parentTaskId", to: "id" } as const;

export const { definition, readSchemas } = defineEntityModel({
  key: "task",
  edges: [
    defineEdge({
      key: "Task.parentTaskId",
      from: "task",
      to: "task",
      cardinality: "one",
      inverse: {
        key: "task.incoming.Task.parentTaskId",
        from: "task",
        to: "task",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "Task.parentTaskId",
        constrained: true,
      },
      ownership: {
        kind: "entity",
        entity: "task",
      },
      fromEnd: {
        role: "reference",
        label: "target",
        description: "The referenced record.",
        liveness: {
          kind: "must-target-live",
        },
      },
      toEnd: {
        role: "hierarchy",
        label: "sub-tasks",
        description: "A child task nested under this one.",
        liveness: {
          kind: "must-target-live",
        },
      },
      policies: {
        from: {
          delete: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
        to: {
          delete: {
            kind: "disposition",
            disposition: {
              code: "cascade-live-child",
              effect: "soft-delete",
              description:
                "A deleted task's live subtasks are soft-deleted alongside it — they're checklist items with no independent existence.",
            },
            handler: null,
            expand: {
              module: "~/server/domains/task/repo/crud",
              export: "expandTaskRemoval",
            },
            order: 0,
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
      },
    }),
    defineEdge({
      key: "Planting.taskId",
      from: "planting",
      to: "task",
      cardinality: "one",
      inverse: {
        key: "task.incoming.Planting.taskId",
        from: "task",
        to: "planting",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "Planting.taskId",
        constrained: true,
      },
      ownership: {
        kind: "entity",
        entity: "planting",
      },
      fromEnd: {
        role: "reference",
        label: "target",
        description: "The referenced record.",
        liveness: {
          kind: "must-target-live",
        },
      },
      toEnd: {
        role: "history",
        label: "plantings",
        description:
          "A planting retains the task whose completion produced it.",
        liveness: {
          kind: "must-target-live",
        },
      },
      policies: {
        from: {
          delete: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
        to: {
          delete: {
            kind: "disposition",
            disposition: {
              code: "clear-live-fk-with-audit",
              effect: "detach",
              description: "A planting outlives the task that produced it.",
            },
            handler: null,
            order: 1,
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
      },
    }),
    defineEdge({
      key: "task/EntityAttachment.entityId",
      from: "row:EntityAttachment",
      to: "task",
      cardinality: "one",
      inverse: {
        key: "task.incoming.EntityAttachment.entityId",
        from: "task",
        to: "row:EntityAttachment",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "EntityAttachment.entityId",
        constrained: true,
        partition: {
          column: "EntityAttachment.entityKind",
          value: "task",
        },
      },
      ownership: {
        kind: "identity",
        column: "EntityAttachment.entityId",
      },
      fromEnd: {
        role: "reference",
        label: "target",
        description: "The referenced record.",
        liveness: {
          kind: "must-target-live",
        },
      },
      toEnd: {
        role: "media",
        label: "task photos",
        description: "A photo attached to this task.",
        liveness: {
          kind: "must-target-live",
        },
      },
      policies: {
        from: {
          delete: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
        to: {
          delete: {
            kind: "disposition",
            disposition: {
              code: "soft-delete-association",
              effect: "soft-delete",
              description:
                "Image associations are soft-deleted with the task, and each file is\n      deleted too unless something else still references it.",
            },
            handler: null,
            order: 2,
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
      },
    }),
    defineEdge({
      key: "task/EntityExternalId.entityId",
      from: "row:EntityExternalId",
      to: "task",
      cardinality: "one",
      inverse: {
        key: "task.incoming.EntityExternalId.entityId",
        from: "task",
        to: "row:EntityExternalId",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "EntityExternalId.entityId",
        constrained: true,
        partition: {
          column: "EntityExternalId.entityKind",
          value: "task",
        },
      },
      ownership: {
        kind: "identity",
        column: "EntityExternalId.entityId",
      },
      fromEnd: {
        role: "reference",
        label: "target",
        description: "The referenced record.",
        liveness: {
          kind: "must-target-live",
        },
      },
      toEnd: {
        role: "metadata",
        label: "external ids",
        description:
          "An identifier another system gives this record (an ASIN, a barcode, a settlement reference, a Notion page); says nothing about ownership or spend.",
        liveness: {
          kind: "must-target-live",
        },
      },
      policies: {
        from: {
          delete: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
        to: {
          delete: {
            kind: "disposition",
            disposition: {
              code: "soft-delete-metadata",
              effect: "soft-delete",
              description:
                "Outside identifiers (a Notion page, a Drive folder) are soft-deleted with the record, releasing them to be recorded again.",
            },
            handler: null,
            order: 3,
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
      },
    }),
  ],

  names: { singular: "Task", plural: "Tasks" },
  route: {
    listColumns: {
      module: "~/features/task/list-columns",
      export: "taskListOverride",
    },
    basePath: "tasks",
  },
  table: "Task",
  identifiers: { brand: "TaskId", shortcode: "TSK-" },
  presentation: {
    searchFacts: ["due", "status"],
    edit: {
      sections: [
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
    icons: { phosphor: "ListChecks", sfSymbol: "checklist", emoji: "✅" },
    detail: {
      summary: [
        {
          kind: "fields",
          id: "due-state",
          title: "Due & state",
          fields: ["due", "status"],
        },
        {
          kind: "records",
          id: "project",
          title: "Project",
          viewKey: "relation:project",
        },
        {
          kind: "records",
          id: "assignee",
          title: "Assignee",
          viewKey: "relation:assignee",
        },
        {
          kind: "records",
          id: "blocked-by",
          title: "Blocked by",
          viewKey: "relation:blocked-by",
        },
        {
          kind: "records",
          id: "subject-product",
          title: "Subject Product",
          viewKey: "relation:subject",
        },
        {
          kind: "records",
          id: "subtasks",
          title: "Subtasks",
          viewKey: "relation:subtasks",
        },
        {
          kind: "records",
          id: "parent-task",
          title: "Parent task",
          viewKey: "relation:parent",
        },
        {
          kind: "records",
          id: "supporting-evidence",
          title: "Supporting evidence",
          viewKey: "relation:images",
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
        kind: "text",
        control: { kind: "text", placeholder: "What needs doing?" },
        display: {
          standard: "name",
          readFields: ["subtaskCount", "doneSubtaskCount"],
        },
        validation: {
          read: z.string().min(1),
          create: z.string().min(1),
          update: z.string().min(1).optional(),
        },
      },
      {
        key: "status",
        kind: "enum",
        control: { kind: "select", options: selectControlOptions.taskStatus },
        display: {
          columnGroup: "Work",
          mobile: { slot: "subtitle", priority: 10 },
        },
        validation: {
          read: taskStatusSchema,
          create: taskStatusSchema.default("not_started"),
          update: taskStatusSchema.optional(),
        },
      },
      {
        key: "assigneeId",
        kind: "identifier",
        nullable: true,
        reference: {
          entity: "ledgerParty",
          filters: [{ field: "kind", values: ["member"] }],
        },
        control: { kind: "specialized", renderer: "entity-select" },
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
        validation: {
          read: ledgerPartyShortcode.nullable(),
          create: ledgerPartyShortcode.nullable().optional(),
          update: ledgerPartyShortcode.nullable().optional(),
        },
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
      {
        display: { detail: false, list: false },
        key: "assigneeName",
        kind: "text",
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "projectId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "project" },
        control: {
          kind: "specialized",
          renderer: "entity-select",
          suggest: { basis: ["name"] },
        },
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
        validation: {
          read: projectShortcode.nullable(),
          create: projectShortcode.nullable().default(null),
          update: projectShortcode.nullable().optional(),
        },
      },
      {
        output: false,
        key: "projectMode",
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
        key: "subjectProductId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "product" },
        // Not suggested: a title shares words with materials, not with the
        // one Product a task is about.
        control: {
          kind: "specialized",
          renderer: "entity-select",
        },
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
        validation: {
          read: productShortcode.nullable(),
          create: productShortcode.nullable().default(null),
          update: productShortcode.nullable().optional(),
        },
      },
      {
        output: false,
        key: "subjectProductMode",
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
        key: "parentTaskId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "task" },
        control: { kind: "specialized", renderer: "entity-select" },
        // Empty except for subtasks.
        display: { columnGroup: "Dependencies", listHidden: true },
        validation: {
          read: taskShortcode.nullable(),
          create: taskShortcode.nullable().default(null),
          update: taskShortcode.nullable().optional(),
        },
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
        kind: "date",
        nullable: true,
        control: { kind: "date", required: false },
        display: { columnGroup: "Work", format: "plainDate" },
        validation: {
          read: plainDate.nullable(),
          create: plainDate.nullable().optional(),
          update: plainDate.nullable().optional(),
        },
      },
      { output: false, key: "dueDate", kind: "date", nullable: true },
      { output: false, key: "dueEndDate", kind: "date", nullable: true },
      {
        key: "trade",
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
        validation: {
          read: tradeSchema.nullable(),
          create: tradeSchema.nullable().default(null),
          update: tradeSchema.nullable().optional(),
        },
      },
      {
        audit: false,
        key: "sortOrder",
        kind: "number",
        nullable: true,
        control: { kind: "number" },
        display: { detail: false, listHidden: true },
        validation: {
          read: z.number().nullable(),
          create: z.number().nullable().default(null),
          update: z.number().nullable().optional(),
        },
      },
      {
        audit: false,
        key: "blockedByIds",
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
      {
        display: { detail: false, list: false },
        key: "projectName",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
      },
      {
        display: { detail: false, list: false },
        key: "subjectProductName",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
      },
      {
        display: { detail: false, list: false },
        key: "parentTaskName",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "blockingIds",
        kind: "identifier",
        reference: { entity: "task", multiple: true },
        display: { list: false },
        validation: readOnly(z.array(taskShortcode)),
      },
      {
        display: { detail: false, list: false },
        key: "subtaskCount",
        kind: "number",
        validation: readOnly(z.number().int()),
      },
      {
        display: { detail: false, list: false },
        key: "doneSubtaskCount",
        kind: "number",
        validation: readOnly(z.number().int()),
      },
      timestampField("createdAt", { detail: false, list: false }),
      timestampField("updatedAt", { detail: false, list: false }),
      { output: false, key: "shortcode", kind: "text" },
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
    ],
    storage: [
      {
        key: "id",
        specialized: "primary-key:TaskId",
      },
      { key: "shortcode", specialized: "shortcode" },
      "name",
      {
        key: "status",
        defaultValue: "'not_started'",
        specialized: "enum:status",
      },
      "projectId",
      {
        key: "projectMode",
        defaultValue: "'inherit'",
        specialized: "enum:inheritance-mode",
      },
      "assigneeId",
      {
        key: "assigneeMode",
        defaultValue: "'inherit'",
        specialized: "enum:inheritance-mode",
      },
      "subjectProductId",
      {
        key: "subjectProductMode",
        defaultValue: "'inherit'",
        specialized: "enum:inheritance-mode",
      },
      "parentTaskId",
      "dueDate",
      "dueEndDate",
      "completedOn",
      { key: "trade", specialized: "enum:trade" },
      { key: "sortOrder", specialized: "double-precision" },
      { key: "createdAt" },
      { key: "updatedAt", specialized: "updated-at" },
      "deletedAt",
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
        options: [
          { value: "has", label: "Has due date", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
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
        options: [
          { value: "has", label: "Has due window end", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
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
        options: [
          { value: "has", label: "Completed", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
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
      {
        columnId: "related:task.blockedBy",
        field: "blockedByTaskSearch",
        urlKey: "related-blockedByTask",
        kind: "text",
        placeholder: "Search related blocked by...",
      },
      {
        columnId: "blockedByTaskId",
        kind: "idMulti",
        placeholder: "Filter by related blocked by id...",
        brandRef: { entity: "task" },
      },
      {
        columnId: "blockedByTaskPresenceFilter",
        kind: "presence",
        placeholder: "Filter related blocked by presence...",
      },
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
        },
        {
          relationPath: ["project"],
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
      ],
    },
  },
  extensions: {
    relatednessSignals: [
      { kind: "semantic", label: "Similar meaning", weight: 1, limit: 8 },
    ],
    ports: {
      reports: {
        module: "~/server/domains/task/repo/report-bindings",
        export: "reportBindings",
      },
      repository: {
        module: "~/server/domains/task/repo/repository",
        export: "taskRepository",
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
