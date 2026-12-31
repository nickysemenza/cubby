import { z } from "zod";

import { ledgerPartyShortcode } from "../identifier-fields";
import { shortcodeSchema } from "../values/shortcode";
import { defineEntity, defineEntityModel } from "./definition";
import { fkEdge } from "./edges";
import { readOnly, recordBaseFields } from "./field-policy";

const wardrobeHistoryEdges = (["ProductFit", "ProductUse"] as const).flatMap(
  (table, index) => {
    const label = table === "ProductFit" ? "fit judgments" : "logged wear days";
    const retain = {
      code: "hold-wardrobe-history",
      effect: "block" as const,
      description: `Retain attribution for recorded ${label}.`,
      reason: "CONSTRAINT_VIOLATION",
      label,
    };
    const merge = {
      code: "hold-wardrobe-history-merge",
      effect: "block" as const,
      description: `Changing attribution for ${label} requires a reversible merge.`,
    };
    return [
      fkEdge({
        column: `${table}.productId`,
        from: `row:${table}`,
        to: "product",
        ownership: { kind: "column", column: `${table}.productId` },
        toEnd: {
          role: "history",
          label,
          description: `Members' recorded ${label} for this variant.`,
        },
        order: 80 + index,
        onDelete: {
          ...retain,
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: `${table}.productId`,
          },
        },
        onMerge: merge,
      }),
      fkEdge({
        column: `${table}.memberId`,
        from: `row:${table}`,
        to: "ledgerParty",
        ownership: { kind: "column", column: `${table}.productId` },
        toEnd: {
          role: "history",
          label,
          description: `This member's recorded ${label}.`,
        },
        order: 80 + index,
        onDelete: retain,
        onMerge: merge,
      }),
    ];
  },
);

const { definition } = defineEntityModel({
  key: "inventorySet",
  edges: [
    ...wardrobeHistoryEdges,
    fkEdge({
      column: "InventorySet.authorMemberId",
      from: "inventorySet",
      to: "ledgerParty",
      toEnd: {
        role: "history",
        label: "saved looks",
        description: "Looks authored by this member.",
      },
      order: 84,
      onDelete: {
        code: "hold-wardrobe-author",
        effect: "block",
        description: "Members with saved looks retain their attribution.",
        reason: "CONSTRAINT_VIOLATION",
      },
      onMerge: {
        code: "hold-wardrobe-author-merge",
        effect: "block",
        description:
          "Changing the member on saved looks requires a reversible merge.",
      },
    }),
    fkEdge({
      column: "InventorySet.inspirationImageId",
      from: "inventorySet",
      to: "image",
      toEnd: {
        role: "reference",
        label: "look inspiration",
        description: "An image its author explicitly shared with a saved look.",
      },
      order: 84,
      onDelete: {
        code: "hold-look-inspiration",
        effect: "block",
        description: "Remove this image from the look before deleting it.",
        reason: "CONSTRAINT_VIOLATION",
        handler: {
          module: "~/domains/image/server/repo/image",
          export: "clearImageEdge",
          argument: "InventorySet.inspirationImageId",
        },
      },
    }),
  ],
  names: { singular: "Inventory Set", plural: "Inventory Sets" },
  route: { basePath: "inventory-sets" },
  table: "InventorySet",
  identifiers: { brand: "InventorySetId", shortcode: "SET-" },
  presentation: {
    titleField: "name",
    domain: "house",
    description: "An authored selection of Product variants.",
    emptyState: {
      title: "No saved looks",
      description: "Save a look from Wardrobe.",
      actionLabel: "Open Wardrobe",
    },
    sections: [
      {
        kind: "facts",
        id: "about",
        title: "Look",
        weight: "answer",
        fields: ["authorMemberId"],
      },
    ],
    detail: {
      omitRelations: {
        pieces:
          "Wardrobe shows the selected pieces with their stock availability.",
      },
    },
    list: {
      embeddedColumns: ["authorMemberId"],
    },
  },
  model: {
    sort: { fields: ["name", "updatedAt"] },
    fields: [
      {
        key: "name",
        kind: "text",
        column: true,
        validation: readOnly(z.string().min(1).max(120)),
      },
      {
        key: "authorMemberId",
        kind: "identifier",
        column: true,
        reference: { entity: "ledgerParty" },
        validation: readOnly(ledgerPartyShortcode),
      },
      ...recordBaseFields(shortcodeSchema("inventorySet")),
    ],
  },
  storage: {
    columns: [
      {
        key: "authorUserId",
        kind: "text",
        type: { module: "@cubby/schemas/identifiers", export: "UserId" },
        reference: "user",
        notNull: true,
      },
      { key: "inspirationImageId", kind: "identifier", reference: "image" },
      { key: "revision", kind: "identifier", notNull: true },
    ],
    indexes: [
      { on: ["authorMemberId"] },
      { on: ["authorUserId"] },
      { on: ["inspirationImageId"] },
    ],
  },
  filters: {
    descriptors: [
      {
        columnId: "authorMemberId",
        kind: "idMulti",
        placeholder: "Filter by author...",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
      },
    ],
  },
  extensions: {
    ports: {
      reports: true,
      repository: "~/domains/inventory/server/repo/inventory-set.repository",
    },
  },
  search: false,
  capabilities: {
    images: { storage: false },
    delete: null,
    merge: false,
    lifecycle: "readOnly",
    dataQuality: {
      displayImage: false,
      listHidden: true,
      inputs: [
        {
          table: "EntityLink",
          match: { fromEntityId: "id" },
          where: { kind: "inventorySetProduct" },
        },
      ],
      checks: [
        {
          id: "inventory_set_pieces",
          facet: "linkage",
          label: "Pieces",
          placement: { section: "about" },
          satisfiedLabel: "Pieces linked",
          message: "This saved look has no linked pieces.",
        },
      ],
    },
  },
});

export default defineEntity(definition, (r) => [
  r.link("inventorySetProduct", "outgoing").named("pieces", "Pieces"),
  r
    .path("image", "one", [
      { edge: "InventorySet.inspirationImageId", direction: "outgoing" },
    ])
    .named("inspiration-image", "Inspiration image"),
]);
