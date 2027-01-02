import { z } from "zod";
import { dateTime } from "../codec";
import {
  ledgerPartyShortcode,
  productShortcode,
  purchaseShortcode,
  wishlistItemShortcode,
} from "../identifier-fields.js";
import { defineEntity } from "./definition.js";
import {
  optionalVal,
  recordBaseFields,
  requiredVal,
  readField,
} from "./field-policy";
import { borrowedImagesField } from "./image-fields";

export default defineEntity(
  {
    key: "wishlistItem",
    names: { singular: "Wishlist Item", plural: "Wishlist" },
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
          reference: { entity: "product" },
          control: true,
          display: { preview: true, list: false, labelPath: "productName" },
          validation: requiredVal(productShortcode),
        },
        {
          key: "ledgerPartyId",
          column: true,
          label: "For",
          reference: { entity: "ledgerParty" },
          control: true,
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
          collection: { key: "value" },
          control: true,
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
          label: "Bought",
          control: { kind: "date" },
          display: {
            preview: true,
            columnGroup: "Status",
            format: "timestamp",
          },
          validation: optionalVal(dateTime.nullable()),
        },
        readField("displayName", z.string().min(1), {
          label: "Product",
          provenance: "Product",
          explanation: {
            ruleId: "wishlistItem.displayName",
            description: "The linked Product's name.",
          },
          display: { detail: false },
        }),
        readField("productName", z.string().nullable(), {
          provenance: "Product",
          explanation: {
            ruleId: "wishlistItem.productName",
            description: "The current name of the linked Product.",
          },
        }),
        readField("ledgerPartyName", z.string().nullable(), {
          provenance: "Party",
          explanation: {
            ruleId: "wishlistItem.ledgerPartyName",
            description: "The member or household name this item is saved for.",
          },
        }),
        readField("brandName", z.string().nullable(), {
          label: "Brand",
          provenance: "Product",
          explanation: {
            ruleId: "wishlistItem.brandName",
            description: "The linked Product's brand, if recorded.",
          },
          display: {
            preview: true,
            mobile: { slot: "subtitle", priority: 10 },
            columnGroup: "Product",
          },
        }),
        readField("price", z.number().nullable(), {
          provenance: "Product saved Prices",
          explanation: {
            ruleId: "wishlistItem.price",
            description:
              "The linked Product's best saved Price per each (real Prices beat estimates; past purchases are not used).",
          },
          display: {
            preview: true,
            columnGroup: "Product",
            format: "currency",
          },
        }),
        readField("latestPurchaseId", purchaseShortcode.nullable(), {
          label: "Purchase",
          reference: { entity: "purchase" },
          display: {
            columnGroup: "Status",
            listHidden: true,
          },
        }),
        readField("effectiveBought", z.boolean().default(false), {
          label: "Acquired",
          provenance: ["Bought", "Expense"],
          explanation: {
            ruleId: "wishlistItem.effectiveBought",
            description:
              "True when manually marked bought or when a positive vendor Expense exists for the Product.",
          },
          display: {
            columnGroup: "Status",
          },
        }),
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
      descriptors: [
        {
          columnId: "ledgerPartyId",
          placeholder: "Filter by person...",
          currentMember: true,
        },
        {
          columnId: "productId",
        },
        {
          columnId: "tags",
          field: "tagFilters",
          kind: "multiselect",
          optionsKey: "tags",
          stored: { array: true },
          placeholder: "Filter by tag...",
          schemaDescription: "Match wishlist items carrying any of these tags",
        },
        {
          columnId: "boughtAt",
          label: "Bought",
          stored: true,
          wire: {
            kind: "range",
            from: "boughtAtFrom",
            to: "boughtAtTo",
            presence: "boughtAtPresenceFilter",
          },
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
          derived: true,
          schemaDescription:
            "True when manually marked bought or when a positive vendor Expense exists for the Product.",
          options: [
            { value: "true", label: "Acquired" },
            { value: "false", label: "Open" },
          ],
        },
      ],
    },
    capabilities: {
      images: {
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
      dataQuality: {
        listHidden: true,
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
  },
  (r) => [r.field("ledgerPartyId").named("party", "For")],
);
