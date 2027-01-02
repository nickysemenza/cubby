import { z } from "zod";

import { amount, positivePointAmount } from "../codec";
import { plainDate } from "../base-entity";
import {
  priceShortcode,
  productShortcode,
  vendorShortcode,
} from "../identifier-fields.js";
import { settledMoney } from "../money";
import { defineEntity } from "./definition.js";
import {
  defaultVal,
  optionalVal,
  recordBaseFields,
  requiredVal,
  readField,
} from "./field-policy";
import { borrowedImagesField } from "./image-fields";

const sourceUrl = z.url({ protocol: /^https?$/ });

export default defineEntity({
  key: "price",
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
        reference: { entity: "product" },
        control: true,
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
        label: "Seller",
        reference: { entity: "vendor" },
        control: true,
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
        label: "Seen",
        control: { width: "half" },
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
        control: { width: "half" },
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
          create: positivePointAmount.describe(
            "What the price buys: 1 each for one of the Product, 2 each for a two-pack of it, 1 lb for a bulk bin. Only `each` prices can split a kit's cost.",
          ),
          update: positivePointAmount.optional(),
        },
      },
      {
        key: "estimated",
        column: { defaultValue: false },
        label: "Estimate",
        description:
          "Worked out from something similar because no seller lists this Product alone. The note says how.",
        control: true,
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
        label: "Source",
        control: { renderer: "url", placeholder: "https://…" },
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
        control: {
          kind: "textarea",
          placeholder: "Shelf tag, or how an estimate was worked out…",
        },
        display: { columnGroup: "Evidence", listHidden: true },
        validation: optionalVal(z.string().trim().max(500).nullable()),
      },
      readField("displayName", z.string().min(1), {
        label: "Price",
        provenance: ["Seller", "Seen"],
        explanation: {
          ruleId: "price.displayName",
          description: "The seller and date this price was seen.",
        },
        display: { detail: false },
      }),
      readField("productName", z.string().nullable(), {
        provenance: "Product",
        explanation: {
          ruleId: "price.productName",
          description: "The current name of the priced Product.",
        },
      }),
      readField("vendorName", z.string().nullable(), {
        provenance: "Seller",
        explanation: {
          ruleId: "price.vendorName",
          description: "The current name of the seller.",
        },
      }),
      readField("unitPrice", z.string(), {
        provenance: ["Price", "For"],
        explanation: {
          ruleId: "price.unitPrice",
          description: "The price divided by the amount it buys.",
        },
        display: { columnGroup: "Price", width: "sm", listOrder: 4 },
      }),
      borrowedImagesField([{ entity: "product", relation: "product" }]),
      ...recordBaseFields(priceShortcode),
    ],
    sort: { fields: ["seenOn", "price", "createdAt", "updatedAt"] },
    intents: {
      fields: {
        capture: ["productId", "vendorId", "seenOn", "price", "amount"],
        full: "all-updates",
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
    descriptors: [
      {
        columnId: "productId",
      },
      {
        columnId: "vendorId",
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
      ],
    },
    dataQuality: {
      listHidden: true,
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
