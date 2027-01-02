import { booleanOptions, presenceOptions } from "./filter-helpers";
import { attachedImageInputs } from "./image-description-inputs";
import { fkEdge } from "./edges";
import {
  defaultVal,
  readField,
  recordBaseFields,
  requiredVal,
} from "./field-policy";
import { z } from "zod";
import { dateTime } from "../codec";
import {
  ledgerPartyShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "../identifier-fields.js";
import { defineEntity } from "./definition.js";

export default defineEntity(
  {
    key: "vendorAccount",
    edges: [
      fkEdge({
        column: "BrowserRepairProposal.vendorAccountId",
        from: "row:BrowserRepairProposal",
        ownership: {
          kind: "excluded",
          reason: "Run-owned purchase repair proposal record.",
        },
        toEnd: {
          role: "history",
          label: "browser repair proposals",
          description:
            "Pending and applied Chrome investigation repair proposals for this vendor account.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Proposals cascade on hard delete and refuse application if the vendor account was deleted.",
          },
        },
        order: 91,
        onDelete: {
          code: "preserve-browser-companion",
          effect: "preserve",
          description:
            "Soft-deleting a vendor account keeps historical proposals readable while refusing writes.",
        },
        onMerge: {
          code: "preserve-browser-companion",
          effect: "preserve",
          description:
            "Repair proposals remain tied to the original vendor account Run.",
        },
      }),
      fkEdge({
        column: "Purchase.vendorAccountId",
        from: "purchase",
        toEnd: {
          role: "reference",
          label: "purchases",
          description:
            "A purchase fetched through this member-owned vendor login.",
        },
        order: 0,
        onDelete: {
          code: "block-purchases",
          effect: "block",
          description:
            "Fetched purchases retain the vendor account that supplied their evidence.",
        },
        onMerge: {
          code: "repoint-purchases",
          effect: "repoint",
          description:
            "Purchases fetched through the duplicate account name the surviving account.",
        },
      }),
      fkEdge({
        column: "UtilityBill.vendorAccountId",
        from: "row:UtilityBill",
        ownership: { kind: "column", column: "UtilityBill.vendorAccountId" },
        toEnd: {
          role: "metadata",
          label: "utility bills",
          description: "Bills issued to this account, with use by service.",
        },
        order: 3,
        onDelete: {
          code: "block-utility-bills",
          effect: "block",
          description: "Utility bills name the account they were issued to.",
        },
        onMerge: {
          code: "repoint-utility-bills",
          effect: "repoint",
          description: "Utility bills move to the surviving account.",
        },
      }),
      fkEdge({
        column: "Run.vendorAccountId",
        from: "run",
        toEnd: {
          role: "history",
          label: "import runs",
          description: "A durable run executed for this vendor account.",
        },
        order: 1,
        onDelete: {
          code: "block-runs",
          effect: "block",
          description: "Import runs retain their vendor-account scope.",
        },
        onMerge: {
          code: "repoint-runs",
          effect: "repoint",
          description: "Import runs move their scope to the surviving account.",
        },
      }),
      fkEdge({
        column: "ImportSourceClaim.vendorAccountId",
        from: "row:ImportSourceClaim",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "history",
          label: "import source claims",
          description:
            "An idempotent source claim scoped to this vendor account.",
        },
        order: 2,
        onDelete: {
          code: "block-source-claims",
          effect: "block",
          description:
            "Replay-safe source claims retain their vendor-account scope.",
        },
        onMerge: {
          code: "repoint-source-claims",
          effect: "repoint",
          description:
            "Replay-safe source claims scope to the surviving account.",
        },
      }),
    ],
    presentation: {
      list: {
        embeddedColumns: [
          "vendorId",
          "ledgerPartyId",
          "purchaseCount",
          "lastRunAt",
          "lastSuccessAt",
        ],
        primarySearch: {
          key: "displayName",
          placeholder: "Search vendor accounts...",
        },
        rail: [{ field: "purchaseCount" }],
      },
      titleField: "displayName",
      domain: "purchases",
      description: "A member's purchasing relationship with a vendor.",
      emptyState: {
        title: "No vendor accounts yet",
        description:
          "Connect a member to their purchases, including guest checkout and in-store purchases.",
        actionLabel: "Add vendor account",
      },
      sections: [
        {
          kind: "relation",
          id: "purchases",
          title: "Purchases",
          relation: "purchases",
          weight: "answer",
          filter: { descriptor: "vendorAccountId" },
          whenEmpty: "create:purchase",
        },
        {
          kind: "relation",
          id: "emails",
          title: "Emails",
          relation: "emails",
          filter: { descriptor: "vendorAccountId" },
          // Linked, then suggestions to act on, then dismissals, newest first.
          sort: { field: "linkState", direction: "asc" },
        },
        {
          kind: "relation",
          id: "runs",
          title: "Runs",
          relation: "runs",
          filter: { descriptor: "vendorAccountId" },
          weight: "evidence",
        },
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            {
              title: "Purchases",
              show: "field:purchaseCount",
              jump: "purchases",
            },
            { title: "Spend over 12 months", show: "chart:expenses" },
          ],
        },
        {
          kind: "facts",
          id: "account",
          title: "Account",
          fields: [
            "vendorId",
            "ledgerPartyId",
            "inventoryOwnerDefaultEnabled",
            "standingMailPurchaser",
          ],
        },
        {
          kind: "facts",
          id: "checks",
          title: "Order checks",
          fields: ["lastRunAt", "lastSuccessAt"],
        },
      ],
      detail: {
        activityRelations: [{ relation: "purchases", dateField: "date" }],
      },
    },
    model: {
      fields: [
        readField("displayName", z.string(), {
          provenance: {
            kind: "derived",
            sources: [
              { entity: "vendor", relation: "vendor" },
              { entity: "ledgerParty", relation: "ledger-party" },
            ],
          },
          display: {},
        }),
        {
          key: "vendorId",
          column: true,
          reference: { entity: "vendor" },
          control: true,
          display: {
            columnGroup: "Account",
            mobile: { slot: "subtitle", priority: 10 },
            labelPath: "vendorName",
          },
          validation: requiredVal(vendorShortcode),
        },
        {
          key: "ledgerPartyId",
          column: true,
          reference: { entity: "ledgerParty" },
          control: true,
          display: { columnGroup: "Account", labelPath: "ledgerPartyName" },
          validation: requiredVal(ledgerPartyShortcode),
        },
        {
          key: "inventoryOwnerDefaultEnabled",
          column: {
            defaultValue: true,
          },
          label: "Default inventory owner",
          description:
            "On by default so orders on this account inherit this member as inventory owner. Turn off for shared household stores.",
          control: true,
          display: { list: false },
          validation: defaultVal(z.boolean(), true),
        },
        {
          key: "standingMailPurchaser",
          column: { defaultValue: false },
          label: "Standing purchaser for own mail",
          control: true,
          display: { list: false },
          validation: defaultVal(z.boolean(), false),
        },
        readField("lastRunAt", dateTime.nullable(), {
          provenance: "Latest Run start for this account",
          display: { columnGroup: "Imports", format: "timestamp" },
        }),
        readField("lastSuccessAt", dateTime.nullable(), {
          provenance: "Latest completed Run end for this account",
          display: {
            columnGroup: "Imports",
            columnLabel: "Last success",
            format: "timestamp",
          },
        }),
        readField("purchaseCount", z.number().int().nonnegative(), {
          display: { columnGroup: "Imports", columnBar: true, width: "sm" },
          provenance: {
            kind: "derived",
            sources: [{ entity: "purchase", relation: "purchases" }],
          },
          explanation: {
            ruleId: "vendor-account.purchase-count",
            description:
              "Number of live purchases assigned to this vendor account.",
            readPath: "purchaseCount",
          },
        }),
        readField("vendorName", z.string()),
        readField("ledgerPartyName", z.string()),
        ...recordBaseFields(vendorAccountShortcode),
      ],

      derived: {
        // The Vendor and member names; its SQL is `vendorAccountLabelSql`.
        displayName: { type: "text" },
        lastRunAt: { type: "date" },
      },
      sort: {
        fields: ["displayName", "lastRunAt", "updatedAt"],
      },
      intents: {
        fields: {
          capture: ["vendorId", "ledgerPartyId"],
          full: "all-updates",
          identity: ["vendorId", "ledgerPartyId"],
        },
        create: ["capture", "full"],
        update: ["full", "identity"],
      },
    },

    storage: {
      indexes: [
        {
          name: "VendorAccount_vendor_member_key",
          on: ["vendorId", "ledgerPartyId"],
          unique: true,
          where: "{deletedAt} IS NULL",
        },
      ],
    },
    filters: {
      descriptors: [
        {
          columnId: "inventoryOwnerDefaultEnabled",
          placeholder: "Filter by inventory owner default...",
          options: booleanOptions("Owner default on", "Owner default off"),
        },
        {
          columnId: "lastRunAt",
          label: "Last run",
          derived: true,
          range: { kind: "date" },
          wire: {
            kind: "range",
            from: "lastRunAtFrom",
            to: "lastRunAtTo",
            presence: "lastRunAtPresenceFilter",
          },
          options: presenceOptions("Has date"),
        },
        {
          columnId: "related:vendorAccount.purchases",
          field: "purchaseSearch",
          urlKey: "related-purchase",
          kind: "text",
          placeholder: "Search related purchases...",
        },
        {
          columnId: "purchaseId",
          kind: "idMulti",
          placeholder: "Filter by related purchase...",
          brandRef: { entity: "purchase" },
        },
        {
          columnId: "purchasePresenceFilter",
          kind: "presence",
          placeholder: "Filter related purchases presence...",
        },
        {
          columnId: "displayName",
          field: "search",
          urlKey: "q",
          kind: "text",
          derived: true,
          placeholder: "Search vendor accounts...",
          schemaFromRead: true,
        },
        {
          columnId: "ledgerPartyId",
          placeholder: "Filter by member...",
          currentMember: true,
        },
      ],
    },
    capabilities: {
      images: {
        displaySources: [
          {
            relationPath: ["vendor"],
            sourceClass: "brand-mark",
          },
        ],
      },
      dataQuality: {
        inputs: [
          {
            table: "Vendor",
            match: { id: "vendorId" },
            columns: ["deletedAt"],
          },
          {
            table: "LedgerParty",
            match: { id: "ledgerPartyId" },
            columns: ["kind", "deletedAt"],
          },
          ...attachedImageInputs([
            { table: "Vendor", from: "id", to: "id" },
            { table: "VendorAccount", from: "vendorId", to: "id" },
          ]),
        ],
        checks: [
          {
            id: "vendor_account_vendor",
            facet: "linkage",
            label: "Active vendor",
            placement: { field: "vendorId" },
            satisfiedLabel: "Active vendor linked",
            message: "The account's vendor is no longer active.",
          },
          {
            id: "vendor_account_member",
            facet: "linkage",
            label: "Household member",
            placement: { field: "ledgerPartyId" },
            satisfiedLabel: "Household member linked",
            message:
              "The account no longer belongs to an active household member.",
          },
        ],
      },
      countable: false,
    },
    extensions: {
      ports: {
        repository: "~/domains/vendor-account/server/repo/vendor-account",
      },
    },
  },
  (r) => [
    r
      .path("purchase", "many", [
        { edge: "Purchase.vendorAccountId", direction: "incoming" },
      ])
      .named("purchases", "Purchases", {
        view: {
          columnGroup: "Imports",
          order: "newest",
          defaultVisible: true,
          filter: false,
        },
      }),
    // Its Vendor's Emails owned by the account's member (ADR 0011).
    r
      .derived("email", "many", "vendorAccountId", [
        "ImportSourceOrder",
        "Decision",
        "OrderMailEvent",
      ])
      .named("emails", "Emails", {
        sources: [
          r
            .query("vendorAccountEmails", "many")
            .source("accepted", "Account Email evidence"),
        ],
      }),
    r.field("ledgerPartyId").named("ledger-party", "Member"),
  ],
);
