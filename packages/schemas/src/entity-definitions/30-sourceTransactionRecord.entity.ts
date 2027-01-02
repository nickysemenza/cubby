import { presenceOptions } from "./filter-helpers";
import { fkEdge } from "./edges";
import { borrowedProductCoverInputs } from "./image-description-inputs";
import {
  sourceIdentityResolution,
  sourceOccurrenceIdentityKind,
  sourceOccurrenceReviewState,
} from "../source-occurrence-fields";
import { labelField } from "./label-field";
import { readField, readOnly, timestampField } from "./field-policy";
import { capitalize } from "@cubby/schemas/values/text-case";
import { z } from "zod";
import { dateTime } from "../codec";
import { defineEntity } from "./definition.js";
import { plainDate } from "../base-entity";
import { shortcodeSchema } from "../identifier-fields";
import { merchantVendorInference } from "../financial-transaction-fields";
import {
  sourceTransactionRecordDisposition,
  sourceTransactionRecordDispositionReason,
  sourceTransactionRecordProviderStatus,
  sourceTransactionRecordMatchState,
} from "../source-transaction-record-fields";
const decisionNoteField = <const Key extends string>(
  key: Key,
  column?: true,
) => ({
  key,
  ...(column ? { column } : {}),
  provenance: {
    kind: "relation" as const,
    sources: [{ label: "Current bank-record group decision" }],
  },
  display: { list: false as const },
  control: { kind: "textarea" as const },
  validation: {
    read: z.string().nullable(),
    create: null,
    update: z.string().nullable().optional(),
  },
});

const enumPresentation = (
  values: readonly string[],
  options?:
    | string
    | {
        quiet?: string;
        columnGroup?: string;
        mobile?: { slot: "meta"; priority: number };
        listHidden?: boolean;
        listOrder?: number;
      },
) => {
  const { quiet, columnGroup, mobile, listHidden, listOrder } =
    typeof options === "string" ? { quiet: options } : (options ?? {});
  return {
    display: {
      ...(mobile ? { mobile } : {}),
      ...(columnGroup ? { columnGroup } : {}),
      ...(listHidden ? { listHidden } : {}),
      ...(listOrder !== undefined ? { listOrder } : {}),
      optionRole: "status" as const,
      optionColor: "neutral-status" as const,
      optionGlyph: "info" as const,
    },
    control: {
      kind: "select" as const,
      options: values.map((value) => ({
        value,
        label: capitalize(value.replaceAll("_", " ")),
        color: "neutral-status" as const,
        glyph: "info" as const,
        ...(value === quiet ? { quiet: true as const } : {}),
      })),
    },
  };
};

const reviewStatePresentation = enumPresentation(
  sourceOccurrenceReviewState.options,
  "ready",
);

export default defineEntity(
  {
    key: "sourceTransactionRecord",
    edges: [
      fkEdge({
        column: "Meal.sourceTransactionRecordId",
        from: "meal",
        toEnd: {
          role: "history",
          label: "meals",
          description: "Meals linked to this card charge.",
        },
        order: 7,
        onDelete: {
          code: "block-live-meals",
          effect: "block",
          description: "Unlink live meals before deleting this card charge.",
        },
      }),
      fkEdge({
        column: "SourceTransactionRecord.eventId",
        from: "sourceTransactionRecord",
        toEnd: {
          role: "history",
          label: "source observations",
          description:
            "Immutable observations keep their proven event identity.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Retiring an identity never rewrites the observations that reserved it.",
          },
        },
        order: 0,
        onDelete: {
          code: "retain-event-membership",
          effect: "preserve",
          description:
            "Event membership evidence remains reserved through an observation tombstone.",
        },
      }),
      fkEdge({
        column: "SourceTransactionRecord.currentObservationId",
        from: "sourceTransactionRecord",
        toEnd: {
          role: "history",
          label: "event frontier",
          description:
            "Retain the selected frontier after observation deletion; never promote an older version.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "A tombstoned frontier reserves source identity without authorizing automatic money.",
          },
        },
        order: 1,
        onDelete: {
          code: "retain-occurrence-head",
          effect: "preserve",
          description:
            "Event head evidence remains reserved through an observation tombstone.",
          before: {
            module:
              "~/domains/transaction-import/server/repo/source-transaction-record-lifecycle",
            export: "assertSourceTransactionRecordDeletionAllowed",
          },
          beforeLock: {
            module:
              "~/domains/transaction-import/server/repo/source-transaction-record-lifecycle",
            export: "lockSourceObservationRemoval",
          },
        },
      }),
      fkEdge({
        column: "SourceTransactionRecord.supersededByEventId",
        from: "sourceTransactionRecord",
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
        order: 2,
        onDelete: {
          code: "retain-replacement-event",
          effect: "preserve",
          description:
            "Source lifecycle history keeps naming its reserved target identity.",
        },
      }),
      fkEdge({
        column: "SourceTransactionRecord.replacementObservationId",
        from: "sourceTransactionRecord",
        toEnd: {
          role: "history",
          label: "replacement proof",
          description:
            "The exact reviewed replacement observation remains explainable.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "The deletion hook protects live replacement decisions while history remains retained.",
          },
        },
        order: 3,
        onDelete: {
          code: "retain-replacement-proof",
          effect: "block",
          description:
            "A live explicit replacement decision requires its exact observation evidence.",
        },
      }),
      fkEdge({
        column: "FinancialEvidenceAlias.observationId",
        from: "row:FinancialEvidenceAlias",
        ownership: {
          kind: "excluded",
          reason: "Retained financial provenance, never current ownership.",
        },
        toEnd: {
          role: "history",
          label: "retained evidence aliases",
          description:
            "Original aliases remain explainable through observation tombstones.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Alias evidence is retained, never a live accepted-owner lookup.",
          },
        },
        order: 4,
        onDelete: {
          code: "retain-source-aliases",
          effect: "preserve",
          description:
            "Original aliases remain explainable through observation tombstones.",
        },
      }),
      fkEdge({
        column: "FinancialEvidenceAlias.eventId",
        from: "row:FinancialEvidenceAlias",
        ownership: {
          kind: "excluded",
          reason: "Retained financial provenance, never current ownership.",
        },
        toEnd: {
          role: "history",
          label: "source event aliases",
          description:
            "Alias provenance keeps its original proven source event.",
          liveness: {
            kind: "allow-target-deleted",
            reason: "Evidence is retained through event retirement.",
          },
        },
        order: 5,
        onDelete: {
          code: "retain-event-aliases",
          effect: "preserve",
          description:
            "Alias provenance keeps its original proven source event.",
        },
      }),
      fkEdge({
        column: "TransactionImportRecord.statementRowId",
        from: "row:TransactionImportRecord",
        ownership: {
          kind: "column",
          column: "TransactionImportRecord.importId",
        },
        toEnd: {
          role: "history",
          label: "import memberships",
          description:
            "The imports that received this immutable source observation.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Intake history retains the original record identity through deletion.",
          },
        },
        order: 6,
        onDelete: {
          code: "retain-import-membership",
          effect: "preserve",
          description: "Imports retain original and subsequent memberships.",
        },
      }),
    ],

    names: "Source transaction record",
    presentation: {
      searchFacts: ["statementDate", "amount"],
      titleField: "displayName",
      domain: "finance",
      description: "One retained version of a source-reported transaction.",
      // Retained source versions; members review the reconciled transactions.
      nativeBrowse: false,
      emptyState: {
        title: "No source transaction records yet",
        description: "Record financial evidence through the intake workflow.",
      },
      list: {
        embeddedColumns: [
          "statementDate",
          "amount",
          "accountId",
          "source",
          "matchState",
          "transactionId",
        ],
        rail: [{ field: "amount", sub: "statementDate" }],
        savedViews: [
          {
            id: "unmatched",
            label: "Unmatched",
            description: "Source records without accepted transaction evidence",
            filters: [{ id: "matchState", value: ["unmatched"] }],
          },
          {
            id: "superseded",
            label: "Superseded",
            description: "Records explicitly superseded during reconciliation",
            filters: [{ id: "matchState", value: ["superseded"] }],
          },
        ],
      },
      sections: [
        {
          kind: "facts",
          id: "reported",
          title: "As reported",
          weight: "answer",
          fields: [
            "source",
            "statementDate",
            "merchant",
            "rawDescription",
            "sourceCategory",
            "accountDescriptor",
            "providerAmount",
            "providerStatus",
            "providerNotes",
            "vendorInference",
          ],
        },
        {
          kind: "relation",
          id: "imports",
          title: "Imports",
          relation: "imports",
          filter: { descriptor: "sourceTransactionRecordId" },
        },
        {
          kind: "facts",
          id: "identity",
          title: "Identity and history",
          weight: "evidence",
          fields: [
            "version",
            "current",
            "lastObservedAt",
            "eventId",
            "batchId",
            "rowPosition",
            "withdrawnAt",
            "withdrawalImportId",
            "externalId",
            "providerTransactionId",
            "legacyExternalId",
            "chargeKey",
            "providerAccountId",
            "factFingerprint",
            "importFingerprint",
            "historicalTransactionIds",
            "providerData",
          ],
        },
        {
          kind: "figures",
          id: "amount",
          title: "Amount",
          figures: [{ title: "Amount", show: "field:amount" }],
        },
        {
          kind: "facts",
          id: "notes",
          title: "Notes",
          weight: "content",
          fields: ["dispositionNote", "notes"],
        },
        {
          kind: "facts",
          id: "reconciliation",
          title: "Reconciliation",
          fields: [
            "matchState",
            "transactionId",
            "accountId",
            "reviewState",
            "disposition",
            "dispositionReason",
            "supersededByRowId",
          ],
        },
      ],
      sameOutput: [
        ["field:accountId", "relation:account"],
        [
          "field:transactionId",
          "relation:transactions",
          "relation:acceptedTransaction",
        ],
        [
          "field:supersededByRowId",
          "field:supersededBy",
          "relation:supersededByRecord",
        ],
        ["field:withdrawalImportId", "relation:withdrawalProof"],
        // The file a row came from is one of the imports that list it.
        ["relation:imports", "relation:physicalImport"],
      ],
      leftOut: [
        {
          output: "timeline",
          surfaces: ["page", "inspector", "native"],
          reason:
            "One event on the source date, which the facts already state.",
        },
      ],
      detail: {
        omitRelations: {
          "source-transaction-records":
            "Self-referencing event/replacement edges are internal storage links; observations are grouped via eventId and supersededByRowId.",
        },
      },
      edit: {
        sections: [
          {
            id: "judgments",
            title: "Reconciliation",
            fields: [
              "accountId",
              "disposition",
              "dispositionNote",
              "dispositionReason",
              "supersededByRowId",
            ],
          },
          { id: "notes", title: "Notes", fields: ["notes"] },
        ],
      },
    },
    model: {
      fields: [
        {
          key: "identityResolution",
          kind: "json",
          output: false,
          audit: false,
          validation: {
            read: null,
            create: null,
            update: sourceIdentityResolution.optional(),
          },
        },
        readField("eventId", shortcodeSchema("sourceTransactionRecord"), {
          column: true,
          reference: { entity: "sourceTransactionRecord" },
          display: { list: false },
        }),
        {
          key: "identityKind",
          column: true,
          output: false,
          ...enumPresentation(sourceOccurrenceIdentityKind.options),
          validation: readOnly(sourceOccurrenceIdentityKind.nullable()),
        },
        readField("identityScope", z.string().nullable(), {
          column: true,
          output: false,
        }),
        readField("providerIdentity", z.string().nullable(), {
          column: true,
          output: false,
        }),
        readField(
          "physicalImportId",
          shortcodeSchema("transactionImport").nullable(),
          {
            column: true,
            output: false,
            reference: { entity: "transactionImport" },
          },
        ),
        readField("physicalPosition", z.number().int().positive().nullable(), {
          column: true,
          output: false,
        }),
        readField(
          "currentObservationId",
          shortcodeSchema("sourceTransactionRecord").nullable(),
          {
            column: true,
            output: false,
            reference: { entity: "sourceTransactionRecord" },
          },
        ),
        readField(
          "supersededByEventId",
          shortcodeSchema("sourceTransactionRecord").nullable(),
          {
            column: true,
            output: false,
            reference: { entity: "sourceTransactionRecord" },
          },
        ),
        readField(
          "replacementObservationId",
          shortcodeSchema("sourceTransactionRecord").nullable(),
          {
            column: true,
            output: false,
            reference: { entity: "sourceTransactionRecord" },
          },
        ),
        readField(
          "acceptedTransactionId",
          shortcodeSchema("financialTransaction").nullable(),
          {
            column: true,
            output: false,
            reference: { entity: "financialTransaction" },
          },
        ),
        {
          key: "reviewState",
          column: { defaultValue: "ready" },
          ...reviewStatePresentation,
          display: { ...reviewStatePresentation.display, list: false },
          validation: readOnly(sourceOccurrenceReviewState),
        },
        readField("version", z.number().int().positive(), {
          column: { defaultValue: 1 },
          display: { list: false },
        }),
        readField("identityProof", z.json().nullable(), {
          column: true,
          output: false,
        }),
        readField("retiredAt", dateTime.nullable(), {
          column: true,
          output: false,
        }),
        readField("factFingerprint", z.string(), {
          column: true,
          display: { list: false },
        }),
        readField("id", shortcodeSchema("sourceTransactionRecord"), {
          kind: "identifier",
          display: { detail: false, list: false },
        }),
        readField("displayName", z.string().min(1), {
          provenance: "Source description, merchant and account",
          display: { list: false },
        }),
        readField("batchId", shortcodeSchema("transactionImport"), {
          audit: true,
          column: true,
          label: "First import",
          reference: { entity: "transactionImport" },
          display: { columnGroup: "Source", listHidden: true },
        }),
        readField("source", z.string(), {
          column: {
            reference: "externalSource",
            referenceOptions: { column: "slug", onUpdate: "cascade" },
          },
          audit: true,
          display: {
            columnGroup: "Source",
            labelPath: "sourceLabel",
            detailLabelPath: "sourceLabel",
            listHidden: true,
          },
        }),
        labelField("sourceLabel", "The source's registered name"),
        readField("externalId", z.string(), {
          audit: true,
          provenance: "Retained financial evidence alias",
          label: "Source reference",
          display: { columnGroup: "Source", listHidden: true },
        }),
        readField("rowPosition", z.number().int().nullable(), {
          audit: true,
          column: {},
          display: { list: false },
        }),
        readField("providerTransactionId", z.string().nullable(), {
          audit: true,
          column: {},
          display: { list: false },
        }),
        readField("legacyExternalId", z.string().nullable(), {
          audit: true,
          provenance: "Retained financial evidence alias",
          display: { list: false },
        }),
        readField("legacyReference", z.string().nullable(), {
          output: false,
          audit: true,
        }),
        readField("chargeKey", z.string(), {
          audit: true,
          provenance:
            "Explicit source occurrence or retained unresolved observation decision",
          display: { list: false },
        }),
        readField("current", z.boolean(), {
          audit: true,
          provenance:
            "Explicit source occurrence or retained unresolved observation decision",
          display: { columnGroup: "Disposition", listHidden: true },
        }),
        readField("withdrawnAt", dateTime.nullable(), {
          audit: true,
          column: true,
          provenance:
            "Explicit source occurrence or retained unresolved observation decision",
          display: {
            columnGroup: "Disposition",
            format: "timestamp",
            listHidden: true,
          },
        }),
        readField(
          "withdrawalImportId",
          shortcodeSchema("transactionImport").nullable(),
          {
            audit: true,
            column: true,
            label: "Withdrawal proof",
            reference: { entity: "transactionImport" },
            display: { columnGroup: "Disposition", listHidden: true },
          },
        ),
        readField("lastObservedAt", dateTime, {
          audit: true,
          column: { defaultOverride: "now" },
          provenance:
            "Explicit source occurrence or retained unresolved observation decision",
          label: "Last observed",
          display: { list: false, format: "timestamp" },
        }),
        readField("providerAccountId", z.string().nullable(), {
          audit: true,
          column: {},
          display: { list: false },
        }),
        readField("providerData", z.json().nullable(), {
          audit: true,
          column: {},
          label: "Source metadata",
          display: { renderer: { detail: "json" } },
        }),
        readField("accountDescriptor", z.string(), {
          column: {},
          audit: true,
          display: { columnGroup: "Source", listHidden: true },
        }),
        readField("statementDate", plainDate, {
          audit: true,
          column: {},
          label: "Source date",
          display: { columnGroup: "Source", listOrder: 1 },
        }),
        readField("amount", z.number(), {
          column: { specialized: "minor-unit-money" },
          audit: true,
          display: {
            columnGroup: "Source",
            columnBar: true,
            format: "currency",
            summary: "none",
            listOrder: 3,
          },
        }),
        readField("providerAmount", z.number(), {
          audit: true,
          column: { specialized: "minor-unit-money" },
          label: "Original signed amount",
          display: {
            columnGroup: "Source",
            format: "currency",
            summary: "none",
            listHidden: true,
          },
        }),
        readField("merchant", z.string().nullable(), {
          audit: true,
          searchKeyword: true,
          column: {},
          display: {
            mobile: { slot: "subtitle", priority: 10 },
            columnGroup: "Source",
            listHidden: true,
          },
        }),
        readField("rawDescription", z.string(), {
          column: {},
          audit: true,
          display: { columnGroup: "Source", listOrder: 2 },
        }),
        readField("sourceCategory", z.string().nullable(), {
          audit: true,
          searchKeyword: true,
          column: {},
          display: { list: false },
        }),
        {
          audit: true,
          key: "providerStatus",
          column: {},
          ...enumPresentation(sourceTransactionRecordProviderStatus.options, {
            columnGroup: "Source",
            listHidden: true,
          }),
          validation: readOnly(
            sourceTransactionRecordProviderStatus.nullable(),
          ),
        },
        readField("providerNotes", z.string().nullable(), {
          audit: true,
          column: {},
          display: { list: false },
        }),
        {
          key: "accountId",
          column: true,
          reference: { entity: "financialAccount" },
          display: {
            mobile: { slot: "meta", priority: 20 },
            columnGroup: "Reconciliation",
            labelPath: "accountName",
            listOrder: 4,
          },
          validation: {
            read: shortcodeSchema("financialAccount").nullable(),
            create: null,
            update: shortcodeSchema("financialAccount").nullable().optional(),
          },
        },
        {
          key: "disposition",
          column: { defaultValue: "open" },
          provenance: {
            kind: "relation",
            sources: [
              {
                label: "Current bank-record group decision",
              },
            ],
          },
          ...enumPresentation(sourceTransactionRecordDisposition.options, {
            columnGroup: "Disposition",
            listHidden: true,
          }),
          validation: {
            read: sourceTransactionRecordDisposition,
            create: null,
            update: sourceTransactionRecordDisposition.optional(),
          },
        },
        {
          key: "dispositionReason",
          column: true,
          provenance: {
            kind: "relation",
            sources: [
              {
                label: "Current bank-record group decision",
              },
            ],
          },
          ...enumPresentation(
            sourceTransactionRecordDispositionReason.options,
            {
              columnGroup: "Disposition",
              listHidden: true,
            },
          ),
          validation: {
            read: sourceTransactionRecordDispositionReason.nullable(),
            create: null,
            update: sourceTransactionRecordDispositionReason
              .nullable()
              .optional(),
          },
        },
        decisionNoteField("dispositionNote", true),
        {
          key: "supersededByRowId",
          label: "Superseded by",
          reference: { entity: "sourceTransactionRecord" },
          display: { columnGroup: "Disposition", listHidden: true },
          validation: {
            read: shortcodeSchema("sourceTransactionRecord").nullable(),
            create: null,
            update: shortcodeSchema("sourceTransactionRecord")
              .nullable()
              .optional(),
          },
        },
        decisionNoteField("notes"),
        timestampField("createdAt", { format: "timestamp", listHidden: true }),
        {
          ...timestampField("updatedAt", { list: false, format: "timestamp" }),
          provenance: {
            kind: "derived",
            sources: [{ label: "Current reconciliation update" }],
          },
        },
        readField("deletedAt", dateTime.nullable(), {
          output: false,
        }),
        readField("shortcode", z.string(), { output: false }),
        readField("importFingerprint", z.string(), {
          provenance: "First import fingerprint",
          display: { list: false },
        }),
        readField("accountName", z.string().nullable(), {
          provenance: "Mapped account name",
          display: { columnGroup: "Reconciliation", listHidden: true },
        }),
        readField("supersededBy", z.string().nullable(), {
          provenance: "Reviewed successor source reference",
          display: { list: false },
        }),
        {
          key: "matchState",
          provenance: "Accepted settlement references and charge judgments",
          ...enumPresentation(sourceTransactionRecordMatchState.options, {
            quiet: "matched",
            columnGroup: "Reconciliation",
            mobile: { slot: "meta", priority: 30 },
            listOrder: 5,
          }),
          validation: readOnly(sourceTransactionRecordMatchState),
        },
        readField(
          "historicalTransactionIds",
          z.array(shortcodeSchema("financialTransaction")),
          {
            kind: "json",
            label: "Historical transactions (evidence only)",
            provenance:
              "Retained historical bindings; these do not establish accepted ownership",
            display: {
              list: false,
              detailLabelPath: "historicalTransactionIds[]",
            },
          },
        ),
        readField(
          "transactionId",
          shortcodeSchema("financialTransaction").nullable(),
          {
            reference: { entity: "financialTransaction" },
            display: { columnGroup: "Reconciliation", listOrder: 6 },
          },
        ),
        readField("vendorInference", merchantVendorInference.nullable(), {
          provenance: "Advisory merchant matching",
          display: {
            columnGroup: "Reconciliation",
            labelPath: "vendorInference.candidates[].vendorName",
            detailLabelPath: "vendorInference.candidates[].vendorName",
            listHidden: true,
          },
        }),
      ],

      rows: {
        reconciliation: {
          label: "Current reconciliation",
          repository: {
            account: { reference: "financialAccount", connection: true },
            withdrawal: { reference: "transactionImport", connection: true },
            successor: {
              reference: "sourceTransactionRecord",
              connection: true,
            },
          },
        },

        receivedImports: { label: "Received imports", relation: "imports" },
        acceptedTransactions: {
          label: "Accepted transactions",
          repository: {
            transaction: {
              reference: "financialTransaction",
              connection: true,
            },
          },
        },
      },
      derived: {
        externalId: { type: "text" },
        legacyExternalId: { type: "text" },
        chargeKey: { type: "text" },
        current: { type: "boolean" },
        withdrawnAt: { type: "date" },
        lastObservedAt: { type: "date" },
        updatedAt: { type: "date" },
        notes: { type: "text" },
        dispositionNote: { type: "text" },
        disposition: {
          type: "enum",
          options: sourceTransactionRecordDisposition.options,
        },
        dispositionReason: {
          type: "enum",
          options: sourceTransactionRecordDispositionReason.options,
        },
        accountId: { via: "reconciliation.account" },
        withdrawalImportId: { via: "reconciliation.withdrawal" },
        supersededByRowId: { via: "reconciliation.successor" },

        importId: { via: "imports" },
        matchState: {
          type: "enum",
          options: sourceTransactionRecordMatchState.options,
        },
        reviewState: {
          type: "enum",
          options: sourceOccurrenceReviewState.options,
          groupFromDerived: true,
        },
        importFingerprint: { via: "receivedImports.fingerprint" },
        transactionId: { via: "acceptedTransactions.transaction" },
      },
      intents: {
        fields: {
          full: [
            "accountId",
            "disposition",
            "dispositionReason",
            "dispositionNote",
            "notes",
            "supersededByRowId",
          ],
        },
        create: [],
        update: ["full"],
      },
      sort: {
        fields: [
          "statementDate",
          "amount",
          "accountDescriptor",
          "rawDescription",
          "createdAt",
        ],
      },
    },
    fields: {
      create: null,
    },
    storage: {
      uniqueKeys: [
        {
          name: "SourceTransactionRecord_id_event_key",
          columns: ["id", "eventId"],
        },
      ],
      foreignKeys: [
        {
          name: "SourceTransactionRecord_head_membership_fk",
          columns: ["currentObservationId", "id"],
          table: "sourceTransactionRecord",
          references: ["id", "eventId"],
        },
        {
          name: "SourceTransactionRecord_replacement_membership_fk",
          columns: ["replacementObservationId", "supersededByEventId"],
          table: "sourceTransactionRecord",
          references: ["id", "eventId"],
        },
      ],
      indexes: [
        {
          name: "SourceTransactionRecord_event_facts_idx",
          on: ["eventId", "factFingerprint"],
        },
        {
          name: "SourceTransactionRecord_provider_key",
          unique: true,
          on: ["source", "identityScope", "providerIdentity"],
          where: "{identityKind} = 'provider'",
        },
        {
          name: "SourceTransactionRecord_position_key",
          unique: true,
          on: ["physicalImportId", "physicalPosition"],
          where: "{identityKind} = 'positioned'",
        },
        {
          name: "SourceTransactionRecord_account_review_idx",
          on: ["accountId", "reviewState", "lastObservedAt"],
          where: "{id} = {eventId}",
        },
        {
          name: "SourceTransactionRecord_source_review_idx",
          on: ["source", "reviewState"],
          where: "{id} = {eventId}",
        },
        {
          name: "SourceTransactionRecord_acceptedTransactionId_idx",
          on: ["acceptedTransactionId"],
          where: "{acceptedTransactionId} IS NOT NULL",
        },
        {
          name: "SourceTransactionRecord_batch_position_key",
          unique: true,
          on: ["batchId", "rowPosition"],
          where: "{deletedAt} IS NULL",
        },
        {
          name: "SourceTransactionRecord_source_providerTransactionId_idx",
          on: ["source", "providerTransactionId"],
        },
        {
          name: "SourceTransactionRecord_statementDate_idx",
          on: ["statementDate"],
        },
        {
          // Serves the default list page (`statementDate DESC NULLS LAST, shortcode ASC, id ASC`)
          // and live `count(*)` Index-Only Scans without heap-filtering or sorting ties.
          name: "SourceTransactionRecord_live_statementDate_idx",
          on: [{ column: "statementDate", desc: true }, "shortcode", "id"],
          where: "{deletedAt} IS NULL",
        },
        {
          name: "SourceTransactionRecord_descriptor_date_amount_idx",
          on: [
            "source",
            "accountDescriptor",
            "statementDate",
            "providerAmount",
          ],
        },
        {
          name: "SourceTransactionRecord_amount_date_idx",
          on: ["providerAmount", "statementDate"],
        },
        { trigram: "rawDescription" },
      ],
      checks: [
        {
          name: "SourceTransactionRecord_position_check",
          sql: "{rowPosition} IS NULL OR {rowPosition} > 0",
        },
        {
          name: "SourceTransactionRecord_source_slug_check",
          sql: "{source} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND {source} = lower(trim({source}))",
        },
        {
          name: "SourceTransactionRecord_amount_range_check",
          sql: "abs({amount}) <= 100000000000000",
        },
        {
          name: "SourceTransactionRecord_providerAmount_range_check",
          sql: "abs({providerAmount}) <= 100000000000000",
        },
        { column: "providerStatus", nullClause: true },
        { column: "identityKind", nullClause: true },
        { column: "reviewState" },
        { column: "disposition" },
        { column: "dispositionReason", nullClause: true },
        {
          name: "SourceTransactionRecord_identity_check",
          sql: "(({id} = {eventId} OR {retiredAt} IS NOT NULL) AND {identityScope} IS NOT NULL AND {identityKind} IS NOT NULL AND (({identityKind} = 'provider' AND {providerIdentity} IS NOT NULL AND {physicalImportId} IS NULL AND {physicalPosition} IS NULL) OR ({identityKind} = 'positioned' AND {providerIdentity} IS NULL AND {physicalImportId} IS NOT NULL AND {physicalPosition} IS NOT NULL AND {physicalPosition} > 0) OR ({identityKind} IN ('reviewed', 'legacy') AND {providerIdentity} IS NULL AND {physicalImportId} IS NULL AND {physicalPosition} IS NULL))) OR ({id} <> {eventId} AND {retiredAt} IS NULL AND {identityKind} IS NULL AND {identityScope} IS NULL AND {providerIdentity} IS NULL AND {physicalImportId} IS NULL AND {physicalPosition} IS NULL AND {currentObservationId} IS NULL AND {accountId} IS NULL AND {acceptedTransactionId} IS NULL AND {supersededByEventId} IS NULL AND {replacementObservationId} IS NULL AND {withdrawnAt} IS NULL AND {withdrawalImportId} IS NULL)",
        },
        {
          name: "SourceTransactionRecord_version_check",
          sql: "{version} > 0",
        },
        {
          name: "SourceTransactionRecord_supersession_check",
          sql: "{supersededByEventId} IS NULL OR {supersededByEventId} <> {id}",
        },
        {
          name: "SourceTransactionRecord_replacement_event_check",
          sql: "{replacementObservationId} IS NULL OR {supersededByEventId} IS NOT NULL",
        },
        {
          name: "SourceTransactionRecord_disposition_state_check",
          sql: "({disposition} = 'open' AND {dispositionReason} IS NULL AND {dispositionNote} IS NULL) OR ({disposition} = 'ignored' AND {dispositionReason} IS NOT NULL AND {dispositionNote} IS NOT NULL)",
        },
      ],
    },
    filters: {
      descriptors: [
        {
          columnId: "withdrawnAt",
          label: "Withdrawn at",
          derived: true,
          range: { kind: "date" },
          wire: {
            kind: "range",
            from: "withdrawnAtFrom",
            to: "withdrawnAtTo",
            presence: "withdrawnAtPresenceFilter",
          },
          options: presenceOptions("Has date"),
        },
        {
          columnId: "lastObservedAt",
          label: "Last observed",
          derived: true,
          range: { kind: "date" },
          wire: {
            kind: "range",
            from: "lastObservedAtFrom",
            to: "lastObservedAtTo",
          },
        },

        {
          columnId: "rawDescription",
          field: "search",
          urlKey: "q",
          kind: "text",
          anyOf: ["rawDescription", "merchant", "accountDescriptor"],
          placeholder: "Filter search...",
        },
        {
          columnId: "source",
          kind: "text",
          placeholder: "Filter source...",
          anyOf: ["source"],
        },
        {
          columnId: "chargeKey",
          kind: "multiselect",
          derived: true,
          placeholder: "Filter source occurrence...",
        },
        {
          columnId: "providerTransactionId",
          kind: "multiselect",
          stored: true,
          placeholder: "Filter provider transaction ID...",
        },
        {
          columnId: "providerAccountId",
          kind: "multiselect",
          stored: true,
          placeholder: "Filter provider account ID...",
        },
        {
          columnId: "accountId",
          placeholder: "Filter accountId...",
        },
        {
          columnId: "batchId",
          placeholder: "Filter batchId...",
        },
        {
          columnId: "withdrawalImportId",
          placeholder: "Filter withdrawalImportId...",
        },
        {
          columnId: "supersededByRowId",
          placeholder: "Filter supersededByRowId...",
        },
        {
          columnId: "matchState",
          placeholder: "Filter matchState...",
        },
        {
          columnId: "disposition",
          placeholder: "Filter disposition...",
        },
        {
          columnId: "dispositionReason",
          placeholder: "Filter dispositionReason...",
        },
        {
          columnId: "providerStatus",
          placeholder: "Filter providerStatus...",
        },
        {
          columnId: "statementDate",
          stored: true,
          placeholder: "Filter statementDate...",
        },
        {
          columnId: "amount",
          stored: true,
          placeholder: "Filter amount...",
        },
        {
          columnId: "sourceCategory",
          kind: "text",
          placeholder: "Filter sourceCategory...",
          anyOf: ["sourceCategory"],
        },
        {
          columnId: "importFingerprint",
          kind: "text",
          derived: true,
          placeholder: "Filter importFingerprint...",
        },
        {
          columnId: "transactionId",
          placeholder: "Filter transactionId...",
        },
        {
          columnId: "current",
          placeholder: "Filter current...",
        },
        {
          columnId: "importId",
          kind: "idMulti",
          brandRef: { entity: "transactionImport" },
          placeholder: "Filter received imports...",
        },
      ],
    },

    search: {
      mode: "lexical",
      inputs: [
        ...borrowedProductCoverInputs({
          paths: [
            [
              { table: "Expense", from: "productId", to: "purchaseId" },
              {
                table: "FinancialTransactionAllocation",
                from: "purchaseId",
                to: "transactionId",
              },
              {
                table: "SourceTransactionRecord",
                from: "acceptedTransactionId",
                to: "id",
              },
              {
                table: "SourceTransactionRecord",
                from: "eventId",
                to: "id",
              },
            ],
            [
              { table: "Expense", from: "productId", to: "purchaseId" },
              {
                table: "FinancialTransactionAllocation",
                from: "purchaseId",
                to: "transactionId",
              },
              {
                table: "SourceTransactionRecord",
                from: "acceptedTransactionId",
                to: "id",
              },
            ],
            [
              {
                table: "EntityLink",
                from: "toEntityId",
                to: "fromEntityId",
                where: { kind: "purchaseProduct" },
              },
              {
                table: "FinancialTransactionAllocation",
                from: "purchaseId",
                to: "transactionId",
              },
              {
                table: "SourceTransactionRecord",
                from: "acceptedTransactionId",
                to: "id",
              },
              {
                table: "SourceTransactionRecord",
                from: "eventId",
                to: "id",
              },
            ],
            [
              {
                table: "EntityLink",
                from: "toEntityId",
                to: "fromEntityId",
                where: { kind: "purchaseProduct" },
              },
              {
                table: "FinancialTransactionAllocation",
                from: "purchaseId",
                to: "transactionId",
              },
              {
                table: "SourceTransactionRecord",
                from: "acceptedTransactionId",
                to: "id",
              },
            ],
          ],
        }),
      ],
    },
    capabilities: {
      dataQuality: {
        inputs: [
          {
            table: "TransactionImport",
            match: { id: "batchId" },
            columns: ["deletedAt", "source"],
          },
          { table: "TransactionImportRecord", match: { statementRowId: "id" } },
          {
            table: "SourceTransactionRecord",
            match: { id: "eventId" },
            columns: ["deletedAt", "eventId"],
          },
        ],
        checks: [
          {
            id: "source_record_import",
            facet: "provenance",
            kind: "defect",
            label: "Original import",
            placement: { field: "batchId" },
            satisfiedLabel: "Retained in the original import",
            message:
              "The record is missing its original import membership or has a different source.",
          },
          {
            id: "source_record_event",
            facet: "linkage",
            kind: "defect",
            label: "Original event",
            placement: { field: "eventId" },
            satisfiedLabel: "Source event retained",
            message:
              "The record no longer points to its original source event.",
          },
        ],
      },
      timeline: "default",
    },
    extensions: {
      ports: {
        reports: true,
        repository:
          "~/domains/transaction-import/server/repo/source-transaction-record",
      },
    },
  },
  (r) => [
    r.field("eventId").named("event", "Source event"),
    r
      .field("physicalImportId")
      .named("physicalImport", "Original physical collection", {
        inverseOmit:
          "A collection reaches statement records through its received records and first-import relations.",
      }),
    r
      .field("currentObservationId")
      .named("currentObservation", "Current observation", {
        inverseOmit:
          "An observation reaches its event anchor via the event relationship.",
      }),
    r.field("accountId").named("eventAccount", "Resolved account", {
      inverseOmit:
        "Financial accounts reach statement observations via the account relationship.",
    }),
    r
      .field("supersededByEventId")
      .named("replacementEvent", "Replacement event", {
        inverseOmit:
          "Superseded records are reached via the predecessors relationship.",
      }),
    r
      .field("replacementObservationId")
      .named("replacementObservation", "Reviewed replacement observation", {
        inverseOmit:
          "The source observation reaches its event anchor; replacement evidence is read on that anchor.",
      }),
    r
      .field("withdrawalImportId")
      .named("eventWithdrawalProof", "Event withdrawal proof", {
        inverseOmit:
          "A collection reaches statement records through its original physical relation and observation memberships.",
      }),
    r
      .field("acceptedTransactionId")
      .named("acceptedTransaction", "Accepted transaction", {
        inverseOmit:
          "Financial transactions reach accepted statement records via sourceRecords.",
      }),
    r.query("sourceObservationAccount", "one").named("account", "Account"),
    r.field("batchId").named("firstImport", "First import"),
    r
      .query("sourceObservationWithdrawal", "one")
      .named("withdrawalProof", "Withdrawal proof"),
    r
      .query("sourceObservationSuccessor", "one")
      .named("supersededByRecord", "Superseded by"),
    r
      .query("sourceObservationSuccessor", "many", true)
      .named("predecessors", "Superseded records"),
    r
      .path("transactionImport", "many", [
        {
          edge: "TransactionImportRecord.statementRowId",
          direction: "incoming",
        },
        { edge: "TransactionImportRecord.importId", direction: "outgoing" },
      ])
      .named("imports", "Imports"),
    r
      .derived("financialTransaction", "many", "sourceTransactionRecordId", [
        "SourceTransactionRecord.eventId",
        "SourceTransactionRecord.acceptedTransactionId",
      ])
      .named("transactions", "Transactions", {
        sources: [
          r
            .query("transactionSourceRecords", "many", true)
            .source("accepted", "Accepted settlement"),
        ],
      }),
  ],
);
