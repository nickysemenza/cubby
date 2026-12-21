import { booleanOptions } from "./filter-helpers";
import { fkEdge } from "./edges";
import {
  hiddenField,
  readField,
  readOnly,
  timestampField,
} from "./field-policy";
import { withQuiet } from "./select-control-options.js";
import {
  EMAIL_RELATIONSHIP_INPUTS,
  EMAIL_SHIPMENT_QUALITY_INPUTS,
} from "./email-relationship-inputs";
import type { ColorToken, EnumIcon } from "@cubby/schemas/values/enum-palette";
import { z } from "zod";
import { dateTime } from "../codec";
import {
  EMAIL_IMPORT_OUTCOME_DETAIL_LABEL,
  EMAIL_IMPORT_OUTCOME_STAGE,
  EMAIL_LINK_STATE_LABEL,
  emailImportOutcome,
  emailImportOutcomeDetail,
  emailLinkState,
  emailPurchaseLink,
} from "../email-fields.js";
import {
  ledgerPartyShortcode,
  runShortcode,
  shortcodeSchema,
} from "../identifier-fields.js";
import {
  MAILBOX_CLASSIFICATION_LABEL,
  MAILBOX_CLASSIFICATION_STAGE_LABEL,
  mailboxClassification,
  mailboxClassificationStage,
  emailStatus,
} from "../mailbox-research.js";
import { defineEntity, defineEntityModel } from "./definition.js";
import { labelField } from "./label-field";

type OptionPresentation = { color: ColorToken; glyph?: EnumIcon };

const RELEVANCE_PRESENTATION = {
  related: { color: "positive" },
  unrelated: { color: "neutral-status" },
  uncertain: {
    color: "warning",
    glyph: "unknown",
  },
} satisfies Record<z.infer<typeof mailboxClassification>, OptionPresentation>;

const STATUS_PRESENTATION = {
  pending: { color: "warning" },
  researching: {
    color: "info",
    glyph: "search",
  },
  completed: { color: "positive" },
  unsettled: {
    color: "destructive",
    glyph: "error",
  },
  deleted: {
    color: "neutral-status",
    glyph: "delete",
  },
  excluded: {
    color: "neutral-status",
    glyph: "excluded",
  },
} satisfies Record<z.infer<typeof emailStatus>, OptionPresentation>;

// `linkState` and link order are relative to one scope record.
const EMAIL_SCOPE_REASON =
  "Link state is relative to one Purchase, Vendor, Vendor account, Product, Expense or Email's Purchases.";

const relevanceOptions = mailboxClassification.options.map((value) => ({
  value,
  label: MAILBOX_CLASSIFICATION_LABEL[value],
  ...RELEVANCE_PRESENTATION[value],
}));
const stageOptions = mailboxClassificationStage.options.map((value) => ({
  value,
  label: MAILBOX_CLASSIFICATION_STAGE_LABEL[value],
}));
const statusOptions = emailStatus.options.map((value) => ({
  value,
  label: value[0]!.toUpperCase() + value.slice(1),
  ...STATUS_PRESENTATION[value],
}));

const linkStateOptions = [
  {
    value: "linked",
    label: EMAIL_LINK_STATE_LABEL["linked"],
    color: "positive",
  },
  {
    value: "suggested",
    label: EMAIL_LINK_STATE_LABEL["suggested"],
    color: "warning",
  },
  {
    value: "dismissed",
    label: EMAIL_LINK_STATE_LABEL["dismissed"],
    color: "neutral-status",
  },
  {
    value: "distinct",
    label: EMAIL_LINK_STATE_LABEL["distinct"],
    color: "neutral-status",
  },
  {
    value: "none",
    label: EMAIL_LINK_STATE_LABEL["none"],
    color: "neutral-status",
  },
] satisfies {
  value: string;
  label: string;
  color?: import("@cubby/schemas/values/enum-palette").ColorToken;
  glyph?: import("@cubby/schemas/values/enum-palette").EnumIcon;
}[];
const IMPORT_OUTCOME_PRESENTATION = {
  imported: { color: "positive" },
  linked: { color: "positive" },
  waiting: { color: "info" },
  needs_research: {
    color: "warning",
    glyph: "search",
  },
  needs_member: {
    color: "warning",
    glyph: "error",
  },
  unresolved_exhausted: { color: "neutral-status" },
  importing: { color: "info" },
  failed: { color: "destructive" },
  unrelated: { color: "neutral-status" },
  not_imported: { color: "neutral-status" },
} satisfies Record<z.infer<typeof emailImportOutcome>, OptionPresentation>;
const importOutcomeOptions = emailImportOutcome.options.map((value) => ({
  value,
  label: EMAIL_IMPORT_OUTCOME_DETAIL_LABEL[value],
  stage: EMAIL_IMPORT_OUTCOME_STAGE[value],
  ...IMPORT_OUTCOME_PRESENTATION[value],
}));

/**
 * The promoted processing ledger owns identity and headers; retained content is optional.
 */
const { definition, readSchemas } = defineEntityModel({
  key: "email",
  edges: [
    fkEdge({
      column: "SourceOrderObservation.emailId",
      from: "row:SourceOrderObservation",
      to: "email",
      ownership: {
        kind: "excluded",
        reason: "Immutable source extraction history.",
      },
      toEnd: {
        role: "history",
        label: "source order observations",
        description:
          "The original source owner of an immutable source extraction.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Immutable observation history retains its original subject UUID through deletion and merge.",
        },
      },
      order: 1,
      onDelete: {
        code: "preserve-source-observation",
        effect: "preserve",
        description:
          "Immutable extraction history retains its original subject UUID and tombstone without being repointed.",
      },
      onMerge: {
        code: "preserve-source-observation",
        effect: "preserve",
        description:
          "Immutable extraction history retains its original subject UUID and tombstone without being repointed.",
      },
    }),

    fkEdge({
      column: "MailHandlingReceipt.emailId",
      from: "row:MailHandlingReceipt",
      to: "email",
      ownership: {
        kind: "excluded",
        reason: "Immutable workflow evidence retains its source references.",
      },
      fromEnd: {
        role: "reference",
        label: "source",
        description: "Mail handling receipts retain their original Email.",
        liveness: {
          kind: "allow-target-deleted",
          reason: "Mail handling receipts retain their original Email.",
        },
      },
      toEnd: {
        role: "history",
        label: "evidence",
        description: "Mail handling receipts retain their original Email.",
        liveness: {
          kind: "allow-target-deleted",
          reason: "Mail handling receipts retain their original Email.",
        },
      },
      order: 99,
      onDelete: {
        code: "preserve-mailhandlingreceipt",
        effect: "preserve",
        description: "Mail handling receipts retain their original Email.",
      },
    }),

    fkEdge({
      column: "ShipmentTrackingLink.emailId",
      from: "row:ShipmentTrackingLink",
      to: "email",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "tracking pages",
        description: "Public tracking pages this Email links.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "A registered tracking page outlives the record it was found on.",
        },
      },
    }),
    fkEdge({
      column: "ShipmentSourceCapture.emailId",
      from: "row:ShipmentSourceCapture",
      to: "email",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "shipment source captures",
        description: "Retained reference to the original shipping Email.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Shipment provenance retains the Email identity after its removal.",
        },
      },
    }),
    fkEdge({
      column: "EmailCandidateObservation.emailId",
      from: "row:EmailCandidateObservation",
      to: "email",
      ownership: {
        kind: "excluded",
        reason: "Immutable Email candidate history.",
      },
      toEnd: {
        role: "history",
        label: "candidate observations",
        description:
          "Immutable evidence about the original Email, retained through its tombstone.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Immutable observation history retains its original subject UUID through deletion and merge.",
        },
      },
    }),
    fkEdge({
      column: "EmailClassificationObservation.emailId",
      from: "row:EmailClassificationObservation",
      to: "email",
      ownership: {
        kind: "excluded",
        reason: "Immutable Email classification history.",
      },
      toEnd: {
        role: "history",
        label: "classification observations",
        description:
          "Immutable evidence about the original Email, retained through its tombstone.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Immutable observation history retains its original subject UUID through deletion and merge.",
        },
      },
    }),
    fkEdge({
      column: "EmailRetrievalFailure.emailId",
      from: "row:EmailRetrievalFailure",
      to: "email",
      ownership: {
        kind: "excluded",
        reason: "Immutable Email retrieval history.",
      },
      toEnd: {
        role: "history",
        label: "retrieval failures",
        description:
          "Immutable evidence about the original Email, retained through its tombstone.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Immutable observation history retains its original subject UUID through deletion and merge.",
        },
      },
    }),
  ],

  names: { singular: "Email", plural: "Emails" },
  route: { basePath: "emails" },
  // Preserve processing UUIDs and existing writers until the contract migration.
  table: "Email",
  identifiers: { brand: "EmailId", shortcode: "EML-" },
  presentation: {
    titleField: "displayName",
    domain: "purchases",
    description: "Scanned mailbox messages, their Relevance and import status.",
    emptyState: {
      title: "No Emails yet",
      description: "Mail discovery records metadata for every scanned message.",
    },
    detail: {
      summary: [
        {
          kind: "fields",
          id: "sender",
          title: "Sender",
          fields: ["sender"],
        },
        {
          kind: "fields",
          id: "received",
          title: "Received",
          fields: ["receivedAt"],
        },
        {
          kind: "fields",
          id: "classification",
          title: "Classification",
          fields: ["classification"],
        },
        {
          kind: "fields",
          id: "import-outcome",
          title: "Import outcome",
          fields: ["importOutcome"],
        },
        {
          kind: "fields",
          id: "purchase-links",
          title: "Purchase links",
          fields: ["purchaseLinks"],
        },
        {
          kind: "records",
          id: "import-run",
          title: "Import Run",
          viewKey: "relation:run",
        },
      ],

      hero: {
        chip: "classification",

        when: { field: "receivedAt" },
      },
      sections: [
        {
          kind: "fields",
          id: "overview",
          title: "Message",
          fields: [
            "sender",
            "subject",
            "receivedAt",
            "classification",
            "classificationStage",
            "classificationReason",
            "reviewedClassification",
            "reviewConflict",
            "reviewedClassificationReason",
            "status",
            "linked",
            "importOutcome",
            "runId",
          ],
        },
        { kind: "slot", id: "review", title: "Review and import" },
        {
          kind: "fields",
          id: "message-metadata",
          title: "Message details",
          fields: [
            "mailboxId",
            "ledgerPartyId",
            "provider",
            "messageId",
            "threadId",
            "historyId",
            "checksum",
            "classificationVersion",
            "createdAt",
            "updatedAt",
          ],
        },
        {
          kind: "relation",
          id: "expenses",
          title: "Purchase Expenses",
          relation: "expenses",
          filter: { descriptor: "emailId" },
        },
        {
          kind: "relation",
          id: "products",
          title: "Purchase Products",
          relation: "products",
          filter: { descriptor: "emailId" },
        },
        {
          kind: "relation",
          id: "same-purchase-emails",
          title: "Emails for the same Purchases",
          relation: "samePurchaseEmails",
          filter: { descriptor: "samePurchaseEmailId" },
          columns: ["receivedAt", "sender", "linkState"],
          sort: { field: "linkState", direction: "asc" },
        },
      ],
    },
    list: {
      primarySearch: { key: "q", placeholder: "Search sender or subject..." },
      rail: [{ field: "receivedAt" }],
      views: ["table"],
      links: [{ label: "Order coverage", path: "/system/sources" }],
      savedViews: [
        {
          id: "pipeline-worklist",
          label: "Needs attention",
          description:
            "Emails whose Relevance, original, preview or import is incomplete, most missing first",
          filters: [
            {
              id: "dataGaps",
              value: [
                "email_relevance_undecided",
                "email_original_missing",
                "email_preview_missing",
                "email_not_imported",
              ],
            },
          ],
          sort: [{ id: "dataQuality", desc: false }],
          layout: { columnVisibility: { dataGaps: true } },
        },
        {
          id: "review-conflicts",
          label: "Review conflicts",
          description:
            "Emails whose latest rule, decision-model or relevance-model result disagrees with the member's review",
          filters: [{ id: "reviewConflict", value: "true" }],
          sort: [{ id: "receivedAt", desc: true }],
          layout: { columnVisibility: { classificationReason: true } },
        },
      ],
    },
  },
  model: {
    fields: [
      hiddenField("id", "identifier", shortcodeSchema("email")),
      hiddenField("displayName", "text", z.string().min(1)),
      readField("sender", "text", z.string().nullable(), {
        column: true,
        nullable: true,
        display: {
          mobile: { slot: "subtitle", priority: 10 },
          columnGroup: "Message",
        },
      }),
      readField("subject", "text", z.string().nullable(), {
        column: true,
        nullable: true,
        display: { listHidden: true },
      }),
      {
        key: "receivedAt",
        column: true,
        kind: "timestamp",
        nullable: true,
        label: "Received",
        display: { columnGroup: "Message", format: "timestamp" },
        validation: readOnly(dateTime.nullable()),
      },
      {
        key: "classification",
        column: { specialized: "enum:classification" },
        kind: "enum",
        nullable: true,
        label: "Relevance",
        control: { kind: "select", options: relevanceOptions },
        // The list cell names the deciding stage, e.g. "Uncertain · Rule".
        display: {
          mobile: { slot: "meta", priority: 30 },
          columnGroup: "Review",
          labelPath: "relevanceLabel",
          optionRole: "status",
          optionColor: "neutral-status",
        },
        validation: readOnly(mailboxClassification.nullable()),
      },
      labelField("relevanceLabel", "Relevance and its deciding stage"),
      {
        key: "classificationStage",
        column: { specialized: "enum:classificationStage" },
        kind: "enum",
        nullable: true,
        label: "Relevance stage",
        control: { kind: "select", options: stageOptions },
        display: {
          columnGroup: "Review",
          listHidden: true,
          optionRole: "category",
          optionColor: "domain-purchases",
          optionGlyph: "task",
        },
        validation: readOnly(mailboxClassificationStage.nullable()),
      },
      {
        key: "classificationReason",
        column: true,
        kind: "text",
        nullable: true,
        label: "Relevance reason",
        display: { columnGroup: "Review", listHidden: true },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "reviewedClassification",
        kind: "enum",
        nullable: true,
        label: "Reviewed relevance",
        control: { kind: "select", options: relevanceOptions },
        display: {
          columnGroup: "Review",
          // "Relevance" names the pipeline's own column; this one is the review.
          columnLabel: "Reviewed",
          listHidden: true,
          optionRole: "status",
          optionColor: "neutral-status",
        },
        provenance: {
          kind: "derived",
          sources: [{ label: "Independent review of this Email checksum" }],
        },
        validation: readOnly(mailboxClassification.nullable()),
      },
      {
        key: "reviewConflict",
        kind: "boolean",
        provenance: {
          kind: "derived",
          sources: [
            {
              label:
                "Latest rule, decision-model or relevance-model result disagrees with the member's resolution or review",
            },
          ],
        },
        display: { columnGroup: "Review", listHidden: true },
        validation: readOnly(z.boolean()),
      },
      {
        key: "reviewedClassificationReason",
        kind: "text",
        nullable: true,
        label: "Review reason",
        display: { list: false },
        provenance: {
          kind: "derived",
          sources: [{ label: "Independent review of this Email checksum" }],
        },
        validation: readOnly(z.string().nullable()),
      },
      readField("status", "enum", emailStatus, {
        column: { specialized: "enum:status" },
        control: {
          kind: "select",
          options: withQuiet(statusOptions, "completed"),
        },
        display: {
          mobile: { slot: "meta", priority: 20 },
          columnGroup: "Import",
          optionRole: "status",
          optionColor: "neutral-status",
        },
      }),
      readField("mailboxId", "text", z.string(), {
        column: true,
        label: "Mailbox",
        display: { columnGroup: "Message", listHidden: true },
      }),
      {
        key: "ledgerPartyId",
        column: true,
        kind: "identifier",
        reference: { entity: "ledgerParty" },
        label: "Owner",
        display: { list: false, labelPath: "ledgerPartyName" },
        validation: readOnly(ledgerPartyShortcode),
      },
      {
        key: "ledgerPartyName",
        kind: "text",
        nullable: true,
        provenance: { kind: "derived", sources: [{ label: "Email owner" }] },
        validation: readOnly(z.string().nullable()),
      },
      readField("provider", "text", z.string(), {
        column: { defaultValue: "gmail" },
        display: { list: false },
      }),
      readField("messageId", "text", z.string(), {
        column: true,
        label: "Provider message ID",
        display: { list: false },
      }),
      readField("threadId", "text", z.string().nullable(), {
        column: true,
        nullable: true,
        display: { list: false },
      }),
      readField("historyId", "text", z.string().nullable(), {
        column: true,
        nullable: true,
        display: { list: false },
      }),
      readField("checksum", "text", z.string(), {
        column: true,
        display: { list: false },
      }),
      readField("classificationVersion", "text", z.string().nullable(), {
        column: true,
        nullable: true,
        display: { list: false },
      }),
      {
        key: "runId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "run" },
        label: "Processing run",
        display: { list: false },
        validation: readOnly(runShortcode.nullable()),
      },
      {
        key: "linked",
        kind: "boolean",
        explanation: {
          ruleId: "email.purchase-association",
          description:
            "Accepted import sources or reviewed links associate this Email with a live Purchase. Current account ownership gates the published candidate facts; suggestions and dismissals alone are not associations.",
          sourceDependencies: [
            {
              path: "purchaseLinks",
              label: "Eligible Purchase links",
            },
          ],
        },
        provenance: {
          kind: "derived",
          sources: [
            { label: "Accepted import sources and active lifecycle links" },
          ],
        },
        display: { list: false },
        validation: readOnly(z.boolean().nullable()),
      },
      {
        key: "linkState",
        explanation: {
          ruleId: "email.linkState",
          scopeFilters: {
            purchase: "purchaseId",
            vendor: "vendorId",
            vendorAccount: "vendorAccountId",
            product: "productId",
            expense: "expenseId",
            email: "samePurchaseEmailId",
          },
          description:
            "The strongest eligible Purchase pair in the requested list scope determines this state. All eligible pairs are folded before narrowing the scope so replacement warnings remain visible.",
          sourceDependencies: [
            {
              path: "purchaseLinks",
              label: "Eligible Purchase links in scope",
            },
          ],
        },
        kind: "enum",
        label: "Link",
        control: { kind: "select", options: linkStateOptions },
        provenance: {
          kind: "derived",
          sources: [
            {
              label:
                "Strongest Purchase pair in the list's scope: accepted import sources and reviewed links, then live suggestions, then dismissals",
            },
          ],
        },
        display: {
          columnGroup: "Import",
          detail: false,
          listHidden: true,
          width: "sm",
          optionRole: "status",
          optionColor: "neutral-status",
        },
        validation: readOnly(emailLinkState.nullable()),
      },
      {
        key: "purchaseLinks",
        explanation: {
          ruleId: "email.purchaseLinks",
          scopeFilters: {
            purchase: "purchaseId",
            vendor: "vendorId",
            vendorAccount: "vendorAccountId",
            product: "productId",
            expense: "expenseId",
            email: "samePurchaseEmailId",
          },
          description:
            "Published relationship facts are folded with current Purchase and account-owner eligibility, then narrowed to the requested list scope. Replacement warnings retain evidence from the complete eligible set.",
          sourceDependencies: [
            {
              path: "purchaseLinks",
              label: "Eligible Purchase links in scope",
            },
          ],
        },
        kind: "json",
        label: "Purchases",
        provenance: {
          kind: "derived",
          sources: [
            {
              label:
                "Each related Purchase in the list's scope with its link state",
            },
          ],
        },
        // The Email page's Purchase links ledger shows these with actions; the
        // glance and facts read each pair's label, never the raw rows.
        display: {
          columnGroup: "Import",
          listHidden: true,
          labelPath: "purchaseLinks[].label",
          detailLabelPath: "purchaseLinks[].label",
          renderer: { list: "purchase-links" },
        },
        validation: readOnly(z.array(emailPurchaseLink).nullable()),
      },
      readField(
        "shopOrders",
        "identifier",
        z.array(
          z.object({ id: shortcodeSchema("shopOrder"), name: z.string() }),
        ),
        {
          reference: { entity: "shopOrder", multiple: true },
          display: {
            detail: false,
            columnGroup: "Import",
            columnLabel: "Shop orders",
            listHidden: true,
            width: "md",
            referencePreviewLimit: 2,
          },
        },
      ),
      hiddenField("ownedByViewer", "boolean", z.boolean(), {
        provenance: {
          kind: "derived",
          sources: [
            {
              label:
                "The signed-in member owns this Email; only the owner reviews, links or imports it",
            },
          ],
        },
      }),
      {
        key: "importOutcome",
        kind: "enum",
        label: "Import",
        control: { kind: "select", options: [...importOutcomeOptions] },
        explanation: {
          ruleId: "email.import-outcome",
          description:
            "Accepted import source facts mean Imported. Otherwise the newest import outcome recorded for the Email's current checksum decides: Linked, Unrelated, or an unresolved gap routed by who settles it (Waiting when Cubby re-runs it by itself, Needs research for an agent, Needs you for the member). Without an outcome, the holding Run supplies Importing while it runs and Import failed once it ended. No Run, outcome or source means Not imported only when published facts confirm no accepted source; otherwise the outcome remains unavailable.",
          sourceDependencies: [
            {
              path: "importOutcomeDetail",
              label: "Recorded import outcome detail",
            },
            {
              path: "purchaseLinks",
              label: "Eligible Purchase links",
            },
            {
              path: "runId",
              label: "Current import Run",
            },
          ],
        },
        provenance: {
          kind: "derived",
          sources: [
            {
              label:
                "Accepted import sources, the newest import outcome and the Email's import Run",
            },
          ],
        },
        display: {
          columnGroup: "Import",
          width: "sm",
          optionRole: "status",
          optionColor: "neutral-status",
          renderer: { detail: "email-import-outcome" },
        },
        validation: readOnly(emailImportOutcome.nullable()),
      },
      hiddenField(
        "importOutcomeDetail",
        "json",
        emailImportOutcomeDetail.nullable(),
        {
          label: "Import detail",
          provenance: {
            kind: "derived",
            sources: [
              {
                label:
                  "The import outcome with its gap category, who settles it, its reason, the source it waits on and its Run",
              },
            ],
          },
        },
      ),
      timestampField("createdAt"),
      timestampField("updatedAt"),
      { output: false, key: "shortcode", kind: "text" },
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
    ],

    stored: {
      emailProjection: {
        compute: "email.projection",
        reconciler: "emailState",
        publishes: "ownTable",
        inputs: EMAIL_RELATIONSHIP_INPUTS,
      },
    },
    rows: {
      coverageCandidates: {
        label: "Mail coverage",
        repository: { vendor: { reference: "vendor" }, stage: "text" },
      },
      // The Emails of the Purchases behind the requested Product, Expense or
      // Email, beside that record: one scope record per list (#2264).
      scopeSubjects: {
        label: "Purchase scope subjects",
        repository: {
          product: { reference: "product" },
          expense: { reference: "expense" },
          email: { reference: "email" },
        },
      },
    },
    derived: {
      coverageVendorId: { via: "coverageCandidates.vendor" },
      coverageStage: { via: "coverageCandidates.stage" },
      // Linked, then suggested, then unlinked; newest first within one.
      linkState: { type: "enum", options: [...emailLinkState.options] },
      // The link state the list shows, relative to its scope record.
      scopeLinkState: {
        type: "enum",
        options: [...emailLinkState.options],
      },
      linked: { type: "boolean" },
      // The pipeline stage disagrees with a review decision.
      reviewConflict: { type: "boolean" },
      importOutcome: { type: "enum", options: [...emailImportOutcome.options] },
      purchaseId: {
        predicate: "idMulti",
        reason: EMAIL_SCOPE_REASON,
      },
      vendorId: {
        predicate: "idMulti",
        reason: EMAIL_SCOPE_REASON,
      },
      vendorAccountId: {
        predicate: "idMulti",
        reason: EMAIL_SCOPE_REASON,
      },
      // Scoped to the Purchases behind a Product's or Expense's lines, or
      // behind another Email (#2264).
      productId: {
        via: "scopeSubjects.product",
      },
      expenseId: {
        via: "scopeSubjects.expense",
      },
      samePurchaseEmailId: {
        via: "scopeSubjects.email",
      },
    },
    sort: {
      // Newest mail first; shortcode order ties across one import batch.
      defaultOverride: "receivedAt",
      fields: [
        "shortcode",
        "receivedAt",
        "sender",
        "subject",
        "classification",
        "classificationStage",
        "status",
        "mailboxId",
        "linkState",
        "createdAt",
        "updatedAt",
      ],
    },
  },
  fields: {
    create: null,
    update: null,
  },
  storage: {
    // Transitional pointer: the content/events/attachments keep their UUIDs.
    columns: [
      { key: "orderMailId", kind: "identifier", reference: "orderMail" },
      {
        key: "executionPolicy",
        kind: "text",
        type: {
          module: "@cubby/schemas/email-fields",
          export: "EmailExecutionPolicy",
        },
      },
      {
        key: "searchOrigin",
        kind: "text",
        type: {
          module: "@cubby/schemas/email-fields",
          export: "EmailSearchOrigin",
        },
      },
      { key: "searchExpiresAt", kind: "timestamp" },
      { key: "contentClearedAt", kind: "timestamp" },
      // Exact-linking keys from the retained content whose checksum is
      // `mailKeysChecksum`; null or stale keys are recomputed at claim time,
      // and stale keys of a retained original by the maintenance `mail-keys`
      // step (an extractor change clears `mailKeysChecksum` to request it).
      {
        key: "orderKeys",
        kind: "json",
        type: {
          module: "@cubby/schemas/email-fields",
          export: "EmailOrderKeys",
        },
      },
      {
        key: "trackingKeys",
        kind: "json",
        type: {
          module: "@cubby/schemas/email-fields",
          export: "EmailTrackingKeys",
        },
      },
      // Schema.org markup, carrier-feed packages and tracking-cue links read
      // with the keys above at `mailKeysChecksum`.
      {
        key: "structuredSignals",
        kind: "json",
        type: {
          module: "@cubby/schemas/email-fields",
          export: "EmailStructuredSignals",
        },
      },
      { key: "mailKeysChecksum", kind: "text" },
      // Admissions of the current checksum; bounds automatic re-admission.
      {
        key: "importAttempts",
        kind: "json",
        type: {
          module: "@cubby/schemas/email-fields",
          export: "EmailImportAttempts",
        },
      },
      // Gmail label IDs observed at sync (e.g. INBOX, SENT, DRAFT, SPAM, TRASH).
      { key: "labelIds", kind: "text-array" },
      // Relational email projection & funnel rollups maintained by reconcileEmail
      // alongside EmailPurchaseLink, replacing EmailReadSnapshot.relationshipFacts.
      {
        key: "attributedVendorId",
        kind: "identifier",
        type: {
          module: "@cubby/schemas/identifiers",
          export: "VendorId",
        },
      },
      {
        key: "linkState",
        kind: "text",
        notNull: true,
        defaultValue: "none",
        type: {
          module: "@cubby/schemas/email-fields",
          export: "EmailLinkState",
        },
      },
      {
        key: "funnelAccepted",
        kind: "boolean",
        notNull: true,
        defaultValue: false,
      },
      {
        key: "funnelLinked",
        kind: "boolean",
        notNull: true,
        defaultValue: false,
      },
      {
        key: "funnelFailed",
        kind: "boolean",
        notNull: true,
        defaultValue: false,
      },
      { key: "funnelPreviewState", kind: "text" },
      {
        key: "latestOutcome",
        kind: "text",
        type: {
          module: "@cubby/schemas/email-fields",
          export: "EmailImportOutcome",
        },
      },
      {
        key: "latestOutcomeDetail",
        kind: "json",
        type: {
          module: "@cubby/schemas/email-fields",
          export: "EmailImportOutcomeDetail",
        },
      },
      { key: "projectionComputedAt", kind: "timestamp" },
    ],
    relations: {
      content: { one: "orderMail", field: "orderMailId", references: "id" },
    },
    indexes: [
      {
        name: "Email_mailbox_message_key",
        unique: true,
        on: ["ledgerPartyId", "provider", "mailboxId", "messageId"],
      },
      {
        name: "Email_pending_idx",
        on: ["ledgerPartyId", "mailboxId", "status"],
      },
      {
        name: "Email_pending_relevance_shortcode_idx",
        on: ["shortcode"],
        where:
          "{deletedAt} IS NULL AND ({classification} IS NULL OR {classification} = 'uncertain')",
      },
      {
        name: "Email_pending_relevance_receivedAt_idx",
        on: [
          { column: "receivedAt", desc: true },
          { column: "shortcode", desc: true },
        ],
        where:
          "{deletedAt} IS NULL AND ({classification} IS NULL OR {classification} = 'uncertain')",
      },
      {
        // Live mail lists newest first.
        name: "Email_live_receivedAt_idx",
        on: [{ column: "receivedAt", desc: true }],
        where: "{deletedAt} IS NULL",
      },
      {
        // A member's live message lookups by provider message id.
        name: "Email_party_messageId_idx",
        on: ["ledgerPartyId", "messageId"],
        where: "{deletedAt} IS NULL",
      },
      {
        on: ["orderMailId"],
        unique: true,
        where: "{orderMailId} IS NOT NULL",
      },
      { on: ["ledgerPartyId", { column: "receivedAt", desc: true }] },
      {
        // Compact partial index for live Email count(*) Index-Only Scans (dashboard.counts).
        name: "Email_live_id_idx",
        on: ["id"],
        where: "{deletedAt} IS NULL",
      },
      {
        name: "Email_attributedVendor_live_idx",
        on: ["attributedVendorId"],
        where: "{deletedAt} IS NULL",
      },
      {
        name: "Email_linkState_receivedAt_live_idx",
        on: ["linkState", { column: "receivedAt", desc: true }],
        where: "{deletedAt} IS NULL",
      },
      {
        // Page-scoped sender attribution (`readSenderAttributions`) filters on
        // this exact normalized address; keep the expression textually equal.
        name: "Email_sender_address_idx",
        on: [
          {
            sql: "lower(trim(coalesce(substring({sender} from '<([^>]+)>'), {sender})))",
          },
        ],
        where: "{deletedAt} IS NULL",
      },
      {
        // Bounded discovery sweep (`importPendingEmails`) walks only live related
        // emails with retained content that still need admission or recheck.
        name: "Email_discovery_candidate_idx",
        on: ["id"],
        where:
          "{deletedAt} IS NULL AND {orderMailId} IS NOT NULL AND {classification} = 'related' AND ({status} NOT IN ('completed', 'excluded', 'deleted') OR {runId} IS NULL)",
      },
      {
        // Delivery-state shipment lookups probe live Emails by orderKeys (`?|`).
        name: "Email_live_orderKeys_gin_idx",
        on: ["orderKeys"],
        using: "gin",
        where: "{deletedAt} IS NULL AND jsonb_typeof({orderKeys}) = 'array'",
      },
    ],
    checks: [
      {
        name: "Email_executionPolicy_check",
        sql: "{executionPolicy} IS NULL OR {executionPolicy} IN ('classification_only', 'import')",
      },
      {
        name: "Email_searchOrigin_check",
        sql: "{searchOrigin} IS NULL OR {searchOrigin} IN ('member_search', 'discovery')",
      },
      {
        name: "Email_classification_check",
        column: "classification",
        bare: true,
      },
      {
        name: "Email_classification_stage_check",
        column: "classificationStage",
        nullClause: true,
        bare: true,
      },
      { name: "Email_status_check", column: "status", bare: true },
    ],
  },
  filters: {
    schema: { module: "@cubby/schemas/email", export: "emailFilterFields" },
    descriptors: [
      {
        columnId: "coverageVendorId",
        label: "Coverage Vendor",
        kind: "idMulti",
        placeholder: "Candidates or evidence for Vendor...",
        brandRef: { entity: "vendor" },
        singleValue: { reason: "One Mail coverage row" },
      },
      {
        columnId: "coverageStage",
        kind: "multiselect",
        placeholder: "Coverage stage...",
        options: [
          { value: "known", label: "Known Emails" },
          { value: "classified", label: "Classified Emails" },
          { value: "retained", label: "Content saved" },
          { value: "linked", label: "Linked Emails" },
        ],
      },
      {
        columnId: "q",
        field: "search",
        kind: "text",
        label: "Search",
        placeholder: "Search sender or subject...",
        deriveSchema: true,
        anyOf: ["sender", "subject"],
      },
      {
        columnId: "sender",
        kind: "text",
        placeholder: "Filter by sender...",
        deriveSchema: true,
        anyOf: ["sender"],
      },
      {
        columnId: "subject",
        kind: "text",
        placeholder: "Filter by subject...",
        deriveSchema: true,
        anyOf: ["subject"],
      },
      {
        columnId: "receivedAt",
        kind: "range",
        placeholder: "Filter by received date...",
        deriveSchema: true,
        stored: true,
      },
      {
        columnId: "createdAt",
        label: "Created",
        kind: "range",
        deriveSchema: true,
        stored: true,
        placeholder: "Filter by created date...",
      },
      {
        columnId: "updatedAt",
        label: "Updated",
        kind: "range",
        deriveSchema: true,
        stored: true,
        placeholder: "Filter by updated date...",
      },
      {
        columnId: "classification",
        kind: "multiselect",
        placeholder: "Filter by Relevance...",
        deriveSchema: true,
        options: relevanceOptions,
      },
      {
        columnId: "classificationStage",
        kind: "multiselect",
        placeholder: "Filter by Relevance stage...",
        deriveSchema: true,
        options: stageOptions,
      },
      {
        columnId: "classificationReason",
        kind: "text",
        placeholder: "Filter by Relevance reason...",
        deriveSchema: true,
        anyOf: ["classificationReason"],
      },
      {
        columnId: "status",
        kind: "multiselect",
        placeholder: "Filter by status...",
        deriveSchema: true,
        options: statusOptions,
      },
      {
        columnId: "mailboxId",
        kind: "text",
        placeholder: "Filter by mailbox...",
        deriveSchema: true,
        anyOf: ["mailboxId"],
      },
      {
        columnId: "provider",
        kind: "text",
        placeholder: "Filter by provider...",
        deriveSchema: true,
        anyOf: ["provider"],
      },
      {
        columnId: "ledgerPartyId",
        kind: "idMulti",
        placeholder: "Filter by owner...",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
      },
      {
        columnId: "runId",
        kind: "idMulti",
        placeholder: "Filter by Run...",
        brandRef: { entity: "run" },
        deriveSchema: true,
      },
      {
        columnId: "linked",
        kind: "boolean",
        placeholder: "Filter by Purchase association...",
        deriveSchema: true,
        options: booleanOptions("Linked", "Unlinked"),
      },
      {
        columnId: "linkState",
        kind: "multiselect",
        derived: "scopeLinkState",
        placeholder: "Filter by link...",
        options: linkStateOptions,
      },
      {
        columnId: "purchaseId",
        label: "Purchase",
        kind: "idMulti",
        placeholder: "Emails for Purchase...",
        brandRef: { entity: "purchase" },
        singleValue: { reason: EMAIL_SCOPE_REASON, group: "emailScope" },
      },
      {
        columnId: "vendorId",
        label: "Vendor",
        kind: "idMulti",
        placeholder: "Emails for Vendor...",
        brandRef: { entity: "vendor" },
        singleValue: { reason: EMAIL_SCOPE_REASON, group: "emailScope" },
      },
      {
        columnId: "vendorAccountId",
        label: "Vendor account",
        kind: "idMulti",
        placeholder: "Emails for Vendor account...",
        brandRef: { entity: "vendorAccount" },
        singleValue: { reason: EMAIL_SCOPE_REASON, group: "emailScope" },
      },
      {
        columnId: "productId",
        label: "Product",
        kind: "idMulti",
        placeholder: "Emails for Product...",
        brandRef: { entity: "product" },
        singleValue: { reason: EMAIL_SCOPE_REASON, group: "emailScope" },
      },
      {
        columnId: "expenseId",
        label: "Expense",
        kind: "idMulti",
        placeholder: "Emails for Expense...",
        brandRef: { entity: "expense" },
        singleValue: { reason: EMAIL_SCOPE_REASON, group: "emailScope" },
      },
      {
        columnId: "samePurchaseEmailId",
        label: "Same Purchases as",
        kind: "idMulti",
        placeholder: "Emails for the same Purchases as...",
        brandRef: { entity: "email" },
        singleValue: { reason: EMAIL_SCOPE_REASON, group: "emailScope" },
      },
      {
        columnId: "importOutcome",
        label: "Import",
        kind: "multiselect",
        placeholder: "Filter by import...",
        deriveSchema: true,
        options: importOutcomeOptions,
      },
      {
        columnId: "reviewConflict",
        kind: "boolean",
        placeholder: "Stage disagrees with review",
        deriveSchema: true,
        options: booleanOptions(
          "Stage disagrees with review",
          "No review conflict",
        ),
      },
    ],
  },

  search: false,
  capabilities: {
    auditable: false,
    images: { storage: false },
    softDelete: false,
    delete: null,
    merge: false,
    lifecycle: "readOnly",
    // Relevance-conditional Email pipeline gaps; an unrelated Email can only
    // lack a member review.
    dataQuality: {
      // Mail has no imagery to complete.
      displayImage: false,
      exceptions: true,
      // Rows the stored evaluator reads beyond its own row (ADR 0021).
      inputs: [
        {
          table: "Purchase",
          match: { id: "id" },
          columns: ["vendorAccountId", "deletedAt"],
          path: [
            {
              table: "Decision",
              from: "value",
              fromJsonKey: "purchaseId",
              to: "value",
              jsonKey: "eventId",
              where: { channel: "assignment" },
              prefix: { field: "link:" },
            },
            { table: "OrderMailEvent", from: "id", to: "orderMailId" },
            { table: "Email", from: "orderMailId", to: "id" },
          ],
        },
        {
          table: "VendorAccount",
          match: { id: "id" },
          columns: ["ledgerPartyId", "deletedAt"],
          path: [
            { table: "Purchase", from: "vendorAccountId", to: "id" },
            {
              table: "Decision",
              from: "value",
              fromJsonKey: "purchaseId",
              to: "value",
              jsonKey: "eventId",
              where: { channel: "assignment" },
              prefix: { field: "link:" },
            },
            { table: "OrderMailEvent", from: "id", to: "orderMailId" },
            { table: "Email", from: "orderMailId", to: "id" },
          ],
        },

        {
          table: "Decision",
          match: { value: "orderMailId" },
          json: { key: "eventId" },
          where: { channel: "assignment" },
          path: [{ table: "OrderMailEvent", from: "id", to: "orderMailId" }],
        },

        {
          table: "ImportSourceClaim",
          match: { ledgerPartyId: "ledgerPartyId" },
        },
        { table: "LedgerParty", match: { id: "ledgerPartyId" } },
        {
          table: "ImportSourceOrder",
          match: { sourceClaimId: "id" },
          path: [
            { table: "ImportSourceClaim", from: "id", to: "ledgerPartyId" },
            { table: "Email", from: "ledgerPartyId", to: "id" },
          ],
        },
        { table: "OrderMailEvent", match: { orderMailId: "orderMailId" } },
        {
          table: "Purchase",
          match: { id: "id" },
          path: [
            {
              table: "ImportSourceOrder",
              from: "purchaseId",
              to: "sourceClaimId",
            },
            { table: "ImportSourceClaim", from: "id", to: "ledgerPartyId" },
            { table: "Email", from: "ledgerPartyId", to: "id" },
          ],
        },
        {
          table: "VendorAccount",
          match: { id: "id" },
          path: [
            { table: "Purchase", from: "vendorAccountId", to: "id" },
            {
              table: "ImportSourceOrder",
              from: "purchaseId",
              to: "sourceClaimId",
            },
            { table: "ImportSourceClaim", from: "id", to: "ledgerPartyId" },
            { table: "Email", from: "ledgerPartyId", to: "id" },
          ],
        },
        { table: "OrderMail", match: { id: "orderMailId" } },
        {
          table: "OrderMailAttachment",
          match: { orderMailId: "orderMailId" },
        },
        { table: "EmailCandidateObservation", match: { emailId: "id" } },
        { table: "EmailClassificationObservation", match: { emailId: "id" } },
        ...EMAIL_SHIPMENT_QUALITY_INPUTS,
        // A completed mail import names its originals in `input.sources`.
        {
          table: "Run",
          match: { input: "orderMailId" },
          json: { array: ["sources"], key: "orderMailId" },
          where: { purpose: "mail_import" },
          columns: ["status", "deletedAt", "input", "ledgerPartyId"],
        },
      ],
      checks: [
        {
          id: "email_relevance_undecided",
          exceptions: "forbidden",
          tier: "essential",
          satisfiedLabel: "Relevance classified",
          placement: { field: "classification" },
          facet: "content",
          label: "Relevance",
          message: "Relevance is uncertain.",
        },
        {
          id: "email_original_missing",
          satisfiedLabel: "Original retained",
          placement: { section: "review" },
          facet: "integrity",
          label: "Original",
          message: "The original content is not retained.",
          exceptions: "inherit",
        },
        {
          id: "email_preview_missing",
          exceptions: "forbidden",
          tier: "polish",
          satisfiedLabel: "Extraction preview recorded",
          placement: { section: "review" },
          facet: "content",
          label: "Extraction preview",
          message: "No extraction preview for the current original.",
        },
        {
          id: "email_not_imported",
          exceptions: "forbidden",
          tier: "essential",
          satisfiedLabel: "Import complete",
          placement: { section: "review" },
          facet: "linkage",
          label: "Import",
          message: "No associated Purchase or settled import for this Email.",
        },
      ],
    },
  },
  analytics: {
    measures: [
      {
        id: "count",
        label: "Emails",
        shortLabel: "Emails",
        domain: "system",
        description: "Recorded emails over time.",
        dateField: "receivedAt",
        value: "count",
        defaultChart: "bar",
        countNoun: ["email", "emails"],
        dimensions: [
          {
            groupBy: "classification",
            field: "classification",
            filterId: "classification",
          },
          { groupBy: "status", field: "status", filterId: "status" },
          {
            groupBy: "importOutcome",
            field: "importOutcome",
            filterId: "importOutcome",
          },
          {
            groupBy: "ledgerPartyId",
            field: "ledgerPartyId",
            filterId: "ledgerPartyId",
          },
        ],
        filters: [
          { key: "classification", filterId: "classification" },
          { key: "status", filterId: "status" },
          { key: "importOutcome", filterId: "importOutcome" },
          { key: "ledgerPartyId", filterId: "ledgerPartyId" },
        ],
        supportsCompare: true,
      },
    ],
  },
  extensions: {
    ports: {
      reports: true,
      fieldEnvelope: {
        module: "~/domains/email/server/repo/field-envelope",
        export: "projectEmailFieldEnvelopes",
      },
      repository: "~/domains/email/server/repo/email",
    },
  },
});

export default defineEntity(
  definition,
  (r) => [
    r
      .query("reviewedEmailTransactions", "many")
      .named("reviewed-transactions", "Reviewed transaction evidence"),
    r
      .query("reviewedEmailAccounts", "many")
      .named("reviewed-accounts", "Account at review"),
    r.field("ledgerPartyId").named("ledger-party", "Owner"),
    r.field("runId").named("run", "Current import Run"),
    // Lines and mail of the Purchases this Email is associated with (#2264).
    r
      .derived("expense", "many", "emailId", [
        "ImportSourceOrder",
        "Decision",
        "OrderMailEvent",
        "Expense",
      ])
      .named("expenses", "Purchase Expenses"),
    r
      .derived("product", "many", "emailId", [
        "ImportSourceOrder",
        "Decision",
        "OrderMailEvent",
        "Expense",
      ])
      .named("products", "Purchase Products"),
    r
      .derived("email", "many", "samePurchaseEmailId", [
        "ImportSourceOrder",
        "Decision",
        "OrderMailEvent",
      ])
      .named("samePurchaseEmails", "Emails for the same Purchases"),
  ],
  readSchemas,
);
