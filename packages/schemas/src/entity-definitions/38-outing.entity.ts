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
import { defineEntity } from "./definition.js";
import { fkEdge } from "./edges";
import {
  defaultVal,
  hiddenField,
  identityNameField,
  readField,
  recordBaseFields,
  requiredVal,
} from "./field-policy";

const optionalText = z.string().trim().min(1).nullable();

export default defineEntity(
  {
    key: "outing",
    edges: [
      fkEdge({
        column: "OutingSet.outingId",
        from: "row:OutingSet",
        ownership: { kind: "column", column: "OutingSet.outingId" },
        toEnd: {
          role: "composition",
          label: "sets",
          description:
            "Individual sets or performances on this outing's lineup.",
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
          description:
            "Attendance rows are soft-deleted along with the outing.",
        },
      }),
      fkEdge({
        column: "Purchase.defaultOutingId",
        from: "purchase",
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
    presentation: {
      searchFacts: ["startDate", "kind"],
      titleField: "name",
      kind: { field: "kind" },
      domain: "plan",
      description:
        "Concerts, festivals, comedy shows, and other dated outings with sets, per-member attendance, and ticket links.",
      emptyState: {
        title: "No outings yet",
        description:
          "Log a concert, festival, comedy show, or other outing to track sets, ratings, and ticket spend.",
        actionLabel: "New Outing",
      },
      sections: [
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            {
              title: "Sets",
              show: "field:setCount",
              jump: "outing-sets-attendance",
            },
          ],
        },
        {
          kind: "custom",
          id: "outing-sets-attendance",
          title: "Sets, attendance & tickets",
          weight: "answer",
          workflow: true,
          draws: [
            "field:sets",
            "field:attendances",
            "relation:expenses",
            "view:outing-expenses",
          ],
          whenEmpty: "create:expense",
        },
        {
          kind: "facts",
          id: "notes",
          title: "Notes",
          weight: "content",
          fields: ["notes"],
        },
        {
          kind: "facts",
          id: "about",
          title: "About",
          fields: [
            "startDate",
            "endDate",
            "placeId",
            "projectId",
            "publicSlug",
          ],
        },
      ],
      list: {
        embeddedColumns: [
          "kind",
          "placeId",
          "startDate",
          "endDate",
          "projectId",
          "setCount",
        ],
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
        identityNameField(),
        {
          key: "kind",
          column: { defaultValue: "concert" },
          filter: true,
          control: {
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
            preview: true,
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
          control: { width: "half" },
          display: {
            preview: true,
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
          control: { width: "half" },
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
          reference: { entity: "place" },
          control: true,
          filter: { optionsKey: "place", derived: true },
          display: {
            preview: true,
            columnGroup: "Location",
            labelPath: "placeName",
            mobile: { slot: "meta", priority: 20 },
          },
          validation: defaultVal(placeShortcode.nullable(), null),
        },
        readField("placeName", z.string().nullable(), {
          provenance: "Place",
        }),
        hiddenField("placeLocality", z.string().nullable()),
        {
          key: "projectId",
          column: true,
          label: "Trip / Project",
          reference: { entity: "project" },
          control: true,
          filter: {
            placeholder: "Filter by project...",
            optionsKey: "project",
          },
          display: {
            columnGroup: "Connections",
            labelPath: "projectName",
            listHidden: true,
          },
          validation: defaultVal(projectShortcode.nullable(), null),
        },
        readField("projectName", z.string().nullable(), {
          provenance: "Project",
        }),
        {
          key: "publicSlug",
          column: true,
          control: true,
          display: {
            columnGroup: "Publishing",
            listHidden: true,
          },
          validation: defaultVal(publicSlugSchema.nullable(), null),
        },
        {
          key: "notes",
          column: true,
          control: { kind: "textarea" },
          display: {
            columnGroup: "Details",
            list: false,
          },
          validation: defaultVal(optionalText, null),
        },
        readField("setCount", z.number().int().min(0), {
          label: "Sets",
          provenance: "OutingSet rows",
          display: {
            preview: true,
            columnGroup: "Lineup",
            format: "count",
            width: "xs",
          },
        }),
        hiddenField("sets", z.array(outingSetOut)),
        hiddenField("attendances", z.array(outingAttendanceOut)),
        ...recordBaseFields(outingShortcode),
      ],
      rows: {
        // Every place an outing belongs to: its direct place plus any live
        // set's venue override, matching `placeOutingCountSql` and Place delete-blocking.
        outingPlaces: {
          label: "Outing places",
          repository: {
            place: { reference: "place" },
          },
        },
      },
      derived: {
        setCount: { type: "number" },
        placeId: { via: "outingPlaces.place" },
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
    capabilities: {
      dataQuality: {
        listHidden: true,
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
  },
  (r) => [r.field("projectId").named("project", "Project")],
);
