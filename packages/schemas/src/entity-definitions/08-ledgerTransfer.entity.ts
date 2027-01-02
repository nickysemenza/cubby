import { fkEdge } from "./edges";
import {
  defaultVal,
  hiddenField,
  idField,
  requiredVal,
  timestampField,
  readField,
} from "./field-policy";
import { defineEntity } from "./definition.js";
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
export default defineEntity(
  {
    key: "ledgerTransfer",
    edges: [
      fkEdge({
        column: "FinancialTransaction.ledgerTransferId",
        from: "financialTransaction",
        toEnd: {
          role: "reference",
          label: "evidence transactions",
          description: "Posted settlement evidence for this transfer.",
        },
        order: 0,
        onDelete: {
          code: "clear-evidence-link",
          effect: "detach",
          description:
            "Evidence transactions remain after their transfer is removed.",
        },
      }),
      fkEdge({
        column: "LedgerSourceClaim.ledgerTransferId",
        from: "row:LedgerSourceClaim",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "metadata",
          label: "source claims",
          description: "Canonical external evidence claimed by this transfer.",
        },
        order: 1,
        onDelete: {
          code: "soft-delete-source-claims",
          effect: "soft-delete",
          description: "Transfer-owned normalized claims are retired.",
        },
      }),
    ],

    names: { singular: "Ledger Transfer", plural: "Transfers" },
    // Ledger transfers have no name field; `displayName` ("From → To") is the
    // most identifying human-readable value a transfer carries.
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
        embeddedColumns: [
          "fromPartyId",
          "toPartyId",
          "classification",
          "amount",
          "date",
        ],
        primarySearch: { key: "q", placeholder: "Search transfer notes..." },
        rail: [{ field: "amount", sub: "date" }],
      },
      titleField: "displayName",
      domain: "finance",
      description: "Transfers recorded between ledger parties.",
      emptyState: {
        title: "No transfers yet",
        description:
          "A transfer records money moving between ledger parties after the fact, with its own evidence \u2014 logged from the household contribution ledger.",
      },
      sections: [
        {
          kind: "relation",
          id: "evidence-transactions",
          title: "Evidence transactions",
          relation: "evidence-transactions",
          weight: "answer",
          filter: { descriptor: "ledgerTransferId" },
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
          fields: ["notes"],
        },
        {
          kind: "facts",
          id: "transfer",
          title: "Transfer",
          fields: ["fromPartyId", "toPartyId", "classification"],
        },
      ],
      // The table lists the same transactions the field links.
      sameOutput: [
        ["relation:evidence-transactions", "field:evidenceTransactionIds"],
      ],
      detail: { hero: { when: { field: "date", label: "Transferred" } } },
    },
    model: {
      fields: [
        {
          key: "fromPartyId",
          column: true,
          reference: { entity: "ledgerParty" },
          control: true,
          display: {
            preview: true,
            columnGroup: "Transfer",
            width: "md",
            mobile: { slot: "title", priority: 0 },
          },
          validation: requiredVal(ledgerPartyShortcode),
        },
        {
          key: "toPartyId",
          column: true,
          reference: { entity: "ledgerParty" },
          control: true,
          display: {
            preview: true,
            columnGroup: "Transfer",
            width: "md",
            mobile: { slot: "subtitle", priority: 10 },
          },
          validation: requiredVal(ledgerPartyShortcode),
        },
        hiddenField("displayName", z.string()),
        hiddenField("fromPartyName", z.string()),
        hiddenField("toPartyName", z.string()),
        {
          key: "amount",
          column: { specialized: "minor-unit-money" },
          control: true,
          display: {
            preview: true,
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
          column: true,
          control: true,
          display: {
            preview: true,
            columnGroup: "Transfer",
            format: "plainDate",
            mobile: { slot: "meta", priority: 20 },
          },
          validation: requiredVal(plainDate),
        },
        {
          key: "notes",
          column: true,
          control: { kind: "textarea" },
          display: { columnGroup: "Evidence", listHidden: true, width: "xl" },
          validation: defaultVal(z.string().nullable(), null),
        },
        {
          display: { detail: false, list: false },
          key: "sourceClaims",
          semanticRole: "externalIdentifier",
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
        readField("classification", ledgerTransferClassification, {
          display: {
            columnGroup: "Transfer",
            width: "sm",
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
          provenance: "Transfer parties and evidence",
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
        }),
        timestampField("createdAt"),
        timestampField("updatedAt"),
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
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
      descriptors: [
        {
          columnId: "q",
          field: "search",
          kind: "text",
          label: "Search",
          placeholder: "Search transfer notes...",
          anyOf: ["notes"],
        },
        {
          columnId: "fromPartyId",
          currentMember: true,
        },
        {
          columnId: "toPartyId",
          currentMember: true,
        },
        {
          columnId: "date",
          placeholder: "Filter by transfer date...",
          stored: true,
          range: { kind: "date" },
        },
      ],
    },
    capabilities: {
      countable: false,
      dataQuality: {
        // A transfer is money movement; it has no imagery to complete.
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
        repository: "~/domains/ledger-transfer/server/repo/ledger-transfer",
      },
    },
  },
  (r) => [
    r.field("fromPartyId").named("from-party", "From party"),
    r.field("toPartyId").named("to-party", "To party"),
    r
      .path("financialTransaction", "many", [
        {
          edge: "FinancialTransaction.ledgerTransferId",
          direction: "incoming",
        },
      ])
      .named("evidence-transactions", "Evidence transactions"),
  ],
);
