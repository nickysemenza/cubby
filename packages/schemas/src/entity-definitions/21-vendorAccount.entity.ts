import { booleanOptions, presenceOptions } from "./filter-helpers";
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
      column: "BrowserCaptureCoordination.vendorAccountId",
      from: "row:BrowserCaptureCoordination",
      to: "vendorAccount",
      ownership: {
        kind: "excluded",
        reason: "Ephemeral runner state, not a relationship between entities.",
      },
      toEnd: {
        role: "history",
        label: "browser capture coordination",
        description:
          "Background fetch claims, cooldowns and sign-in holds for this account.",
        liveness: {
          kind: "allow-target-deleted",
          reason: "A deleted account issues no further claims.",
        },
      },
      order: 90,
      onDelete: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Keep ephemeral runner state; a deleted account issues no further claims.",
      },
      onMerge: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Runner state is never transferred to the surviving account.",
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
    icons: { phosphor: "Key", sfSymbol: "person.badge.key", emoji: "🔑" },
    detail: {
      summary: [
        {
          kind: "records",
          id: "seller",
          title: "Seller",
          viewKey: "relation:vendor",
        },
        {
          kind: "records",
          id: "member",
          title: "Member",
          viewKey: "relation:ledger-party",
        },
        {
          kind: "fields",
          id: "purchase-count",
          title: "Purchase count",
          fields: ["purchaseCount"],
        },
        {
          kind: "records",
          id: "purchases",
          title: "Purchases",
          viewKey: "relation:purchases",
        },
        {
          kind: "chart",
          id: "monthly-spend",
          title: "Spend over 12 months",
          viewKey: "expenses",
        },
        {
          kind: "report",
          id: "emails",
          title: "Emails",
          slot: "vendorAccount.email-summary",
        },
      ],

      activityRelations: [{ relation: "purchases", dateField: "date" }],

      sections: [
        {
          kind: "fields",
          id: "overview",
          title: "Record",
          fields: [
            "vendorId",
            "ledgerPartyId",
            "inventoryOwnerDefaultEnabled",
            "standingMailPurchaser",
          ],
        },
        // Overrides layered over the member's Browser Companion defaults,
        // with capture health; the fields alone can't show what they inherit.
        { kind: "slot", id: "browser-capture", title: "Browser capture" },
        {
          kind: "fields",
          id: "coverage",
          title: "Coverage and summaries",
          fields: [
            "displayName",
            "lastRunAt",
            "lastSuccessAt",
            "purchaseCount",
            "createdAt",
            "updatedAt",
          ],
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
      ],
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
        kind: "identifier",
        reference: { entity: "ledgerParty" },
        control: entitySelect(),
        display: { columnGroup: "Account", labelPath: "ledgerPartyName" },
        validation: requiredVal(ledgerPartyShortcode),
      },
      {
        key: "inventoryOwnerDefaultEnabled",
        kind: "boolean",
        control: { kind: "checkbox" },
        display: { list: false },
        validation: defaultVal(z.boolean(), false),
      },
      {
        key: "standingMailPurchaser",
        kind: "boolean",
        label: "Standing purchaser for own mail",
        control: { kind: "checkbox" },
        display: { list: false },
        validation: defaultVal(z.boolean(), false),
      },
      {
        // Null inherits the member's Browser Companion default (passiveOrderCapture).
        key: "browserPassiveCaptureOverride",
        kind: "boolean",
        nullable: true,
        label: "Browser passive capture",
        control: { kind: "checkbox" },
        // The browser-capture slot shows it with the default it inherits.
        display: { columnGroup: "Browser capture", list: false, detail: false },
        validation: {
          read: z.boolean().nullable(),
          create: z.boolean().nullable().optional(),
          update: z.boolean().nullable().optional(),
        },
      },
      {
        // Null inherits the member's Browser Companion default (quietOrderListBackfill).
        key: "browserQuietBackfillOverride",
        kind: "boolean",
        nullable: true,
        label: "Browser quiet order-list backfill",
        control: { kind: "checkbox" },
        // The browser-capture slot shows it with the default it inherits.
        display: { columnGroup: "Browser capture", list: false, detail: false },
        validation: {
          read: z.boolean().nullable(),
          create: z.boolean().nullable().optional(),
          update: z.boolean().nullable().optional(),
        },
      },
      {
        // Null inherits the member's Browser Companion default (backgroundOrderFetch).
        key: "browserBackgroundFetchOverride",
        kind: "boolean",
        nullable: true,
        label: "Browser background order fetch",
        control: { kind: "checkbox" },
        // The browser-capture slot shows it with the default it inherits.
        display: { columnGroup: "Browser capture", list: false, detail: false },
        validation: {
          read: z.boolean().nullable(),
          create: z.boolean().nullable().optional(),
          update: z.boolean().nullable().optional(),
        },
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
    storage: [
      {
        key: "id",
        specialized: "primary-key:VendorAccountId",
      },
      { key: "shortcode", specialized: "shortcode" },
      "vendorId",
      "ledgerPartyId",
      {
        key: "inventoryOwnerDefaultEnabled",
        defaultValue: false,
      },
      { key: "standingMailPurchaser", defaultValue: false },
      "browserPassiveCaptureOverride",
      "browserQuietBackfillOverride",
      "browserBackgroundFetchOverride",
      { key: "createdAt" },
      { key: "updatedAt", specialized: "updated-at" },
      "deletedAt",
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
        full: [
          "vendorId",
          "ledgerPartyId",
          "inventoryOwnerDefaultEnabled",
          "standingMailPurchaser",
          "browserPassiveCaptureOverride",
          "browserQuietBackfillOverride",
          "browserBackgroundFetchOverride",
        ],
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
        columnId: "vendorId",
        kind: "idMulti",
        placeholder: "Filter by vendor...",
        brandRef: { entity: "vendor" },
        deriveSchema: true,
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
    countable: false,
    delete: { mode: "soft", bulk: true },
    merge: false,
  },
  extensions: {
    ports: {
      reports: {
        module: "~/server/domains/vendor-account/repo/report-bindings",
        export: "reportBindings",
      },
      repository: {
        module: "~/server/domains/vendor-account/repo/vendor-account",
        export: "vendorAccountRepository",
      },
    },
  },
});

export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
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
        "purchase.vendor-account",
      ),
      // Its Vendor's Emails owned by the account's member (ADR 0011).
      r.declare(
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
        "email.vendorAccount.emails",
      ),
      r.declare(
        r.field("vendorId").named("vendor", "Vendor"),
        "vendor.vendor-accounts",
      ),
      r.declare(
        r.field("ledgerPartyId").named("ledger-party", "Member"),
        "ledgerParty.vendor-accounts",
      ),
    ],
  }),
  readSchemas,
);

export { definition };
