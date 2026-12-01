import { defineEdge } from "./edges";
import { z } from "zod";
import { dateTime } from "../codec";
import { shortcodeSchema } from "../identifier-fields";
import {
  sourceOccurrenceIdentityKind,
  sourceOccurrenceClosure,
  sourceOccurrenceReviewState,
} from "../source-occurrence-fields";
import {
  sourceTransactionRecordDisposition,
  sourceTransactionRecordDispositionReason,
} from "../source-transaction-record-fields";
import { defineEntity, defineEntityModel } from "./definition";
import { readOnly, timestampField } from "./field-policy";

const enumPresentation = (values: readonly string[], quiet?: string) => ({
  display: {
    optionRole: "status" as const,
    optionColor: "neutral-status" as const,
    optionGlyph: { phosphor: "Info", sfSymbol: "info.circle" },
  },
  control: {
    kind: "select" as const,
    options: values.map((value) => ({
      value,
      label: value.replaceAll("_", " "),
      color: "neutral-status" as const,
      glyph: { phosphor: "Info", sfSymbol: "info.circle" },
      ...(value === quiet ? { quiet: true as const } : {}),
    })),
  },
});

/** @public The shortcode registry generator parses this module's `definition` and `readSchemas`. */
export const { definition, readSchemas } = defineEntityModel(
  {
    key: "sourceOccurrence",
    edges: [
      defineEdge({
        key: "SourceTransactionRecord.occurrenceId",
        from: "sourceTransactionRecord",
        to: "sourceOccurrence",
        cardinality: "one",
        inverse: {
          key: "sourceOccurrence.incoming.SourceTransactionRecord.occurrenceId",
          from: "sourceOccurrence",
          to: "sourceTransactionRecord",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "SourceTransactionRecord.occurrenceId",
          constrained: true,
        },
        ownership: {
          kind: "entity",
          entity: "sourceTransactionRecord",
        },
        fromEnd: {
          role: "reference",
          label: "target",
          description: "The referenced record.",
          liveness: {
            kind: "must-target-live",
          },
        },
        toEnd: {
          role: "history",
          label: "source observations",
          description:
            "Immutable observations keep their proven occurrence identity.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Retiring an identity never rewrites the observations that reserved it.",
          },
        },
        policies: {
          from: {
            delete: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
            merge: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
          },
          to: {
            delete: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
            merge: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
          },
        },
      }),
      defineEdge({
        key: "SourceOccurrence.supersededByOccurrenceId",
        from: "sourceOccurrence",
        to: "sourceOccurrence",
        cardinality: "one",
        inverse: {
          key: "sourceOccurrence.incoming.SourceOccurrence.supersededByOccurrenceId",
          from: "sourceOccurrence",
          to: "sourceOccurrence",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "SourceOccurrence.supersededByOccurrenceId",
          constrained: true,
        },
        ownership: {
          kind: "entity",
          entity: "sourceOccurrence",
        },
        fromEnd: {
          role: "reference",
          label: "target",
          description: "The referenced record.",
          liveness: {
            kind: "must-target-live",
          },
        },
        toEnd: {
          role: "history",
          label: "reviewed replacements",
          description:
            "An explicit replacement keeps naming its reserved target identity.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Source lifecycle history never releases or silently reassigns replacement identity.",
          },
        },
        policies: {
          from: {
            delete: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
            merge: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
          },
          to: {
            delete: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
            merge: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
          },
        },
      }),
      defineEdge({
        key: "FinancialEvidenceAlias.occurrenceId",
        from: "row:FinancialEvidenceAlias",
        to: "sourceOccurrence",
        cardinality: "one",
        inverse: {
          key: "sourceOccurrence.incoming.FinancialEvidenceAlias.occurrenceId",
          from: "sourceOccurrence",
          to: "row:FinancialEvidenceAlias",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "FinancialEvidenceAlias.occurrenceId",
          constrained: true,
        },
        ownership: {
          kind: "excluded",
          reason: "Retained financial provenance, never current ownership.",
        },
        fromEnd: {
          role: "reference",
          label: "target",
          description: "The referenced record.",
          liveness: {
            kind: "must-target-live",
          },
        },
        toEnd: {
          role: "history",
          label: "source aliases",
          description:
            "Alias provenance keeps its original proven source occurrence.",
          liveness: {
            kind: "allow-target-deleted",
            reason: "Evidence is retained through occurrence retirement.",
          },
        },
        policies: {
          from: {
            delete: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
            merge: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
          },
          to: {
            delete: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
            merge: {
              kind: "unsupported",
              reason: "This operation is not exposed for this endpoint.",
            },
          },
        },
      }),
    ],

    names: { singular: "Source occurrence", plural: "Source occurrences" },
    table: "SourceOccurrence",
    identifiers: { brand: "SourceOccurrenceId", shortcode: "SOC-" },
    route: { basePath: "source-occurrences" },
    presentation: {
      titleField: "source",
      searchFacts: ["identityKind", "lastObservedAt"],
      domain: "finance",
      nativeBrowse: false,
      description:
        "One bank-record judgment owner with source identity and decisions.",
      icons: { phosphor: "Receipt", sfSymbol: "doc.text", emoji: "🧾" },
      emptyState: {
        title: "No bank record groups",
        description:
          "Imported bank records share decisions only after source proof or explicit review.",
      },
      list: { savedViews: [], rail: [{ field: "lastObservedAt" }] },
      detail: {
        summary: [
          {
            kind: "fields",
            id: "source",
            title: "Source",
            fields: ["source"],
          },
          {
            kind: "fields",
            id: "identity-kind",
            title: "Identity kind",
            fields: ["identityKind"],
          },
          {
            kind: "fields",
            id: "review-state",
            title: "Review",
            fields: ["reviewState"],
          },
        ],
        sections: [
          {
            kind: "fields",
            id: "occurrence",
            title: "Occurrence",
            fields: [
              "id",
              "source",
              "identityKind",
              "identityScope",
              "providerIdentity",
              "physicalImportId",
              "physicalPosition",
              "currentObservationId",
              "accountId",
              "disposition",
              "dispositionReason",
              "dispositionNote",
              "supersededByOccurrenceId",
              "replacementObservationId",
              "withdrawnAt",
              "withdrawalImportId",
              "lastObservedAt",
              "acceptedTransactionId",
              "reviewState",
              "version",
              "createdAt",
              "updatedAt",
            ],
          },
        ],
      },
    },
    model: {
      fields: [
        {
          key: "id",
          kind: "identifier",
          validation: readOnly(shortcodeSchema("sourceOccurrence")),
        },
        {
          key: "shortcode",
          kind: "text",
          output: false,
          validation: readOnly(z.string()),
        },
        { key: "source", kind: "text", validation: readOnly(z.string()) },
        {
          key: "identityKind",
          kind: "enum",
          ...enumPresentation(sourceOccurrenceIdentityKind.options),
          validation: readOnly(sourceOccurrenceIdentityKind),
        },
        {
          key: "identityScope",
          kind: "text",
          validation: readOnly(z.string()),
        },
        {
          key: "providerIdentity",
          kind: "text",
          nullable: true,
          validation: readOnly(z.string().nullable()),
        },
        {
          key: "physicalImportId",
          kind: "identifier",
          nullable: true,
          reference: { entity: "transactionImport" },
          validation: readOnly(shortcodeSchema("transactionImport").nullable()),
        },
        {
          key: "physicalPosition",
          kind: "number",
          nullable: true,
          validation: readOnly(z.number().int().positive().nullable()),
        },
        {
          key: "currentObservationId",
          kind: "identifier",
          nullable: true,
          reference: { entity: "sourceTransactionRecord" },
          validation: readOnly(
            shortcodeSchema("sourceTransactionRecord").nullable(),
          ),
        },
        {
          key: "accountId",
          kind: "identifier",
          nullable: true,
          reference: { entity: "financialAccount" },
          validation: readOnly(shortcodeSchema("financialAccount").nullable()),
        },
        {
          key: "disposition",
          kind: "enum",
          ...enumPresentation(sourceTransactionRecordDisposition.options),
          validation: readOnly(sourceTransactionRecordDisposition),
        },
        {
          key: "dispositionReason",
          kind: "enum",
          nullable: true,
          ...enumPresentation(sourceTransactionRecordDispositionReason.options),
          validation: readOnly(
            sourceTransactionRecordDispositionReason.nullable(),
          ),
        },
        {
          key: "dispositionNote",
          kind: "text",
          nullable: true,
          validation: readOnly(z.string().nullable()),
        },
        {
          key: "supersededByOccurrenceId",
          kind: "identifier",
          nullable: true,
          reference: { entity: "sourceOccurrence" },
          validation: readOnly(shortcodeSchema("sourceOccurrence").nullable()),
        },
        {
          key: "replacementObservationId",
          kind: "identifier",
          nullable: true,
          reference: { entity: "sourceTransactionRecord" },
          validation: readOnly(
            shortcodeSchema("sourceTransactionRecord").nullable(),
          ),
        },
        {
          key: "withdrawnAt",
          kind: "timestamp",
          nullable: true,
          validation: readOnly(dateTime.nullable()),
        },
        {
          key: "withdrawalImportId",
          kind: "identifier",
          nullable: true,
          reference: { entity: "transactionImport" },
          validation: readOnly(shortcodeSchema("transactionImport").nullable()),
        },
        {
          key: "lastObservedAt",
          kind: "timestamp",
          validation: readOnly(dateTime),
        },
        {
          key: "acceptedTransactionId",
          kind: "identifier",
          nullable: true,
          reference: { entity: "financialTransaction" },
          validation: readOnly(
            shortcodeSchema("financialTransaction").nullable(),
          ),
        },
        {
          key: "reviewState",
          kind: "enum",
          ...enumPresentation(sourceOccurrenceReviewState.options, "ready"),
          validation: readOnly(sourceOccurrenceReviewState),
        },
        {
          key: "version",
          kind: "number",
          validation: readOnly(z.number().int().positive()),
        },
        {
          key: "identityProof",
          kind: "json",
          output: false,
          validation: readOnly(z.json()),
        },
        {
          key: "closure",
          kind: "json",
          provenance: {
            kind: "relation",
            sources: [
              { label: "Occurrence evidence and accepted financial graph" },
            ],
          },
          display: { list: false },
          validation: readOnly(sourceOccurrenceClosure.optional()),
        },
        timestampField("createdAt"),
        timestampField("updatedAt"),
        {
          key: "deletedAt",
          kind: "timestamp",
          nullable: true,
          output: false,
          validation: readOnly(dateTime.nullable()),
        },
      ],
      storage: [
        { key: "id", specialized: "primary-key:SourceOccurrenceId" },
        { key: "shortcode", specialized: "shortcode" },
        {
          key: "source",
          reference: "externalSource",
          referenceOptions: { column: "slug", onUpdate: "cascade" },
        },
        "identityKind",
        "identityScope",
        "providerIdentity",
        "physicalImportId",
        "physicalPosition",
        "currentObservationId",
        "accountId",
        { key: "disposition", defaultValue: "open" },
        "dispositionReason",
        "dispositionNote",
        "supersededByOccurrenceId",
        "replacementObservationId",
        "withdrawnAt",
        "withdrawalImportId",
        { key: "lastObservedAt", defaultOverride: "now" },
        "acceptedTransactionId",
        { key: "reviewState", defaultValue: "ready" },
        { key: "version", defaultValue: 1 },
        "identityProof",
        "createdAt",
        { key: "updatedAt", specialized: "updated-at" },
        "deletedAt",
      ],
      sort: { fields: ["lastObservedAt", "createdAt", "source"] },
    },
    fields: { create: null, update: null },
    storage: {
      indexes: [
        {
          name: "SourceOccurrence_provider_key",
          unique: true,
          on: ["source", "identityScope", "providerIdentity"],
          where: "{identityKind} = 'provider'",
        },
        {
          name: "SourceOccurrence_position_key",
          unique: true,
          on: ["physicalImportId", "physicalPosition"],
          where: "{identityKind} = 'positioned'",
        },
        {
          name: "SourceOccurrence_account_review_idx",
          on: ["accountId", "reviewState", "lastObservedAt"],
        },
        {
          name: "SourceOccurrence_source_review_idx",
          on: ["source", "reviewState"],
        },
      ],
      foreignKeys: [
        {
          name: "SourceOccurrence_head_membership_fk",
          columns: ["currentObservationId", "id"],
          table: "sourceTransactionRecord",
          references: ["id", "occurrenceId"],
        },
        {
          name: "SourceOccurrence_replacement_membership_fk",
          columns: ["replacementObservationId", "supersededByOccurrenceId"],
          table: "sourceTransactionRecord",
          references: ["id", "occurrenceId"],
        },
      ],
      checks: [
        { column: "identityKind" },
        { column: "reviewState" },
        { column: "disposition" },
        { column: "dispositionReason", nullClause: true },
        {
          name: "SourceOccurrence_identity_check",
          sql: "({identityKind} = 'provider' AND {providerIdentity} IS NOT NULL AND {physicalImportId} IS NULL AND {physicalPosition} IS NULL) OR ({identityKind} = 'positioned' AND {providerIdentity} IS NULL AND {physicalImportId} IS NOT NULL AND {physicalPosition} > 0) OR ({identityKind} IN ('reviewed', 'legacy') AND {providerIdentity} IS NULL AND {physicalImportId} IS NULL AND {physicalPosition} IS NULL)",
        },
        { name: "SourceOccurrence_version_check", sql: "{version} > 0" },
        {
          name: "SourceOccurrence_supersession_check",
          sql: "{supersededByOccurrenceId} IS NULL OR {supersededByOccurrenceId} <> {id}",
        },
        {
          name: "SourceOccurrence_disposition_state_check",
          sql: "({disposition} = 'open' AND {dispositionReason} IS NULL AND {dispositionNote} IS NULL) OR ({disposition} = 'ignored' AND {dispositionReason} IS NOT NULL AND {dispositionNote} IS NOT NULL)",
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
          columnId: "physicalImportId",
          label: "Physical import",
          kind: "idMulti",
          deriveSchema: true,
          brandRef: { entity: "transactionImport" },
          placeholder: "Filter by physical import...",
        },
        {
          columnId: "currentObservationId",
          label: "Current observation",
          kind: "idMulti",
          deriveSchema: true,
          brandRef: { entity: "sourceTransactionRecord" },
          placeholder: "Filter by current observation...",
        },
        {
          columnId: "identityKind",
          kind: "multiselect",
          deriveSchema: true,
          placeholder: "Filter by identity kind...",
        },
        {
          columnId: "disposition",
          kind: "multiselect",
          deriveSchema: true,
          placeholder: "Filter by disposition...",
        },
        {
          columnId: "dispositionReason",
          kind: "multiselect",
          deriveSchema: true,
          placeholder: "Filter by disposition reason...",
        },
        {
          columnId: "replacementObservationId",
          kind: "idMulti",
          deriveSchema: true,
          brandRef: { entity: "sourceTransactionRecord" },
          placeholder: "Filter by replacement observation...",
        },
        {
          columnId: "withdrawalImportId",
          kind: "idMulti",
          deriveSchema: true,
          brandRef: { entity: "transactionImport" },
          placeholder: "Filter by withdrawal import...",
        },
        {
          columnId: "source",
          kind: "text",
          deriveSchema: true,
          anyOf: ["source"],
          placeholder: "Filter source...",
        },
        {
          columnId: "reviewState",
          kind: "multiselect",
          deriveSchema: true,
          stored: true,
          placeholder: "Filter source state...",
        },
        {
          columnId: "supersededByOccurrenceId",
          kind: "idMulti",
          brandRef: { entity: "sourceOccurrence" },
          deriveSchema: true,
          placeholder: "Filter replacement group...",
        },
        {
          columnId: "withdrawnAt",
          label: "Withdrawn",
          kind: "range",
          deriveSchema: true,
          stored: true,
          wire: {
            kind: "range",
            from: "withdrawnAtFrom",
            to: "withdrawnAtTo",
            presence: "withdrawnAtPresenceFilter",
          },
          placeholder: "Filter by withdrawal time...",
          options: [
            { value: "has", label: "Withdrawn", meta: true },
            { value: "none", label: "(none)", meta: true },
          ],
        },
        {
          columnId: "lastObservedAt",
          label: "Last observed",
          kind: "range",
          deriveSchema: true,
          stored: true,
          placeholder: "Filter by last observation...",
        },
      ],
    },
    search: false,
    extensions: {
      ports: {
        repository: {
          module:
            "~/server/domains/transaction-import/repo/source-occurrence-read",
          export: "sourceOccurrenceRepository",
        },
      },
    },
  },
  (base) => ({
    output: base,
    list: base,
    // Snapshot bundles are requested through a bounded selected list, never an ordinary get.
    detail: base.omit({ closure: true }),
  }),
);

export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
        r
          .field("physicalImportId")
          .named("physicalImport", "Original physical collection"),
        "transactionImport.source-occurrences",
      ),
      r.declare(
        r
          .field("currentObservationId")
          .named("currentObservation", "Current observation"),
        "sourceTransactionRecord.source-occurrences",
      ),
      r.declare(
        r.field("accountId").named("account", "Resolved account"),
        "financialAccount.source-occurrences",
      ),
      r.declare(
        r
          .field("supersededByOccurrenceId")
          .named("replacementOccurrence", "Replacement occurrence"),
        "sourceOccurrence.source-occurrences",
      ),
      r.declare(
        r
          .field("replacementObservationId")
          .named("replacementObservation", "Reviewed replacement observation", {
            inverseOmit:
              "The source observation reaches its reserved occurrence; replacement evidence is read on that owner.",
          }),
        "sourceTransactionRecord.sourceOccurrence.replacementObservation",
      ),
      r.declare(
        r
          .field("withdrawalImportId")
          .named("withdrawalProof", "Withdrawal proof", {
            inverseOmit:
              "A collection reaches source identities through its original physical relation and observation memberships.",
          }),
        "transactionImport.sourceOccurrence.withdrawalProof",
      ),
      r.declare(
        r
          .field("acceptedTransactionId")
          .named("acceptedTransaction", "Accepted transaction"),
        "financialTransaction.source-occurrences",
      ),
    ],
  }),
  readSchemas,
);
