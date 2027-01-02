import { presenceOptions } from "./filter-helpers";
import { fkEdge } from "./edges";
import { labelField } from "./label-field";
import { readField, timestampField } from "./field-policy";
import { capitalize } from "@cubby/schemas/values/text-case";
import { z } from "zod";
import { dateTime } from "../codec";
import { defineEntity } from "./definition.js";
import { shortcodeSchema } from "../identifier-fields";
import { statementDateKind } from "../source-transaction-record-fields";
// Coverage is immutable for an import. Follow a retry back to just the
// attempts for that window, even if a retained row later disappears.
const sameWindow = {
  table: "TransactionImport",
  from: "id",
  to: "coverage",
} as const;
const membership = {
  table: "TransactionImportRecord",
  from: "statementRowId",
  to: "importId",
} as const;
export default defineEntity(
  {
    key: "transactionImport",
    edges: [
      fkEdge({
        column: "SourceTransactionRecord.batchId",
        from: "sourceTransactionRecord",
        toEnd: {
          role: "history",
          label: "first-ingest provenance",
          description: "The import that first retained a source observation.",
        },
      }),
      fkEdge({
        column: "SourceTransactionRecord.physicalImportId",
        from: "sourceTransactionRecord",
        toEnd: {
          role: "history",
          label: "physical source identities",
          description:
            "The original physical collection reserves each positioned event.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Collection retirement never releases its original position identities.",
          },
        },
      }),
      fkEdge({
        column: "SourceTransactionRecord.withdrawalImportId",
        from: "sourceTransactionRecord",
        toEnd: {
          role: "history",
          label: "withdrawal proofs",
          description:
            "The completed provider collection that confirmed source withdrawal.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "A retained withdrawal remains evidence after collection retirement.",
          },
        },
      }),
      fkEdge({
        column: "TransactionImportRecord.importId",
        from: "row:TransactionImportRecord",
        ownership: {
          kind: "column",
          column: "TransactionImportRecord.importId",
        },
        toEnd: {
          role: "history",
          label: "received record memberships",
          description:
            "The retained membership of one resumable transaction import.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Retained import membership survives retirement of its collection.",
          },
        },
      }),
    ],

    names: "Transaction import",
    presentation: {
      searchFacts: ["observedAt", "rowCountStored"],
      titleField: "label",
      domain: "finance",
      description: "One resumable transaction import and its received records.",
      // Import batches run through the web and MCP intake workflow.
      nativeBrowse: false,
      emptyState: {
        title: "No transaction imports yet",
        description: "Record financial evidence through the intake workflow.",
      },
      list: {
        embeddedColumns: [
          "source",
          "observedAt",
          "completedAt",
          "rowCountStored",
        ],
        rail: [{ field: "rowCountStored" }, { field: "observedAt" }],
        savedViews: [],
      },
      sections: [
        {
          kind: "report",
          id: "reconciliation",
          title: "Reconciliation",
          report: "transactionImport.reconciliation-summary",
          weight: "answer",
        },
        {
          kind: "relation",
          id: "records",
          title: "Source transaction records",
          relation: "records",
          weight: "answer",
          filter: { descriptor: "importId" },
          // `importId` is a derived filter (`backReferenceColumn` is null); omit `source`, which this import owns.
          columns: [
            "statementDate",
            "amount",
            "accountId",
            "matchState",
            "transactionId",
          ],
        },
        {
          // Usually the same rows as above, less any seen in an earlier import.
          kind: "relation",
          id: "first-records",
          title: "First recorded here",
          relation: "firstRecords",
          filter: { descriptor: "batchId" },
          columns: [
            "statementDate",
            "amount",
            "accountId",
            "matchState",
            "transactionId",
          ],
          tab: "always",
          selfReporting: true,
        },
        {
          kind: "relation",
          id: "withdrawn-records",
          title: "Withdrawn by this import",
          relation: "withdrawnRecords",
          filter: { descriptor: "withdrawalImportId" },
          columns: [
            "statementDate",
            "amount",
            "accountId",
            "withdrawnAt",
            "matchState",
          ],
        },
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            { title: "Rows", show: "field:rowCountStored", jump: "records" },
          ],
        },
        {
          kind: "facts",
          id: "notes",
          title: "Notes",
          weight: "content",
          fields: ["notes"],
        },
        {
          kind: "facts",
          id: "import",
          title: "Import",
          fields: [
            "source",
            "observedAt",
            "completedAt",
            "rowCountDeclared",
            "dateKind",
          ],
        },
        {
          kind: "facts",
          id: "technical",
          title: "Technical",
          fields: ["fingerprint", "coverage"],
          weight: "evidence",
        },
      ],
      leftOut: [
        {
          output: "timeline",
          surfaces: ["page", "inspector", "native"],
          reason:
            "One event on the import date, which the facts already state.",
        },
      ],
    },
    model: {
      fields: [
        readField("id", shortcodeSchema("transactionImport"), {
          kind: "identifier",
          display: { detail: false, list: false },
        }),
        readField("source", z.string(), {
          column: {
            reference: "externalSource",
            referenceOptions: { column: "slug", onUpdate: "cascade" },
          },
          audit: true,
          display: {
            mobile: { slot: "subtitle", priority: 10 },
            columnGroup: "Source",
            labelPath: "sourceLabel",
            detailLabelPath: "sourceLabel",
            listOrder: 1,
          },
        }),
        labelField("sourceLabel", "The source's registered name"),
        readField("label", z.string(), {
          column: {},
          audit: true,
          display: {},
        }),
        readField("fingerprint", z.string(), {
          column: {},
          audit: true,
          display: { list: false },
        }),
        readField("dateKind", statementDateKind, {
          audit: true,
          column: { defaultValue: "unknown" },
          display: {
            mobile: { slot: "meta", priority: 30 },
            columnGroup: "Source",
            optionRole: "status",
            optionColor: "neutral-status",
            optionGlyph: "info",
            listHidden: true,
          },
          control: {
            options: statementDateKind.options.map((value) => ({
              value,
              label: capitalize(value.replaceAll("_", " ")),
              color: "neutral-status",
              glyph: "info",
            })),
          },
        }),
        readField("rowCountDeclared", z.number().int().nullable(), {
          audit: true,
          label: "Rows in the file",
          column: {},
          display: { columnGroup: "Rows", columnBar: true, listHidden: true },
        }),
        readField("observedAt", dateTime, {
          column: { defaultOverride: "now" },
          audit: true,
          display: {
            columnGroup: "Source",
            format: "timestamp",
            listOrder: 2,
          },
        }),
        readField("coverage", z.json().nullable(), {
          audit: true,
          column: {},
          display: { renderer: { detail: "json" } },
        }),
        readField("completedAt", dateTime.nullable(), {
          audit: true,
          column: {},
          display: {
            columnGroup: "Execution",
            format: "timestamp",
            listOrder: 3,
          },
        }),
        readField("notes", z.string().nullable(), {
          audit: true,
          column: {},
          display: { list: false },
        }),
        timestampField("createdAt", { format: "timestamp", listHidden: true }),
        timestampField("updatedAt", { list: false, format: "timestamp" }),
        readField("deletedAt", dateTime.nullable(), {
          output: false,
        }),
        readField("shortcode", z.string(), { output: false }),
        readField("rowCountStored", z.number().int().nonnegative(), {
          label: "Rows kept",
          provenance: "Retained import membership",
          display: { columnGroup: "Rows", columnBar: true, listOrder: 4 },
        }),
      ],

      derived: {
        sourceTransactionRecordId: { via: "records" },
        rowCountStored: { rollup: "count", via: "records" },
      },
      sort: { fields: ["observedAt", "createdAt", "label", "source"] },
    },
    fields: {
      create: null,
      update: null,
    },
    storage: {
      indexes: [
        {
          name: "TransactionImport_source_fingerprint_key",
          unique: true,
          on: ["source", "fingerprint"],
          where: "{deletedAt} IS NULL",
        },
        { name: "TransactionImport_source_idx", on: ["source"] },
      ],
      checks: [
        {
          name: "TransactionImport_source_slug_check",
          sql: "{source} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND {source} = lower(trim({source}))",
        },
        {
          name: "TransactionImport_dateKind_check",
          sql: "{dateKind} IN ('posted', 'transaction', 'unknown')",
        },
        {
          name: "TransactionImport_rowCountDeclared_check",
          sql: "{rowCountDeclared} IS NULL OR {rowCountDeclared} >= 0",
        },
      ],
    },
    filters: {
      descriptors: [
        {
          columnId: "dateKind",
        },
        {
          columnId: "label",
          field: "search",
          urlKey: "q",
          kind: "text",
          anyOf: ["label", "source", "fingerprint"],
          placeholder: "Filter search...",
        },
        {
          columnId: "source",
          kind: "text",
          placeholder: "Filter source...",
          anyOf: ["source"],
        },
        {
          columnId: "observedAt",
          stored: true,
          placeholder: "Filter observedAt...",
        },
        {
          columnId: "completedAt",
          label: "Completed",
          stored: true,
          wire: {
            kind: "range",
            from: "completedAtFrom",
            to: "completedAtTo",
            presence: "completedAtPresenceFilter",
          },
          placeholder: "Filter by completion time...",
          options: presenceOptions("Completed"),
        },
        {
          columnId: "sourceTransactionRecordId",
          kind: "idMulti",
          brandRef: { entity: "sourceTransactionRecord" },
          placeholder: "Filter received source records...",
        },
      ],
    },

    search: "lexical",
    capabilities: {
      dataQuality: {
        inputs: [
          { table: "TransactionImportRecord", match: { importId: "id" } },
          {
            table: "SourceTransactionRecord",
            match: { id: "id" },
            columns: ["deletedAt"],
            path: [membership],
          },
          {
            table: "TransactionImport",
            match: { id: "coverage" },
            columns: ["completedAt", "rowCountDeclared", "deletedAt"],
            path: [sameWindow],
          },
          {
            table: "TransactionImportRecord",
            match: { importId: "coverage" },
            path: [sameWindow],
          },
          {
            table: "SourceTransactionRecord",
            match: { id: "coverage" },
            columns: ["deletedAt"],
            path: [membership, sameWindow],
          },
        ],
        checks: [
          {
            id: "transaction_import_coverage",
            facet: "integrity",
            kind: "defect",
            label: "Statement coverage",
            placement: { field: "rowCountStored" },
            satisfiedLabel: "Declared statement coverage retained",
            message:
              "The import is missing declared rows or an unfinished statement window needs a retry.",
          },
        ],
      },
      lifecycle: "readOnly",
      timeline: "default",
    },
    extensions: {
      ports: {
        repository:
          "~/domains/transaction-import/server/repo/entity-repositories",
        reports: true,
      },
    },
  },
  (r) => [
    r
      .path("sourceTransactionRecord", "many", [
        { edge: "TransactionImportRecord.importId", direction: "incoming" },
        {
          edge: "TransactionImportRecord.statementRowId",
          direction: "outgoing",
        },
      ])
      .named("records", "Source transaction records"),
    r
      .path("sourceTransactionRecord", "many", [
        { edge: "SourceTransactionRecord.batchId", direction: "incoming" },
      ])
      .named("firstRecords", "First recorded here"),
    r
      .query("sourceObservationWithdrawal", "many", true)
      .named("withdrawnRecords", "Withdrawal proof for"),
  ],
);
