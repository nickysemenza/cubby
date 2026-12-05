import { z } from "zod";
import { dateTime } from "../codec";
import { shortcodeSchema } from "../identifier-fields";
import { defineEntity, defineEntityModel } from "./definition";
import { readField, recordBaseFields } from "./field-policy";
import { presenceOptions } from "./filter-helpers";
import { fkEdge } from "./edges";

import { shopOrderSource as sources } from "../shop-fields";
const nullableText = <const K extends string>(key: K) =>
  readField(key, "text", z.string().nullable(), { nullable: true });
const amount = <const K extends string>(key: K) =>
  readField(key, "number", z.number().nullable(), { nullable: true });

/** @public Parsed by the entity generator. */
export const { definition, readSchemas } = defineEntityModel({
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
      toEnd: {
        role: "history",
        label: "Shop orders",
        description: "Shop order evidence retains the original purchase.",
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
    icons: { phosphor: "Receipt", sfSymbol: "receipt", emoji: "🧾" },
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
            "currency",
            "total",
            "lineSum",
            "unitemizedDelta",
            "deliveryStatus",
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
        reference: { entity: "ledgerParty" },
      }),
      readField(
        "linkedPurchaseId",
        "identifier",
        shortcodeSchema("purchase").nullable(),
        { nullable: true, reference: { entity: "purchase" } },
      ),
      readField(
        "vendorId",
        "identifier",
        shortcodeSchema("vendor").nullable(),
        { nullable: true, reference: { entity: "vendor" } },
      ),
      readField("shopOrderId", "text", z.string()),
      readField("source", "text", sources),
      readField("displayName", "text", z.string()),
      nullableText("sellerName"),
      nullableText("sellerDomain"),
      nullableText("myshopifyDomain"),
      nullableText("shopifyShopId"),
      nullableText("shopifyOrderId"),
      nullableText("orderStatusToken"),
      readField("placedAt", "timestamp", dateTime.nullable(), {
        nullable: true,
      }),
      nullableText("status"),
      nullableText("deliveryStatus"),
      nullableText("paymentStatus"),
      nullableText("currency"),
      amount("total"),
      amount("lineSum"),
      amount("unitemizedDelta"),
      nullableText("financialChecksum"),
      readField("rawPayload", "json", z.json(), { output: false }),
      readField("firstSeenAt", "timestamp", dateTime),
      readField("lastSyncedAt", "timestamp", dateTime),
    ],
    storage: [
      { key: "id", specialized: "primary-key:ShopOrderId" },
      { key: "shortcode", specialized: "shortcode" },
      "ledgerPartyId",
      "linkedPurchaseId",
      "vendorId",
      "shopOrderId",
      "source",
      "displayName",
      "sellerName",
      "sellerDomain",
      "myshopifyDomain",
      "shopifyShopId",
      "shopifyOrderId",
      "orderStatusToken",
      "placedAt",
      "status",
      "deliveryStatus",
      "paymentStatus",
      "currency",
      { key: "total", specialized: "minor-unit-money" },
      { key: "lineSum", specialized: "minor-unit-money" },
      { key: "unitemizedDelta", specialized: "minor-unit-money" },
      "financialChecksum",
      "rawPayload",
      { key: "firstSeenAt", defaultOverride: "now" },
      { key: "lastSyncedAt", defaultOverride: "now" },
      "createdAt",
      { key: "updatedAt", specialized: "updated-at" },
      "deletedAt",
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
    images: { storage: false },
    delete: null,
    merge: false,
    lifecycle: "readOnly",
    timeline: "default",
  },
  filters: {
    audit: true,
    descriptors: [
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
      repository: {
        module: "~/server/domains/shop/repo/shop-order-read",
        export: "shopOrderRepository",
      },
    },
  },
});
export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
        r.field("ledgerPartyId").named("member", "Connected member"),
        "ledgerParty.shop-orders",
      ),
      r.declare(
        r.field("linkedPurchaseId").named("purchase", "Linked purchase"),
        "purchase.shop-orders",
      ),
      r.declare(
        r.field("vendorId").named("vendor", "Vendor"),
        "vendor.shop-orders",
      ),
    ],
  }),
  readSchemas,
);
