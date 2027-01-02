import {
  EMAIL_IMPORT_LIMIT,
  emailAtChecksum,
  emailImportInput,
  emailPurchaseDecisionInput,
  emailPurchaseDecisionOut,
  emailImportOut,
  correctEmailRelevanceInput,
  correctEmailRelevanceOut,
  reclassifyEmailsInput,
  reclassifyEmailsOut,
  rerunEmailPreviewOut,
} from "@cubby/schemas/email-actions";
import {
  emailDecisionsInput,
  emailDecisionsOut,
  reviewEmailEvidenceInput,
  reviewEmailEvidenceOut,
} from "@cubby/schemas/email-decision-review";
import { runShortcode, vendorShortcode } from "@cubby/schemas/identifiers";
import {
  mailCoverage,
  mailCoverageInput,
  vendorMailSearch,
} from "@cubby/schemas/mail-coverage";
import {
  controlledMailImportInput,
  controlledMailImportOutput,
  mailMatchPreview,
} from "@cubby/schemas/mail-coverage-control";
import {
  mailImportOutcomesInput,
  mailImportOutcomesOut,
} from "@cubby/schemas/mail-import-outcome";
import {
  MAIL_BACKFILL_MAX_QUERIES,
  mailImportStatus,
  setMailImportInput,
  historicalMailImportInput,
} from "@cubby/schemas/mail-import-settings";
import {
  EMAIL_RECLASSIFY_LIMIT,
  MAIL_ATTACHMENT_MAX_BYTES,
  mailboxDiscoveryStartOutput,
  mailClassificationQueueInput,
  mailClassificationQueueOut,
  sessionMailClassificationInput,
  mailReadInput,
  mailReadOut,
  mailResolveInput,
  mailResolveOut,
  mailSearchInput,
  mailSearchOut,
  mailTriagePreviewInput,
  mailTriagePreviewOut,
} from "@cubby/schemas/mailbox-research";
import {
  commitAcceptedSourceOrderReconciliationInput,
  commitAcceptedSourceOrderReconciliationOut,
  commitPurchaseImportInput,
  commitPurchaseImportOut,
  importOperationStatusInput,
  importOperationStatusOut,
  preparePurchaseImportInput,
  preparePurchaseImportOut,
  historicalReconciliationDetails,
  prepareSourceOrderReconciliationInput,
  prepareSourceOrderReconciliationOut,
  reviewImportEvidenceInput,
  reviewImportEvidenceOut,
} from "@cubby/schemas/purchase-import";
import { runStatus } from "@cubby/schemas/run-fields";
import {
  undoVendorSenderInput,
  undoVendorSenderOut,
} from "@cubby/schemas/vendor";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";
import { sourcePauseReview } from "~/contracts/source-pause-schemas";

export const mailSourcePauseInput = z.strictObject({
  mailboxId: setMailImportInput.shape.mailboxId.nullable(),
  member: setMailImportInput.shape.member,
});

// Agent- and caller-facing (MCP `purchase_import`, `purchase_import_read`):
// the same writers serve Pi's Mail import and a member's Claude/Codex session.
export const purchaseImportContract = defineContract(
  "purchaseImport",
  {
    commitAcceptedReconciliation: mutation({
      description:
        "Product-only repair: sourceOrderId plus attach_only lines bind existing exact item Expenses (foreign source amounts stay evidence; USD costs are preserved) using productId or newProduct {kind:'new'}. A known original uses an exact owned preparation. For unknown historical extraction, reviewedPreparation {run,stableOrderId} names a fresh preparation of the unchanged retained Email against this Purchase; new review provenance preserves the unknown historical snapshot. Rechecks ownership, original, item, identity and claims; unchanged repeats return alreadyApplied. An exact historical original with the same printed total and contradictory lines returns findingId. With alreadyApplied, the member previously kept those lines. Changes no money, payments or Inventory.",
      input: commitAcceptedSourceOrderReconciliationInput,
      output: commitAcceptedSourceOrderReconciliationOut,
      invalidates: ["expense", "product", "purchase", "runOnly"],
    }),
    reviewImportEvidence: mutation({
      description:
        "Confirm or dismiss a source-backed import correction by its evidence ID. Applying a financial correction requires the current reviewed fingerprint and the displayed replacement plan when offered.",
      command: { label: "Review import evidence", confirmation: null },
      input: reviewImportEvidenceInput,
      output: reviewImportEvidenceOut,
      invalidates: ["purchase", "expense", "runOnly", "financialTransaction"],
    }),
    correctEmailRelevance: mutation({
      description:
        "Correct a false-negative Email only after independently reading the exact message. Supply prior expectedChecksum, canonical reviewedChecksum and your reason. Recovers bounded original content with no models, Pi admission or routing-policy change; frozen import sources refuse.",
      command: { label: "Correct relevance", confirmation: null },
      input: correctEmailRelevanceInput,
      output: correctEmailRelevanceOut,
      invalidates: ["email"],
    }),
    emailImport: mutation({
      description: `Start Luna import for up to ${EMAIL_IMPORT_LIMIT} selected Emails, each by its \`id\` (EML- code) and exact checksum as purchase_import.mail_search and purchase_import_read.mail_read return them, without a dollar allowance. An Email already linked to exactly one Purchase imports into that Purchase. Any household member acting directly can import another member's retained related Emails; the Run belongs to the Email's owner, and its content and relevance review stay with that owner. Evidence and review gates still apply. An existing automatic admission retains its original authority. Automatic import admission follows the mailbox switch; selected imports do not enable it. Other paid models need their own authorization.`,
      command: {
        label: "Import Email",
        confirmation: null,
        runIdsPath: "runIds",
      },
      input: emailImportInput,
      output: emailImportOut,
      invalidates: ["email", "runOnly"],
    }),
    /** Used by the Purchase, Vendor and Email pages. */
    emailPurchaseDecide: mutation({
      description:
        "A member's review of one Email for one Purchase at the Email's checksum and opaque choice basis from its current `purchaseLinks` (`id` EML- code and checksum from purchase_import.mail_search or purchase_import_read.mail_read). `linked` links every order event of the Email that suggests or was decided for that Purchase, replacing another Purchase's link on those events, and marks the Email related; `dismissed` dismisses them; `distinct` returns the Email to Agent research as a separate order. An import-accepted source cannot be dismissed. List an Email's pairs with entity_read on email (`purchaseLinks`) or the Email list filtered by purchaseId/vendorId.",
      command: { label: "Update Purchase link", confirmation: null },
      input: emailPurchaseDecisionInput,
      output: emailPurchaseDecisionOut,
      // Every Emails section reads the Email list, so the list tag refreshes
      // the Purchase, Vendor and account sections together.
      invalidates: ["email"],
    }),
    emailReclassify: mutation({
      description: `Rerun Relevance for at most ${EMAIL_RECLASSIFY_LIMIT} owned Emails from their originals. For mailbox history use fallback:true only when a Member session cannot classify the selected Emails. Submit the remaining IDs in one selection. Fallback skips live session assignments, keeps originals and quotes the selected work once when cumulative paid fallback for the mailbox reaches $1. Runs are per mailbox. Ordinary reruns preserve accepted evidence and member decisions. Never admits import.`,
      command: {
        label: "Reclassify Email",
        confirmation: null,
        runIdsPath: "runIds",
      },
      input: reclassifyEmailsInput,
      output: reclassifyEmailsOut,
      invalidates: ["email", "runOnly"],
    }),
    emailPreviewRerun: mutation({
      description:
        "Rerun the cheap extraction preview for one related, retained Email at its current checksum. Records the preview; never imports.",
      command: {
        label: "Rerun preview",
        confirmation: null,
        runIdsPath: "runId",
      },
      input: emailAtChecksum,
      output: rerunEmailPreviewOut,
      invalidates: ["email", "runOnly"],
    }),
    historicalReconciliation: query({
      exposure: "view",
      description:
        "Read the retained printed lines and recorded Expenses for a current member reconciliation finding.",
      input: z.object({ id: z.uuid() }),
      output: historicalReconciliationDetails,
    }),
    prepareReconciliation: mutation({
      exposure: "view",
      note: "Reconciliation review form; agents persist proposed imports through purchase_import.prepare",
      description:
        "Persist a reviewed source-order preview with line bindings, Expenses, party cents, payments, allocations and spend delta. Changes no ledger or stock. Historical preparation previews read the original and ledger without publishing an observation. Apply those findings with reviewedReplacement and reviewedFingerprint. Keep recorded lines by dismissing with the evidence fingerprint. Retained observation history preserves the recorded ledger and accepted financial sources. Changed state refuses. Members can also preview a Product-only attachment by sourceOrderId.",
      input: prepareSourceOrderReconciliationInput,
      output: prepareSourceOrderReconciliationOut,
      invalidates: ["runOnly"],
    }),
    prepare: mutation({
      description:
        "Persist an immutable proposed purchase import. Each order names its Vendor (`vendorId`, or `vendor.name` to reuse the Vendor its sender or website domain proves or an exact-name Vendor, else create one; similar candidates need `vendor.distinctFrom`) and its source: a retained Email (`mail_message`, key `gmail:<mailboxId>:<messageId>` and the checksum purchase_import_read.mail_read returned), a receipt photo, or a vendor export. Without `_runExecution.run`, a member's preparation opens its own import Run and returns its RUN- code. Returns stable order and line ids plus existing Vendor candidates (`vendorCandidates`) and Product candidates to reuse before creating one. Never writes Purchases, Expenses, or Products.",
      input: preparePurchaseImportInput,
      output: preparePurchaseImportOut,
    }),
    commit: mutation({
      description:
        "Commit one exact previously prepared purchase import (name its Run in `_runExecution.run`). Supply a deliberate defaultTrade, or a defaultProjectId whose effective defaults provide a trade, for principal lines. Every principal line maps to an existing Product shortcode, an explicit new Product, or unresolved; unresolved lines create a finding for review — never a speculative Product. A retained-Email source is linked to the Purchase as its confirmation. Replay-safe by operation id; rechecks targets and evidence. Commits never start Product research.",
      input: commitPurchaseImportInput,
      output: commitPurchaseImportOut,
      invalidates: ["purchase"],
    }),
    operationStatus: query({
      description:
        "The durable status and original result of one stable purchase-import operation id. Use it after an interruption instead of inventing a new id or blindly repeating a write.",
      input: importOperationStatusInput,
      output: importOperationStatusOut,
    }),
    emailDecisions: query({
      description:
        "Read recorded relevance, Purchase link and import outcome judgments, with their immutable IDs and checksums. Read the original and lock a blind grade before revealing these judgments.",
      input: emailDecisionsInput,
      output: emailDecisionsOut,
    }),
    reviewEmailEvidence: mutation({
      description:
        "Save a member-confirmed review of one exact Email judgment by kind, ID and checksum. Use history for grading, which does not change classification, links, imported records or the ledger. Applying a correction requires the reviewed evidence fingerprint.",
      input: reviewEmailEvidenceInput,
      output: reviewEmailEvidenceOut,
      invalidates: ["email", "purchase"],
    }),
    mailImportOutcomes: query({
      description:
        "Read bounded immutable import outcomes for one owned Email, newest first. Read purchase_import_read.mail_read and lock a blind grade before revealing these predictions. Includes immutable outcome IDs, imported lines/total or linked/unrelated/unresolved disposition and rule/model producer. Grade member-confirmed outcomes through purchase_import.review_email_evidence with intent history; grades never change the ledger.",
      input: mailImportOutcomesInput,
      output: mailImportOutcomesOut.extend({
        items: z.array(
          mailImportOutcomesOut.shape.items.element
            .omit({ suggestionId: true })
            .extend({ id: z.uuid() }),
        ),
      }),
    }),
    mailClassificationQueue: query({
      description:
        "List owned Gmail Emails awaiting classification. Read the Gmail original with mail_read, then submit classify_mail at that original's checksum.",
      input: mailClassificationQueueInput,
      output: mailClassificationQueueOut,
    }),
    classifyMail: mutation({
      description:
        "Classify an owned Gmail Email at the checksum from mail_read. A member or authenticated member MCP session can submit related or unrelated directly with a short evidence reason (passing run is optional for batch provenance). Pi can submit related only and must use one exact confirmation clause from the original body as the reason. The command preserves member decisions, accepted sources and retained originals.",
      input: sessionMailClassificationInput,
      output: sessionMailClassificationInput.pick({
        id: true,
        classification: true,
      }),
      invalidates: ["email"],
    }),
    mailRead: query({
      description: `Read one retained Email: addressing, subject and date headers, body as compact text (HTML converted when richer than the text part; \`compacted\`, \`truncated\`, \`htmlBytes\` report it), preheader, cue-first links and content images within size bounds (\`linksOmitted\`/\`imagesOmitted\` count the rest), structured data, attachments and checksum. A long compact body continues from each page's nextByteOffset as byteOffset (null at the end); \`truncated\` means evidence is missing from the compact text. Compare optional image rowText with the purchased item and variant before copying src. Image position alone cannot establish a match. Raw HTML is never returned by default; includeHtml returns one raw HTML page instead, for interactive sessions only (a Run's coordinator is refused). acceptedSourceOrders supplies owned accepted-order handles and source identities for Product attachment, separately from lifecycle Purchase links. Pass attachmentId for original PDF/image bytes (at most ${MAIL_ATTACHMENT_MAX_BYTES / (1024 * 1024)} MiB). Start research from this original and its links.`,
      input: mailReadInput,
      output: mailReadOut,
    }),
    /** Full classification preview from Gmail, including exception-only Luna; no publication. */
    mailTriagePreview: query({
      description:
        "Preview the full deployed classification of one retained Email's Gmail original: Jev/Clef triage, then Luna with bounded image evidence only when uncertain. Records only a diagnostic Run and model usage; never changes Relevance, observations or retained content. Pass decisionModel to pin Jev or Clef; omitted samples the live split. Returns the final classification/model, triage result/view, fallback result, image evidence/refusal diagnostics, Run, elapsed time and priced usage (unknown costs stay null).",
      modelBacked: true,
      input: mailTriagePreviewInput,
      output: mailTriagePreviewOut,
    }),
    mailSearch: mutation({
      description:
        "Search the member's connected Gmail (Gmail search syntax; Spam and Trash are always excluded) to recover a missing original, e.g. by order number. An exact same-checksum body can refill an existing related or uncertain original without changing its classification or import outcome. Member searches atomically queue normal classification for new matches in resumable Runs; pending results remain uncertain until those Jobs run. Under Pi's Mail import Run matches are classified in that Run. Disabling automatic import never skips classification. Searching never advances mailbox coverage. Page with `nextPageToken`. With several connected mailboxes, pass `mailboxId`. A Vendor-scoped Mail import Run searches only its selected mailbox and only its Vendor's senders: the query narrows that scope and cannot widen it.",
      input: mailSearchInput,
      output: mailSearchOut,
    }),
    mailResolve: mutation({
      description:
        "Resolve one retained Email at its checksum: `linked` names every supported Purchase in purchaseIds for a lifecycle event. `shipment` names the unlinked Shipment already backed by the exact carrier-only original and adds no Purchase. With `linked`, optional settlement (only with event `refunded`) records a member-reviewed mapping to existing posted refunds and their accounts, which must explain every Purchase this Email links as refunded. Use financial for a confirmed or scheduled card payment notice. Use dryRun to preview both posted payment legs. The sender and printed label must prove one issuer and card through an issuer-scoped alias or a unique active ending consistent with any printed network. Copy the complete ending. A minimum-due or statement-ready notice alone is insufficient. Exactly one posted card credit and one equal, opposite funding debit must match the notice's payment or due date or the next three days. Preserve member decisions; another notice cannot claim the payment. Cubby records an automatic association when both legs are proved and waits for missing postings. Other financial associations require member review. Writes no money or stock. `unresolved` names the gap; `unrelated` clears unaccepted content while preserving metadata and provenance. Matching reviews replay while evidence remains current; conflicting reviews refuse.",
      command: { label: "Correct payment link", confirmation: null },
      input: mailResolveInput,
      output: mailResolveOut,
      invalidates: ["purchase", "email", "shipment"],
    }),
    mailCoverage: query({
      description:
        "Vendor-by-mailbox search coverage, local scanned/classified/retained Email counts, linked Purchases and unlinked Shop email orders for a scoped Gmail backfill. Filter by mailboxId, vendorId, view, state or search; MCP pages rows by cursor/pageSize (sorted by urgency) and omits bulky secondary arrays unless requested via include, while always returning mailboxes, discovery and summary counts. Local counts are not Gmail totals; absent search identities and unknown historical match totals remain explicit.",
      input: mailCoverageInput,
      output: mailCoverage,
      cache: {
        tags: [
          ["run"],
          ["email"],
          ["vendor"],
          ["vendorAccount"],
          ["shopOrder"],
          ["purchase"],
        ],
        profile: "live-status",
      },
    }),
    vendorMailSearch: query({
      exposure: "view",
      note: "The Vendor page's Mail search; agents read mail_coverage with vendorId",
      input: z.strictObject({ vendorId: vendorShortcode }),
      output: vendorMailSearch,
      cache: {
        tags: [["run"], ["email"], ["vendor"], ["vendorAccount"], ["purchase"]],
        profile: "live-status",
      },
    }),
    mailMatchPreview: query({
      description:
        "Preview matching Gmail message counts for the selected Vendors (vendorId or vendorIds) or owned VendorAccount and the connected member mailbox, using the same inclusive date bounds and verified sender/domain search as controlled import. Larger results are estimates; no messages are ingested and automation is unchanged.",
      input: controlledMailImportInput,
      output: mailMatchPreview,
    }),
    controlledMailImport: mutation({
      description:
        "Import mail scoped to one Vendor (vendorId), several (vendorIds) or your VendorAccount from a connected member mailbox, optionally within inclusive received-date bounds (omitted means all history). Requests queue in order behind the mailbox's active search, and automatic imports keep running. With several Vendors, shared searches run once and each import stays limited to one Vendor; mail whose sender fits more than one stays unresolved. Sender/domain search is candidate retrieval; normal attribution and purchase-evidence rules still apply.",
      input: controlledMailImportInput,
      output: controlledMailImportOutput,
      invalidates: ["runOnly"],
    }),
    mailImport: query({
      description:
        "A household member's connected Gmail mailboxes with their automatic Mail import switch and targeted-search progress (member is optional and direct-session only; omitted defaults to the calling member). AI funding for the imports is household-wide: ai_funding_read.status.",
      input: z.strictObject({
        member: setMailImportInput.shape.member,
      }),
      output: mailImportStatus,
      // Search progress moves while discovery runs; Run writes refresh it.
      cache: { tags: [["run"]], profile: "live-status" },
    }),
    mailSourcePauseReview: query({
      description:
        "Review scans and saved mail affected by pausing one connected mailbox, or household Mail history when mailboxId is null. Use the returned revision to confirm the pause.",
      input: mailSourcePauseInput,
      output: sourcePauseReview,
      cache: { tags: [["run"], ["email"]], profile: "live-status" },
    }),
    setMailImport: mutation({
      description:
        "Turn automatic Mail import on or off for one connected mailbox (state: purchase_import_read.mail_import). Off, the default for a newly connected mailbox, scheduled discovery never reads it; a reviewed source pause requires the revision from mail_source_pause_review, and can be undone using its control revision; member searches and selected imports still work. On, scheduled discovery reads new mail, searches known Vendors' senders and unmatched transaction merchants and imports unambiguous purchases using household AI funding (ai_funding_read.status), waiting only while every funding source refuses.",
      input: setMailImportInput,
      output: mailImportStatus,
      invalidates: ["runOnly"],
    }),
    setHouseholdReceiptLookup: mutation({
      description:
        "Allow targeted receipt lookup in one of your own connected Gmail mailboxes during a household member’s one-off investigation. Off by default. This setting is independent of daily import and history crawls.",
      input: setMailImportInput.omit({ sourceControl: true }),
      output: mailImportStatus,
      invalidates: ["runOnly"],
    }),
    setMailHistory: mutation({
      description:
        "Enable or park household mailbox-history acquisition and automatic targeted mail searches. Member control only. A reviewed source pause requires the revision from mail_source_pause_review, and can be undone using its control revision. New mail and explicitly scoped imports follow their existing rules.",
      input: historicalMailImportInput,
      output: mailImportStatus,
      invalidates: ["runOnly", "email"],
    }),
    discoverMail: mutation({
      description:
        "Start Mail discovery now for one mailbox with Mail import on; replays an active launch.",
      openWorld: true,
      input: setMailImportInput.pick({ mailboxId: true, member: true }),
      output: mailboxDiscoveryStartOutput,
      invalidates: ["runOnly"],
    }),
    advanceMailBackfill: mutation({
      description: `Advance Gmail historical backfill by 1 to ${MAIL_BACKFILL_MAX_QUERIES} pending vendor or charge searches without enabling continuous historical crawling.`,
      openWorld: true,
      input: setMailImportInput.pick({ mailboxId: true, member: true }).extend({
        maxQueries: z.int().min(1).max(MAIL_BACKFILL_MAX_QUERIES).default(1),
      }),
      output: mailboxDiscoveryStartOutput.extend({
        selectedQueries: z.array(z.string()),
      }),
      invalidates: ["runOnly"],
    }),
    crawlMailHistory: mutation({
      description:
        "With Historical mailbox import on, start or continue the full Gmail history crawl of your connected mailbox, excluding Spam and Trash. An active crawl and a completed cursor are reused. Use only on the member's instruction.",
      input: setMailImportInput.pick({ mailboxId: true }),
      output: mailboxDiscoveryStartOutput,
      invalidates: ["runOnly"],
    }),
    promoteMailDiscovery: mutation({
      description:
        "Move one of the member's own Mail discovery Runs that is waiting for mailbox admission (paused, mail_discovery_admission_wait) to the front of that mailbox's line as member work: it starts now when a search slot is free, otherwise the current owner yields at its next page boundary. Member sessions only.",
      input: z.object({ runId: runShortcode }),
      output: z.object({
        runId: runShortcode,
        status: runStatus,
        failureCode: z.string().nullable(),
      }),
      invalidates: ["runOnly"],
    }),
    undoSenderAttribution: mutation({
      description:
        "Undo one sender-to-Vendor attribution change atomically across every affected Vendor using either the answered vendor_sender Needs you questionId or the attribution receipt (operationId and/or the complete auditEntryKeys for that operation). Refuses partial receipts, unrelated audit entries, or any affected Vendor edited afterward. Member sessions only.",
      command: { label: "Undo sender attribution", confirmation: null },
      input: undoVendorSenderInput,
      output: undoVendorSenderOut,
      invalidates: ["vendor", "email", "runOnly"],
    }),
  },
  { exposure: "capability" },
);
