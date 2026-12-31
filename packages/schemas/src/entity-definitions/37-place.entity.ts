import { z } from "zod";
import { placeShortcode } from "../identifier-fields.js";
import {
  MAX_PLACE_TREE_DEPTH,
  PLACE_KIND_LABELS,
  placeKindSchema,
} from "../outing-fields.js";
import { defineEntity, defineEntityModel } from "./definition.js";
import { fkEdge } from "./edges";
import {
  aliasList,
  defaultVal,
  entitySelect,
  hiddenField,
  readField,
  recordBaseFields,
  requiredVal,
} from "./field-policy";

const optionalText = z.string().trim().min(1).nullable();

const placeAncestorOut = z.object({
  id: placeShortcode,
  name: z.string(),
  kind: placeKindSchema,
});

const { definition, readSchemas } = defineEntityModel({
  key: "place",
  edges: [
    fkEdge({
      column: "Meal.placeId",
      from: "meal",
      to: "place",
      toEnd: {
        role: "history",
        label: "meals",
        description: "Meals linked to this restaurant.",
      },
      order: 4,
      onDelete: {
        code: "block-live-meals",
        effect: "block",
        description: "Unlink live meals before deleting this place.",
      },
      onMerge: {
        code: "repoint-meals",
        effect: "repoint",
        description: "Meals follow the surviving place.",
        handler: {
          module: "~/domains/place/server/repo/place",
          export: "placeMergeEdgeHandlers",
          member: "repointMeals",
        },
      },
    }),
    fkEdge({
      column: "Place.parentPlaceId",
      from: "place",
      to: "place",
      toEnd: {
        role: "hierarchy",
        label: "child places",
        description:
          "Sub-venues or nested spaces inside this place (for example, a warehouse inside a pier complex).",
      },
      order: 0,
      onDelete: {
        code: "block-live-child-places",
        effect: "block",
        description:
          "A place with live child places cannot be deleted — reparent or delete the children first.",
      },
      onMerge: {
        code: "repoint-child-places",
        effect: "repoint",
        description:
          "Child places of the absorbed place are reparented to the survivor after cycle validation.",
        handler: {
          module: "~/domains/place/server/repo/place",
          export: "placeMergeEdgeHandlers",
          member: "repointChildPlaces",
        },
      },
    }),
    fkEdge({
      column: "Outing.placeId",
      from: "outing",
      to: "place",
      toEnd: {
        role: "history",
        label: "outings",
        description: "Outings that took place at this venue or grounds.",
      },
      order: 1,
      onDelete: {
        code: "block-live-outings",
        effect: "block",
        description:
          "A place referenced by live outings cannot be deleted — reassign or merge the place first.",
      },
      onMerge: {
        code: "repoint-outings",
        effect: "repoint",
        description:
          "Outings at the absorbed place follow the surviving place.",
        handler: {
          module: "~/domains/place/server/repo/place",
          export: "placeMergeEdgeHandlers",
          member: "repointOutings",
        },
      },
    }),
    fkEdge({
      column: "OutingSet.placeOverrideId",
      from: "row:OutingSet",
      to: "place",
      ownership: { kind: "column", column: "OutingSet.outingId" },
      toEnd: {
        role: "history",
        label: "outing set overrides",
        description:
          "Individual sets whose venue overrode the parent outing's default place.",
      },
      order: 2,
      onDelete: {
        code: "block-live-set-overrides",
        effect: "block",
        description:
          "A place referenced by live set venue overrides cannot be deleted.",
      },
      onMerge: {
        code: "repoint-set-overrides",
        effect: "repoint",
        description:
          "Set venue overrides move onto the surviving place (clearing the override when it now matches the parent outing's place).",
        handler: {
          module: "~/domains/place/server/repo/place",
          export: "placeMergeEdgeHandlers",
          member: "repointSetOverrides",
        },
      },
    }),
    fkEdge({
      column: "ProductExperience.placeId",
      from: "row:ProductExperience",
      to: "place",
      ownership: { kind: "column", column: "ProductExperience.productId" },
      toEnd: {
        role: "history",
        label: "product experiences",
        description: "Products members tried at this place.",
      },
      order: 3,
      onDelete: {
        code: "block-live-product-experiences",
        effect: "block",
        description:
          "A place where members tried products cannot be deleted. Change their place or merge this one first.",
      },
      onMerge: {
        code: "repoint-product-experiences",
        effect: "repoint",
        description: "Experiences follow the surviving place.",
        handler: {
          module: "~/domains/place/server/repo/place",
          export: "placeMergeEdgeHandlers",
          member: "repointProductExperiences",
        },
      },
    }),
  ],
  names: { singular: "Place", plural: "Places" },
  route: {
    basePath: "places",
  },
  table: "Place",
  identifiers: { brand: "PlaceId", shortcode: "PLC-" },
  presentation: {
    titleField: "name",
    kind: { field: "kind" },
    domain: "plan",
    description:
      "Venues, festival grounds, theaters, and nested rooms where outings happen.",
    emptyState: {
      title: "No places yet",
      description:
        "Add venues, festival grounds, and theaters to organize outings by location.",
      actionLabel: "New Place",
    },
    sections: [
      {
        kind: "figures",
        id: "totals",
        title: "Totals",
        figures: [
          {
            title: "Outings",
            show: "field:outingCount",
            jump: "place-outings",
          },
        ],
      },
      {
        kind: "relation",
        id: "places",
        title: "Sub-places",
        relation: "places",
        weight: "answer",
        filter: { descriptor: "parentPlaceId" },
      },
      {
        kind: "custom",
        id: "place-outings",
        title: "Outings",
        weight: "answer",
        draws: ["relation:outings", "view:place-outings", "field:ancestors"],
        whenEmpty: "create:outing",
      },
      {
        kind: "relation",
        id: "meals",
        title: "Meals",
        relation: "meals",
        filter: { descriptor: "placeId" },
        columns: ["date", "mealType", "mealKind"],
      },
      {
        kind: "facts",
        id: "location",
        title: "Location",
        fields: [
          "effectiveLocality",
          "address",
          "city",
          "region",
          "country",
          "latitude",
          "longitude",
        ],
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
        fields: ["aliases"],
      },
    ],
    detail: {
      activityRelations: [{ relation: "meals", dateField: "date" }],
      hero: { breadcrumb: "parentPlaceId" },
    },
    list: {
      embeddedColumns: ["kind", "effectiveLocality", "outingCount"],
      rail: [{ field: "outingCount" }],
    },
    edit: {
      sections: [
        {
          id: "identity",
          title: "Identity",
          fields: ["name", "kind", "parentPlaceId", "aliases"],
        },
        {
          id: "geography",
          title: "Location",
          fields: [
            "city",
            "region",
            "country",
            "address",
            "latitude",
            "longitude",
          ],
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
        column: { defaultValue: "venue" },
        kind: "enum",
        control: {
          kind: "select",
          options: [
            {
              value: "venue",
              label: PLACE_KIND_LABELS.venue,
              glyph: "building",
              color: "category-3",
            },
            {
              value: "restaurant",
              label: PLACE_KIND_LABELS.restaurant,
              glyph: "food",
              color: "category-2",
            },
            {
              value: "other",
              label: PLACE_KIND_LABELS.other,
              glyph: "other",
              color: "category-8",
            },
          ],
        },
        display: {
          columnGroup: "Identity",
          optionRole: "category",
          optionColor: "category-3",
          optionGlyph: "building",
          width: "sm",
          mobile: { slot: "meta", priority: 10 },
        },
        validation: defaultVal(placeKindSchema, "venue"),
      },
      {
        key: "parentPlaceId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "place" },
        control: entitySelect(),
        display: {
          columnGroup: "Hierarchy",
          labelPath: "parentPlaceName",
          listHidden: true,
        },
        validation: defaultVal(placeShortcode.nullable(), null),
      },
      readField("parentPlaceName", "text", z.string().nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Parent place" }],
        },
      }),
      {
        key: "city",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "text", width: "half" },
        display: {
          columnGroup: "Location",
          listHidden: true,
        },
        validation: defaultVal(optionalText, null),
      },
      {
        key: "region",
        column: true,
        kind: "text",
        nullable: true,
        label: "State / Region",
        control: { kind: "text", width: "half" },
        display: {
          columnGroup: "Location",
          listHidden: true,
        },
        validation: defaultVal(optionalText, null),
      },
      {
        key: "country",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "text", width: "half" },
        display: {
          columnGroup: "Location",
          listHidden: true,
        },
        validation: defaultVal(optionalText, null),
      },
      readField("effectiveCity", "text", z.string().nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Place hierarchy city inheritance" }],
        },
        display: { list: false, detail: false },
      }),
      readField("effectiveRegion", "text", z.string().nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Place hierarchy region inheritance" }],
        },
        display: { list: false, detail: false },
      }),
      readField("effectiveCountry", "text", z.string().nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Place hierarchy country inheritance" }],
        },
        display: { list: false, detail: false },
      }),
      readField("effectiveLocality", "text", z.string().nullable(), {
        nullable: true,
        label: "Locality",
        provenance: {
          kind: "derived",
          sources: [{ label: "Place hierarchy locality" }],
        },
        display: {
          preview: true,
          columnGroup: "Location",
          mobile: { slot: "subtitle", priority: 10 },
        },
      }),
      {
        key: "address",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "text" },
        display: { preview: true, columnGroup: "Location", list: false },
        validation: defaultVal(optionalText, null),
      },
      {
        key: "latitude",
        column: { specialized: "double-precision" },
        kind: "number",
        nullable: true,
        control: { kind: "number", width: "half" },
        display: {
          columnGroup: "Location",
          list: false,
        },
        validation: defaultVal(z.number().min(-90).max(90).nullable(), null),
      },
      {
        key: "longitude",
        column: { specialized: "double-precision" },
        kind: "number",
        nullable: true,
        control: { kind: "number", width: "half" },
        display: {
          columnGroup: "Location",
          list: false,
        },
        validation: defaultVal(z.number().min(-180).max(180).nullable(), null),
      },
      {
        key: "aliases",
        column: {
          defaultValue: "'{}'::text[]",
          specialized: "text-array",
        },
        kind: "text-array",
        collection: { key: "value" },
        control: { kind: "specialized", renderer: "tag-list" },
        display: {
          columnGroup: "Identity",
          format: "join",
          listHidden: true,
        },
        validation: {
          read: z.array(z.string()).default([]),
          create: aliasList.default([]),
          update: aliasList.optional(),
        },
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
      hiddenField("ancestors", "json", z.array(placeAncestorOut)),
      readField("outingCount", "number", z.number().int().min(0), {
        label: "Outings",
        provenance: {
          kind: "derived",
          sources: [{ label: "Outings at this place" }],
        },
        display: {
          preview: true,
          columnGroup: "Activity",
          format: "count",
          width: "xs",
          mobile: { slot: "meta", priority: 20 },
        },
      }),
      ...recordBaseFields(placeShortcode),
    ],
    derived: {
      outingCount: { type: "number" },
    },
    sort: {
      fields: ["name", "kind", "outingCount", "createdAt", "updatedAt"],
    },
    intents: {
      fields: {
        full: [
          "name",
          "kind",
          "parentPlaceId",
          "city",
          "region",
          "country",
          "address",
          "latitude",
          "longitude",
          "aliases",
          "notes",
        ],
      },
      create: ["full"],
      update: ["full"],
    },
  },
  storage: {
    indexes: [{ on: ["name"] }, { on: ["parentPlaceId"] }],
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
    ],
  },
  search: false,
  capabilities: {
    images: { storage: false },
    delete: { mode: "soft", bulk: true },
    merge: true,
    dataQuality: {
      listHidden: true,
      displayImage: false,
      inputs: [
        {
          table: "Place",
          match: { id: "id" },
          columns: ["parentPlaceId", "city", "region", "country", "deletedAt"],
          path: [
            {
              table: "Place",
              from: "parentPlaceId",
              to: "id",
              recursive: { maxDepth: MAX_PLACE_TREE_DEPTH },
            },
          ],
        },
      ],
      checks: [
        {
          id: "place_locality",
          facet: "identity",
          label: "Locality",
          placement: { field: "effectiveLocality" },
          satisfiedLabel: "Place has locality",
          message:
            "Place has no city, region, or country (direct or inherited).",
        },
        {
          id: "place_address_geo",
          facet: "identity",
          tier: "polish",
          label: "Address or coordinates",
          placement: { field: "address" },
          satisfiedLabel: "Address or coordinates recorded",
          message: "Venue or restaurant has no street address or coordinates.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      repository: "~/domains/place/server/repo/place",
    },
  },
});

export default defineEntity(
  definition,
  (r) => [r.field("parentPlaceId").named("parent", "Parent place")],
  readSchemas,
);
