import { defineEdge } from "./edges";
import { idField, readOnly, timestampField } from "./field-policy";
import { defineEntity, defineEntityModel } from "./definition.js";
import { plainDate } from "@cubby/schemas/base-entity";
import {
  financialTransactionShortcode,
  ledgerPartyShortcode,
  ledgerTransferShortcode,
} from "../identifier-fields.js";
import {
  ledgerSourceClaims,
  ledgerSourceClaimsOut,
  ledgerTransferAmount,
  ledgerTransferClassification,
  ledgerTransferEvidenceTransactionIds,
} from "@cubby/schemas/ledger-transfer-fields";
import { wholeCentAmount } from "@cubby/schemas/money";
import { z } from "zod";
/** @public The shortcode registry generator parses this module's `definition` and `readSchemas`. */
export const { definition, readSchemas } = defineEntityModel({
  key: "ledgerTransfer",
  edges: [
    defineEdge({
      key: "FinancialTransaction.ledgerTransferId",
      from: "financialTransaction",
      to: "ledgerTransfer",
      cardinality: "one",
      inverse: {
        key: "ledgerTransfer.incoming.FinancialTransaction.ledgerTransferId",
        from: "ledgerTransfer",
        to: "financialTransaction",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "FinancialTransaction.ledgerTransferId",
        constrained: true,
      },
      ownership: {
        kind: "entity",
        entity: "financialTransaction",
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
        role: "reference",
        label: "evidence transactions",
        description: "Posted settlement evidence for this transfer.",
        liveness: {
          kind: "must-target-live",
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
            kind: "disposition",
            disposition: {
              code: "clear-evidence-link",
              effect: "detach",
              description:
                "Evidence transactions remain after their transfer is removed.",
            },
            handler: null,
            order: 0,
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
      },
    }),
    defineEdge({
      key: "LedgerSourceClaim.ledgerTransferId",
      from: "row:LedgerSourceClaim",
      to: "ledgerTransfer",
      cardinality: "one",
      inverse: {
        key: "ledgerTransfer.incoming.LedgerSourceClaim.ledgerTransferId",
        from: "ledgerTransfer",
        to: "row:LedgerSourceClaim",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "LedgerSourceClaim.ledgerTransferId",
        constrained: true,
      },
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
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
        role: "metadata",
        label: "source claims",
        description: "Canonical external evidence claimed by this transfer.",
        liveness: {
          kind: "must-target-live",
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
            kind: "disposition",
            disposition: {
              code: "soft-delete-source-claims",
              effect: "soft-delete",
              description: "Transfer-owned normalized claims are retired.",
            },
            handler: null,
            order: 1,
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
      },
    }),
  ],

  names: { singular: "Ledger Transfer", plural: "Transfers" },
  route: { basePath: "ledger-transfers" },
  table: "LedgerTransfer",
  identifiers: { brand: "LedgerTransferId", shortcode: "LTR-" },
  // Ledger transfers have no name field; `fromPartyName` is the most
  // identifying human-readable value a transfer carries.
  presentation: {
    edit: {
      sections: [
        {
          id: "evidence",
          title: "Evidence",
          fields: ["sourceClaims"],
        },
      ],
    },
    list: {
      rail: [{ field: "amount", sub: "date" }],
    },
    titleField: "fromPartyName",
    domain: "finance",
    description: "Transfers recorded between ledger parties.",
    emptyState: {
      title: "No transfers yet",
      description:
        "A transfer records money moving between ledger parties after the fact, with its own evidence \u2014 logged from the household contribution ledger.",
    },
    icons: {
      phosphor: "ArrowsLeftRight",
      sfSymbol: "arrow.left.arrow.right.circle",
      emoji: "🔁",
    },
    detail: {
      summary: [
        {
          kind: "fields",
          id: "amount",
          title: "Amount",
          fields: ["amount"],
        },
        {
          kind: "fields",
          id: "date",
          title: "Date",
          fields: ["date"],
        },
        {
          kind: "records",
          id: "from",
          title: "From",
          viewKey: "relation:from-party",
        },
        {
          kind: "records",
          id: "to",
          title: "To",
          viewKey: "relation:to-party",
        },
        {
          kind: "fields",
          id: "classification",
          title: "Classification",
          fields: ["classification"],
        },
        {
          kind: "records",
          id: "financial-evidence",
          title: "Financial evidence",
          viewKey: "relation:evidence-transactions",
        },
      ],

      hero: {
        when: { field: "date", label: "Transferred" },
      },
      sections: [
        {
          kind: "fields",
          id: "overview",
          title: "Record",
          fields: ["fromPartyId", "toPartyId", "amount", "date", "notes"],
        },
        {
          kind: "fields",
          id: "coverage",
          title: "Coverage and summaries",
          fields: ["classification", "createdAt", "updatedAt"],
        },
        {
          kind: "fields",
          id: "transfer-evidence",
          title: "Evidence transactions",
          fields: ["evidenceTransactionIds"],
        },
      ],
    },
  },
  model: {
    fields: [
      {
        key: "fromPartyId",
        kind: "identifier",
        reference: { entity: "ledgerParty" },
        control: { kind: "specialized", renderer: "entity-select" },
        display: {
          columnGroup: "Transfer",
          width: "md",
          mobile: { slot: "title", priority: 0 },
        },
        validation: {
          read: ledgerPartyShortcode,
          create: ledgerPartyShortcode,
          update: ledgerPartyShortcode.optional(),
        },
      },
      {
        key: "toPartyId",
        kind: "identifier",
        reference: { entity: "ledgerParty" },
        control: { kind: "specialized", renderer: "entity-select" },
        display: {
          columnGroup: "Transfer",
          width: "md",
          mobile: { slot: "subtitle", priority: 10 },
        },
        validation: {
          read: ledgerPartyShortcode,
          create: ledgerPartyShortcode,
          update: ledgerPartyShortcode.optional(),
        },
      },
      {
        display: { detail: false, list: false },
        key: "fromPartyName",
        kind: "text",
        validation: readOnly(z.string()),
      },
      {
        display: { detail: false, list: false },
        key: "toPartyName",
        kind: "text",
        validation: readOnly(z.string()),
      },
      {
        key: "amount",
        kind: "number",
        control: { kind: "number", renderer: "money" },
        display: {
          columnGroup: "Transfer",
          columnBar: true,
          width: "sm",
          format: "currency",
          mobile: { slot: "trailing", priority: 1 },
        },
        validation: {
          read: wholeCentAmount,
          create: ledgerTransferAmount,
          update: ledgerTransferAmount.optional(),
        },
      },
      {
        key: "date",
        kind: "date",
        control: { kind: "date" },
        display: {
          columnGroup: "Transfer",
          format: "plainDate",
          mobile: { slot: "meta", priority: 20 },
        },
        validation: {
          read: plainDate,
          create: plainDate,
          update: plainDate.optional(),
        },
      },
      {
        key: "notes",
        kind: "text",
        nullable: true,
        control: { kind: "textarea" },
        display: { columnGroup: "Evidence", width: "xl" },
        validation: {
          read: z.string().nullable(),
          create: z.string().nullable().default(null),
          update: z.string().nullable().optional(),
        },
      },
      {
        display: { detail: false, list: false },
        key: "sourceClaims",
        semanticRole: "externalIdentifier",
        kind: "json",
        control: {
          kind: "specialized",
          renderer: "structured-field",
        },
        provenance: {
          kind: "relation",
          sources: [{ label: "Source claims" }],
        },
        validation: {
          read: ledgerSourceClaimsOut,
          create: ledgerSourceClaims.nullable().default([]),
          update: ledgerSourceClaims.nullable().optional(),
        },
      },
      {
        key: "evidenceTransactionIds",
        kind: "identifier",
        reference: { entity: "financialTransaction", multiple: true },
        control: { kind: "specialized", renderer: "entity-multi-select" },
        display: {
          columnGroup: "Evidence",
          columnLabel: "Evidence",
          width: "sm",
          mobile: { slot: "hidden", priority: 0 },
        },
        validation: {
          read: z.array(financialTransactionShortcode),
          create: ledgerTransferEvidenceTransactionIds.nullable().default([]),
          update: ledgerTransferEvidenceTransactionIds.nullable().optional(),
        },
      },
      idField(ledgerTransferShortcode),
      {
        key: "classification",
        kind: "json",
        display: {
          list: false,
          renderer: { detail: "ledger-transfer-classification" },
          valueOptions: [
            {
              value: "internal_move",
              label: "Internal move",
              color: "neutral-status",
            },
            {
              value: "contribution",
              label: "Contribution",
              color: "positive",
            },
            {
              value: "household_distribution",
              label: "Household distribution",
              color: "info",
            },
            {
              value: "reimbursement",
              label: "Reimbursement",
              color: "warning",
            },
          ],
          optionRole: "status",
          optionColor: "neutral-status",
        },
        provenance: {
          kind: "derived",
          sources: [{ label: "Transfer parties and evidence" }],
        },
        explanation: {
          ruleId: "ledger-transfer.classification",
          description:
            "Classification is derived from the transfer's source and destination party roles together with its recorded evidence.",
          readPath: "classification",
          sourceDependencies: [
            { path: "fromPartyId", label: "Source party" },
            { path: "toPartyId", label: "Destination party" },
            {
              path: "evidenceTransactionIds",
              label: "Evidence transactions",
            },
          ],
        },
        validation: readOnly(ledgerTransferClassification),
      },
      timestampField("createdAt"),
      timestampField("updatedAt"),
      { output: false, key: "shortcode", kind: "text" },
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
    ],
    storage: [
      {
        key: "id",
        specialized: "primary-key:LedgerTransferId",
      },
      { key: "shortcode", specialized: "shortcode" },
      "fromPartyId",
      "toPartyId",
      { key: "amount", specialized: "minor-unit-money" },
      "date",
      "notes",
      { key: "createdAt" },
      { key: "updatedAt", specialized: "updated-at" },
      "deletedAt",
    ],

    sort: {
      fields: ["date", "amount", "createdAt", "updatedAt"],
    },
    intents: {
      fields: {
        full: [
          "fromPartyId",
          "toPartyId",
          "amount",
          "date",
          "notes",
          "sourceClaims",
        ],
      },
      create: ["full"],
      update: ["full"],
    },
  },

  // A durable movement between ledger parties; it is never spend.
  storage: {
    indexes: [{ on: ["date"] }],
    checks: [
      {
        name: "LedgerTransfer_amount_whole_cent_check",
        sql: "{amount} > 0 AND {amount} <= 100000000000000",
      },
    ],
    relations: {
      fromParty: {
        field: "fromPartyId",
        relationName: "LedgerTransferFromParty",
      },
      toParty: { field: "toPartyId", relationName: "LedgerTransferToParty" },
      evidenceTransactions: { many: "financialTransaction" },
      sourceClaims: { many: "ledgerSourceClaim" },
    },
  },
  filters: {
    audit: true,
    schema: {
      module: "@cubby/schemas/ledger-transfer",
      export: "ledgerTransferFilterFields",
    },
    descriptors: [
      {
        columnId: "fromPartyId",
        kind: "idMulti",
        placeholder: "Filter by from party...",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
      },
      {
        columnId: "toPartyId",
        kind: "idMulti",
        placeholder: "Filter by to party...",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
      },
      {
        columnId: "date",
        kind: "range",
        placeholder: "Filter by transfer date...",
        deriveSchema: true,
        stored: true,
        range: { kind: "date" },
      },
    ],
  },

  search: false,
  capabilities: {
    images: { storage: false },
    countable: false,
    delete: { mode: "soft", bulk: true },
    merge: false,
    dataQuality: {
      inputs: [
        {
          table: "FinancialTransaction",
          match: { ledgerTransferId: "id" },
          columns: ["deletedAt", "status"],
        },
      ],

      // A cash transfer with no statement records why, instead of staying open.
      exceptions: true,
      checks: [
        {
          id: "ledger_transfer_transaction",
          satisfiedLabel: "Transaction evidence linked",
          placement: { section: "evidence-transactions" },
          facet: "settlement",
          label: "Transaction",
          message:
            "No live, non-void financial transaction evidences this transfer.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      repository: {
        module: "~/server/domains/ledger-transfer/repo/ledger-transfer",
        export: "ledgerTransferRepository",
      },
    },
  },
});

export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
        r.field("fromPartyId").named("from-party", "From party"),
        "ledgerParty.outgoing-transfers",
      ),
      r.declare(
        r.field("toPartyId").named("to-party", "To party"),
        "ledgerParty.incoming-transfers",
      ),
      r.declare(
        r
          .path("financialTransaction", "many", [
            {
              edge: "FinancialTransaction.ledgerTransferId",
              direction: "incoming",
            },
          ])
          .named("evidence-transactions", "Evidence transactions"),
        "financialTransaction.ledger-transfer",
      ),
    ],
  }),
  readSchemas,
);
