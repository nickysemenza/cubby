import { presenceOptions } from "./filter-helpers";
import {
  defaultVal,
  entitySelect,
  hiddenField,
  readOnly,
  recordBaseFields,
  requiredVal,
} from "./field-policy";
import {
  attachedImageInputs,
  borrowedProductCoverInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { dateRangeSchema, storedDateRangeSchema } from "../date-range";
import { defineEntity, defineEntityModel } from "./definition.js";
import { plainDate } from "@cubby/schemas/base-entity";
import {
  locationShortcode,
  plantShortcode,
  plantingShortcode,
  productShortcode,
  taskShortcode,
} from "../identifier-fields.js";
import { plantingOutcome, plantingStatus } from "@cubby/schemas/garden-fields";
import { z } from "zod";

const optionalText = z.string().trim().min(1).nullable();
export const { definition, readSchemas } = defineEntityModel({
  key: "planting",
  names: { singular: "Planting", plural: "Plantings" },
  route: {
    basePath: "garden/plantings",
  },
  table: "Planting",
  identifiers: { brand: "PlantingId", shortcode: "PLT-" },
  presentation: {
    edit: {
      sections: [
        {
          id: "schedule",
          title: "Schedule",
          fields: [
            "plannedWindow",
            "season",
            "plannedTransplantOn",
            "transplantedOn",
          ],
        },
        {
          id: "connections",
          title: "Connections",
          fields: ["sourceProductId", "taskId"],
        },
      ],
    },
    searchFacts: ["season", "quantity"],
    titleField: "displayName",
    domain: "garden",
    description: "Crops growing now and planned for later.",
    emptyState: {
      title: "No plantings yet",
      description:
        "Record what is growing now or plan the next crop for one of your garden locations.",
      actionLabel: "New Planting",
    },
    detail: {
      summary: [
        {
          kind: "records",
          id: "plant",
          title: "Plant",
          viewKey: "relation:plant",
        },
        {
          kind: "fields",
          id: "quantity",
          title: "Quantity",
          fields: ["quantity"],
        },
        {
          kind: "fields",
          id: "season",
          title: "Season",
          fields: ["season"],
        },
        {
          kind: "records",
          id: "location",
          title: "Location",
          viewKey: "relation:location",
        },
        {
          kind: "fields",
          id: "harvest-window",
          title: "Harvest window",
          fields: ["expectedHarvest"],
        },
        {
          kind: "records",
          id: "observations",
          title: "Observations",
          viewKey: "relation:entries",
        },
      ],

      activityRelations: [{ relation: "entries", dateField: "observedOn" }],
      variantOverride: "journal",
      hero: { chip: "status" },
      sections: [
        {
          kind: "relation",
          id: "garden-history",
          title: "Journal",
          relation: "entries",
          filter: { descriptor: "journalPlantingId" },
          prefill: { field: "plantingIds" },
          columns: [
            "kind",
            "observedOn",
            "locationId",
            "notes",
            "harvestAmount",
          ],
          sort: { field: "observedOn", direction: "desc" },
        },
        {
          kind: "fields",
          id: "overview",
          title: "Planting details",
          fields: [
            "plantId",
            "status",
            "outcome",
            "locationId",
            "sourceProductId",
            "quantity",
            "plannedWindow",
            "plannedTransplantOn",
            "season",
            "transplantedOn",
            "notes",
            "taskId",
            "expectedHarvest",
            "guideSowWindow",
            "guideTransplantWindow",
          ],
        },
      ],
    },
    list: {
      rail: [{ field: "expectedHarvestStart" }],
      views: [
        "table",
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
          searchKeys: ["year"],
        },
        "timeline",
      ],
      timeline: {
        fields: ["season.start", "transplantedOn", "season.end"],
        lifecycle: {
          start: ["season.start", "transplantedOn"],
          milestones: ["transplantedOn"],
          end: "season.end",
        },
      },
    },
  },
  model: {
    fields: [
      {
        key: "plantId",
        column: true,
        kind: "identifier",
        reference: { entity: "plant" },
        control: entitySelect(),
        display: { columnGroup: "Planting" },
        validation: requiredVal(plantShortcode),
      },
      {
        key: "outcome",
        column: true,
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          options: [
            {
              value: "succeeded",
              label: "Succeeded",
              color: "positive",
            },
            {
              value: "failed",
              label: "Failed",
              color: "destructive",
            },
          ],
        },
        display: {
          columnGroup: "Planting",
          optionRole: "status",
          optionColor: "neutral-status",
        },
        validation: defaultVal(plantingOutcome.nullable(), null),
      },
      {
        audit: false,
        key: "sourceProductId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "product" },
        control: entitySelect(),
        display: { list: false },
        validation: defaultVal(productShortcode.nullable(), null),
      },
      {
        key: "locationId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "location" },
        control: entitySelect(),
        display: {
          columnGroup: "Planting",
          mobile: { slot: "subtitle", priority: 10 },
        },
        validation: defaultVal(locationShortcode.nullable(), null),
      },
      {
        key: "taskId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "task" },
        control: entitySelect(),
        display: { list: false },
        validation: defaultVal(taskShortcode.nullable(), null),
      },
      {
        key: "status",
        column: {
          specialized: "enum:status",
          defaultValue: "planned",
        },
        kind: "enum",
        control: {
          kind: "select",
          width: "half",
          suggest: {
            basis: ["plannedTransplantOn", "transplantedOn", "season"],
            rules: [
              `Infer the planting lifecycle status from its dates, compared with Today. A finished date on or before Today indicates finished. A sow or actual transplant date on or before Today indicates growing. A planned transplant date alone, or a future sow/transplant estimate, indicates planned; with no dates choose planned.`,
            ],
          },
          options: [
            {
              value: "planned",
              label: "Planned",
              description:
                "Planned for a future or not-yet-established planting",
              color: "neutral-status",
            },
            {
              value: "growing",
              quiet: true,
              label: "Growing",
              description: "Currently transplanted or actively growing",
              color: "positive",
            },
            {
              value: "finished",
              label: "Finished",
              description: "No longer growing or completed",
              color: "neutral-status",
            },
          ],
        },
        display: {
          columnGroup: "Planting",
          mobile: { slot: "trailing", priority: 10 },
          optionRole: "status",
          optionColor: "neutral-status",
        },
        validation: defaultVal(plantingStatus, "planned"),
      },
      {
        audit: false,
        key: "quantity",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "text", width: "half" },
        display: { list: false },
        validation: defaultVal(optionalText, null),
      },
      {
        audit: false,
        key: "notes",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "textarea" },
        display: { list: false },
        validation: defaultVal(optionalText, null),
      },
      {
        audit: false,
        key: "plannedWindow",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "text" },
        display: { list: false },
        validation: defaultVal(optionalText, null),
      },
      {
        audit: false,
        key: "season",
        kind: "dateRange",
        nullable: true,
        dateRange: {
          start: "sowedOn",
          end: "finishedOn",
          semantics: "period",
        },
        control: { kind: "dateRange" },
        display: { columnGroup: "Schedule", columnId: "sowedOn" },
        validation: {
          read: storedDateRangeSchema.nullable(),
          create: dateRangeSchema.nullable().default(null),
          update: dateRangeSchema.nullable().optional(),
        },
      },
      {
        output: false,
        key: "sowedOn",
        column: true,
        kind: "date",
        nullable: true,
      },
      {
        audit: false,
        key: "plannedTransplantOn",
        column: true,
        kind: "date",
        nullable: true,
        control: { kind: "date", width: "half" },
        display: {
          columnGroup: "Schedule",
          columnLabel: "Transplant on",
          format: "plainDate",
          listHidden: true,
        },
        validation: defaultVal(plainDate.nullable(), null),
      },
      {
        audit: false,
        key: "transplantedOn",
        column: true,
        kind: "date",
        nullable: true,
        control: { kind: "date", width: "half" },
        display: {
          columnGroup: "Schedule",
          columnLabel: "Transplanted",
          format: "plainDate",
        },
        validation: defaultVal(plainDate.nullable(), null),
      },
      {
        output: false,
        key: "finishedOn",
        column: true,
        kind: "date",
        nullable: true,
      },
      hiddenField("plantName", "text", z.string().nullable(), {
        nullable: true,
      }),
      hiddenField("sourceProductName", "text", z.string().nullable(), {
        nullable: true,
      }),
      hiddenField("locationName", "text", z.string().nullable(), {
        nullable: true,
      }),
      hiddenField("taskName", "text", z.string().nullable(), {
        nullable: true,
      }),
      {
        // Derived on read from the plant's crop guide, for the household's
        // microclimate — formatted month range (e.g. "Feb–Apr") or null.
        key: "guideSowWindow",
        kind: "text",
        nullable: true,
        display: { list: false },
        provenance: {
          kind: "derived",
          sources: [{ entity: "plant", relation: "plant" }],
        },
        explanation: {
          ruleId: "planting.guide-sow-window",
          description:
            "The sowing window comes from this planting's plant's crop guide adjusted to the household microclimate.",
          readPath: "guideSowWindow",
          sourceDependencies: [{ path: "plantId", label: "Plant" }],
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "guideTransplantWindow",
        kind: "text",
        nullable: true,
        display: { list: false },
        provenance: {
          kind: "derived",
          sources: [{ entity: "plant", relation: "plant" }],
        },
        explanation: {
          ruleId: "planting.guide-transplant-window",
          description:
            "The transplanting window comes from this planting's plant's crop guide adjusted to the household microclimate.",
          readPath: "guideTransplantWindow",
          sourceDependencies: [{ path: "plantId", label: "Plant" }],
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        // Expected first-harvest range: the later of sowedOn + the sow range and
        // transplantedOn + the transplant range; Plant packet days win over
        // crop-level `garden-practice.ts` estimates. Null without a real date or data.
        key: "expectedHarvestStart",
        kind: "date",
        nullable: true,
        display: {
          columnGroup: "Schedule",
          detail: false,
          columnLabel: "Harvest",
          format: "plainDate",
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "plant", relation: "plant" }],
        },
        explanation: {
          ruleId: "planting.expected-harvest",
          description:
            "The later of the sow and transplant dates each plus the plant's days to maturity, from its packet when recorded, else the crop estimate.",
          readPath: "expectedHarvestStart",
          sourceDependencies: [
            { path: "season.start", label: "Sowed" },
            { path: "transplantedOn", label: "Transplanted" },
            { path: "plantId", label: "Plant" },
          ],
        },
        validation: readOnly(plainDate.nullable()),
      },
      hiddenField("expectedHarvestEnd", "date", plainDate.nullable(), {
        nullable: true,
      }),
      {
        // e.g. "Jul 14–24 (crop estimate)"; the basis says whether the days
        // came from the cultivar packet, a cited crop source, or an estimate.
        key: "expectedHarvest",
        kind: "text",
        nullable: true,
        display: { list: false },
        provenance: {
          kind: "derived",
          sources: [{ entity: "plant", relation: "plant" }],
        },
        explanation: {
          ruleId: "planting.expected-harvest-summary",
          description:
            "The expected first harvest with the anchor and maturity source for each known bound.",
          readPath: "expectedHarvest",
          sourceDependencies: [{ path: "plantId", label: "Plant" }],
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        display: { detail: false, list: false },
        // `"<plant display name>"`, else "Unknown plant" — the non-null title.
        key: "displayName",
        kind: "text",
        validation: readOnly(z.string()),
      },
      ...recordBaseFields(plantingShortcode, { detail: false, list: false }),
    ],

    derived: {
      gardenEntryId: { via: "entries" },
      // From the first of sowed, transplanted or created to `finishedOn`
      // (open while unfinished).
      activeSpan: { type: "dateInterval" },
    },
    sort: {
      fields: ["createdAt", "updatedAt", "status", "sowedOn", "finishedOn"],
    },
    intents: {
      fields: {
        capture: ["plantId", "locationId", "status", "transplantedOn"],
        full: [
          "plantId",
          "sourceProductId",
          "locationId",
          "taskId",
          "status",
          "outcome",
          "quantity",
          "notes",
          "plannedWindow",
          "season",
          "plannedTransplantOn",
          "transplantedOn",
        ],
      },
      create: ["full", "capture"],
      update: ["full"],
    },
  },
  fields: {
    list: {
      module: "@cubby/schemas/planting-raw-read",
      export: "rawPlantingListItemOut",
    },
  },
  storage: {
    indexes: [{ on: ["status"] }],
  },
  filters: {
    audit: true,
    schema: {
      module: "@cubby/schemas/planting",
      export: "plantingFilterFields",
    },
    descriptors: [
      {
        columnId: "sowedOn",
        kind: "range",
        stored: true,
        deriveSchema: true,
        placeholder: "Filter by sowing date...",
      },
      {
        columnId: "outcome",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter by outcome...",
      },
      {
        columnId: "status",
        kind: "multiselect",
        placeholder: "Filter by status...",
        options: [
          { value: "planned", label: "Planned" },
          { value: "growing", label: "Growing" },
          { value: "finished", label: "Finished" },
        ],
        deriveSchema: true,
      },
      {
        // Also consumed by dependent Garden Entry planting pickers:
        // plantings whose active span contains the day.
        columnId: "activeOn",
        kind: "range",
        wire: { kind: "param", name: "activeOn" },
        derived: "activeSpan",
        placeholder: "Filter plantings active on...",
      },
      {
        // Plantings whose active span overlaps the window ("active this
        // season").
        columnId: "activeSpan",
        kind: "range",
        wire: { kind: "range", from: "activeFrom", to: "activeTo" },
        derived: true,
        placeholder: "Filter plantings active between...",
      },
      {
        columnId: "sowed",
        label: "Sowed",
        kind: "range",
        deriveSchema: true,
        stored: { columns: ["sowedOn"] },
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "sowedFrom",
          to: "sowedTo",
          presence: "sowedPresenceFilter",
        },
        placeholder: "Filter by sow date...",
        options: presenceOptions("Has sow date"),
      },
      {
        columnId: "plannedTransplantOn",
        label: "Planned transplant",
        kind: "range",
        deriveSchema: true,
        stored: true,
        wire: {
          kind: "range",
          from: "plannedTransplantOnFrom",
          to: "plannedTransplantOnTo",
          presence: "plannedTransplantOnPresenceFilter",
        },
        placeholder: "Filter by planned transplant date...",
        options: presenceOptions("Has planned transplant date"),
      },
      {
        columnId: "transplantedOn",
        label: "Transplanted",
        kind: "range",
        deriveSchema: true,
        stored: true,
        wire: {
          kind: "range",
          from: "transplantedOnFrom",
          to: "transplantedOnTo",
          presence: "transplantedOnPresenceFilter",
        },
        placeholder: "Filter by transplant date...",
        options: presenceOptions("Has transplant date"),
      },
      {
        columnId: "finished",
        label: "Finished",
        kind: "range",
        deriveSchema: true,
        stored: { columns: ["finishedOn"] },
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "finishedFrom",
          to: "finishedTo",
          presence: "finishedPresenceFilter",
        },
        placeholder: "Filter by finish date...",
        options: presenceOptions("Has finish date"),
      },
      {
        columnId: "sourceProductId",
        kind: "idMulti",
        placeholder: "Filter by seed source...",
        brandRef: { entity: "product" },
        deriveSchema: true,
      },
      {
        // Plantings a garden entry is logged against (`gardenEntryPlanting`).
        columnId: "gardenEntryId",
        kind: "idMulti",
        placeholder: "Filter by garden entry...",
        brandRef: { entity: "gardenEntry" },
        deriveSchema: true,
      },
    ],
  },

  // `displayName` is a non-null projected title (the plant's), so
  // Cmd-K / `/search` can index plantings like every other named entity.
  // Related rows the search document reads (ADR 0021).
  search: {
    mode: "semantic",
    inputs: [
      ...imageDescriptionInputs("planting"),
      ...borrowedProductCoverInputs({ productIdColumn: "sourceProductId" }),

      { table: "Plant", match: { id: "plantId" } },
      { table: "Location", match: { id: "locationId" } },
    ],
  },
  capabilities: {
    timeline: "custom",
    images: {
      storage: false,
      displaySources: [
        {
          relationPath: ["entries"],
          sourceClass: "subject-evidence",
          ordering: "newest",
          orderByField: "observedOn",
          galleryEligible: true,
        },
        {
          relationPath: ["source-product"],
          sourceClass: "catalog-reference",
        },
        {
          relationPath: ["source-product", "brand"],
          sourceClass: "brand-mark",
        },
      ],
      ingress: [
        {
          kind: "existingRelated",
          routeId: "planting-garden-entry",
          relationPath: ["entries"],
          choice: "alternate",
        },
        {
          kind: "createRelated",
          routeId: "planting-new-garden-entry",
          relationPath: ["entries"],
          choice: "primary",
          bindings: [
            { field: "plantingIds", from: "source-id-list" },
            {
              field: "locationId",
              from: "source-field",
              sourceField: "locationId",
            },
            { field: "kind", from: "constant", value: "note" },
            { field: "observedOn", from: "capture-date" },
          ],
        },
        {
          kind: "createSelf",
          routeId: "planting-new",
          enabled: false,
          disabledReason:
            "Plantings have no image storage of their own; attach photos via a garden entry instead",
        },
      ],
      routing: {
        category: "plants",
        candidateFields: ["plantName", "notes"],
        temporalFields: ["season.start", "transplantedOn", "season.end"],
        captureDayFilter: "activeSpan",
        lifecycleFilters: [{ field: "status", equals: "growing" }],
        signals: {
          ocrFields: ["plantName", "notes"],
          classifierLabels: ["plant", "garden"],
        },
        visualEvidence: [
          {
            relationPath: ["entries"],
            priority: 1,
            ordering: "newest",
          },
        ],
        abstention: { minimumScore: 0.76, minimumMargin: 0.14 },
      },
    },
    delete: { mode: "soft", bulk: true },
    merge: false,
    dataQuality: {
      inputs: [
        {
          table: "EntityLink",
          match: { toEntityId: "id" },
          columns: ["deletedAt", "fromEntityId"],
          path: [{ table: "Planting", from: "id", to: "id" }],
          where: { kind: "gardenEntryPlanting" },
        },
        {
          table: "GardenEntry",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            {
              table: "EntityLink",
              from: "fromEntityId",
              to: "toEntityId",
              where: { kind: "gardenEntryPlanting" },
            },
            { table: "Planting", from: "id", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "GardenEntry", from: "id", to: "id" },
          {
            table: "EntityLink",
            from: "fromEntityId",
            to: "toEntityId",
            where: { kind: "gardenEntryPlanting" },
          },
          { table: "Planting", from: "id", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [{ table: "Planting", from: "sourceProductId", to: "id" }],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Planting", from: "sourceProductId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [{ table: "Planting", from: "sourceProductId", to: "id" }],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Product", from: "brandId", to: "id" },
            { table: "Planting", from: "sourceProductId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Planting", from: "sourceProductId", to: "id" },
        ]),
      ],

      checks: [
        {
          id: "planting_location",
          satisfiedLabel: "Location recorded",
          placement: { field: "locationId" },
          facet: "linkage",
          label: "Location",
          message: "No location is recorded for this planting.",
        },
        {
          id: "planting_started",
          satisfiedLabel: "Start recorded",
          placement: { field: "status" },
          facet: "content",
          label: "Start date",
          message:
            "No sow or transplant date is recorded for a started planting.",
        },
        {
          id: "planting_finished",
          satisfiedLabel: "Finish recorded",
          placement: { field: "season" },
          facet: "content",
          label: "Finish",
          message: "This finished planting has no finish date or outcome.",
        },
        {
          id: "planting_lifecycle",
          satisfiedLabel: "Lifecycle consistent",
          placement: { field: "status" },
          facet: "integrity",
          kind: "defect",
          label: "Lifecycle",
          message: "Status, outcome, or dates contradict each other.",
        },
      ],
    },
  },
  analytics: {
    measures: [
      {
        id: "count",
        label: "Plantings",
        shortLabel: "Plantings",
        domain: "garden",
        description: "Recorded plantings over time.",
        dateField: "sowedOn",
        value: "count",
        defaultChart: "bar",
        countNoun: ["planting", "plantings"],
        dimensions: [
          { groupBy: "plantId", field: "plantId", filterId: "plantId" },
          {
            groupBy: "locationId",
            field: "locationId",
            filterId: "locationId",
          },
          { groupBy: "outcome", field: "outcome", filterId: "outcome" },
          { groupBy: "status", field: "status", filterId: "status" },
        ],
        filters: [
          { key: "plantId", filterId: "plantId" },
          { key: "locationId", filterId: "locationId" },
          { key: "outcome", filterId: "outcome" },
          { key: "status", filterId: "status" },
        ],
        supportsCompare: true,
      },
    ],
  },
  extensions: {
    ports: {
      repository: "~/domains/garden/server/repo/repository",
      timeline: {
        module: "~/domains/garden/server/repo/timeline",
        export: "plantingTimeline",
      },
    },
  },
});

export default defineEntity(
  definition,
  (r) => [
    r.field("sourceProductId").named("source-product", "Source product"),
    r.field("locationId").named("location", "Current location"),
    r
      .link("gardenEntryPlanting", "incoming")
      .named("entries", "Journal entries"),
  ],
  readSchemas,
);
