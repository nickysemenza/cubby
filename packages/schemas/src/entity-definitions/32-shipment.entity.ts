import { booleanOptions, presenceOptions } from "./filter-helpers";
import { fkEdge } from "./edges";
import { borrowedProductCoverInputs } from "./image-description-inputs";
import { readField, readOnly, timestampField } from "./field-policy";
import type { ColorToken, EnumIcon } from "@cubby/schemas/values/enum-palette";
import {
  SHIPMENT_MULTIPLE_MERCHANTS_KEY,
  SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
} from "@cubby/schemas/values/filter";
import { capitalize } from "@cubby/schemas/values/text-case";
import { z } from "zod";
import { MINE_FILTER } from "../filter-sentinel-fields";
import { shortcodeSchema } from "../identifier-fields";
import {
  type ShipmentPurpose,
  shipmentExtraTrackingNumberRemovals,
  shipmentExtraTrackingNumbers,
  shipmentPurpose,
  shipmentEventSummarySchema,
  shipmentStatusSchema,
} from "../shipment-fields";
import { defineEntity, defineEntityModel } from "./definition";

const SHIPMENT_DELIVERY_STATUS_OPTIONS = [
  {
    value: "pending",
    label: "Label created",
    phase: "active" as const,
    stage: "waiting" as const,
    color: "neutral-status" as const,
  },
  {
    value: "in_transit",
    label: "In transit",
    phase: "active" as const,
    stage: "working" as const,
    color: "info" as const,
  },
  {
    value: "out_for_delivery",
    label: "Out for delivery",
    phase: "active" as const,
    stage: "working" as const,
    color: "info" as const,
  },
  {
    value: "delayed",
    label: "Delayed",
    phase: "needs" as const,
    stage: "stuck" as const,
    color: "warning" as const,
  },
  {
    value: "exception",
    label: "Delivery exception",
    phase: "needs" as const,
    stage: "stuck" as const,
    color: "destructive" as const,
  },
  {
    value: "delivered",
    label: "Delivered",
    phase: "finished" as const,
    stage: "done" as const,
    color: "positive" as const,
  },
];

const SHIPMENT_PURPOSE_PRESENTATION = {
  incoming: {
    color: "category-1",
    glyph: "inbox",
  },
  outgoing: {
    color: "category-4",
    glyph: "outbox",
  },
  return: {
    color: "category-6",
    glyph: "refund",
  },
  unknown: {
    color: "neutral-status",
    glyph: "unknown",
  },
} satisfies Record<ShipmentPurpose, { color: ColorToken; glyph: EnumIcon }>;

const { definition, readSchemas } = defineEntityModel({
  key: "shipment",
  edges: [
    fkEdge({
      column: "ShipmentObservation.shipmentId",
      from: "row:ShipmentObservation",
      to: "shipment",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "tracking observations",
        description: "Retained tracking evidence for this package.",
        liveness: {
          kind: "allow-target-deleted",
          reason: "A retired package keeps its source observations.",
        },
      },
      order: 0,
      onDelete: {
        code: "preserve-tracking-observations",
        effect: "preserve",
        description:
          "A retired package keeps its retained observations and capture memberships.",
      },
    }),
    fkEdge({
      column: "ShipmentTrackingLink.shipmentId",
      from: "row:ShipmentTrackingLink",
      to: "shipment",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "tracking pages",
        description: "Public tracking pages polled for this package.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "A registered tracking page outlives the record it was found on.",
        },
      },
    }),
    fkEdge({
      column: "ShipmentTrackingRegistration.shipmentId",
      from: "row:ShipmentTrackingRegistration",
      to: "shipment",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow state about a package, not a relationship between entities.",
      },
      toEnd: {
        role: "history",
        label: "tracking API registrations",
        description: "Tracking API accounts that poll this package.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "A registration records the provider's state even after the package retires.",
        },
      },
    }),
    fkEdge({
      column: "ShipmentTrackingKey.shipmentId",
      from: "row:ShipmentTrackingKey",
      to: "shipment",
      ownership: {
        kind: "excluded",
        reason:
          "Trigger-maintained tracking-key index projection, not a relationship between entities.",
      },
      toEnd: {
        role: "history",
        label: "tracking keys",
        description: "Indexed normalized tracking keys for this package.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Deleted shipments clear their tracking keys via trigger or cascade.",
        },
      },
    }),
    fkEdge({
      column: "ShipmentSourcePackage.shipmentId",
      from: "row:ShipmentSourcePackage",
      to: "shipment",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "source package identities",
        description: "Stable source package associations for replay.",
        liveness: {
          kind: "allow-target-deleted",
          reason: "A retired package's binding stops replay recreating it.",
        },
      },
      order: 1,
      onDelete: {
        code: "preserve-source-package-binding",
        effect: "preserve",
        description:
          "A retired package keeps its source binding, so replay cannot recreate it.",
      },
    }),
    fkEdge({
      column: "ShipmentItem.shipmentId",
      from: "row:ShipmentItem",
      to: "shipment",
      ownership: { kind: "column", column: "ShipmentItem.shipmentId" },
      toEnd: {
        role: "composition",
        label: "parcel items",
        description: "Parcel-level product membership for split shipments.",
      },
      order: 2,
      onDelete: {
        code: "preserve-parcel-items",
        effect: "preserve",
        description:
          "Soft-deleting a shipment preserves its parcel item history.",
      },
    }),
  ],

  names: { singular: "Shipment", plural: "Shipments" },
  table: "Shipment",
  identifiers: { brand: "ShipmentId", shortcode: "SHIP-" },
  route: { basePath: "shipments" },
  presentation: {
    searchFacts: ["lastEventDate", "carrierName"],
    titleField: "displayName",
    domain: "purchases",
    description: "A package and its retained shipping evidence.",
    emptyState: {
      title: "No shipments yet",
      description: "Record packages through the shipping evidence workflow.",
    },
    list: {
      rail: [{ field: "lastEventDate" }],
      initialFilter: [{ id: "purchaserId", value: MINE_FILTER }],
      savedViews: [
        {
          id: "carrier-by-vendor",
          label: "Carrier by vendor",
          description:
            "Which carriers each vendor ships incoming packages with",
          filters: [{ id: "purpose", value: ["incoming"] }],
          view: "pivot",
          groupBy: [{ key: "vendorId" }, { key: "carrierId" }],
        },
      ],
    },
    detail: {
      omitRelations: {
        "tracking-emails": "Shown with witnessed paths in Connected records.",
        "tracking-shop-orders":
          "Shown with witnessed paths in Connected records.",
      },
      summary: [
        {
          kind: "records",
          id: "purchase",
          title: "Purchase",
          viewKey: "relation:purchase",
        },
        {
          kind: "records",
          id: "carrier",
          title: "Carrier",
          viewKey: "relation:carrier",
        },
        {
          kind: "fields",
          id: "delivery-status",
          title: "Status",
          fields: ["deliveryStatus"],
        },
        {
          kind: "fields",
          id: "expected-delivery",
          title: "Expected delivery",
          fields: ["expectedDeliveryWindow"],
        },
        {
          kind: "report",
          id: "tracking-observation",
          title: "Tracking observation",
          slot: "shipment.tracking",
        },
      ],

      sections: [
        {
          kind: "fields",
          id: "overview",
          title: "Record",
          fields: ["purpose"],
        },
        {
          kind: "fields",
          id: "coverage",
          title: "Coverage and summaries",
          fields: [
            "deliveryStatus",
            "expectedDeliveryWindow",
            "id",
            "name",
            "purchaseId",
            "products",
            "orderId",
            "vendorId",
            "carrierId",
            "trackingNumber",
            "extraTrackingNumbers",
            "notes",
            "firstEventDate",
            "lastEventDate",
            "eventSpanHours",
            "eventCount",
            "createdAt",
            "updatedAt",
          ],
        },
        { kind: "slot", id: "tracking", title: "Tracking evidence" },
      ],
    },
  },
  model: {
    grouping: [
      "purchaseAssociationReviewed",
      "vendorId",
      "merchantGroupId",
      "shipmentStatus",
      "activityDate",
    ],
    fields: [
      readField("id", "identifier", shortcodeSchema("shipment"), {
        display: { list: false },
      }),
      {
        display: { detail: false, list: false },
        key: "displayName",
        kind: "text",
        validation: readOnly(z.string()),
      },
      readField("name", "text", z.string().min(1), {
        column: true,
        audit: true,
        display: { list: false },
      }),
      {
        audit: true,
        key: "purchaseId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "purchase" },
        display: {
          columnGroup: "Purchase",
          labelPath: "purchaseName",
          preview: true,
        },
        validation: readOnly(shortcodeSchema("purchase").nullable()),
      },
      readField(
        "purchaserId",
        "identifier",
        shortcodeSchema("ledgerParty").nullable(),
        {
          reference: { entity: "ledgerParty" },
          nullable: true,
          label: "Member",
          description:
            "Buyer for an incoming package or seller for an outgoing sale.",
          display: {
            detail: false,
            columnGroup: "Purchase",
            columnLabel: "Member",
            labelPath: "purchaserName",
            listOrder: 2,
            mobile: { slot: "meta", priority: 25 },
            preview: true,
            renderer: { list: "shipment-member" },
          },
        },
      ),
      readField(
        "products",
        "identifier",
        z.array(z.object({ id: shortcodeSchema("product"), name: z.string() })),
        {
          reference: { entity: "product", multiple: true },
          display: {
            columnGroup: "Purchase",
            columnLabel: "Products",
            width: "lg",
            referencePreviewLimit: 3,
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
            detail: false,
            columnGroup: "Tracking",
            columnLabel: "Emails",
            listHidden: true,
            width: "lg",
            referencePreviewLimit: 2,
          },
        },
      ),
      {
        // The merchant order number its source named. While no Purchase
        // holds the Shipment, a Purchase gaining this order id links it.
        audit: true,
        key: "orderId",
        searchKeyword: true,
        column: true,
        kind: "text",
        nullable: true,
        label: "Order number",
        display: {
          list: false,
          columnGroup: "Purchase",
          renderer: { detail: "shipment-order" },
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "vendorId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "vendor" },
        display: { labelPath: "vendorName", preview: true },
        validation: readOnly(shortcodeSchema("vendor").nullable()),
      },
      readField("vendorName", "text", z.string().nullable(), {
        nullable: true,
      }),
      {
        key: "merchantGroupId",
        kind: "identifier",
        nullable: true,
        output: false,
        label: "Merchant",
        reference: { entity: "vendor" },
      },
      {
        audit: true,
        key: "carrierId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "vendor" },
        display: {
          mobile: { slot: "subtitle", priority: 10 },
          columnGroup: "Tracking",
          labelPath: "carrierName",
          preview: true,
        },
        validation: {
          read: shortcodeSchema("vendor").nullable(),
          create: null,
          update: shortcodeSchema("vendor").nullable().optional(),
        },
      },
      readField("purchaseAssociationReviewed", "boolean", z.boolean(), {
        column: { defaultValue: false },
        output: false,
        display: {},
      }),
      {
        audit: true,
        key: "trackingNumber",
        column: true,
        kind: "text",
        nullable: true,
        display: {
          mobile: { slot: "meta", priority: 20 },
          columnGroup: "Tracking",
          preview: true,
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        audit: true,
        key: "extraTrackingNumbers",
        column: {
          defaultOverride: "generated",
          defaultSql: "'[]'::jsonb",
          type: {
            module: "@cubby/schemas/shipment-fields",
            export: "ShipmentExtraTrackingNumber",
            array: true,
          },
        },
        // Package identity: bulk resolution would submit a stale full list.
        semanticRole: "externalIdentifier",
        collection: { key: ["trackingNumber", "carrierId"] },
        kind: "json",
        display: {
          list: false,
          detailLabelPath: "extraTrackingNumbers[].trackingNumber",
        },
        validation: {
          read: shipmentExtraTrackingNumbers,
          create: null,
          update: shipmentExtraTrackingNumberRemovals.optional(),
        },
      },
      {
        key: "purpose",
        column: { defaultValue: "unknown" },
        kind: "enum",
        display: {
          mobile: { slot: "meta", priority: 30 },
          columnGroup: "Purchase",
          optionRole: "category",
          optionColor: "neutral-status",
        },
        control: {
          kind: "select",
          options: shipmentPurpose.options.map((value) => ({
            value,
            label: capitalize(value),
            ...SHIPMENT_PURPOSE_PRESENTATION[value],
          })),
        },
        validation: {
          read: shipmentPurpose,
          create: null,
          update: shipmentPurpose.optional(),
        },
      },
      {
        audit: true,
        key: "notes",
        searchKeyword: true,
        column: true,
        kind: "text",
        nullable: true,
        display: { list: false },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "purchaseName",
        kind: "text",
        nullable: true,
        provenance: { kind: "derived", sources: [{ label: "Purchase" }] },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "purchaserName",
        kind: "text",
        nullable: true,
        provenance: { kind: "derived", sources: [{ label: "Member" }] },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "carrierName",
        kind: "text",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Carrier Vendor" }],
        },
        validation: readOnly(z.string().nullable()),
      },
      readField("deliveryStatus", "text", z.string().nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        display: {
          columnGroup: "Tracking",
          columnLabel: "Status",
          optionRole: "status",
          optionColor: "neutral-status",
          valueOptions: SHIPMENT_DELIVERY_STATUS_OPTIONS,
          preview: true,
        },
      }),
      readField("expectedDeliveryDate", "date", z.string().nullable(), {
        nullable: true,
        label: "Estimate anchor date",
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        display: {
          columnGroup: "Tracking",
          list: false,
          detail: false,
          format: "plainDate",
        },
      }),
      readField("expectedDeliveryWindow", "text", z.string().nullable(), {
        nullable: true,
        label: "Expected delivery",
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        display: {
          columnLabel: "Expected",
          preview: true,
          columnGroup: "Tracking",
        },
      }),
      {
        key: "firstEventDate",
        kind: "date",
        nullable: true,
        label: "First event",
        display: { columnGroup: "Events", format: "plainDate" },
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "lastEventDate",
        kind: "date",
        nullable: true,
        label: "Last event",
        display: { columnGroup: "Events", format: "plainDate", preview: true },
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        validation: readOnly(z.string().nullable()),
      },
      readField("shipmentStatus", "text", shipmentStatusSchema.nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        display: { columnGroup: "Events", list: false, detail: false },
      }),
      readField("activityDate", "date", z.iso.date().nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        display: {
          columnGroup: "Events",
          format: "plainDate",
          list: false,
          detail: false,
        },
      }),
      {
        key: "eventSpanHours",
        kind: "number",
        nullable: true,
        label: "Event span",
        display: {
          columnGroup: "Events",
          labelPath: "eventSpanLabel",
          detailLabelPath: "eventSpanLabel",
        },
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        validation: readOnly(z.number().nonnegative().nullable()),
      },
      {
        key: "eventSpanLabel",
        kind: "text",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "eventCount",
        kind: "number",
        nullable: true,
        label: "Events",
        display: { columnGroup: "Events", format: "count" },
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        validation: readOnly(z.number().int().nonnegative().nullable()),
      },
      timestampField("createdAt", { list: false, format: "timestamp" }),
      timestampField("updatedAt", { list: false, format: "timestamp" }),
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
      { output: false, key: "shortcode", kind: "text" },
    ],

    derived: {
      // Purpose-aware member for the Shipments list.
      purchaserId: { type: "text" },
      vendorId: { type: "text" },
      merchantGroupId: { type: "text" },
      firstEventDate: {
        type: "date",
        fromResult: { key: "eventSummary", path: ["firstEventDate"] },
      },
      lastEventDate: {
        type: "date",
        fromResult: { key: "eventSummary", path: ["lastEventDate"] },
      },
      shipmentStatus: {
        type: "enum",
        options: [...shipmentStatusSchema.options],
        fromResult: { key: "eventSummary", path: ["shipmentStatus"] },
      },
      activityDate: {
        type: "date",
        fromResult: { key: "eventSummary", path: ["activityDate"] },
      },
      eventSpanHours: {
        type: "number",
        fromResult: { key: "eventSummary", path: ["eventSpanHours"] },
      },
      eventSpanLabel: {
        type: "text",
        fromResult: { key: "eventSummary", path: ["eventSpanLabel"] },
      },
      eventCount: {
        type: "number",
        fromResult: { key: "eventSummary", path: ["eventCount"] },
      },
    },
    stored: {
      eventSummary: {
        compute: "shipment.eventSummary",
        snapshotSource: {
          table: "ShipmentReadSnapshot",
          value: "eventSummary",
          computedAt: "eventSummaryComputedAt",
          decidedBy: "eventSummaryDecision",
          storage: "json",
          sort: "eventSummarySort",
        },
        publishes: "derivedValue",
        resultSchema: shipmentEventSummarySchema,
        inputs: [
          {
            table: "Shipment",
            match: { id: "id" },
            columns: ["createdAt", "deletedAt"],
          },
          {
            table: "ShipmentObservation",
            match: { shipmentId: "id" },
            columns: ["event", "supersededById", "shipmentId"],
          },
        ],
      },
      seller: {
        compute: "shipment.seller",
        publishes: "ownTable",
        rebuildPhase: "facts",
        inputs: [
          {
            table: "Shipment",
            match: { id: "id" },
            columns: [
              "purchaseId",
              "purpose",
              "carrierId",
              "trackingNumber",
              "orderId",
              "deletedAt",
            ],
          },
          {
            table: "ShipmentObservation",
            match: { shipmentId: "id" },
            columns: ["shipmentId", "sourceCaptureId", "supersededById"],
          },
          {
            // A Shipment's or its Purchase's own edit gives or takes the proof
            // its notices lend to peers, like the observation edits below.
            table: "Shipment",
            match: { id: "id" },
            columns: [
              "purchaseId",
              "purpose",
              "carrierId",
              "trackingNumber",
              "deletedAt",
            ],
            targetWhere: {
              deletedAt: null,
              purchaseId: null,
              purpose: "incoming",
            },
            peers: true,
          },
          {
            // Accepted orders decide a mail sender's Vendor, so a Purchase, its
            // account and the observations bound to it also reach that
            // sender's Shipments.
            table: "Purchase",
            match: { id: "id" },
            columns: ["vendorId", "vendorAccountId", "deletedAt"],
            targetWhere: {
              deletedAt: null,
              purchaseId: null,
              purpose: "incoming",
            },
            peers: true,
          },
          {
            table: "VendorAccount",
            match: { id: "id" },
            columns: ["ledgerPartyId", "deletedAt"],
            targetWhere: {
              deletedAt: null,
              purchaseId: null,
              purpose: "incoming",
            },
            peers: true,
          },
          {
            table: "SourceOrderObservation",
            match: { id: "id" },
            columns: ["emailId", "purchaseId", "checksum", "ledgerPartyId"],
            targetWhere: {
              deletedAt: null,
              purchaseId: null,
              purpose: "incoming",
            },
            peers: true,
          },
          {
            // Superseding or reassigning an SMS and relay-email notice proof
            // observation on a purchase-linked shipment can establish or revoke
            // seller proof for peer unlinked incoming shipments.
            table: "ShipmentObservation",
            match: { id: "id" },
            columns: ["shipmentId", "supersededById"],
            targetWhere: {
              deletedAt: null,
              purchaseId: null,
              purpose: "incoming",
            },
            peers: true,
          },
          {
            table: "Purchase",
            match: { id: "purchaseId" },
            columns: ["vendorId", "deletedAt"],
          },
          {
            table: "ShopOrder",
            match: { id: "id" },
            columns: ["vendorId", "deletedAt"],
            path: [
              { table: "ShipmentSourceCapture", from: "shopOrderId", to: "id" },
              {
                table: "ShipmentObservationCapture",
                from: "captureId",
                to: "observationId",
              },
              { table: "ShipmentObservation", from: "id", to: "shipmentId" },
            ],
          },
          {
            table: "Email",
            match: { id: "id" },
            columns: [
              "sender",
              "subject",
              "checksum",
              "orderKeys",
              "mailKeysChecksum",
              "ledgerPartyId",
              "deletedAt",
            ],
            path: [
              { table: "ShipmentSourceCapture", from: "emailId", to: "id" },
              {
                table: "ShipmentObservationCapture",
                from: "captureId",
                to: "observationId",
              },
              { table: "ShipmentObservation", from: "id", to: "shipmentId" },
            ],
          },
          {
            table: "Email",
            match: { orderKeys: "orderId" },
            columns: [
              "orderKeys",
              "mailKeysChecksum",
              "checksum",
              "ledgerPartyId",
              "sender",
              "deletedAt",
            ],
            json: { elements: true },
          },
          {
            // A Shipment without an order number takes its notice's only one.
            table: "Email",
            match: { id: "id" },
            columns: [
              "orderKeys",
              "mailKeysChecksum",
              "checksum",
              "ledgerPartyId",
              "sender",
              "deletedAt",
            ],
            targetWhere: {
              deletedAt: null,
              purchaseId: null,
              purpose: "incoming",
            },
            peers: true,
          },
          {
            table: "ShipmentSourceCapture",
            match: { id: "id" },
            columns: ["checksum", "emailId", "shopOrderId"],
            path: [
              {
                table: "ShipmentObservationCapture",
                from: "captureId",
                to: "observationId",
              },
              { table: "ShipmentObservation", from: "id", to: "shipmentId" },
            ],
          },
          {
            // SMS and relay-email notice proof aggregates across purchase-linked
            // shipments; edits to searchText/source can establish or revoke seller
            // proof for peer unlinked incoming shipments, not just the capture's
            // own shipment.
            table: "ShipmentSourceCapture",
            match: { id: "id" },
            columns: ["searchText", "source"],
            targetWhere: {
              deletedAt: null,
              purchaseId: null,
              purpose: "incoming",
            },
            peers: true,
          },
          {
            table: "ShipmentObservationCapture",
            match: { id: "id" },
            columns: ["observationId", "captureId"],
            targetWhere: {
              deletedAt: null,
              purchaseId: null,
              purpose: "incoming",
            },
            peers: true,
          },
          {
            table: "Vendor",
            match: { id: "id" },
            columns: [
              "orderEmailSenders",
              "orderEmailSenderPolicies",
              "website",
              "name",
              "deletedAt",
            ],
            targetWhere: {
              deletedAt: null,
              purchaseId: null,
              purpose: "incoming",
            },
          },
        ],
      },
    },
    intents: {
      fields: { full: ["purpose", "carrierId"] },
      create: [],
      update: ["full"],
    },
    sort: {
      // Most recent carrier activity first, not tracking-number order.
      defaultOverride: "lastEventDate",
      fields: [
        "name",
        "vendorId",
        "createdAt",
        "updatedAt",
        "purpose",
        "firstEventDate",
        "lastEventDate",
        "eventSpanHours",
        "eventCount",
      ],
    },
  },
  fields: {
    create: null,
  },
  storage: {
    columns: [
      {
        key: "resolvedSellerVendorId",
        kind: "identifier",
        type: {
          module: "@cubby/schemas/identifiers",
          export: "VendorId",
        },
      },
    ],
    indexes: [
      { on: ["purchaseId"] },
      { on: ["carrierId", "trackingNumber"] },
      {
        name: "Shipment_orderId_idx",
        on: ["orderId"],
        where: "{deletedAt} IS NULL AND {orderId} IS NOT NULL",
      },
      {
        name: "Shipment_resolvedSellerVendor_idx",
        on: ["resolvedSellerVendorId"],
        where: "{deletedAt} IS NULL AND {resolvedSellerVendorId} IS NOT NULL",
      },
      {
        name: "Shipment_unlinked_unreviewed_idx",
        on: ["updatedAt", "id"],
        where:
          "{deletedAt} IS NULL AND {purchaseId} IS NULL AND {purchaseAssociationReviewed} = false",
      },
    ],
    checks: [{ column: "purpose" }],
  },
  filters: {
    audit: true,
    descriptors: [
      {
        columnId: "purchaseAssociationReviewed",
        kind: "boolean",
        deriveSchema: true,
        placeholder: "Filter by purchase association review...",
        options: booleanOptions("Reviewed", "Not reviewed"),
      },
      {
        columnId: "firstEventDate",
        label: "First event",
        kind: "range",
        deriveSchema: true,
        derived: true,
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "firstEventDateFrom",
          to: "firstEventDateTo",
          presence: "firstEventDatePresenceFilter",
        },
        placeholder: "Filter by first event...",
        options: presenceOptions("Has date"),
      },
      {
        columnId: "lastEventDate",
        label: "Last event",
        kind: "range",
        deriveSchema: true,
        derived: true,
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "lastEventDateFrom",
          to: "lastEventDateTo",
          presence: "lastEventDatePresenceFilter",
        },
        placeholder: "Filter by last event...",
        options: presenceOptions("Has date"),
      },
      {
        columnId: "activityDate",
        kind: "range",
        deriveSchema: true,
        derived: true,
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "activityDateFrom",
          to: "activityDateTo",
          presence: "activityDatePresenceFilter",
        },
        placeholder: "Filter by activity date...",
        options: presenceOptions("Has date"),
      },
      {
        columnId: "shipmentStatus",
        kind: "multiselect",
        deriveSchema: true,
        schemaFromRead: true,
        derived: true,
        placeholder: "Filter by shipment status...",
        options: shipmentStatusSchema.options.map((value) => ({
          value,
          label:
            value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " "),
        })),
      },
      {
        columnId: "displayName",
        field: "search",
        urlKey: "q",
        kind: "text",
        deriveSchema: true,
        anyOf: ["name", "trackingNumber", "orderId", "notes"],
        placeholder: "Search shipments...",
      },
      {
        columnId: "purchaseId",
        kind: "idMulti",
        brandRef: { entity: "purchase" },
        deriveSchema: true,
        placeholder: "Filter purchases...",
      },
      {
        columnId: "purchaserId",
        urlKey: "purchaser",
        kind: "idMulti",
        label: "Member",
        placeholder: "Filter by member...",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
        derived: true,
        nullable: { field: "purchaserIdPresenceFilter", label: "member" },
        schemaDescription:
          "Buyer for incoming packages or seller for qualifying outgoing sales: member codes or @me. Values OR together. The presence filter's none matches shipments with no known member.",
      },
      {
        columnId: "vendorId",
        derived: "vendorId",
        nullable: { field: "vendorIdPresenceFilter", label: "vendor" },
        kind: "idMulti",
        brandRef: { entity: "vendor" },
        deriveSchema: true,
        placeholder: "Filter vendors...",
      },
      {
        columnId: "merchantGroupId",
        derived: "merchantGroupId",
        nullable: {
          field: "merchantGroupIdPresenceFilter",
          label: "merchant",
        },
        kind: "idMulti",
        brandRef: { entity: "vendor" },
        deriveSchema: true,
        label: "Merchant",
        placeholder: "Filter merchants...",
        sentinels: [
          {
            value: SHIPMENT_MULTIPLE_MERCHANTS_KEY,
            label: SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
          },
        ],
      },
      {
        columnId: "carrierId",
        kind: "idMulti",
        brandRef: { entity: "vendor" },
        deriveSchema: true,
        placeholder: "Filter carriers...",
      },
      {
        columnId: "purpose",
        kind: "multiselect",
        deriveSchema: true,
        schemaFromRead: true,
        options: shipmentPurpose.options.map((value) => ({
          value,
          label: capitalize(value),
        })),
        placeholder: "Filter purpose...",
      },
    ],
  },

  search: {
    mode: "lexical",
    inputs: [
      ...borrowedProductCoverInputs({
        paths: [
          [{ table: "ShipmentItem", from: "productId", to: "shipmentId" }],
          [
            { table: "Expense", from: "productId", to: "purchaseId" },
            { table: "Shipment", from: "purchaseId", to: "id" },
          ],
          [
            {
              table: "EntityLink",
              from: "toEntityId",
              to: "fromEntityId",
              where: { kind: "purchaseProduct" },
            },
            { table: "Shipment", from: "purchaseId", to: "id" },
          ],
        ],
      }),
    ],
  },
  capabilities: {
    backgroundResultAlert: {},
    images: {
      storage: false,
      displaySources: [
        {
          relationPath: ["purchase"],
          sourceClass: "context",
        },
        {
          relationPath: ["purchase", "products"],
          sourceClass: "catalog-reference",
        },
        {
          relationPath: ["purchase", "vendor"],
          sourceClass: "brand-mark",
        },
        {
          relationPath: ["carrier"],
          sourceClass: "brand-mark",
        },
      ],
    },
    delete: { mode: "soft", bulk: false },
    merge: false,
    lifecycle: "mutable",
    timeline: "default",
    dataQuality: {
      // Rows the stored evaluator reads beyond its own row (ADR 0021).
      inputs: [
        {
          table: "Purchase",
          match: { id: "purchaseId" },
          columns: ["deletedAt"],
        },
        { table: "ShipmentObservation", match: { shipmentId: "id" } },
        { table: "ShipmentItem", match: { shipmentId: "id" } },
        {
          table: "ShipmentItem",
          match: { expenseId: "id" },
          path: [
            { table: "ShipmentItem", from: "expenseId", to: "shipmentId" },
          ],
        },
        {
          table: "Expense",
          match: { id: "id" },
          columns: ["productQuantity", "purchaseId", "productId", "deletedAt"],
          path: [
            { table: "ShipmentItem", from: "expenseId", to: "shipmentId" },
          ],
        },
        {
          table: "Shipment",
          match: { id: "id" },
          columns: ["purchaseId", "purpose", "deletedAt"],
          path: [
            { table: "ShipmentItem", from: "shipmentId", to: "expenseId" },
            { table: "ShipmentItem", from: "expenseId", to: "shipmentId" },
          ],
        },
      ],
      displayImage: false,
      checks: [
        {
          id: "shipment_purpose",
          facet: "identity",
          tier: "polish",
          exceptions: "forbidden",
          label: "Unknown shipment purpose",
          satisfiedLabel: "Shipment purpose known",
          message: "Classify the shipment as incoming or outgoing.",
          placement: { field: "purpose" },
        },
        {
          id: "shipment_purchase_association",
          facet: "provenance",
          tier: "polish",
          exceptions: "forbidden",
          label: "Unresolved purchase association",
          satisfiedLabel: "Purchase association resolved",
          message:
            "Link a live Purchase or explicitly review the shipment as having no Purchase. A deleted Purchase does not resolve the association.",
          placement: { field: "purchaseId" },
        },
        {
          id: "shipment_tracking_progress",
          facet: "provenance",
          label: "Tracking progress",
          satisfiedLabel: "Shipment movement and delivery evidenced",
          message:
            "Missing carrier movement or explicit delivery event evidence.",
          placement: { section: "tracking" },
        },
        {
          id: "shipment_milestone_dates",
          facet: "provenance",
          tier: "polish",
          label: "Milestone dates",
          satisfiedLabel: "Milestone dates recorded",
          message:
            "Shipment movement and delivery evidence need known dates or exact timestamps.",
          placement: { section: "tracking" },
        },
        {
          id: "shipment_contents",
          facet: "provenance",
          label: "Missing parcel contents",
          satisfiedLabel: "Parcel items recorded",
          message:
            "Find item evidence for this specific parcel in a shipping email, fulfillment or tracking page. An order alone cannot establish what was in the box.",
          placement: { section: "tracking" },
        },
        {
          id: "shipment_item_integrity",
          facet: "integrity",
          kind: "defect",
          exceptions: "forbidden",
          label: "Conflicting parcel items",
          satisfiedLabel: "No parcel item conflicts",
          message:
            "Check the linked expense, product and total units across parcels against the purchase. A return is counted separately.",
          placement: { section: "tracking" },
        },
        {
          id: "shipment_chronology",
          facet: "integrity",
          kind: "defect",
          label: "Conflicting shipment chronology",
          satisfiedLabel: "Consistent shipment chronology",
          message:
            "Exact delivery reports conflict or exact shipment milestones are out of order.",
          placement: { section: "tracking" },
        },
      ],
    },
  },
  analytics: {
    measures: [
      {
        id: "count",
        label: "Shipments",
        shortLabel: "Shipments",
        domain: "shipments",
        description:
          "Shipments by activity/delivery date, optionally grouped by carrier, status, or vendor.",
        dateField: "activityDate",
        value: "count",
        defaultChart: "stacked_bar",
        countNoun: ["shipment", "shipments"],
        dimensions: [
          { groupBy: "carrier", field: "carrierId", filterId: "carrierId" },
          {
            groupBy: "shipmentStatus",
            field: "shipmentStatus",
            filterId: "shipmentStatus",
          },
          {
            groupBy: "vendor",
            field: "merchantGroupId",
            filterId: "merchantGroupId",
          },
        ],
        filters: [{ key: "carrier", filterId: "carrierId" }],
        supportsCompare: true,
      },
    ],
  },
  extensions: {
    ports: {
      reports: true,
      repository: "~/domains/shipment/server/repo/entity-repository",
    },
  },
});

export default defineEntity(
  definition,
  (r) => [
    r
      .path("email", "many", [
        { edge: "ShipmentObservation.shipmentId", direction: "incoming" },
        {
          edge: "ShipmentObservationCapture.observationId",
          direction: "incoming",
        },
        {
          edge: "ShipmentObservationCapture.captureId",
          direction: "outgoing",
        },
        { edge: "ShipmentSourceCapture.emailId", direction: "outgoing" },
      ])
      .named("tracking-emails", "Tracking evidence"),
    r
      .path("shopOrder", "many", [
        { edge: "ShipmentObservation.shipmentId", direction: "incoming" },
        {
          edge: "ShipmentObservationCapture.observationId",
          direction: "incoming",
        },
        {
          edge: "ShipmentObservationCapture.captureId",
          direction: "outgoing",
        },
        {
          edge: "ShipmentSourceCapture.shopOrderId",
          direction: "outgoing",
        },
      ])
      .named("tracking-shop-orders", "Tracking evidence"),
  ],
  readSchemas,
);
