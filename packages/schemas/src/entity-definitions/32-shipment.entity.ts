import { booleanOptions, presenceOptions } from "./filter-helpers";
import { fkEdge } from "./edges";
import { readField, readOnly, timestampField } from "./field-policy";
import type { ColorToken, EnumIcon } from "@cubby/shared/enum-palette";
import { capitalize } from "@cubby/shared/text-case";
import { z } from "zod";
import { shortcodeSchema } from "../identifier-fields";
import {
  type ShipmentPurpose,
  shipmentExtraTrackingNumberRemovals,
  shipmentExtraTrackingNumbers,
  shipmentPurpose,
  shipmentEventSummarySchema,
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
    glyph: { phosphor: "TrayArrowDown", sfSymbol: "tray.and.arrow.down" },
  },
  outgoing: {
    color: "category-4",
    glyph: { phosphor: "TrayArrowUp", sfSymbol: "tray.and.arrow.up" },
  },
  return: {
    color: "category-6",
    glyph: {
      phosphor: "ArrowUUpLeft",
      sfSymbol: "arrow.uturn.left",
    },
  },
  unknown: {
    color: "neutral-status",
    glyph: { phosphor: "Question", sfSymbol: "questionmark.circle" },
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
          reason:
            "A retired package keeps its source observations; package merging is unsupported.",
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
          reason:
            "A retired package's binding stops replay recreating it; package merging is unsupported.",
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
    icons: { phosphor: "Package", sfSymbol: "shippingbox", emoji: "📦" },
    list: {
      rail: [{ field: "lastEventDate" }],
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
          fields: ["expectedDeliveryDate"],
        },
        {
          kind: "fields",
          id: "delivery-window",
          title: "Delivery window",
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
            "expectedDeliveryDate",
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
    grouping: ["purchaseAssociationReviewed"],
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
        audit: true,
        display: { list: false },
      }),
      {
        audit: true,
        key: "purchaseId",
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
        audit: true,
        key: "carrierId",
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
        output: false,
        display: {},
      }),
      {
        audit: true,
        key: "trackingNumber",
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
        label: "Expected delivery",
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        display: {
          columnGroup: "Tracking",
          columnLabel: "Expected",
          format: "plainDate",
          preview: true,
        },
      }),
      readField("expectedDeliveryWindow", "text", z.string().nullable(), {
        nullable: true,
        label: "Delivery window",
        provenance: {
          kind: "derived",
          sources: [{ label: "Tracking events" }],
        },
        display: {
          list: false,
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
    storage: [
      { key: "id", specialized: "primary-key:ShipmentId" },
      { key: "shortcode", specialized: "shortcode" },
      "name",
      "purchaseId",
      "orderId",
      { key: "purchaseAssociationReviewed", defaultValue: false },
      "carrierId",
      "trackingNumber",
      {
        key: "extraTrackingNumbers",
        defaultOverride: "generated",
        defaultSql: "'[]'::jsonb",
        type: {
          module: "@cubby/schemas/shipment-fields",
          export: "ShipmentExtraTrackingNumber",
          array: true,
        },
      },
      { key: "purpose", defaultValue: "unknown" },
      "notes",
      "createdAt",
      { key: "updatedAt", specialized: "updated-at" },
      "deletedAt",
    ],

    derived: {
      vendorId: { via: "purchase.vendor" },
      firstEventDate: {
        type: "date",
        fromResult: { key: "eventSummary", path: ["firstEventDate"] },
      },
      lastEventDate: {
        type: "date",
        fromResult: { key: "eventSummary", path: ["lastEventDate"] },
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
          { table: "Shipment", match: { id: "id" }, columns: ["deletedAt"] },
          {
            table: "ShipmentObservation",
            match: { shipmentId: "id" },
            columns: ["event", "supersededById", "shipmentId"],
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
    indexes: [{ on: ["purchaseId"] }, { on: ["carrierId", "trackingNumber"] }],
    checks: [{ column: "purpose" }],
  },
  filters: {
    audit: true,
    schema: {
      module: "@cubby/schemas/shipment",
      export: "shipmentFilterFields",
    },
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
        columnId: "vendorId",
        derived: "vendorId",
        kind: "idMulti",
        brandRef: { entity: "vendor" },
        deriveSchema: true,
        placeholder: "Filter vendors...",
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

  search: "lexical",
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
      ],
      displayImage: false,
      checks: [
        {
          id: "shipment_purpose",
          facet: "identity",
          scoring: "unscored",
          exceptions: "forbidden",
          label: "Unknown shipment purpose",
          satisfiedLabel: "Shipment purpose known",
          message: "Classify the shipment as incoming or outgoing.",
          placement: { field: "purpose" },
        },
        {
          id: "shipment_purchase_association",
          facet: "provenance",
          scoring: "unscored",
          exceptions: "forbidden",
          label: "Unresolved purchase association",
          satisfiedLabel: "Purchase association resolved",
          message:
            "Link a live Purchase or explicitly review the shipment as having no Purchase. A deleted Purchase does not resolve the association.",
          placement: { field: "purchaseId" },
        },
        {
          id: "shipment_events",
          facet: "provenance",
          label: "Limited event history",
          satisfiedLabel: "Multiple distinct events",
          message:
            "Fewer than two distinct current tracking events are retained.",
          placement: { field: "eventCount" },
        },
        {
          id: "shipment_shipped",
          facet: "provenance",
          label: "Shipment not evidenced",
          satisfiedLabel: "Shipment evidenced",
          message:
            "No carrier possession or movement event is retained. A label alone does not establish shipment.",
          placement: { section: "tracking" },
        },
        {
          id: "shipment_delivered",
          facet: "provenance",
          label: "Delivery not yet evidenced",
          satisfiedLabel: "Delivery evidenced",
          message: "No explicit delivered event is retained.",
          placement: { section: "tracking" },
        },
        {
          id: "shipment_span",
          facet: "provenance",
          label: "Limited event span",
          satisfiedLabel: "Event span exceeds one day",
          message:
            "The dated event span must be strictly greater than one day.",
          placement: { field: "eventSpanHours" },
        },
        {
          id: "shipment_dates",
          facet: "provenance",
          label: "Missing milestone dates",
          satisfiedLabel: "Milestone dates recorded",
          message:
            "Shipment and delivery evidence need known dates or exact timestamps.",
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
  extensions: {
    ports: {
      reports: {
        module: "~/server/domains/shipment/repo/report-bindings",
        export: "reportBindings",
      },
      repository: {
        module: "~/server/domains/shipment/repo/entity-repository",
        export: "shipmentRepository",
      },
    },
  },
});

export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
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
        "email.shipment.tracking-emails",
      ),
      r.declare(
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
        "shopOrder.shipment.tracking-shop-orders",
      ),
      r.declare(
        r.field("purchaseId").named("purchase", "Purchase"),
        "purchase.shipments",
      ),
      r.declare(
        r.field("carrierId").named("carrier", "Carrier"),
        "vendor.shipments",
      ),
    ],
  }),
  readSchemas,
);

export { definition };
