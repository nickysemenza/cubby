import { defineChildTable } from "../entity-definitions/child-definition.js";

export const shipmentChildren = [
  defineChildTable({
    name: "ShipmentSourceCapture",
    exportName: "shipmentSourceCapture",
    columns: [
      {
        key: "id",
        kind: "uuid",
        primaryKey: true,
        default: { sql: "gen_random_uuid()" },
      },
      { key: "sourceKey", kind: "text", notNull: true },
      { key: "checksum", kind: "text", notNull: true },
      { key: "originalContent", kind: "jsonb", type: "RetainedMailContent" },
      {
        key: "source",
        kind: "jsonb",
        notNull: true,
        type: "ShipmentEvidenceSource",
      },
      {
        key: "emailId",
        kind: "uuid",
        reference: { table: "email", column: "id" },
      },
      {
        key: "actorUserId",
        kind: "text",
        notNull: true,
        reference: { table: "user", column: "id" },
      },
      {
        key: "createdAt",
        kind: "timestamp",
        notNull: true,
        default: { now: true },
      },
    ],
    types: [
      {
        module: "@cubby/schemas/shipment-evidence",
        exports: ["ShipmentEvidenceSource"],
      },
      {
        module: "@cubby/schemas/mailbox-research",
        exports: ["RetainedMailContent"],
      },
    ],
    indexes: [
      {
        name: "ShipmentSourceCapture_source_checksum_key",
        unique: true,
        on: ["sourceKey", "checksum"],
      },
      {
        // Must match captureText in carrier-evidence.ts. Shipment writes search
        // this text while holding the shipment-evidence-intake lock.
        name: "ShipmentSourceCapture_text_gin_idx",
        using: "gin",
        fastupdate: false,
        on: [
          {
            sql: "(upper(regexp_replace(coalesce({originalContent}->>'bodyText', '') || ' ' || coalesce({originalContent}->>'bodyHtml', '') || ' ' || coalesce({source}->>'content', '') || ' ' || coalesce({source}->>'url', ''), '[[:space:]]', '', 'g'))) gin_trgm_ops",
          },
        ],
      },
    ],
  }),
  defineChildTable({
    name: "ShipmentObservation",
    exportName: "shipmentObservation",
    columns: [
      {
        key: "id",
        kind: "uuid",
        primaryKey: true,
        default: { sql: "gen_random_uuid()" },
      },
      {
        key: "kind",
        kind: "text",
        notNull: true,
        values: ["package", "header", "event", "support"],
      },
      // Public receipts are scoped by kind. A retained receipt may coincide with a kernel fact UUID.
      { key: "originalId", kind: "uuid" },
      {
        key: "receiptId",
        kind: "uuid",
        notNull: true,
        generated: "coalesce({originalId}, {id})",
      },
      {
        key: "shipmentId",
        kind: "uuid",
        type: "ShipmentId",
        reference: { table: "shipment", column: "id" },
      },
      {
        key: "packageShipmentId",
        kind: "uuid",
        type: "ShipmentId",
        reference: { table: "shipment", column: "id" },
      },
      { key: "sourceKey", kind: "text" },
      { key: "packageKey", kind: "text" },
      { key: "scopeKey", kind: "text" },
      { key: "actorUserId", kind: "text" },
      { key: "values", kind: "jsonb", type: "KernelJson" },
      { key: "manual", kind: "boolean", notNull: true, default: false },
      {
        key: "createdAt",
        kind: "timestamp",
        notNull: true,
        default: { now: true },
      },
      {
        key: "sourceCaptureId",
        kind: "uuid",
        reference: { table: "shipmentSourceCapture", column: "id" },
      },
      { key: "sourcePackageId", kind: "uuid" },
      { key: "sourceEventKey", kind: "text" },
      { key: "occurrenceKey", kind: "text" },
      { key: "fingerprint", kind: "text" },
      { key: "memberReviewed", kind: "boolean", notNull: true, default: false },
      { key: "event", kind: "jsonb", type: "ShipmentObservationInput" },
      { key: "firstSeenAt", kind: "timestamp" },
      { key: "lastSeenAt", kind: "timestamp" },
      { key: "supersededById", kind: "uuid" },
      { key: "observationId", kind: "uuid" },
      {
        key: "captureId",
        kind: "uuid",
        reference: { table: "shipmentSourceCapture", column: "id" },
      },
      { key: "eventKind", kind: "text", generated: "'event'::text" },
      { key: "packageKind", kind: "text", generated: "'package'::text" },
    ],
    types: [
      { module: "@cubby/schemas/identifiers", exports: ["ShipmentId"] },
      { module: "@cubby/schemas/kernel/machinery", exports: ["KernelJson"] },
      {
        module: "@cubby/schemas/shipment-evidence",
        exports: ["ShipmentObservationInput"],
      },
    ],
    indexes: [
      {
        name: "ShipmentObservation_id_kind_key",
        unique: true,
        on: ["id", "kind"],
      },
      {
        name: "ShipmentObservation_receipt_kind_key",
        unique: true,
        on: ["receiptId", "kind"],
      },
      {
        name: "ShipmentObservation_package_key",
        unique: true,
        on: ["sourceKey", "packageKey"],
        where: "{kind} = 'package'",
      },
      {
        name: "ShipmentObservation_support_key",
        unique: true,
        on: ["observationId", "captureId"],
      },
      {
        name: "ShipmentObservation_package_shipment_idx",
        on: ["packageShipmentId"],
        where: "{packageShipmentId} IS NOT NULL",
      },
      {
        name: "ShipmentObservation_shipment_idx",
        on: ["shipmentId"],
        where: "{shipmentId} IS NOT NULL",
      },
      {
        name: "ShipmentObservation_source_fingerprint_idx",
        on: ["shipmentId", "sourceKey", "fingerprint"],
        where: "{kind} = 'event'",
      },
      {
        name: "ShipmentObservation_scope_idx",
        on: ["scopeKey", "createdAt"],
        where: "{kind} = 'header'",
      },
    ],
    foreignKeys: [
      {
        name: "ShipmentObservation_package_fk",
        columns: ["sourcePackageId", "packageKind"],
        table: "shipmentObservation",
        references: ["receiptId", "kind"],
      },
      {
        name: "ShipmentObservation_support_event_fk",
        columns: ["observationId", "eventKind"],
        table: "shipmentObservation",
        references: ["id", "kind"],
      },
      {
        name: "ShipmentObservation_successor_fk",
        columns: ["supersededById", "eventKind"],
        table: "shipmentObservation",
        references: ["receiptId", "kind"],
      },
    ],
    checks: [
      {
        name: "ShipmentObservation_kind_shape",
        sql: `
        {kind} IN ('package', 'header', 'event', 'support')
        AND ({packageShipmentId} IS NOT NULL) = ({kind} = 'package')
        AND ({scopeKey} IS NOT NULL) = ({kind} = 'header')
        AND ({values} IS NOT NULL) = ({kind} = 'header')
        AND ({kind} = 'header' OR ({actorUserId} IS NULL AND NOT {manual}))
        AND ({sourceKey} IS NOT NULL) = ({kind} <> 'support')
        AND ({packageKey} IS NOT NULL) = ({kind} IN ('package', 'header'))
        AND ({shipmentId} IS NOT NULL) = ({kind} = 'event')
        AND ({sourceCaptureId} IS NOT NULL) = ({kind} = 'event')
        AND ({sourcePackageId} IS NOT NULL) = ({kind} = 'event')
        AND ({event} IS NOT NULL) = ({kind} = 'event')
        AND ({occurrenceKey} IS NOT NULL) = ({kind} = 'event')
        AND ({fingerprint} IS NOT NULL) = ({kind} = 'event')
        AND ({kind} = 'event' OR ({supersededById} IS NULL AND {sourceEventKey} IS NULL AND NOT {memberReviewed}))
        AND ({firstSeenAt} IS NOT NULL) = ({kind} IN ('event', 'support'))
        AND ({lastSeenAt} IS NOT NULL) = ({kind} IN ('event', 'support'))
        AND ({observationId} IS NOT NULL) = ({kind} = 'support')
        AND ({captureId} IS NOT NULL) = ({kind} = 'support')
      `,
      },
    ],
  }),
];
