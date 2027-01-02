import { presenceOptions, relatedFilterTriplet } from "./filter-helpers";
import { fkEdge } from "./edges";
import {
  defaultVal,
  hiddenField,
  idField,
  optionalVal,
  requiredVal,
  timestampField,
  readField,
} from "./field-policy";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import {
  financialAccountAuthorizedUsers,
  financialAccountFundingPeriods,
} from "../financial-account-party-fields";
import { defineEntity } from "./definition.js";
import { displayItemsField, labelField } from "./label-field.js";
import {
  financialAccountCardNumbers,
  financialAccountIdentity,
  financialAccountNetwork,
  financialAccountSourceAliases,
} from "@cubby/schemas/financial-account-fields";
import {
  financialAccountShortcode,
  ledgerPartyShortcode,
  vendorShortcode,
} from "../identifier-fields.js";
import { z } from "zod";
export default defineEntity(
  {
    key: "financialAccount",
    edges: [
      fkEdge({
        column: "FinancialTransaction.accountId",
        from: "financialTransaction",
        toEnd: {
          role: "transaction",
          label: "financial transactions",
          description:
            "A settlement-side event recorded by this financial account.",
        },
        order: 1,
        onDelete: {
          code: "block-live-financial-transactions",
          effect: "block",
          description:
            "An account cannot be deleted while live financial transactions still retain settlement evidence against it.",
        },
      }),
      fkEdge({
        column: "Purchase.pointsAccountId",
        from: "purchase",
        toEnd: {
          role: "reference",
          label: "points purchases",
          description:
            "Purchases that spent points or miles from this account.",
        },
        order: 2,
        onDelete: {
          code: "block-live-points-purchase",
          effect: "block",
          description:
            "An account cannot be deleted while a live purchase says its points were spent there.",
        },
      }),
      fkEdge({
        column: "SourceTransactionRecord.accountId",
        from: "sourceTransactionRecord",
        ordinary: true,
        toEnd: {
          role: "reference",
          label: "Source transaction records",
          description:
            "Source transaction record accountId references Financial Account.",
        },
        order: 3,
        onDelete: {
          code: "block-live-source-transaction-records",
          effect: "block",
          description:
            "An account cannot be deleted while live statement rows are assigned to it. The column is nullable, so detaching would succeed silently — and it would discard the triage judgment that put the row on this account while leaving the row looking untriaged.",
        },
      }),
    ],

    names: { singular: "Financial Account", plural: "Accounts" },
    route: {
      listColumns: {
        module: "~/domains/finance/ui/list-columns",
        export: "financialAccountListOverride",
      },
    },
    presentation: {
      searchFacts: ["providerVendorName", "network"],
      list: {
        embeddedColumns: [
          "identity",
          "providerVendorId",
          "ledgerPartyId",
          "transactionCount",
        ],
        rail: [{ field: "transactionCount" }],
      },
      titleField: "name",
      domain: "finance",
      description: "Accounts that provide settlement evidence.",
      emptyState: {
        title: "No financial accounts yet",
        description:
          "Add an account to retain statement and receipt evidence for settlement.",
        actionLabel: "New Account",
      },
      sections: [
        {
          kind: "report",
          id: "unresolved-transactions",
          title: "Transactions needing review",
          report: "financialAccount.review-summary",
          weight: "answer",
        },
        {
          kind: "relation",
          id: "transactions",
          title: "Transactions",
          relation: "transactions",
          weight: "answer",
          filter: { descriptor: "accountId" },
          whenEmpty: "create:financialTransaction",
        },
        {
          kind: "relation",
          id: "points-purchases",
          title: "Points purchases",
          relation: "points-purchases",
          filter: { descriptor: "pointsAccountId" },
          columns: [
            "vendorId",
            "date",
            "pointsUsed",
            "expenseTotal",
            "products",
            "financialReconciliation",
          ],
        },
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            {
              title: "Transactions",
              show: "field:transactionCount",
              jump: "transactions",
            },
            { title: "Spend over 12 months", show: "chart:expenses" },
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
          id: "account",
          title: "Account",
          fields: ["identity", "network", "providerVendorId", "ledgerPartyId"],
        },
        {
          kind: "facts",
          id: "cards",
          title: "Cards and people",
          fields: ["cardNumbers", "primaryCardholderId", "authorizedUsers"],
        },
        {
          // How statements are matched to this account and who funds it.
          kind: "facts",
          id: "setup",
          title: "Statement names and funding",
          fields: ["sourceAliases", "fundingPeriods"],
          fold: "folded",
        },
      ],
      detail: {
        activityRelations: [{ relation: "purchases", dateField: "date" }],

        omitRelations: {
          vendors:
            "Three joins through transactions; the Transactions table links each transaction's vendor.",
          purchases:
            "Two joins through transactions; the Transactions table links each transaction's purchase.",
        },
      },
    },
    model: {
      fields: [
        {
          key: "name",
          column: true,
          control: true,
          display: {},
          validation: requiredVal(z.string().min(1)),
        },
        {
          key: "identity",
          column: {
            specialized: "json:identity",
            type: {
              module: "@cubby/schemas/financial-account",
              export: "FinancialAccountIdentity",
            },
          },
          semanticRole: "externalIdentifier",
          control: { kind: "specialized", renderer: "structured-field" },
          display: {
            columnGroup: "Account",
            readPath: "identity.kind",
            renderer: { detail: "financial-account-identity" },
            mobile: { slot: "subtitle", priority: 10 },
            listOrder: 3,
            valueOptions: [
              {
                value: "credit_card",
                label: "Credit card",
                color: "neutral-status",
              },
              {
                value: "bank_account",
                label: "Bank account",
                color: "neutral-status",
              },
              {
                value: "stored_value",
                label: "Gift card or store credit",
                color: "neutral-status",
              },
              {
                value: "cash",
                label: "Cash",
                color: "neutral-status",
              },
              {
                value: "loan",
                label: "Loan",
                color: "neutral-status",
              },
              {
                value: "other",
                label: "Other",
                color: "neutral-status",
              },
            ],
            optionRole: "category",
            optionColor: "domain-finance",
            optionGlyph: "finance",
          },
          validation: requiredVal(financialAccountIdentity),
        },
        {
          audit: false,
          key: "network",
          description:
            "Credit-card payment network, stored in identity. Choose none without explicit network evidence.",
          provenance: {
            kind: "relation",
            sources: [{ label: "Account identity" }],
          },
          control: {
            options: [
              {
                value: "visa",
                label: "Visa",
                description: "Visa payment network.",
              },
              {
                value: "mastercard",
                label: "Mastercard",
                description: "Mastercard payment network.",
              },
              {
                value: "amex",
                label: "American Express",
                description: "American Express payment network.",
              },
              {
                value: "discover",
                label: "Discover",
                description: "Discover payment network.",
              },
              {
                value: "other",
                label: "Other",
                description:
                  "An explicitly identified payment network outside the listed networks; not an unknown network.",
              },
            ],
            suggest: {
              basis: ["name", "identity", "notes", "sourceAliases"],
              backedBy: [{ column: "identity" }],
              allowNone: true,
              // Financial identity controls statement/account matching.
              apply: "review",
              rules: [
                "Choose a payment network only from explicit network evidence in the account name, identity, saved notes or statement evidence. An issuer name or card tier does not establish a network. Choose none for missing, conflicting or ambiguous evidence; never use Other to mean unknown. Preserve the saved identity until reviewed and applied; never change the account kind.",
              ],
            },
          },
          display: {
            columnGroup: "Account",
            mobile: { slot: "trailing", priority: 10 },
            optionRole: "category",
            optionColor: "domain-finance",
            optionGlyph: "finance",
            listHidden: true,
          },
          validation: optionalVal(financialAccountNetwork.nullable()),
        },
        {
          key: "sourceAliases",
          column: {
            defaultValue: "'[]'::jsonb",
            specialized: "json:sourceAliases",
            type: {
              module: "@cubby/schemas/financial-account",
              export: "FinancialAccountSourceAlias",
              array: true,
            },
          },
          semanticRole: "externalIdentifier",
          control: { kind: "specialized", renderer: "source-aliases" },
          display: {
            columnGroup: "Evidence",
            columnLabel: "Aliases",
            width: "xs",
            readPath: "sourceAliases",
            format: "arrayCount",
            detailLabelPath: "sourceAliasesLabel",
            listHidden: true,
          },
          validation: defaultVal(financialAccountSourceAliases, []),
        },
        {
          key: "cardNumbers",
          column: {
            defaultValue: "'[]'::jsonb",
            specialized: "json:cardNumbers",
            type: {
              module: "@cubby/schemas/financial-account",
              export: "FinancialAccountCardNumber",
              array: true,
            },
          },
          semanticRole: "externalIdentifier",
          description:
            "Every last four this account has presented, dated: the primary card the statement labels it with (a reissue is an older primary with validTo), wallet device numbers, sibling cards, or gift-card instances.",
          control: { kind: "specialized", renderer: "structured-field" },
          display: { list: false, detailLabelPath: "cardNumbersLabel" },
          validation: defaultVal(financialAccountCardNumbers, []),
        },
        {
          key: "providerVendorId",
          column: true,
          description:
            "The organization providing or servicing this account: bank, card issuer, loan servicer, wallet or stored-value provider. Multiple accounts may share a provider; card co-branding does not establish the provider.",
          reference: { entity: "vendor" },
          control: {
            suggest: {
              basis: ["name", "identity", "notes", "sourceAliases"],
              apply: "review",
            },
          },
          display: {
            columnGroup: "Account",
            columnLabel: "Provider",
            listOrder: 4,
          },
          validation: defaultVal(vendorShortcode.nullable(), null),
        },
        {
          key: "primaryCardholderId",
          column: true,
          description:
            "The member who alone makes purchases outside authorized-user periods. Independent of funding; a conflicting primary cardholder also blocks payment-account inventory ownership.",
          resolution: {
            reset: {
              primaryCardholderId: null,
              primaryCardholderMode: "inherit",
            },
            none: {
              primaryCardholderId: null,
              primaryCardholderMode: "explicit",
            },
            inherit: {
              mode: {
                field: "primaryCardholderMode",
                inherit: "inherit",
                explicitIfSet: true,
              },
              from: [
                {
                  path: "ledger-party.id",
                  when: { field: "kind", value: "member" },
                },
              ],
            },
            labels: { unresolved: "No member cardholder", none: "None" },
          },
          reference: {
            entity: "ledgerParty",
            filters: [{ field: "kind", values: ["member"] }],
          },
          control: {
            suggest: {
              basis: [
                "name",
                "identity",
                "notes",
                "authorizedUsers",
                "fundingPeriods",
              ],
              // Assigns who made purchases outside authorized-user periods.
              apply: "review",
            },
          },
          display: { columnGroup: "People", listOrder: 2 },
          validation: defaultVal(ledgerPartyShortcode.nullable(), null),
        },
        {
          output: false,
          key: "primaryCardholderMode",
          column: {
            defaultValue: "'inherit'",
            specialized: "enum:inheritance-mode",
          },
          kind: "enum",
          validation: {
            read: null,
            create: z.enum(["inherit", "explicit"]).default("inherit"),
            update: z.enum(["inherit", "explicit"]).optional(),
          },
        },
        {
          key: "authorizedUsers",
          column: {
            defaultValue: "'[]'::jsonb",
            specialized: "json:authorizedUsers",
            type: {
              module: "@cubby/schemas/financial-account",
              export: "FinancialAccountPartyPeriod",
              array: true,
            },
          },
          collection: { key: ["ledgerPartyId", "validFrom"] },
          description:
            "Members authorized to use this credit card, with inclusive membership dates.",
          control: { kind: "specialized", renderer: "structured-field" },
          display: { list: false, itemsPath: "authorizedUserItems" },
          validation: defaultVal(financialAccountAuthorizedUsers, []),
        },
        {
          key: "fundingPeriods",
          column: {
            defaultValue: "'[]'::jsonb",
            specialized: "json:fundingPeriods",
            type: {
              module: "@cubby/schemas/financial-account",
              export: "FinancialAccountPartyPeriod",
              array: true,
            },
          },
          collection: { key: ["ledgerPartyId", "validFrom"] },
          description:
            "Dated funding parties. Empty uses the account Ledger Party; gaps in a nonempty history are unknown. Does not change inventory ownership.",
          control: { kind: "specialized", renderer: "structured-field" },
          display: { list: false, itemsPath: "fundingPeriodItems" },
          validation: defaultVal(financialAccountFundingPeriods, []),
        },
        {
          key: "ledgerPartyId",
          column: true,
          reference: { entity: "ledgerParty" },
          control: true,
          display: { columnGroup: "People", width: "md", listOrder: 1 },
          validation: defaultVal(ledgerPartyShortcode.nullable(), null),
        },
        {
          key: "notes",
          column: true,
          control: { kind: "textarea" },
          display: { columnGroup: "Evidence", width: "xl", listHidden: true },
          validation: defaultVal(z.string().nullable(), null),
        },
        idField(financialAccountShortcode),
        hiddenField("ledgerPartyName", z.string().nullable()),
        hiddenField("providerVendorName", z.string().nullable()),
        readField("transactionCount", z.number().int().nonnegative(), {
          display: { columnGroup: "Activity", columnBar: true, listOrder: 5 },
          provenance: {
            kind: "derived",
            sources: [
              { entity: "financialTransaction", relation: "transactions" },
            ],
          },
          explanation: {
            ruleId: "financial-account.transaction-count",
            description:
              "Transaction count is the number of live financial transactions linked to this account.",
            readPath: "transactionCount",
          },
        }),
        timestampField("createdAt"),
        timestampField("updatedAt"),
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
        // Server-composed text for the structured detail fields above (`display.detailLabelPath`).
        labelField("sourceAliasesLabel", "Source aliases"),
        labelField("cardNumbersLabel", "Card numbers"),
        displayItemsField("authorizedUserItems", "Authorized users"),
        displayItemsField("fundingPeriodItems", "Funding periods"),
      ],

      rows: {
        cards: { label: "Card numbers", json: "cardNumbers" },
        aliases: { label: "Source aliases", json: "sourceAliases" },
      },
      derived: {
        transactionCount: { rollup: "count", via: "transactions" },
        identityKind: {
          type: "enum",
          options: [
            "credit_card",
            "bank_account",
            "stored_value",
            "cash",
            "loan",
            "other",
          ],
        },
        // At least one source alias.
        hasSourceAlias: { type: "boolean" },
        // Any card the account has ever presented, not only today's primary.
        last4: { via: "cards.last4" },
        // Both match on the same alias.
        source: { via: "aliases.source" },
        externalAccountId: { via: "aliases.externalAccountId" },
      },
      sort: {
        fields: ["name", "transactionCount", "createdAt", "updatedAt"],
        // A name roster reads A→Z; the table's blanket descending default was
        // opening the account list backwards.
      },
      intents: {
        fields: {
          capture: [
            "network",
            "name",
            "identity",
            "cardNumbers",
            "providerVendorId",
            "sourceAliases",
            "notes",
          ],
          full: [
            "network",
            "primaryCardholderId",
            "primaryCardholderMode",
            "authorizedUsers",
            "fundingPeriods",
            "name",
            "identity",
            "cardNumbers",
            "providerVendorId",
            "sourceAliases",
            "notes",
          ],
          identity: ["name", "sourceAliases", "notes"],
        },
        create: ["capture", "full"],
        update: ["full", "identity"],
      },
    },

    storage: {
      indexes: [
        { on: ["name"] },
        { on: ["providerVendorId", "ledgerPartyId"] },
      ],
      checks: [
        {
          name: "FinancialAccount_provider_non_cash_check",
          sql: "{providerVendorId} IS NULL OR {identity}->>'kind' <> 'cash'",
        },
      ],
      relations: {
        ledgerParty: "ledgerPartyId",
        transactions: { many: "financialTransaction" },
      },
    },
    filters: {
      schema: {
        module: "@cubby/schemas/financial-account",
        export: "financialAccountFilterFields",
      },
      descriptors: [
        {
          columnId: "primaryCardholderId",
          currentMember: true,
          deriveSchema: true,
        },
        {
          columnId: "providerVendorId",
          placeholder: "Filter by provider...",
          deriveSchema: true,
        },
        {
          columnId: "ledgerPartyId",
          currentMember: true,
          deriveSchema: true,
        },
        {
          columnId: "name",
          field: "search",
          urlKey: "q",
          kind: "text",
          placeholder: "Search accounts...",
          deriveSchema: true,
          anyOf: ["name"],
        },
        {
          columnId: "identity",
          field: "identityKind",
          kind: "multiselect",
          derived: "identityKind",
          placeholder: "Filter by account type...",
          options: [
            { value: "credit_card", label: "Credit card" },
            { value: "bank_account", label: "Bank account" },
            { value: "stored_value", label: "Stored value" },
            { value: "cash", label: "Cash" },
            { value: "loan", label: "Loan" },
            { value: "other", label: "Other" },
          ],
        },
        {
          columnId: "sourceAliases",
          urlKey: "aliases",
          field: "sourceAliasPresenceFilter",
          kind: "presence",
          derived: "hasSourceAlias",
          placeholder: "Filter aliases...",
          options: presenceOptions("Has aliases"),
        },
        {
          columnId: "last4",
          kind: "multiselect",
          placeholder: "Filter by last four digits...",
        },
        {
          columnId: "source",
          kind: "multiselect",
        },
        {
          columnId: "externalAccountId",
          kind: "multiselect",
        },
        ...relatedFilterTriplet({
          columnId: "related:financialAccount.transactions",
          field: "financialTransactionSearch",
          urlKey: "related-financialTransaction",
          entity: "financialTransaction",
          label: "related transactions",
          idColumnId: "financialTransactionId",
          presenceColumnId: "financialTransactionPresenceFilter",
        }),
        ...relatedFilterTriplet({
          columnId: "related:financialAccount.purchases",
          field: "purchaseSearch",
          urlKey: "related-purchase",
          entity: "purchase",
          label: "related purchases",
          idColumnId: "purchaseId",
          presenceColumnId: "purchasePresenceFilter",
        }),
        ...relatedFilterTriplet({
          columnId: "related:financialAccount.vendors",
          field: "vendorSearch",
          urlKey: "related-vendor",
          entity: "vendor",
          label: "related vendors",
          idColumnId: "vendorId",
          presenceColumnId: "vendorPresenceFilter",
        }),
      ],
    },

    search: {
      mode: "semantic",
      inputs: [
        ...imageDescriptionInputs("financialAccount"),

        {
          table: "Vendor",
          match: { id: "providerVendorId" },
          columns: ["name", "deletedAt"],
        },
      ],
    },
    capabilities: {
      suggestions: ["transfer_pair"],
      classificationPolicies: [
        {
          classifier: "identity",
          fields: ["network", "primaryCardholderId", "authorizedUsers"].map(
            (field) => ({
              field,
              byValue: { credit_card: "unknown" as const },
              otherwise: "not_allowed" as const,
              refusal:
                "Only applies to credit-card accounts. Leave this field out of the update for other accounts.",
            }),
          ),
        },
      ],
      images: {
        displaySources: [
          {
            relationPath: ["provider-vendor"],
            sourceClass: "brand-mark",
          },
        ],
      },
      dataQuality: {
        inputs: [
          {
            table: "Vendor",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [
              { table: "FinancialAccount", from: "providerVendorId", to: "id" },
            ],
          },
          ...attachedImageInputs([
            { table: "Vendor", from: "id", to: "id" },
            { table: "FinancialAccount", from: "providerVendorId", to: "id" },
          ]),
          {
            table: "Vendor",
            match: { id: "providerVendorId" },
            columns: ["name", "deletedAt"],
          },
        ],

        checks: [
          {
            id: "financial_account_ledger_party",
            satisfiedLabel: "Ledger party recorded",
            placement: { field: "ledgerPartyId" },
            facet: "linkage",
            label: "Ledger party",
            message: "No ledger party is linked to this account.",
          },
          {
            id: "financial_account_provider",
            satisfiedLabel: "Provider recorded",
            placement: { field: "providerVendorId" },
            facet: "identity",
            label: "Provider",
            message:
              "No financial institution vendor is linked to this account.",
          },
        ],
      },
    },
    extensions: {
      ports: {
        reports: true,
        repository: "~/domains/financial-account/server/repo/financial-account",
      },
    },
  },
  (r) => [
    r
      .field("primaryCardholderId")
      .named("primary-cardholder", "Primary cardholder"),
    r.field("providerVendorId").named("provider-vendor", "Provider"),
    r.field("ledgerPartyId").named("ledger-party", "Ledger party"),
    r
      .path("financialTransaction", "many", [
        { edge: "FinancialTransaction.accountId", direction: "incoming" },
      ])
      .named("transactions", "Transactions", {
        view: {
          columnGroup: "Activity",
          order: "newest",
        },
      }),
    r
      .path("purchase", "many", [
        { edge: "FinancialTransaction.accountId", direction: "incoming" },
        {
          edge: "FinancialTransactionAllocation.transactionId",
          direction: "incoming",
        },
        {
          edge: "FinancialTransactionAllocation.purchaseId",
          direction: "outgoing",
        },
      ])
      .named("purchases", "Purchases", {
        view: { columnGroup: "Activity", order: "newest" },
      }),
    // Points are not money, so these need no transaction on the account.
    r
      .path("purchase", "many", [
        { edge: "Purchase.pointsAccountId", direction: "incoming" },
      ])
      .named("points-purchases", "Points purchases", {
        view: { columnGroup: "Activity", order: "newest" },
      }),
    r
      .path("vendor", "many", [
        { edge: "FinancialTransaction.accountId", direction: "incoming" },
        {
          edge: "FinancialTransactionAllocation.transactionId",
          direction: "incoming",
        },
        {
          edge: "FinancialTransactionAllocation.purchaseId",
          direction: "outgoing",
        },
        { edge: "Purchase.vendorId", direction: "outgoing" },
      ])
      .named("vendors", "Vendors", { view: { columnGroup: "Activity" } }),
  ],
);
