import { CURRENT_MEMBER_FILTER } from "@cubby/schemas/values/filter";
import { z } from "zod";
import { dateTime } from "../codec";
import { shortcodeSchema } from "../identifier-fields";
import { defineEntity } from "./definition";
import { readField, recordBaseFields } from "./field-policy";
import { presenceOptions } from "./filter-helpers";
import { attachedImageInputs } from "./image-description-inputs";
import { NORMALIZED_ORDER_ID_SQL } from "../purchase-order-identity";
import { fkEdge } from "./edges";

import {
  EFFECTIVE_DELIVERY_STATUS_OPTIONS,
  effectiveDeliveryStatus,
} from "../shipment-fields";
import {
  SHOP_DELIVERY_STATUS_OPTIONS,
  SHOP_ORDER_SOURCE_OPTIONS,
  SHOP_ORDER_STATUS_OPTIONS,
  SHOP_PAYMENT_STATUS_OPTIONS,
  shopOrderSource as sources,
} from "../shop-fields";
const byPurchase = {
  table: "ShopOrder",
  from: "linkedPurchaseId",
  to: "id",
} as const;
const byProduct = {
  table: "Expense",
  from: "productId",
  to: "purchaseId",
} as const;
const nullableText = <const K extends string>(
  key: K,
  display?: Record<string, unknown>,
  label?: string,
) =>
  readField(key, z.string().nullable(), {
    column: true,
    ...(label ? { label } : {}),
    ...(display ? { display } : {}),
  });
const amount = <const K extends string>(
  key: K,
  display?: Record<string, unknown>,
  label?: string,
) =>
  readField(key, z.number().nullable(), {
    column: { specialized: "minor-unit-money" },
    ...(label ? { label } : {}),
    ...(display ? { display } : {}),
  });

export default defineEntity(
  {
    key: "shopOrder",
    names: "Shop order",
    edges: [
      fkEdge({
        column: "ShopOrder.ledgerPartyId",
        from: "shopOrder",
        to: "ledgerParty",
        toEnd: {
          role: "history",
          label: "Shop orders",
          description: "Shop order evidence retains the original ledgerParty.",
          liveness: {
            kind: "allow-target-deleted",
            reason: "Imported evidence keeps its original references.",
          },
        },
      }),
      fkEdge({
        column: "ShopOrder.linkedPurchaseId",
        from: "shopOrder",
        to: "purchase",
        order: 14,
        onMerge: {
          code: "repoint-shop-order",
          effect: "repoint",
          description:
            "The Shop order follows the surviving Purchase without changing its captured evidence.",
        },
        toEnd: {
          role: "history",
          label: "Shop orders",
          description:
            "The source payload retains the imported order. Its live purchase link follows an identity merge.",
          liveness: {
            kind: "allow-target-deleted",
            reason: "Imported evidence keeps its original references.",
          },
        },
      }),
      fkEdge({
        column: "ShopOrder.vendorId",
        from: "shopOrder",
        to: "vendor",
        toEnd: {
          role: "history",
          label: "Shop orders",
          description: "Shop order evidence retains the original vendor.",
          liveness: {
            kind: "allow-target-deleted",
            reason: "Imported evidence keeps its original references.",
          },
        },
      }),
      fkEdge({
        column: "ShipmentSourceCapture.shopOrderId",
        from: "row:ShipmentSourceCapture",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "history",
          label: "shipment source captures",
          description:
            "Retained reference to the original shipping Shop order.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Shipment provenance retains the Shop order identity after its removal.",
          },
        },
      }),
    ],
    presentation: {
      titleField: "displayName",
      domain: "purchases",
      description: "Orders and shipment leads from connected Shop accounts.",
      emptyState: {
        title: "No Shop orders",
        description: "Sync a connected Shop account to see its orders.",
      },
      list: {
        embeddedColumns: [
          "vendorId",
          "ledgerPartyId",
          "effectiveDeliveryStatus",
          "placedAt",
          "total",
          "linkedPurchaseId",
        ],
        initialFilter: [
          { id: "ledgerPartyId", value: [CURRENT_MEMBER_FILTER] },
          { id: "trackingEvidence", value: "none" },
        ],
        savedViews: [
          {
            id: "tracking",
            label: "Tracking",
            description: "Tracking records from your connected Shop account",
            filters: [
              { id: "ledgerPartyId", value: [CURRENT_MEMBER_FILTER] },
              { id: "trackingEvidence", value: "has" },
            ],
          },
          {
            id: "shopify-orders",
            label: "Shopify orders",
            description: "Itemized merchant orders",
            filters: [{ id: "source", value: ["shopify"] }],
          },
          {
            id: "unlinked",
            label: "Unlinked",
            description: "Records without a linked purchase",
            filters: [
              { id: "linkedPurchasePresence", value: "none" },
              { id: "trackingEvidence", value: "none" },
            ],
          },
          {
            id: "in-progress",
            label: "In progress",
            description: "Orders in progress",
            filters: [
              { id: "status", value: ["in_progress"] },
              { id: "trackingEvidence", value: "none" },
            ],
          },
          {
            id: "email-leads",
            label: "Email leads",
            description: "Order leads from Shop email",
            filters: [
              { id: "source", value: ["email"] },
              { id: "trackingEvidence", value: "none" },
            ],
          },
        ],
        rail: [{ field: "placedAt" }],
        primarySearch: { key: "q", placeholder: "Search orders or sellers..." },
      },
      sections: [
        {
          kind: "custom",
          id: "payload",
          title: "Items and delivery",
          weight: "answer",
          draws: ["view:payload"],
        },
        {
          kind: "figures",
          id: "total",
          title: "Total",
          figures: [{ title: "Total", show: "field:total" }],
        },
        {
          kind: "facts",
          id: "order",
          title: "Order",
          fields: [
            "effectiveDeliveryStatus",
            "paymentStatus",
            "linkedPurchaseId",
            "vendorId",
            "sellerName",
            "ledgerPartyId",
            "emails",
          ],
        },
        {
          kind: "facts",
          id: "reconciliation",
          title: "Line totals",
          fields: ["lineSum", "unitemizedDelta", "currency"],
        },
        {
          kind: "facts",
          id: "source-sync",
          title: "Source and sync",
          weight: "evidence",
          fields: [
            "source",
            "firstSeenAt",
            "lastSyncedAt",
            "deliveryStatus",
            "status",
            "shopOrderId",
            "sellerDomain",
            "myshopifyDomain",
            "shopifyShopId",
            "shopifyOrderId",
            "orderStatusToken",
            "financialChecksum",
          ],
        },
      ],
      leftOut: [
        {
          output: "timeline",
          surfaces: ["page", "inspector", "native"],
          reason:
            "One event on the order date, which the header already states.",
        },
      ],
      detail: { hero: { when: { field: "placedAt", label: "Placed" } } },
    },
    model: {
      fields: [
        ...recordBaseFields(shortcodeSchema("shopOrder")),
        readField("ledgerPartyId", shortcodeSchema("ledgerParty"), {
          column: true,
          reference: { entity: "ledgerParty" },
          display: { preview: true, listOrder: 2, columnLabel: "Member" },
        }),
        readField("linkedPurchaseId", shortcodeSchema("purchase").nullable(), {
          column: true,
          reference: { entity: "purchase" },
          display: { preview: true, listOrder: 6, columnLabel: "Purchase" },
        }),
        readField("vendorId", shortcodeSchema("vendor").nullable(), {
          column: true,
          reference: { entity: "vendor" },
          display: { preview: true, listOrder: 1, columnLabel: "Vendor" },
        }),
        readField(
          "products",
          z.array(
            z.object({ id: shortcodeSchema("product"), name: z.string() }),
          ),
          {
            reference: { entity: "product", multiple: true },
            display: {
              detail: false,
              listOrder: 7,
              columnLabel: "Products",
              width: "lg",
              referencePreviewLimit: 3,
            },
          },
        ),
        readField(
          "shipments",
          z.array(
            z.object({ id: shortcodeSchema("shipment"), name: z.string() }),
          ),
          {
            reference: { entity: "shipment", multiple: true },
            display: {
              detail: false,
              listOrder: 8,
              columnLabel: "Shipments",
              width: "md",
              referencePreviewLimit: 2,
            },
          },
        ),
        readField(
          "emails",
          z.array(z.object({ id: shortcodeSchema("email"), name: z.string() })),
          {
            reference: { entity: "email", multiple: true },
            display: {
              listHidden: true,
              columnLabel: "Emails",
              width: "lg",
              referencePreviewLimit: 2,
            },
          },
        ),
        readField("shopOrderId", z.string(), {
          column: true,
          display: { listHidden: true },
        }),
        readField("source", sources, {
          kind: "text",
          column: true,
          display: {
            listHidden: true,
            columnLabel: "Source",
            optionRole: "category",
            optionColor: "domain-purchases",
            valueOptions: SHOP_ORDER_SOURCE_OPTIONS,
          },
        }),
        readField("displayName", z.string(), { column: true }),
        nullableText("sellerName", { listHidden: true, columnLabel: "Seller" }),
        nullableText("sellerDomain", { listHidden: true }),
        nullableText("myshopifyDomain", { listHidden: true }),
        nullableText("shopifyShopId", { listHidden: true }),
        nullableText("shopifyOrderId", { listHidden: true }),
        nullableText(
          "orderStatusToken",
          { listHidden: true },
          "Order page token",
        ),
        readField("placedAt", dateTime.nullable(), {
          column: true,
          display: {
            preview: true,
            listOrder: 3,
            columnLabel: "Placed",
            format: "timestamp",
          },
        }),
        // Shop's order status mostly repeats Delivery; the Display menu keeps it.
        nullableText(
          "status",
          {
            listOrder: 10,
            columnLabel: "Status",
            listHidden: true,
            optionRole: "status",
            optionColor: "neutral-status",
            valueOptions: [...SHOP_ORDER_STATUS_OPTIONS],
          },
          "Order status",
        ),
        readField("deliveryStatus", z.string().nullable(), {
          column: true,
          label: "Shop status",
          display: {
            listHidden: true,
            columnLabel: "Delivery",
            optionRole: "status",
            optionColor: "neutral-status",
            valueOptions: [...SHOP_DELIVERY_STATUS_OPTIONS],
          },
        }),
        // Cubby's cross-source projection from linked Shipments; `deliveryStatus`
        // above stays Shop's normalized upstream status (raw JSON stays in `rawPayload`).
        readField(
          "effectiveDeliveryStatus",
          effectiveDeliveryStatus.nullable(),
          {
            kind: "text",
            label: "Delivery",
            provenance: "Linked Shipments",
            display: {
              preview: true,
              listOrder: 5,
              columnLabel: "Tracked",
              optionRole: "status",
              optionColor: "neutral-status",
              valueOptions: [...EFFECTIVE_DELIVERY_STATUS_OPTIONS],
            },
          },
        ),
        nullableText(
          "paymentStatus",
          {
            listHidden: true,
            optionRole: "status",
            optionColor: "neutral-status",
            valueOptions: [...SHOP_PAYMENT_STATUS_OPTIONS],
          },
          "Payment",
        ),
        nullableText("currency", { listHidden: true }),
        amount("total", {
          preview: true,
          listOrder: 4,
          columnLabel: "Total",
          format: "currency",
          summary: "none",
          width: "sm",
        }),
        amount(
          "lineSum",
          { listHidden: true, format: "currency", summary: "none" },
          "Items total",
        ),
        amount(
          "unitemizedDelta",
          { listHidden: true, format: "currency", summary: "none" },
          "Not in the items",
        ),
        nullableText(
          "financialChecksum",
          { listHidden: true },
          "Totals fingerprint",
        ),
        readField("rawPayload", z.json(), {
          column: true,
          output: false,
        }),
        readField("firstSeenAt", dateTime, {
          column: { defaultOverride: "now" },
          label: "First seen",
          display: { listHidden: true, format: "timestamp" },
        }),
        readField("lastSyncedAt", dateTime, {
          column: { defaultOverride: "now" },
          label: "Synced",
          display: { listHidden: true, format: "timestamp" },
        }),
      ],

      derived: { trackingEvidence: { type: "boolean" } },
      sort: { fields: ["placedAt", "lastSyncedAt", "displayName"] },
    },
    fields: { create: null, update: null },
    storage: {
      indexes: [
        {
          name: "ShopOrder_member_order_key",
          unique: true,
          on: ["ledgerPartyId", "shopOrderId"],
          where: "{deletedAt} IS NULL",
        },
        // An email waiting on an order looks it up by either printed number.
        {
          name: "ShopOrder_display_name_order_hash_idx",
          on: [
            { sql: `md5(${NORMALIZED_ORDER_ID_SQL.join("{displayName}")})` },
          ],
          where: "{deletedAt} IS NULL",
        },
        {
          name: "ShopOrder_shop_order_id_order_hash_idx",
          on: [
            { sql: `md5(${NORMALIZED_ORDER_ID_SQL.join("{shopOrderId}")})` },
          ],
          where: "{deletedAt} IS NULL",
        },
      ],
      checks: [
        {
          name: "ShopOrder_source_check",
          sql: "{source} IN ('shopify','email','shipment')",
        },
      ],
    },
    capabilities: {
      images: {
        displaySources: [
          { relationPath: ["purchase"], sourceClass: "context" },
          {
            relationPath: ["purchase", "products"],
            sourceClass: "catalog-reference",
          },
          { relationPath: ["vendor"], sourceClass: "brand-mark" },
        ],
      },
      dataQuality: {
        inputs: [
          {
            table: "LedgerParty",
            match: { id: "ledgerPartyId" },
            columns: ["kind", "deletedAt"],
          },
          {
            table: "Purchase",
            match: { id: "linkedPurchaseId" },
            columns: ["deletedAt"],
          },
          {
            table: "Vendor",
            match: { id: "vendorId" },
            columns: ["deletedAt"],
          },
          {
            table: "Expense",
            match: { purchaseId: "linkedPurchaseId" },
            columns: ["purchaseId", "productId", "deletedAt"],
          },
          {
            table: "Product",
            match: { id: "id" },
            columns: ["deletedAt"],
            path: [byProduct, byPurchase],
          },
          ...attachedImageInputs([
            { table: "Purchase", from: "id", to: "id" },
            byPurchase,
          ]),
          ...attachedImageInputs([
            { table: "Product", from: "id", to: "id" },
            byProduct,
            byPurchase,
          ]),
          ...attachedImageInputs([
            { table: "Vendor", from: "id", to: "id" },
            { table: "ShopOrder", from: "vendorId", to: "id" },
          ]),
        ],
        checks: [
          {
            id: "shop_order_member",
            facet: "linkage",
            label: "Connected member",
            placement: { field: "ledgerPartyId" },
            satisfiedLabel: "Household member linked",
            message:
              "The Shop source no longer belongs to an active household member.",
          },
          {
            id: "shop_order_purchase",
            facet: "linkage",
            label: "Linked purchase",
            placement: { field: "linkedPurchaseId" },
            satisfiedLabel: "Active purchase linked",
            message: "The Shop order needs a link to an active purchase.",
          },
          {
            id: "shop_order_vendor",
            facet: "linkage",
            label: "Seller",
            placement: { field: "vendorId" },
            satisfiedLabel: "Active vendor linked",
            message: "The Shop order needs a link to an active vendor.",
          },
        ],
      },
      lifecycle: "readOnly",
      timeline: "default",
    },
    filters: {
      descriptors: [
        {
          columnId: "q",
          field: "search",
          kind: "text",
          label: "Search",
          placeholder: "Search orders or sellers...",
          anyOf: ["displayName", "sellerName", "shopOrderId"],
        },
        {
          columnId: "ledgerPartyId",
          placeholder: "Filter by member...",
          currentMember: true,
        },
        {
          columnId: "trackingEvidence",
          kind: "presence",
          derived: "trackingEvidence",
          label: "Type",
          options: presenceOptions("Tracking", "Orders"),
        },
        {
          columnId: "source",
          kind: "multiselect",
          stored: true,
          options: SHOP_ORDER_SOURCE_OPTIONS,
        },
        {
          columnId: "status",
          kind: "multiselect",
          stored: true,
          placeholder: "Filter by status...",
        },
        {
          columnId: "linkedPurchasePresence",
          field: "linkedPurchasePresenceFilter",
          kind: "presence",
          stored: { columns: ["linkedPurchaseId"] },
          placeholder: "Filter by linked purchase...",
          options: presenceOptions("Linked purchase"),
        },
      ],
    },
    extensions: {
      ports: {
        reports: true,
        repository: "~/domains/shop/server/repo/shop-order-read",
      },
    },
  },
  (r) => [
    r.field("ledgerPartyId").named("member", "Connected member"),
    r.field("linkedPurchaseId").named("purchase", "Linked purchase"),
  ],
);
