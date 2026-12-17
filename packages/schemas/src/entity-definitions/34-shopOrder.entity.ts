import { z } from "zod";
import { dateTime } from "../codec";
import { shortcodeSchema } from "../identifier-fields";
import { defineEntity, defineEntityModel } from "./definition";
import { readField, recordBaseFields } from "./field-policy";
import { presenceOptions } from "./filter-helpers";
import { attachedImageInputs } from "./image-description-inputs";
import { fkEdge } from "./edges";

import { shopOrderSource as sources } from "../shop-fields";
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
) =>
  readField(key, "text", z.string().nullable(), {
    column: true,
    nullable: true,
    ...(display ? { display } : {}),
  });
const amount = <const K extends string>(
  key: K,
  display?: Record<string, unknown>,
) =>
  readField(key, "number", z.number().nullable(), {
    column: { specialized: "minor-unit-money" },
    nullable: true,
    ...(display ? { display } : {}),
  });

/**
 * Shop's free-text delivery states, labelled for people. A state Shop adds
 * later still reads as its raw value until it is named here.
 */
const deliveryStatusOptions = [
  { value: "pending", label: "Pending" },
  { value: "confirmed", label: "Confirmed" },
  { value: "unfulfilled", label: "Not shipped" },
  { value: "partially_fulfilled", label: "Partially shipped" },
  { value: "fulfilled", label: "Shipped" },
  { value: "label_created", label: "Label created" },
  { value: "label_printed", label: "Label printed" },
  { value: "label_purchased", label: "Label purchased" },
  { value: "ready_for_pickup", label: "Ready for pickup" },
  { value: "picked_up", label: "Picked up" },
  { value: "carrier_picked_up", label: "Carrier picked up" },
  { value: "in_transit", label: "In transit" },
  { value: "out_for_delivery", label: "Out for delivery" },
  { value: "attempted_delivery", label: "Delivery attempted" },
  { value: "delivery_attempt", label: "Delivery attempted" },
  { value: "delivered", label: "Delivered" },
  { value: "delivered_partially", label: "Partially delivered" },
  { value: "partially_delivered", label: "Partially delivered" },
  { value: "delayed", label: "Delayed" },
  { value: "on_hold", label: "On hold" },
  { value: "exception", label: "Exception" },
  { value: "failure", label: "Failed" },
  { value: "not_delivered", label: "Not delivered" },
  { value: "returned", label: "Returned" },
  { value: "cancelled", label: "Cancelled" },
  { value: "canceled", label: "Cancelled" },
  { value: "unknown", label: "Unknown" },
];

const { definition, readSchemas } = defineEntityModel({
  key: "shopOrder",
  names: { singular: "Shop order", plural: "Shop orders" },
  table: "ShopOrder",
  identifiers: { brand: "ShopOrderId", shortcode: "SHO-" },
  route: { basePath: "shop-orders" },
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
      to: "shopOrder",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "shipment source captures",
        description: "Retained reference to the original shipping Shop order.",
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
      savedViews: [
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
          filters: [{ id: "linkedPurchasePresence", value: "none" }],
        },
        {
          id: "in-progress",
          label: "In progress",
          description: "Orders in progress",
          filters: [{ id: "status", value: ["in_progress"] }],
        },
        {
          id: "email-leads",
          label: "Email leads",
          description: "Order leads from Shop email",
          filters: [{ id: "source", value: ["email"] }],
        },
      ],
      rail: [{ field: "placedAt" }],
      primarySearch: { key: "q", placeholder: "Search orders or sellers..." },
    },
    detail: {
      summary: [
        {
          kind: "fields",
          id: "seller",
          title: "Seller",
          fields: ["sellerName"],
        },
      ],
      sections: [
        { kind: "slot", id: "payload", title: "Shop snapshot" },
        {
          kind: "fields",
          id: "order",
          title: "Order",
          fields: [
            "displayName",
            "source",
            "shopOrderId",
            "ledgerPartyId",
            "linkedPurchaseId",
            "vendorId",
            "emails",
            "currency",
            "total",
            "lineSum",
            "unitemizedDelta",
            "deliveryStatus",
            "effectiveDeliveryStatus",
            "paymentStatus",
            "firstSeenAt",
            "lastSyncedAt",
            "createdAt",
            "updatedAt",
            "sellerDomain",
            "myshopifyDomain",
            "shopifyShopId",
            "shopifyOrderId",
            "orderStatusToken",
            "placedAt",
            "status",
            "financialChecksum",
          ],
        },
      ],
    },
  },
  model: {
    fields: [
      ...recordBaseFields(shortcodeSchema("shopOrder")),
      readField("ledgerPartyId", "identifier", shortcodeSchema("ledgerParty"), {
        column: true,
        reference: { entity: "ledgerParty" },
        display: { listOrder: 11, columnLabel: "Member" },
      }),
      readField(
        "linkedPurchaseId",
        "identifier",
        shortcodeSchema("purchase").nullable(),
        {
          column: true,
          nullable: true,
          reference: { entity: "purchase" },
          display: { listOrder: 6, columnLabel: "Purchase" },
        },
      ),
      readField(
        "vendorId",
        "identifier",
        shortcodeSchema("vendor").nullable(),
        {
          column: true,
          nullable: true,
          reference: { entity: "vendor" },
          display: { listOrder: 2, columnLabel: "Vendor" },
        },
      ),
      readField(
        "products",
        "identifier",
        z.array(z.object({ id: shortcodeSchema("product"), name: z.string() })),
        {
          reference: { entity: "product", multiple: true },
          display: {
            detail: false,
            listOrder: 3,
            columnLabel: "Products",
            width: "lg",
            referencePreviewLimit: 3,
          },
        },
      ),
      readField(
        "shipments",
        "identifier",
        z.array(
          z.object({ id: shortcodeSchema("shipment"), name: z.string() }),
        ),
        {
          reference: { entity: "shipment", multiple: true },
          display: {
            detail: false,
            listOrder: 7,
            columnLabel: "Shipments",
            width: "md",
            referencePreviewLimit: 2,
          },
        },
      ),
      readField(
        "emails",
        "identifier",
        z.array(z.object({ id: shortcodeSchema("email"), name: z.string() })),
        {
          reference: { entity: "email", multiple: true },
          display: {
            listOrder: 8,
            columnLabel: "Emails",
            width: "lg",
            referencePreviewLimit: 2,
          },
        },
      ),
      readField("shopOrderId", "text", z.string(), {
        column: true,
        display: { listHidden: true },
      }),
      readField("source", "text", sources, {
        column: true,
        display: { listOrder: 9, columnLabel: "Source" },
      }),
      readField("displayName", "text", z.string(), { column: true }),
      nullableText("sellerName", { listHidden: true, columnLabel: "Seller" }),
      nullableText("sellerDomain", { listHidden: true }),
      nullableText("myshopifyDomain", { listHidden: true }),
      nullableText("shopifyShopId", { listHidden: true }),
      nullableText("shopifyOrderId", { listHidden: true }),
      nullableText("orderStatusToken", { listHidden: true }),
      readField("placedAt", "timestamp", dateTime.nullable(), {
        column: true,
        nullable: true,
        display: { listOrder: 1, columnLabel: "Placed", format: "timestamp" },
      }),
      // Shop's order status mostly repeats Delivery; the Display menu keeps it.
      nullableText("status", {
        listOrder: 10,
        columnLabel: "Status",
        listHidden: true,
      }),
      nullableText("deliveryStatus", {
        listOrder: 5,
        columnLabel: "Delivery",
        // Read through its own path so the free text takes the roster's labels.
        readPath: "deliveryStatus",
        optionRole: "status",
        optionColor: "neutral-status",
        valueOptions: deliveryStatusOptions,
      }),
      // Cubby's cross-source projection from linked Shipments; `deliveryStatus`
      // above stays Shop's raw upstream snapshot.
      readField("effectiveDeliveryStatus", "text", z.string().nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Linked Shipments" }],
        },
        display: {
          listOrder: 6,
          columnLabel: "Tracked",
          optionRole: "status",
          optionColor: "neutral-status",
          valueOptions: deliveryStatusOptions,
        },
      }),
      nullableText("paymentStatus", { listHidden: true }),
      nullableText("currency", { listHidden: true }),
      amount("total", {
        listOrder: 4,
        columnLabel: "Total",
        format: "currency",
        width: "sm",
      }),
      amount("lineSum", { listHidden: true, format: "currency" }),
      amount("unitemizedDelta", { listHidden: true, format: "currency" }),
      nullableText("financialChecksum", { listHidden: true }),
      readField("rawPayload", "json", z.json(), {
        column: true,
        output: false,
      }),
      readField("firstSeenAt", "timestamp", dateTime, {
        column: { defaultOverride: "now" },
        display: { listHidden: true, format: "timestamp" },
      }),
      readField("lastSyncedAt", "timestamp", dateTime, {
        column: { defaultOverride: "now" },
        display: { listHidden: true, format: "timestamp" },
      }),
    ],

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
      storage: false,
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
        { table: "Vendor", match: { id: "vendorId" }, columns: ["deletedAt"] },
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
    delete: null,
    merge: false,
    lifecycle: "readOnly",
    timeline: "default",
  },
  filters: {
    audit: true,
    descriptors: [
      {
        columnId: "q",
        field: "search",
        kind: "text",
        label: "Search",
        placeholder: "Search orders or sellers...",
        deriveSchema: true,
        anyOf: ["displayName", "sellerName", "shopOrderId"],
      },
      {
        columnId: "ledgerPartyId",
        kind: "idMulti",
        placeholder: "Filter by member...",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
      },
      {
        columnId: "source",
        kind: "multiselect",
        deriveSchema: true,
        stored: true,
        placeholder: "Filter by source...",
        options: sources.options.map((value) => ({ value, label: value })),
      },
      {
        columnId: "status",
        kind: "multiselect",
        deriveSchema: true,
        stored: true,
        placeholder: "Filter by status...",
      },
      {
        columnId: "linkedPurchasePresence",
        field: "linkedPurchasePresenceFilter",
        kind: "presence",
        deriveSchema: true,
        stored: { columns: ["linkedPurchaseId"] },
        placeholder: "Filter by linked purchase...",
        options: presenceOptions("Linked purchase"),
      },
    ],
  },
  search: false,
  extensions: {
    ports: {
      reports: true,
      repository: "~/domains/shop/server/repo/shop-order-read",
    },
  },
});
export default defineEntity(
  definition,
  (r) => [
    r.field("ledgerPartyId").named("member", "Connected member"),
    r.field("linkedPurchaseId").named("purchase", "Linked purchase"),
  ],
  readSchemas,
);

export { definition };
