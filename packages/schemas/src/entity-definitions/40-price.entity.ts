import { z } from "zod";

import { amount, positiveAmount } from "../codec";
import { plainDate } from "../base-entity";
import {
  priceShortcode,
  productShortcode,
  vendorShortcode,
} from "../identifier-fields.js";
import { settledMoney } from "../money";
import { defineEntity, defineEntityModel } from "./definition.js";
import {
  defaultVal,
  entitySelect,
  optionalVal,
  readOnly,
  recordBaseFields,
  requiredVal,
} from "./field-policy";
import { borrowedImagesField } from "./image-fields";

const sourceUrl = z.url({ protocol: /^https?$/ });

const { definition, readSchemas } = defineEntityModel({
  key: "price",
  names: { singular: "Price", plural: "Prices" },
  route: { basePath: "prices" },
  table: "Price",
  identifiers: { brand: "PriceId", shortcode: "PRC-" },
  presentation: {
    titleField: "displayName",
    domain: "purchases",
    description:
      "What a Product was offered for on a date, whether or not anyone bought it. Money spent is an Expense.",
    emptyState: {
      title: "No prices yet",
      description:
        "Record what a Seller charges for a Product. Prices help work out the Product's unit price, and prices per item help split a kit's cost across its parts.",
      actionLabel: "Add Price",
    },
    sections: [
      {
        kind: "figures",
        id: "totals",
        title: "Totals",
        figures: [
          { title: "Price", show: "field:price" },
          { title: "Unit price", show: "field:unitPrice" },
        ],
      },
      {
        kind: "facts",
        id: "about",
        title: "Price",
        weight: "answer",
        fields: [
          "productId",
          "vendorId",
          "seenOn",
          "amount",
          "estimated",
          "sourceUrl",
          "note",
        ],
      },
    ],
    detail: {},
    list: {
      embeddedColumns: [
        "productId",
        "vendorId",
        "seenOn",
        "price",
        "amount",
        "unitPrice",
        "estimated",
      ],
      defaultGroupBy: [{ key: "productId" }],
      rail: [{ field: "price", total: "avg" }],
      totals: [
        {
          id: "price",
          label: "Avg price",
          keys: ["price"],
          format: "currency",
          aggregate: "avg",
          group: true,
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
        display: {
          columnGroup: "Price",
          width: "md",
          labelPath: "productName",
        },
        validation: requiredVal(productShortcode),
      },
      {
        key: "vendorId",
        column: true,
        kind: "identifier",
        label: "Seller",
        nullable: true,
        reference: { entity: "vendor" },
        control: entitySelect(),
        display: {
          mobile: { slot: "subtitle", priority: 10 },
          columnGroup: "Price",
          labelPath: "vendorName",
        },
        validation: defaultVal(
          vendorShortcode
            .nullable()
            .describe(
              "Who asks this price. The maker is the Product's Brand, not the seller.",
            ),
          null,
        ),
      },
      {
        key: "seenOn",
        column: true,
        kind: "date",
        label: "Seen",
        control: { kind: "date", width: "half" },
        display: {
          columnGroup: "Price",
          format: "plainDate",
          width: "sm",
          mobile: { slot: "subtitle", priority: 20 },
          listOrder: 5,
        },
        validation: requiredVal(plainDate),
      },
      {
        key: "price",
        column: { specialized: "minor-unit-money" },
        kind: "number",
        control: { kind: "number", renderer: "money", width: "half" },
        display: {
          columnGroup: "Price",
          format: "currency",
          summary: "avg",
          mobile: { slot: "trailing", priority: 0 },
          listOrder: 3,
        },
        validation: requiredVal(
          settledMoney
            .nonnegative()
            .describe(
              "Dollars asked for the whole `amount`, before tax. 0 means free.",
            ),
        ),
      },
      {
        key: "amount",
        column: { specialized: "amount-columns" },
        kind: "json",
        label: "For",
        control: { kind: "specialized", renderer: "amount" },
        display: {
          columnGroup: "Price",
          format: "amount",
          width: "sm",
          listOrder: 6,
        },
        validation: {
          read: amount.describe("What the price buys."),
          create: positiveAmount.describe(
            "What the price buys: 1 each for one of the Product, 2 each for a two-pack of it, 1 lb for a bulk bin. Only `each` prices can split a kit's cost.",
          ),
          update: positiveAmount.optional(),
        },
      },
      {
        key: "estimated",
        column: { defaultValue: false },
        kind: "boolean",
        label: "Estimate",
        description:
          "Worked out from something similar because no seller lists this Product alone. The note says how.",
        control: { kind: "checkbox" },
        display: { columnGroup: "Price", width: "sm", listHidden: true },
        validation: {
          read: z.boolean(),
          create: z.boolean().optional().default(false),
          update: z.boolean().optional(),
        },
      },
      {
        key: "sourceUrl",
        column: true,
        kind: "text",
        label: "Source",
        nullable: true,
        control: { kind: "text", renderer: "url", placeholder: "https://…" },
        display: {
          columnGroup: "Evidence",
          format: "external-link",
          width: "md",
          listHidden: true,
        },
        validation: defaultVal(sourceUrl.nullable(), null),
      },
      {
        key: "note",
        column: true,
        kind: "text",
        nullable: true,
        control: {
          kind: "textarea",
          placeholder: "Shelf tag, or how an estimate was worked out…",
        },
        display: { columnGroup: "Evidence", listHidden: true },
        validation: optionalVal(z.string().trim().max(500).nullable()),
      },
      {
        key: "displayName",
        kind: "text",
        label: "Price",
        provenance: {
          kind: "derived",
          sources: [{ label: "Seller" }, { label: "Seen" }],
        },
        explanation: {
          ruleId: "price.displayName",
          description: "The seller and date this price was seen.",
        },
        display: { detail: false },
        validation: readOnly(z.string().min(1)),
      },
      {
        key: "productName",
        kind: "text",
        nullable: true,
        provenance: { kind: "derived", sources: [{ label: "Product" }] },
        explanation: {
          ruleId: "price.productName",
          description: "The current name of the priced Product.",
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "vendorName",
        kind: "text",
        nullable: true,
        provenance: { kind: "derived", sources: [{ label: "Seller" }] },
        explanation: {
          ruleId: "price.vendorName",
          description: "The current name of the seller.",
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "unitPrice",
        kind: "text",
        provenance: {
          kind: "derived",
          sources: [{ label: "Price" }, { label: "For" }],
        },
        explanation: {
          ruleId: "price.unitPrice",
          description: "The price divided by the amount it buys.",
        },
        display: { columnGroup: "Price", width: "sm", listOrder: 4 },
        validation: readOnly(z.string()),
      },
      borrowedImagesField([{ entity: "product", relation: "product" }]),
      ...recordBaseFields(priceShortcode),
    ],
    sort: { fields: ["seenOn", "price", "createdAt", "updatedAt"] },
    intents: {
      fields: {
        capture: ["productId", "vendorId", "seenOn", "price", "amount"],
        full: [
          "productId",
          "vendorId",
          "seenOn",
          "price",
          "amount",
          "estimated",
          "sourceUrl",
          "note",
        ],
      },
      create: ["capture", "full"],
      update: ["full"],
    },
  },
  storage: {
    indexes: [{ on: ["productId", "seenOn"] }, { on: ["vendorId"] }],
    checks: [
      { name: "Price_priceMinor_nonnegative", sql: "{price} >= 0" },
      { name: "Price_amountValue_positive", sql: "{amountValue} > 0" },
    ],
  },
  filters: {
    audit: true,
    descriptors: [
      {
        columnId: "productId",
        kind: "idMulti",
        placeholder: "Filter by product...",
        brandRef: { entity: "product" },
        deriveSchema: true,
      },
      {
        columnId: "vendorId",
        kind: "idMulti",
        placeholder: "Filter by seller...",
        brandRef: { entity: "vendor" },
        deriveSchema: true,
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
      ],
    },
    delete: { mode: "soft", bulk: true },
    merge: false,
    dataQuality: {
      listHidden: true,
      displayImage: false,
      checks: [
        {
          id: "price_source",
          facet: "provenance",
          label: "Source",
          placement: { field: "sourceUrl" },
          satisfiedLabel: "Source recorded",
          message: "Neither a link nor a note says where this price came from.",
        },
      ],
    },
  },
  extensions: {
    ports: { repository: "~/domains/price/server/repo/price" },
  },
});

export default defineEntity(
  definition,
  (r) => [
    r.field("productId").named("product", "Product"),
    r.field("vendorId").named("vendor", "Seller"),
  ],
  readSchemas,
);
