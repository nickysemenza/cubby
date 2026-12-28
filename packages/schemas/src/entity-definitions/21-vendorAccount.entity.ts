import { booleanOptions, presenceOptions } from "./filter-helpers";
import { attachedImageInputs } from "./image-description-inputs";
import { fkEdge } from "./edges";
import {
  defaultVal,
  entitySelect,
  readField,
  readOnly,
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
import { defineEntity, defineEntityModel } from "./definition.js";

const { definition, readSchemas } = defineEntityModel({
  key: "vendorAccount",
  edges: [
    fkEdge({
      column: "BrowserRepairProposal.vendorAccountId",
      from: "row:BrowserRepairProposal",
      to: "vendorAccount",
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
      to: "vendorAccount",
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
      to: "vendorAccount",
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
      to: "vendorAccount",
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
      to: "vendorAccount",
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

  names: { singular: "Vendor Account", plural: "Vendor Accounts" },
  route: {
    basePath: "vendor-accounts",
  },
  table: "VendorAccount",
  identifiers: { brand: "VendorAccountId", shortcode: "VACCT-" },
  presentation: {
    list: {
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
        columns: ["products", "date", "statedTotal"],
        whenEmpty: "create:purchase",
      },
      {
        kind: "relation",
        id: "emails",
        title: "Emails",
        relation: "emails",
        filter: { descriptor: "vendorAccountId" },
        columns: ["receivedAt", "sender", "linkState", "purchaseLinks"],
        // Linked, then suggestions to act on, then dismissals, newest first.
        sort: { field: "linkState", direction: "asc" },
      },
      {
        kind: "relation",
        id: "runs",
        title: "Runs",
        relation: "runs",
        filter: { descriptor: "vendorAccountId" },
        columns: ["purpose", "status", "outcomeLine", "startedAt"],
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
    // The summary lists the newest of the same mail.
    sameOutput: [["relation:emails", "report:vendorAccount.email-summary"]],
    detail: {
      activityRelations: [{ relation: "purchases", dateField: "date" }],
    },
  },
  model: {
    fields: [
      {
        // Read-only: always the current Vendor and member names, so a parent
        // rename can never leave a stale account title behind.
        key: "displayName",
        kind: "text",
        provenance: {
          kind: "derived",
          sources: [
            { entity: "vendor", relation: "vendor" },
            { entity: "ledgerParty", relation: "ledger-party" },
          ],
        },
        display: {},
        validation: readOnly(z.string()),
      },
      {
        key: "vendorId",
        column: true,
        kind: "identifier",
        reference: { entity: "vendor" },
        control: entitySelect(),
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
        kind: "identifier",
        reference: { entity: "ledgerParty" },
        control: entitySelect(),
        display: { columnGroup: "Account", labelPath: "ledgerPartyName" },
        validation: requiredVal(ledgerPartyShortcode),
      },
      {
        key: "inventoryOwnerDefaultEnabled",
        column: {
          defaultValue: true,
        },
        kind: "boolean",
        label: "Default inventory owner",
        description:
          "On by default so orders on this account inherit this member as inventory owner. Turn off for shared household stores.",
        control: { kind: "checkbox" },
        display: { list: false },
        validation: defaultVal(z.boolean(), true),
      },
      {
        key: "standingMailPurchaser",
        column: { defaultValue: false },
        kind: "boolean",
        label: "Standing purchaser for own mail",
        control: { kind: "checkbox" },
        display: { list: false },
        validation: defaultVal(z.boolean(), false),
      },
      {
        key: "lastRunAt",
        kind: "timestamp",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Latest Run start for this account" }],
        },
        display: { columnGroup: "Imports", format: "timestamp" },
        validation: readOnly(dateTime.nullable()),
      },
      {
        key: "lastSuccessAt",
        kind: "timestamp",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Latest completed Run end for this account" }],
        },
        display: {
          columnGroup: "Imports",
          columnLabel: "Last success",
          format: "timestamp",
        },
        validation: readOnly(dateTime.nullable()),
      },
      {
        key: "purchaseCount",
        kind: "number",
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
        validation: readOnly(z.number().int().nonnegative()),
      },
      readField("vendorName", "text", z.string()),
      readField("ledgerPartyName", "text", z.string()),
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
    audit: true,

    descriptors: [
      {
        columnId: "inventoryOwnerDefaultEnabled",
        kind: "boolean",
        deriveSchema: true,
        placeholder: "Filter by inventory owner default...",
        options: booleanOptions("Owner default on", "Owner default off"),
      },
      {
        columnId: "lastRunAt",
        label: "Last run",
        kind: "range",
        deriveSchema: true,
        derived: true,
        range: { kind: "date" },
        wire: {
          kind: "range",
          from: "lastRunAtFrom",
          to: "lastRunAtTo",
          presence: "lastRunAtPresenceFilter",
        },
        placeholder: "Filter by last run...",
        options: presenceOptions("Has date"),
      },
      {
        columnId: "related:vendorAccount.purchases",
        field: "purchaseSearch",
        deriveSchema: true,
        urlKey: "related-purchase",
        kind: "text",
        placeholder: "Search related purchases...",
      },
      {
        columnId: "purchaseId",
        deriveSchema: true,
        kind: "idMulti",
        placeholder: "Filter by related purchase...",
        brandRef: { entity: "purchase" },
      },
      {
        columnId: "purchasePresenceFilter",
        deriveSchema: true,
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
        deriveSchema: true,
        schemaFromRead: true,
      },
      {
        columnId: "ledgerPartyId",
        kind: "idMulti",
        placeholder: "Filter by member...",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
      },
    ],
  },

  search: false,
  capabilities: {
    images: {
      storage: false,
      displaySources: [
        {
          relationPath: ["vendor"],
          sourceClass: "brand-mark",
        },
      ],
    },
    dataQuality: {
      displayImage: false,
      inputs: [
        { table: "Vendor", match: { id: "vendorId" }, columns: ["deletedAt"] },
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
    delete: { mode: "soft", bulk: true },
    merge: false,
  },
  extensions: {
    ports: {
      reports: true,
      repository: "~/domains/vendor-account/server/repo/vendor-account",
    },
  },
});

export default defineEntity(
  definition,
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
  readSchemas,
);
