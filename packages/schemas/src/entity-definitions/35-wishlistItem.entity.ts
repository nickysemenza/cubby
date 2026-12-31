import { z } from "zod";
import { dateTime } from "../codec";
import {
  ledgerPartyShortcode,
  productShortcode,
  purchaseShortcode,
  wishlistItemShortcode,
} from "../identifier-fields.js";
import { defineEntity, defineEntityModel } from "./definition.js";
import {
  entitySelect,
  optionalVal,
  readOnly,
  recordBaseFields,
  requiredVal,
} from "./field-policy";
import { borrowedImagesField } from "./image-fields";

const { definition, readSchemas } = defineEntityModel({
  key: "wishlistItem",
  names: { singular: "Wishlist Item", plural: "Wishlist" },
  route: {
    basePath: "wishlist",
  },
  table: "WishlistItem",
  identifiers: { brand: "WishlistItemId", shortcode: "WSH-" },
  presentation: {
    titleField: "displayName",
    domain: "purchases",
    description: "Products saved to a member or household wishlist.",
    emptyState: {
      title: "Your wishlist is empty",
      description:
        "Save any Product to a member or household wishlist from Cubby or Chrome Capture.",
      actionLabel: "Add to Wishlist",
    },
    sections: [
      {
        kind: "figures",
        id: "totals",
        title: "Totals",
        figures: [{ title: "Price", show: "field:price" }],
      },
      {
        kind: "facts",
        id: "about",
        title: "Wishlist",
        weight: "answer",
        fields: ["productId", "ledgerPartyId", "tags", "note", "boughtAt"],
      },
      {
        kind: "facts",
        id: "status",
        title: "Product & purchase",
        fields: ["brandName", "latestPurchaseId", "effectiveBought"],
      },
    ],
    detail: {},
    list: {
      embeddedColumns: [
        "brandName",
        "ledgerPartyId",
        "price",
        "effectiveBought",
        "boughtAt",
      ],
      rail: [{ field: "price" }],
      savedViews: [
        {
          id: "wanted",
          label: "Wanted",
          description: "Open items not yet bought",
          filters: [{ id: "effectiveBought", value: "false" }],
          view: "shelf",
        },
        {
          id: "mine",
          label: "Mine",
          description: "Items on your personal wishlist",
          filters: [{ id: "ledgerPartyId", value: ["@me"] }],
          view: "shelf",
        },
        {
          id: "by-tag",
          label: "By tag",
          description: "Open items grouped by tag",
          filters: [{ id: "effectiveBought", value: "false" }],
          groupBy: [{ key: "tags" }],
          view: "shelf",
        },
      ],
    },
  },
  model: {
    fields: [
      {
        key: "productId",
        column: true,
        kind: "identifier",
        reference: { entity: "product" },
        control: entitySelect(),
        display: { preview: true, list: false, labelPath: "productName" },
        validation: requiredVal(productShortcode),
      },
      {
        key: "ledgerPartyId",
        column: true,
        kind: "identifier",
        label: "For",
        reference: { entity: "ledgerParty" },
        control: entitySelect(),
        display: {
          preview: true,
          mobile: { slot: "subtitle", priority: 20 },
          columnGroup: "Wishlist",
          labelPath: "ledgerPartyName",
        },
        validation: requiredVal(ledgerPartyShortcode),
      },
      {
        key: "tags",
        column: {
          defaultValue: "'{}'::text[]",
          specialized: "text-array",
        },
        kind: "text-array",
        collection: { key: "value" },
        control: { kind: "specialized", renderer: "tag-list" },
        display: {
          mobile: { slot: "meta", priority: 25 },
          columnGroup: "Wishlist",
          width: "md",
        },
        validation: {
          read: z.array(z.string()).default([]),
          create: z.array(z.string().trim().min(1).max(60)).optional(),
          update: z.array(z.string().trim().min(1).max(60)).optional(),
        },
      },
      {
        key: "note",
        column: true,
        kind: "text",
        nullable: true,
        control: {
          kind: "textarea",
          placeholder: "Size, color, variant, or occasion…",
        },
        display: {
          mobile: { slot: "meta", priority: 30 },
          columnGroup: "Wishlist",
        },
        validation: optionalVal(z.string().trim().max(500).nullable()),
      },
      {
        key: "boughtAt",
        column: true,
        kind: "timestamp",
        label: "Bought",
        nullable: true,
        control: { kind: "date" },
        display: { preview: true, columnGroup: "Status", format: "timestamp" },
        validation: optionalVal(dateTime.nullable()),
      },
      {
        key: "displayName",
        kind: "text",
        label: "Product",
        provenance: {
          kind: "derived",
          sources: [{ label: "Product" }],
        },
        explanation: {
          ruleId: "wishlistItem.displayName",
          description: "The linked Product's name.",
        },
        display: { detail: false },
        validation: readOnly(z.string().min(1)),
      },
      {
        key: "productName",
        kind: "text",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Product" }],
        },
        explanation: {
          ruleId: "wishlistItem.productName",
          description: "The current name of the linked Product.",
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "ledgerPartyName",
        kind: "text",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Party" }],
        },
        explanation: {
          ruleId: "wishlistItem.ledgerPartyName",
          description: "The member or household name this item is saved for.",
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "brandName",
        kind: "text",
        label: "Brand",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Product" }],
        },
        explanation: {
          ruleId: "wishlistItem.brandName",
          description: "The linked Product's brand, if recorded.",
        },
        display: {
          preview: true,
          mobile: { slot: "subtitle", priority: 10 },
          columnGroup: "Product",
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "price",
        kind: "number",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Product saved Prices" }],
        },
        explanation: {
          ruleId: "wishlistItem.price",
          description:
            "The linked Product's best saved Price per each (real Prices beat estimates; past purchases are not used).",
        },
        display: { preview: true, columnGroup: "Product", format: "currency" },
        validation: readOnly(z.number().nullable()),
      },
      {
        key: "latestPurchaseId",
        kind: "identifier",
        label: "Purchase",
        nullable: true,
        reference: { entity: "purchase" },
        display: {
          columnGroup: "Status",
          listHidden: true,
        },
        validation: readOnly(purchaseShortcode.nullable()),
      },
      {
        key: "effectiveBought",
        kind: "boolean",
        label: "Acquired",
        provenance: {
          kind: "derived",
          sources: [{ label: "Bought" }, { label: "Expense" }],
        },
        explanation: {
          ruleId: "wishlistItem.effectiveBought",
          description:
            "True when manually marked bought or when a positive vendor Expense exists for the Product.",
        },
        display: {
          columnGroup: "Status",
        },
        validation: readOnly(z.boolean().default(false)),
      },
      borrowedImagesField([{ entity: "product", relation: "product" }]),
      ...recordBaseFields(wishlistItemShortcode),
    ],
    grouping: ["tags", "ledgerPartyId"],
    derived: {
      effectiveBought: { type: "boolean" },
    },
    sort: {
      fields: ["createdAt", "updatedAt", "boughtAt"],
    },
    intents: {
      fields: {
        capture: ["productId", "ledgerPartyId", "tags", "note"],
        full: ["productId", "ledgerPartyId", "tags", "note", "boughtAt"],
        identity: ["productId", "ledgerPartyId"],
      },
      create: ["capture", "full"],
      update: ["full", "identity"],
    },
  },
  storage: {
    indexes: [
      {
        on: ["ledgerPartyId", "productId"],
        unique: true,
        where: "{deletedAt} IS NULL",
      },
    ],
  },
  filters: {
    audit: true,
    descriptors: [
      {
        columnId: "ledgerPartyId",
        kind: "idMulti",
        placeholder: "Filter by person...",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
      },
      {
        columnId: "productId",
        kind: "idMulti",
        placeholder: "Filter by product...",
        brandRef: { entity: "product" },
        deriveSchema: true,
      },
      {
        columnId: "tags",
        field: "tagFilters",
        kind: "multiselect",
        optionsKey: "tags",
        deriveSchema: true,
        stored: { array: true },
        placeholder: "Filter by tag...",
        schemaDescription: "Match wishlist items carrying any of these tags",
      },
      {
        columnId: "boughtAt",
        label: "Bought",
        kind: "range",
        deriveSchema: true,
        stored: true,
        wire: {
          kind: "range",
          from: "boughtAtFrom",
          to: "boughtAtTo",
          presence: "boughtAtPresenceFilter",
        },
        placeholder: "Filter by bought...",
        options: [
          {
            value: "has",
            label: "Bought",
            meta: true,
            expand: { boughtAtPresenceFilter: "has" },
          },
          {
            value: "none",
            label: "Not bought",
            meta: true,
            expand: { boughtAtPresenceFilter: "none" },
          },
        ],
      },
      {
        columnId: "effectiveBought",
        label: "Acquired",
        kind: "boolean",
        derived: true,
        deriveSchema: true,
        placeholder: "Filter by acquired...",
        schemaDescription:
          "True when manually marked bought or when a positive vendor Expense exists for the Product.",
        options: [
          { value: "true", label: "Acquired" },
          { value: "false", label: "Open" },
        ],
      },
    ],
  },
  search: false,
  capabilities: {
    images: {
      storage: false,
      displaySources: [
        {
          relationPath: ["product"],
          sourceClass: "catalog-reference",
          galleryEligible: true,
        },
        {
          relationPath: ["product", "brand"],
          sourceClass: "brand-mark",
        },
      ],
    },
    delete: { mode: "soft", bulk: true },
    merge: false,
    dataQuality: {
      listHidden: true,
      displayImage: false,
      inputs: [
        {
          table: "Product",
          match: { id: "productId" },
          columns: ["deletedAt"],
        },
        {
          table: "LedgerParty",
          match: { id: "ledgerPartyId" },
          columns: ["deletedAt"],
        },
      ],
      checks: [
        {
          id: "wishlist_item_product",
          facet: "linkage",
          label: "Active product",
          placement: { field: "productId" },
          satisfiedLabel: "Active product linked",
          message: "The linked product is no longer active.",
        },
        {
          id: "wishlist_item_party",
          facet: "linkage",
          label: "For",
          placement: { field: "ledgerPartyId" },
          satisfiedLabel: "Active member or household linked",
          message: "The linked member or household is no longer active.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      repository: "~/domains/wishlist-item/server/repo/wishlist-item",
    },
  },
});

export default defineEntity(
  definition,
  (r) => [
    r.field("productId").named("product", "Product"),
    r.field("ledgerPartyId").named("party", "For"),
  ],
  readSchemas,
);
