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
import { defineEntity, defineEntityModel } from "./definition.js";
import { plainDate } from "../base-entity";
import { shortcodeSchema } from "../identifier-fields";
import { merchantVendorInference } from "../financial-transaction-fields";
import {
  sourceTransactionRecordDisposition,
  sourceTransactionRecordDispositionReason,
  sourceTransactionRecordProviderStatus,
  sourceTransactionRecordMatchState,
} from "../source-transaction-record-fields";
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

const { definition, readSchemas } = defineEntityModel({
  key: "sourceTransactionRecord",
  edges: [
    fkEdge({
      column: "Meal.sourceTransactionRecordId",
      from: "meal",
      to: "sourceTransactionRecord",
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
      to: "sourceTransactionRecord",
      toEnd: {
        role: "history",
        label: "source observations",
        description: "Immutable observations keep their proven event identity.",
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
      to: "sourceTransactionRecord",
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
      to: "sourceTransactionRecord",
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
      to: "sourceTransactionRecord",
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
      to: "sourceTransactionRecord",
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
      to: "sourceTransactionRecord",
      ownership: {
        kind: "excluded",
        reason: "Retained financial provenance, never current ownership.",
      },
      toEnd: {
        role: "history",
        label: "source event aliases",
        description: "Alias provenance keeps its original proven source event.",
        liveness: {
          kind: "allow-target-deleted",
          reason: "Evidence is retained through event retirement.",
        },
      },
      order: 5,
      onDelete: {
        code: "retain-event-aliases",
        effect: "preserve",
        description: "Alias provenance keeps its original proven source event.",
      },
    }),
    fkEdge({
      column: "TransactionImportRecord.statementRowId",
      from: "row:TransactionImportRecord",
      to: "sourceTransactionRecord",
      ownership: { kind: "column", column: "TransactionImportRecord.importId" },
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

  names: {
    singular: "Source transaction record",
    plural: "Source transaction records",
  },
  table: "SourceTransactionRecord",
  identifiers: { brand: "SourceTransactionRecordId", shortcode: "STR-" },
  route: { basePath: "source-transaction-records" },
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
        reason: "One event on the source date, which the facts already state.",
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
      {
        key: "eventId",
        column: true,
        kind: "identifier",
        reference: { entity: "sourceTransactionRecord" },
        display: { list: false },
        validation: readOnly(shortcodeSchema("sourceTransactionRecord")),
      },
      {
        key: "identityKind",
        column: true,
        kind: "enum",
        output: false,
        nullable: true,
        ...enumPresentation(sourceOccurrenceIdentityKind.options),
        validation: readOnly(sourceOccurrenceIdentityKind.nullable()),
      },
      readField("identityScope", "text", z.string().nullable(), {
        column: true,
        output: false,
        nullable: true,
      }),
      readField("providerIdentity", "text", z.string().nullable(), {
        column: true,
        output: false,
        nullable: true,
      }),
      readField(
        "physicalImportId",
        "identifier",
        shortcodeSchema("transactionImport").nullable(),
        {
          column: true,
          output: false,
          nullable: true,
          reference: { entity: "transactionImport" },
        },
      ),
      readField(
        "physicalPosition",
        "number",
        z.number().int().positive().nullable(),
        {
          column: true,
          output: false,
          nullable: true,
        },
      ),
      readField(
        "currentObservationId",
        "identifier",
        shortcodeSchema("sourceTransactionRecord").nullable(),
        {
          column: true,
          output: false,
          nullable: true,
          reference: { entity: "sourceTransactionRecord" },
        },
      ),
      readField(
        "supersededByEventId",
        "identifier",
        shortcodeSchema("sourceTransactionRecord").nullable(),
        {
          column: true,
          output: false,
          nullable: true,
          reference: { entity: "sourceTransactionRecord" },
        },
      ),
      readField(
        "replacementObservationId",
        "identifier",
        shortcodeSchema("sourceTransactionRecord").nullable(),
        {
          column: true,
          output: false,
          nullable: true,
          reference: { entity: "sourceTransactionRecord" },
        },
      ),
      readField(
        "acceptedTransactionId",
        "identifier",
        shortcodeSchema("financialTransaction").nullable(),
        {
          column: true,
          output: false,
          nullable: true,
          reference: { entity: "financialTransaction" },
        },
      ),
      {
        key: "reviewState",
        column: { defaultValue: "ready" },
        kind: "enum",
        ...reviewStatePresentation,
        display: { ...reviewStatePresentation.display, list: false },
        validation: readOnly(sourceOccurrenceReviewState),
      },
      readField("version", "number", z.number().int().positive(), {
        column: { defaultValue: 1 },
        display: { list: false },
      }),
      readField("identityProof", "json", z.json().nullable(), {
        column: true,
        output: false,
        nullable: true,
      }),
      readField("retiredAt", "timestamp", dateTime.nullable(), {
        column: true,
        output: false,
        nullable: true,
      }),
      {
        key: "factFingerprint",
        column: true,
        kind: "text",
        display: { list: false },
        validation: readOnly(z.string()),
      },
      readField(
        "id",
        "identifier",
        shortcodeSchema("sourceTransactionRecord"),
        { display: { detail: false, list: false } },
      ),
      {
        key: "displayName",
        provenance: {
          kind: "derived",
          sources: [{ label: "Source description, merchant and account" }],
        },
        kind: "text",
        display: { list: false },
        validation: readOnly(z.string().min(1)),
      },
      {
        audit: true,
        key: "batchId",
        column: true,
        kind: "identifier",
        label: "First import",
        reference: { entity: "transactionImport" },
        display: { columnGroup: "Source", listHidden: true },
        validation: readOnly(shortcodeSchema("transactionImport")),
      },
      readField("source", "text", z.string(), {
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
      {
        audit: true,
        key: "externalId",
        provenance: {
          kind: "derived",
          sources: [{ label: "Retained financial evidence alias" }],
        },
        kind: "text",
        label: "Source reference",
        display: { columnGroup: "Source", listHidden: true },
        validation: readOnly(z.string()),
      },
      {
        audit: true,
        key: "rowPosition",
        column: {},
        kind: "number",
        nullable: true,
        display: { list: false },
        validation: readOnly(z.number().int().nullable()),
      },
      {
        audit: true,
        key: "providerTransactionId",
        column: {},
        kind: "text",
        nullable: true,
        display: { list: false },
        validation: readOnly(z.string().nullable()),
      },
      {
        audit: true,
        key: "legacyExternalId",
        provenance: {
          kind: "derived",
          sources: [{ label: "Retained financial evidence alias" }],
        },
        kind: "text",
        nullable: true,
        display: { list: false },
        validation: readOnly(z.string().nullable()),
      },
      {
        output: false,
        audit: true,
        key: "legacyReference",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
      },
      {
        audit: true,
        key: "chargeKey",
        provenance: {
          kind: "derived",
          sources: [
            {
              label:
                "Explicit source occurrence or retained unresolved observation decision",
            },
          ],
        },
        kind: "text",
        display: { list: false },
        validation: readOnly(z.string()),
      },
      {
        audit: true,
        key: "current",
        provenance: {
          kind: "derived",
          sources: [
            {
              label:
                "Explicit source occurrence or retained unresolved observation decision",
            },
          ],
        },
        kind: "boolean",
        display: { columnGroup: "Disposition", listHidden: true },
        validation: readOnly(z.boolean()),
      },
      {
        audit: true,
        key: "withdrawnAt",
        column: true,
        provenance: {
          kind: "derived",
          sources: [
            {
              label:
                "Explicit source occurrence or retained unresolved observation decision",
            },
          ],
        },
        kind: "timestamp",
        nullable: true,
        display: {
          columnGroup: "Disposition",
          format: "timestamp",
          listHidden: true,
        },
        validation: readOnly(dateTime.nullable()),
      },
      {
        audit: true,
        key: "withdrawalImportId",
        column: true,
        kind: "identifier",
        nullable: true,
        label: "Withdrawal proof",
        reference: { entity: "transactionImport" },
        display: { columnGroup: "Disposition", listHidden: true },
        validation: readOnly(shortcodeSchema("transactionImport").nullable()),
      },
      {
        audit: true,
        key: "lastObservedAt",
        column: { defaultOverride: "now" },
        provenance: {
          kind: "derived",
          sources: [
            {
              label:
                "Explicit source occurrence or retained unresolved observation decision",
            },
          ],
        },
        kind: "timestamp",
        label: "Last observed",
        display: { list: false, format: "timestamp" },
        validation: readOnly(dateTime),
      },
      {
        audit: true,
        key: "providerAccountId",
        column: {},
        kind: "text",
        nullable: true,
        display: { list: false },
        validation: readOnly(z.string().nullable()),
      },
      {
        audit: true,
        key: "providerData",
        column: {},
        kind: "json",
        nullable: true,
        label: "Source metadata",
        display: { renderer: { detail: "json" } },
        validation: readOnly(z.json().nullable()),
      },
      readField("accountDescriptor", "text", z.string(), {
        column: {},
        audit: true,
        display: { columnGroup: "Source", listHidden: true },
      }),
      {
        audit: true,
        key: "statementDate",
        column: {},
        kind: "date",
        label: "Source date",
        display: { columnGroup: "Source", listOrder: 1 },
        validation: readOnly(plainDate),
      },
      readField("amount", "number", z.number(), {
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
      {
        audit: true,
        key: "providerAmount",
        column: { specialized: "minor-unit-money" },
        kind: "number",
        label: "Original signed amount",
        display: {
          columnGroup: "Source",
          format: "currency",
          summary: "none",
          listHidden: true,
        },
        validation: readOnly(z.number()),
      },
      {
        audit: true,
        key: "merchant",
        searchKeyword: true,
        column: {},
        kind: "text",
        nullable: true,
        display: {
          mobile: { slot: "subtitle", priority: 10 },
          columnGroup: "Source",
          listHidden: true,
        },
        validation: readOnly(z.string().nullable()),
      },
      readField("rawDescription", "text", z.string(), {
        column: {},
        audit: true,
        display: { columnGroup: "Source", listOrder: 2 },
      }),
      {
        audit: true,
        key: "sourceCategory",
        searchKeyword: true,
        column: {},
        kind: "text",
        nullable: true,
        display: { list: false },
        validation: readOnly(z.string().nullable()),
      },
      {
        audit: true,
        key: "providerStatus",
        column: {},
        kind: "enum",
        nullable: true,
        ...enumPresentation(sourceTransactionRecordProviderStatus.options, {
          columnGroup: "Source",
          listHidden: true,
        }),
        validation: readOnly(sourceTransactionRecordProviderStatus.nullable()),
      },
      {
        audit: true,
        key: "providerNotes",
        column: {},
        kind: "text",
        nullable: true,
        display: { list: false },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "accountId",
        column: true,
        kind: "identifier",
        nullable: true,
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
        kind: "enum",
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
        kind: "enum",
        nullable: true,
        ...enumPresentation(sourceTransactionRecordDispositionReason.options, {
          columnGroup: "Disposition",
          listHidden: true,
        }),
        validation: {
          read: sourceTransactionRecordDispositionReason.nullable(),
          create: null,
          update: sourceTransactionRecordDispositionReason
            .nullable()
            .optional(),
        },
      },
      {
        key: "dispositionNote",
        column: true,
        provenance: {
          kind: "relation",
          sources: [
            {
              label: "Current bank-record group decision",
            },
          ],
        },
        kind: "text",
        nullable: true,
        display: { list: false },
        control: { kind: "textarea" },
        validation: {
          read: z.string().nullable(),
          create: null,
          update: z.string().nullable().optional(),
        },
      },
      {
        key: "supersededByRowId",
        kind: "identifier",
        nullable: true,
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
      {
        key: "notes",
        provenance: {
          kind: "relation",
          sources: [
            {
              label: "Current bank-record group decision",
            },
          ],
        },
        kind: "text",
        nullable: true,
        display: { list: false },
        control: { kind: "textarea" },
        validation: {
          read: z.string().nullable(),
          create: null,
          update: z.string().nullable().optional(),
        },
      },
      timestampField("createdAt", { format: "timestamp", listHidden: true }),
      {
        ...timestampField("updatedAt", { list: false, format: "timestamp" }),
        provenance: {
          kind: "derived",
          sources: [{ label: "Current reconciliation update" }],
        },
      },
      readField("deletedAt", "timestamp", dateTime.nullable(), {
        output: false,
        nullable: true,
      }),
      readField("shortcode", "text", z.string(), { output: false }),
      {
        key: "importFingerprint",
        provenance: {
          kind: "derived",
          sources: [{ label: "First import fingerprint" }],
        },
        kind: "text",
        display: { list: false },
        validation: readOnly(z.string()),
      },
      {
        key: "accountName",
        provenance: {
          kind: "derived",
          sources: [{ label: "Mapped account name" }],
        },
        kind: "text",
        nullable: true,
        display: { columnGroup: "Reconciliation", listHidden: true },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "supersededBy",
        provenance: {
          kind: "derived",
          sources: [{ label: "Reviewed successor source reference" }],
        },
        kind: "text",
        nullable: true,
        display: { list: false },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "matchState",
        provenance: {
          kind: "derived",
          sources: [
            { label: "Accepted settlement references and charge judgments" },
          ],
        },
        kind: "enum",
        ...enumPresentation(sourceTransactionRecordMatchState.options, {
          quiet: "matched",
          columnGroup: "Reconciliation",
          mobile: { slot: "meta", priority: 30 },
          listOrder: 5,
        }),
        validation: readOnly(sourceTransactionRecordMatchState),
      },
      {
        key: "historicalTransactionIds",
        kind: "json",
        label: "Historical transactions (evidence only)",
        provenance: {
          kind: "derived",
          sources: [
            {
              label:
                "Retained historical bindings; these do not establish accepted ownership",
            },
          ],
        },
        display: { list: false, detailLabelPath: "historicalTransactionIds[]" },
        validation: readOnly(z.array(shortcodeSchema("financialTransaction"))),
      },
      {
        key: "transactionId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "financialTransaction" },
        display: { columnGroup: "Reconciliation", listOrder: 6 },
        validation: readOnly(
          shortcodeSchema("financialTransaction").nullable(),
        ),
      },
      {
        key: "vendorInference",
        provenance: {
          kind: "derived",
          sources: [{ label: "Advisory merchant matching" }],
        },
        kind: "json",
        nullable: true,
        display: {
          columnGroup: "Reconciliation",
          labelPath: "vendorInference.candidates[].vendorName",
          detailLabelPath: "vendorInference.candidates[].vendorName",
          listHidden: true,
        },
        validation: readOnly(merchantVendorInference.nullable()),
      },
    ],

    rows: {
      reconciliation: {
        label: "Current reconciliation",
        repository: {
          account: { reference: "financialAccount", connection: true },
          withdrawal: { reference: "transactionImport", connection: true },
          successor: { reference: "sourceTransactionRecord", connection: true },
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
        on: ["source", "accountDescriptor", "statementDate", "providerAmount"],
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
    audit: true,
    descriptors: [
      {
        columnId: "withdrawnAt",
        label: "Withdrawn at",
        kind: "range",
        deriveSchema: true,
        derived: true,
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "withdrawnAtFrom",
          to: "withdrawnAtTo",
          presence: "withdrawnAtPresenceFilter",
        },
        placeholder: "Filter by withdrawn at...",
        options: presenceOptions("Has date"),
      },
      {
        columnId: "lastObservedAt",
        label: "Last observed",
        kind: "range",
        deriveSchema: true,
        derived: true,
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "lastObservedAtFrom",
          to: "lastObservedAtTo",
        },
        placeholder: "Filter by last observed...",
      },

      {
        columnId: "rawDescription",
        field: "search",
        urlKey: "q",
        kind: "text",
        deriveSchema: true,
        anyOf: ["rawDescription", "merchant", "accountDescriptor"],
        placeholder: "Filter search...",
      },
      {
        columnId: "source",
        kind: "text",
        deriveSchema: true,
        placeholder: "Filter source...",
        anyOf: ["source"],
      },
      {
        columnId: "chargeKey",
        kind: "multiselect",
        deriveSchema: true,
        derived: true,
        placeholder: "Filter source occurrence...",
      },
      {
        columnId: "providerTransactionId",
        kind: "multiselect",
        deriveSchema: true,
        stored: true,
        placeholder: "Filter provider transaction ID...",
      },
      {
        columnId: "providerAccountId",
        kind: "multiselect",
        deriveSchema: true,
        stored: true,
        placeholder: "Filter provider account ID...",
      },
      {
        columnId: "accountId",
        kind: "idMulti",
        brandRef: { entity: "financialAccount" },
        deriveSchema: true,
        placeholder: "Filter accountId...",
      },
      {
        columnId: "batchId",
        kind: "idMulti",
        brandRef: { entity: "transactionImport" },
        deriveSchema: true,
        placeholder: "Filter batchId...",
      },
      {
        columnId: "withdrawalImportId",
        kind: "idMulti",
        brandRef: { entity: "transactionImport" },
        deriveSchema: true,
        placeholder: "Filter withdrawalImportId...",
      },
      {
        columnId: "supersededByRowId",
        kind: "idMulti",
        brandRef: { entity: "sourceTransactionRecord" },
        deriveSchema: true,
        placeholder: "Filter supersededByRowId...",
      },
      {
        columnId: "matchState",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter matchState...",
      },
      {
        columnId: "disposition",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter disposition...",
      },
      {
        columnId: "dispositionReason",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter dispositionReason...",
      },
      {
        columnId: "providerStatus",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter providerStatus...",
      },
      {
        columnId: "statementDate",
        kind: "range",
        deriveSchema: true,
        stored: true,
        placeholder: "Filter statementDate...",
      },
      {
        columnId: "amount",
        kind: "range",
        deriveSchema: true,
        stored: true,
        placeholder: "Filter amount...",
      },
      {
        columnId: "sourceCategory",
        kind: "text",
        deriveSchema: true,
        placeholder: "Filter sourceCategory...",
        anyOf: ["sourceCategory"],
      },
      {
        columnId: "importFingerprint",
        kind: "text",
        deriveSchema: true,
        derived: true,
        placeholder: "Filter importFingerprint...",
      },
      {
        columnId: "transactionId",
        kind: "idMulti",
        brandRef: { entity: "financialTransaction" },
        deriveSchema: true,
        placeholder: "Filter transactionId...",
      },
      {
        columnId: "current",
        kind: "boolean",
        deriveSchema: true,
        placeholder: "Filter current...",
      },
      {
        columnId: "importId",
        kind: "idMulti",
        brandRef: { entity: "transactionImport" },
        deriveSchema: true,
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
    images: { storage: false },
    dataQuality: {
      displayImage: false,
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
          message: "The record no longer points to its original source event.",
        },
      ],
    },
    delete: { mode: "soft", bulk: true },
    merge: false,
    timeline: "default",
  },
  extensions: {
    ports: {
      reports: true,
      repository:
        "~/domains/transaction-import/server/repo/source-transaction-record",
    },
  },
});

export default defineEntity(
  definition,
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
  readSchemas,
);
