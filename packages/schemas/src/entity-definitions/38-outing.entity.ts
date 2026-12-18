import { z } from "zod";
import { plainDate } from "../base-entity";
import {
  outingShortcode,
  placeShortcode,
  projectShortcode,
} from "../identifier-fields.js";
import {
  OUTING_KIND_LABELS,
  outingAttendanceOut,
  outingKindSchema,
  outingSetOut,
  publicSlugSchema,
} from "../outing-fields.js";
import { defineEntity, defineEntityModel } from "./definition.js";
import { fkEdge } from "./edges";
import {
  defaultVal,
  entitySelect,
  hiddenField,
  readField,
  recordBaseFields,
  requiredVal,
} from "./field-policy";

const optionalText = z.string().trim().min(1).nullable();

const { definition, readSchemas } = defineEntityModel({
  key: "outing",
  edges: [
    fkEdge({
      column: "OutingSet.outingId",
      from: "row:OutingSet",
      to: "outing",
      ownership: { kind: "column", column: "OutingSet.outingId" },
      toEnd: {
        role: "composition",
        label: "sets",
        description: "Individual sets or performances on this outing's lineup.",
      },
      order: 0,
      onDelete: {
        code: "soft-delete-owned-sets",
        effect: "soft-delete",
        description:
          "An outing's sets, artist credits, and set attendances are soft-deleted with it, and any pairwise ranking comparisons referencing those sets are voided.",
        before: {
          module: "~/domains/outing/server/repo/outing",
          export: "removeOutingChildren",
        },
      },
    }),
    fkEdge({
      column: "OutingAttendance.outingId",
      from: "row:OutingAttendance",
      to: "outing",
      ownership: { kind: "column", column: "OutingAttendance.outingId" },
      toEnd: {
        role: "composition",
        label: "attendances",
        description:
          "Per-member attendance, rating, review, and publication settings for this outing.",
      },
      order: 1,
      onDelete: {
        code: "soft-delete-owned-attendance",
        effect: "soft-delete",
        description: "Attendance rows are soft-deleted along with the outing.",
      },
    }),
    fkEdge({
      column: "Purchase.defaultOutingId",
      from: "purchase",
      to: "outing",
      toEnd: {
        role: "ledger",
        label: "purchase defaults",
        description:
          "The default outing inherited by purchase lines without an explicit outing override.",
      },
      order: 2,
      onDelete: {
        code: "block-live-purchase-default",
        effect: "block",
        description:
          "An outing selected as a live purchase default cannot be deleted until the purchase is reassigned.",
      },
    }),
    fkEdge({
      column: "Expense.outingId",
      from: "expense",
      to: "outing",
      toEnd: {
        role: "ledger",
        label: "expenses",
        description:
          "Spend-ledger lines attributed directly to this outing (tickets, merch, or other outing spend).",
      },
      order: 3,
      onDelete: {
        code: "block-live-expense",
        effect: "block",
        description:
          "An outing with live attributed expenses cannot be deleted — detach or delete those expenses first.",
      },
    }),
  ],
  names: { singular: "Outing", plural: "Outings" },
  route: {
    basePath: "outings",
  },
  table: "Outing",
  identifiers: { brand: "OutingId", shortcode: "OUT-" },
  presentation: {
    searchFacts: ["startDate", "kind"],
    titleField: "name",
    domain: "plan",
    description:
      "Concerts, festivals, comedy shows, and other dated outings with sets, per-member attendance, and ticket links.",
    emptyState: {
      title: "No outings yet",
      description:
        "Log a concert, festival, comedy show, or other outing to track sets, ratings, and ticket spend.",
      actionLabel: "New Outing",
    },
    detail: {
      summary: [
        {
          kind: "fields",
          id: "kind",
          title: "Kind",
          fields: ["kind"],
        },
        {
          kind: "fields",
          id: "dates",
          title: "Date",
          fields: ["startDate"],
        },
        {
          kind: "fields",
          id: "place",
          title: "Place",
          fields: ["placeId"],
        },
        {
          kind: "fields",
          id: "project",
          title: "Trip / Project",
          fields: ["projectId"],
        },
        {
          kind: "fields",
          id: "sets",
          title: "Sets",
          fields: ["setCount"],
        },
      ],
      sections: [
        {
          kind: "fields",
          id: "overview",
          title: "Record",
          fields: [
            "name",
            "kind",
            "startDate",
            "endDate",
            "placeId",
            "projectId",
            "publicSlug",
            "notes",
          ],
        },
        {
          kind: "slot",
          id: "outing-sets-attendance",
          title: "Sets, Attendance & Tickets",
        },
        {
          kind: "fields",
          id: "timestamps",
          title: "History",
          fields: ["setCount", "createdAt", "updatedAt"],
        },
      ],
    },
    list: {
      rail: [{ field: "setCount" }],
    },
    edit: {
      sections: [
        {
          id: "identity",
          title: "Identity",
          fields: ["name", "kind", "startDate", "endDate"],
        },
        {
          id: "connections",
          title: "Connections",
          fields: ["placeId", "projectId", "publicSlug"],
        },
        {
          id: "details",
          title: "Details",
          fields: ["notes"],
        },
      ],
    },
  },
  model: {
    fields: [
      {
        key: "name",
        column: true,
        kind: "text",
        control: { kind: "text" },
        display: {
          columnGroup: "Identity",
          priority: "essential",
          mobile: { slot: "title", priority: 1 },
        },
        validation: requiredVal(z.string().trim().min(1).max(200)),
      },
      {
        key: "kind",
        column: { defaultValue: "concert" },
        kind: "enum",
        control: {
          kind: "select",
          options: [
            {
              value: "concert",
              label: OUTING_KIND_LABELS.concert,
              glyph: "concert",
              color: "category-3",
            },
            {
              value: "festival",
              label: OUTING_KIND_LABELS.festival,
              glyph: "festival",
              color: "category-5",
            },
            {
              value: "comedy",
              label: OUTING_KIND_LABELS.comedy,
              glyph: "comedy",
              color: "category-6",
            },
            {
              value: "theater",
              label: OUTING_KIND_LABELS.theater,
              glyph: "theater",
              color: "category-1",
            },
            {
              value: "sports",
              label: OUTING_KIND_LABELS.sports,
              glyph: "sports",
              color: "category-4",
            },
            {
              value: "dining",
              label: OUTING_KIND_LABELS.dining,
              glyph: "food",
              color: "category-2",
            },
            {
              value: "other",
              label: OUTING_KIND_LABELS.other,
              glyph: "other",
              color: "category-8",
            },
          ],
        },
        display: {
          columnGroup: "Identity",
          optionRole: "category",
          optionColor: "category-3",
          optionGlyph: "concert",
          width: "sm",
          mobile: { slot: "meta", priority: 10 },
        },
        validation: defaultVal(outingKindSchema, "concert"),
      },
      {
        key: "startDate",
        column: true,
        kind: "date",
        control: { kind: "date", width: "half" },
        display: {
          columnGroup: "Schedule",
          format: "plainDate",
          width: "sm",
          mobile: { slot: "subtitle", priority: 10 },
        },
        validation: requiredVal(plainDate),
      },
      {
        key: "endDate",
        column: true,
        kind: "date",
        nullable: true,
        control: { kind: "date", width: "half" },
        display: {
          columnGroup: "Schedule",
          format: "plainDate",
          listHidden: true,
          width: "sm",
        },
        validation: defaultVal(plainDate.nullable(), null),
      },
      {
        key: "placeId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "place" },
        control: entitySelect(),
        display: {
          columnGroup: "Location",
          labelPath: "placeName",
          mobile: { slot: "meta", priority: 20 },
        },
        validation: defaultVal(placeShortcode.nullable(), null),
      },
      readField("placeName", "text", z.string().nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Place" }],
        },
      }),
      hiddenField("placeLocality", "text", z.string().nullable(), {
        nullable: true,
      }),
      {
        key: "projectId",
        column: true,
        kind: "identifier",
        nullable: true,
        label: "Trip / Project",
        reference: { entity: "project" },
        control: entitySelect(),
        display: {
          columnGroup: "Connections",
          labelPath: "projectName",
          listHidden: true,
        },
        validation: defaultVal(projectShortcode.nullable(), null),
      },
      readField("projectName", "text", z.string().nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Project" }],
        },
      }),
      {
        key: "publicSlug",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "text" },
        display: {
          columnGroup: "Publishing",
          listHidden: true,
        },
        validation: defaultVal(publicSlugSchema.nullable(), null),
      },
      {
        key: "notes",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "textarea" },
        display: {
          columnGroup: "Details",
          list: false,
        },
        validation: defaultVal(optionalText, null),
      },
      readField("setCount", "number", z.number().int().min(0), {
        label: "Sets",
        provenance: {
          kind: "derived",
          sources: [{ label: "OutingSet rows" }],
        },
        display: {
          columnGroup: "Lineup",
          format: "count",
          width: "xs",
        },
      }),
      hiddenField("sets", "json", z.array(outingSetOut)),
      hiddenField("attendances", "json", z.array(outingAttendanceOut)),
      ...recordBaseFields(outingShortcode),
    ],
    derived: {
      setCount: { type: "number" },
    },
    sort: {
      fields: [
        "startDate",
        "name",
        "kind",
        "setCount",
        "createdAt",
        "updatedAt",
      ],
    },
    intents: {
      fields: {
        full: [
          "name",
          "kind",
          "startDate",
          "endDate",
          "placeId",
          "projectId",
          "publicSlug",
          "notes",
        ],
      },
      create: ["full"],
      update: ["full"],
    },
  },
  storage: {
    indexes: [
      { on: ["startDate"] },
      { on: ["placeId"] },
      { on: ["projectId"] },
      {
        on: ["publicSlug"],
        unique: true,
        where: "{deletedAt} IS NULL AND {publicSlug} IS NOT NULL",
      },
    ],
    checks: [
      {
        name: "Outing_date_range_check",
        sql: "{endDate} IS NULL OR {endDate} >= {startDate}",
      },
    ],
  },
  filters: {
    audit: true,
    descriptors: [
      {
        columnId: "kind",
        kind: "multiselect",
        placeholder: "Filter by kind...",
        deriveSchema: true,
      },
      {
        columnId: "placeId",
        kind: "idMulti",
        placeholder: "Filter by place...",
        optionsKey: "place",
        brandRef: { entity: "place" },
        deriveSchema: true,
      },
      {
        columnId: "projectId",
        kind: "idMulti",
        placeholder: "Filter by project...",
        optionsKey: "project",
        brandRef: { entity: "project" },
        deriveSchema: true,
      },
    ],
  },
  search: false,
  capabilities: {
    images: { storage: false },
    delete: { mode: "soft", bulk: true },
    merge: false,
    dataQuality: {
      listHidden: true,
      displayImage: false,
      checks: [
        {
          id: "outing_place",
          facet: "linkage",
          label: "Place",
          placement: { field: "placeId" },
          satisfiedLabel: "Place linked",
          message: "Outing has no linked place.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      repository: "~/domains/outing/server/repo/outing",
    },
  },
});

export default defineEntity(
  definition,
  (r) => [
    r.field("placeId").named("place", "Place"),
    r.field("projectId").named("project", "Project"),
  ],
  readSchemas,
);
