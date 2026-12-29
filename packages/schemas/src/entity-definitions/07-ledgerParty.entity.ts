import { relatedFilterTriplet } from "./filter-helpers";
import { fkEdge } from "./edges";
import {
  defaultVal,
  optionalVal,
  recordBaseFields,
  requiredVal,
} from "./field-policy";
import { defineEntity, defineEntityModel } from "./definition.js";
import { selectControlOptions } from "./select-control-options.js";
import { plainDate } from "@cubby/schemas/base-entity";
import { ledgerPartyShortcode } from "../identifier-fields.js";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { z } from "zod";
const { definition, readSchemas } = defineEntityModel({
  key: "ledgerParty",
  edges: [
    ...[
      "HealthConnection",
      "HealthCoverage",
      "HealthStream",
      "CoachingProgram",
      "CoachingDayReview",
      "CoachingCheckIn",
      "CoachingDailyState",
      "CoachingDiaryDay",
      "CoachingReplayState",
      "CoachingHistoryRecord",
      "CoachingHistoryBatch",
    ].map((table, index) =>
      fkEdge({
        column: `${table}.memberId`,
        from: `row:${table}`,
        to: "ledgerParty",
        ownership: {
          kind: "excluded",
          reason:
            "Health data is accessible only through authorized Health operations.",
        },
        toEnd: {
          role: "history",
          label: "Health records",
          description: "Health data tied to the original identity.",
          liveness: {
            kind: "allow-target-deleted",
            reason: "A deleted identity can no longer access its archive.",
          },
        },
        order: 210 + index,
        onDelete: {
          code: "preserve-health",
          effect: "preserve",
          description:
            "Keep the original identity for retained health records.",
        },
        onMerge: {
          code: "preserve-health",
          effect: "preserve",
          description:
            "Never transfer health authorization or archived data on merge.",
        },
      }),
    ),
    fkEdge({
      column: "BrowserCompanionGrant.ledgerPartyId",
      from: "row:BrowserCompanionGrant",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason: "A revocable credential is bound to its original identity.",
      },
      toEnd: {
        role: "history",
        label: "browser companion grants",
        description:
          "Browser Companion keys issued to this member's Chrome installations.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "A deleted member invalidates the key without transferring access.",
        },
      },
      order: 90,
      onDelete: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Keep the original member so a deleted party fails authorization.",
      },
      onMerge: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description: "Never transfer a browser key to the surviving party.",
      },
    }),
    fkEdge({
      column: "BrowserMediaReservation.ledgerPartyId",
      from: "row:BrowserMediaReservation",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason:
          "An upload reservation is bound to the member that staged it, not a relationship between entities.",
      },
      toEnd: {
        role: "history",
        label: "browser media reservations",
        description:
          "Files this member's browsers staged for a clip to attach once.",
        liveness: {
          kind: "allow-target-deleted",
          reason: "A deleted member attaches no further staged files.",
        },
      },
      order: 93,
      onDelete: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Keep the original member so a deleted party never attaches the file.",
      },
      onMerge: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description: "Never transfer a staged upload to the surviving party.",
      },
    }),
    fkEdge({
      column: "BrowserOrderLocator.ledgerPartyId",
      from: "row:BrowserOrderLocator",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason:
          "Browser Companion memory about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "browser order locators",
        description:
          "Order detail pages and receipt fingerprints this member's browsers verified.",
        liveness: {
          kind: "allow-target-deleted",
          reason: "A deleted member's browsers read no further order memory.",
        },
      },
      order: 94,
      onDelete: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "A deleted member's browsers read no further order memory.",
      },
      onMerge: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Browser order memory stays with the member whose browser verified it.",
      },
    }),
    fkEdge({
      column: "BrowserProductEvidence.ledgerPartyId",
      from: "row:BrowserProductEvidence",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason:
          "Browser Companion memory about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "browser product evidence",
        description:
          "Product pages this member's browsers observed on a merchant's own site.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "A deleted member's browsers record no further product evidence.",
        },
      },
      order: 95,
      onDelete: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "A deleted member's browsers record no further product evidence.",
      },
      onMerge: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Browser product evidence stays with the member whose browser observed it.",
      },
    }),
    fkEdge({
      column: "BrowserAgentCommand.ledgerPartyId",
      from: "row:BrowserAgentCommand",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason: "Run-owned durable browser command execution state.",
      },
      toEnd: {
        role: "history",
        label: "browser agent commands",
        description:
          "Bounded browser observations executed for this member's repair Runs.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "A deleted member's browser commands are cancelled and never re-executed.",
        },
      },
      order: 96,
      onDelete: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description: "Historical browser command audit rows stay with the Run.",
      },
      onMerge: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description: "Browser commands stay with the party that issued them.",
      },
    }),
    fkEdge({
      column: "BrowserRepairProposal.ledgerPartyId",
      from: "row:BrowserRepairProposal",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason: "Run-owned purchase repair proposal record.",
      },
      toEnd: {
        role: "history",
        label: "browser repair proposals",
        description:
          "Member-reviewed purchase repair proposals generated by Pi Runs.",
        liveness: {
          kind: "allow-target-deleted",
          reason: "A deleted member's proposals expire and cannot be applied.",
        },
      },
      order: 97,
      onDelete: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description: "Repair proposal audit history stays with its Run.",
      },
      onMerge: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Repair proposals stay with the party that approved or rejected them.",
      },
    }),
    fkEdge({
      column: "GoogleCalendarSource.memberId",
      from: "row:GoogleCalendarSource",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason: "A display assignment of an imported calendar, not ownership.",
      },
      toEnd: {
        role: "reference",
        label: "Google calendars",
        description:
          "Imported Google calendars whose events show as this member's.",
      },
      order: 96,
      onDelete: {
        code: "clear-calendar-member",
        effect: "detach",
        description:
          "Deleting a member leaves their Google calendars shared rather than blocking the delete.",
      },
      onMerge: {
        code: "repoint-calendar-member",
        effect: "repoint",
        description:
          "A merged member's Google calendars follow the surviving party.",
      },
    }),
    fkEdge({
      column: "SourceOrderObservation.ledgerPartyId",
      from: "row:SourceOrderObservation",
      to: "ledgerParty",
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
      column: "WishlistItem.ledgerPartyId",
      from: "wishlistItem",
      to: "ledgerParty",
      toEnd: {
        role: "association",
        label: "wishlist items",
        description: "Products saved to this party's wishlist.",
      },
      order: 98,
      onDelete: {
        code: "soft-delete-wishlist-item",
        effect: "soft-delete",
        description:
          "Deleting a ledger party soft-deletes its wishlist items; the Products remain.",
      },
      onMerge: {
        code: "preserve-wishlist-item",
        effect: "preserve",
        description:
          "Wishlist items stay with the party they were saved under.",
      },
    }),
    fkEdge({
      column: "OutingAttendance.ledgerPartyId",
      from: "row:OutingAttendance",
      to: "ledgerParty",
      ownership: { kind: "column", column: "OutingAttendance.outingId" },
      toEnd: {
        role: "history",
        label: "outing attendances",
        description:
          "Per-member attendance, rating, and publication records for outings.",
      },
      order: 99,
      onDelete: {
        code: "block-live-outing-attendance",
        effect: "block",
        description:
          "A party with recorded outing attendances cannot be deleted.",
      },
      onMerge: {
        code: "preserve-outing-attendance",
        effect: "preserve",
        description: "Outing attendances stay with the party that attended.",
      },
    }),
    fkEdge({
      column: "OutingSetAttendance.ledgerPartyId",
      from: "row:OutingSetAttendance",
      to: "ledgerParty",
      ownership: {
        kind: "via",
        column: "OutingSetAttendance.outingSetId",
        table: "OutingSet",
        owner: "OutingSet.outingId",
      },
      toEnd: {
        role: "history",
        label: "outing set attendances",
        description: "Per-member ratings and notes on individual outing sets.",
      },
      order: 100,
      onDelete: {
        code: "block-live-outing-set-attendance",
        effect: "block",
        description:
          "A party with recorded outing set attendances cannot be deleted.",
      },
      onMerge: {
        code: "preserve-outing-set-attendance",
        effect: "preserve",
        description:
          "Outing set attendances stay with the party that attended.",
      },
    }),
    fkEdge({
      column: "ProductExperienceParticipant.ledgerPartyId",
      from: "row:ProductExperienceParticipant",
      to: "ledgerParty",
      ownership: {
        kind: "via",
        column: "ProductExperienceParticipant.experienceId",
        table: "ProductExperience",
        owner: "ProductExperience.productId",
      },
      toEnd: {
        role: "history",
        label: "product experiences",
        description: "Per-member notes and scores on products they tried.",
      },
      order: 102,
      onDelete: {
        code: "block-product-experiences",
        effect: "block",
        description:
          "A party with recorded product experiences cannot be deleted.",
      },
      onMerge: {
        code: "preserve-product-experiences",
        effect: "preserve",
        description: "Notes and scores stay with the party that recorded them.",
      },
    }),
    fkEdge({
      column: "RankingComparison.ledgerPartyId",
      from: "row:RankingComparison",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason: "Append-only pairwise ranking vote, not entity ownership.",
      },
      toEnd: {
        role: "history",
        label: "ranking comparisons",
        description: "Pairwise ranking comparisons cast by this party.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Historical pairwise comparisons preserve their original voter identity.",
        },
      },
      order: 101,
      onDelete: {
        code: "preserve-ranking-comparisons",
        effect: "preserve",
        description:
          "Ranking comparisons keep their original voter record rather than deleting history.",
      },
      onMerge: {
        code: "preserve-ranking-comparisons",
        effect: "preserve",
        description: "Ranking comparisons stay with the party that cast them.",
      },
    }),

    fkEdge({
      column: "InventoryEntry.ownerLedgerPartyId",
      from: "inventory",
      to: "ledgerParty",
      toEnd: {
        role: "reference",
        label: "owned inventory entries",
        description:
          "An explicit member or guest owner pinned on a current inventory slot.",
      },
      order: 0,
      onDelete: {
        code: "block-inventory-owners",
        effect: "block",
        description:
          "Explicit inventory ownership retains its individual owner.",
      },
      onMerge: {
        code: "merge-inventory-owners",
        effect: "move-dedupe",
        description:
          "Explicitly owned inventory moves to the surviving person and folds only when the complete raw slot and unit agree.",
        handler: {
          module: "~/domains/ledger-party/server/repo/ledger-party",
          export: "ledgerPartyMergeEdgeHandlers",
          member: "moveInventoryOwnership",
        },
      },
    }),
    fkEdge({
      column: "LedgerTransfer.fromPartyId",
      from: "ledgerTransfer",
      to: "ledgerParty",
      toEnd: {
        role: "ledger",
        label: "outgoing transfers",
        description: "A transfer source endpoint.",
      },
      order: 1,
      onDelete: {
        code: "block-outgoing-transfers",
        effect: "block",
        description: "Live transfers retain their source party.",
      },
      onMerge: {
        code: "repoint-outgoing-transfers",
        effect: "repoint",
        description: "Transfer source endpoints move to the survivor.",
      },
    }),
    fkEdge({
      column: "LedgerTransfer.toPartyId",
      from: "ledgerTransfer",
      to: "ledgerParty",
      toEnd: {
        role: "ledger",
        label: "incoming transfers",
        description: "A transfer target endpoint.",
      },
      order: 2,
      onDelete: {
        code: "block-incoming-transfers",
        effect: "block",
        description: "Live transfers retain their target party.",
      },
      onMerge: {
        code: "repoint-incoming-transfers",
        effect: "repoint",
        description: "Transfer target endpoints move to the survivor.",
      },
    }),
    fkEdge({
      column: "Project.assigneeId",
      from: "project",
      to: "ledgerParty",
      toEnd: {
        role: "reference",
        label: "project assignee defaults",
        description: "An explicit member default for project work.",
      },
      order: 3,
      onDelete: {
        code: "block-project-defaults",
        effect: "block",
        description: "Live project assignee defaults retain their member.",
      },
      onMerge: {
        code: "repoint-project-defaults",
        effect: "repoint",
        description: "Project assignee defaults move to the surviving member.",
      },
    }),
    fkEdge({
      column: "Task.assigneeId",
      from: "task",
      to: "ledgerParty",
      toEnd: {
        role: "reference",
        label: "assigned tasks",
        description: "An explicit member assignee on live work.",
      },
      order: 4,
      onDelete: {
        code: "block-assigned-tasks",
        effect: "block",
        description: "Live task assignments retain their member.",
      },
      onMerge: {
        code: "repoint-assigned-tasks",
        effect: "repoint",
        description: "Task assignments move to the surviving member.",
      },
    }),
    fkEdge({
      column: "Purchase.purchaserOverrideId",
      from: "purchase",
      to: "ledgerParty",
      toEnd: {
        role: "reference",
        label: "purchaser overrides",
        description:
          "An explicit purchaser independent of funding and consumption.",
      },
      order: 5,
      onDelete: {
        code: "block-purchasers",
        effect: "block",
        description: "Purchases retain their explicit purchaser.",
      },
      onMerge: {
        code: "repoint-purchasers",
        effect: "repoint",
        description: "Purchaser overrides move to the surviving member.",
      },
    }),
    fkEdge({
      column: "FinancialAccount.ledgerPartyId",
      from: "financialAccount",
      to: "ledgerParty",
      toEnd: {
        role: "reference",
        label: "financial accounts",
        description:
          "The member or household party an evidence account belongs to.",
      },
      order: 6,
      onDelete: {
        code: "block-accounts",
        effect: "block",
        description: "Live accounts retain their ledger party.",
      },
      onMerge: {
        code: "repoint-accounts",
        effect: "repoint",
        description: "Accounts move to the surviving party.",
      },
    }),
    fkEdge({
      column: "FinancialAccount.primaryCardholderId",
      from: "financialAccount",
      to: "ledgerParty",
      toEnd: {
        role: "reference",
        label: "primary cards",
        description: "The member who primarily uses the credit card.",
      },
      order: 7,
      onDelete: {
        code: "block-cardholders",
        effect: "block",
        description: "Live cards retain their primary cardholder.",
      },
      onMerge: {
        code: "block-cardholder-merges",
        effect: "block",
        description: "Reconcile card access before merging cardholders.",
      },
    }),
    fkEdge({
      column: "Image.capturedByPartyId",
      from: "image",
      to: "ledgerParty",
      toEnd: {
        role: "reference",
        label: "captured images",
        description:
          "The member an image's capture is derived (or manually confirmed) as belonging to.",
      },
      order: 8,
      onDelete: {
        code: "clear-captured-by",
        effect: "detach",
        description:
          "Deleting a member clears the derived capturer on its images rather than blocking the delete — the image survives with no capturer until the next derivation.",
      },
      onMerge: {
        code: "repoint-captured-by",
        effect: "repoint",
        description:
          "Images derived to a merged member move to the surviving party.",
      },
    }),
    fkEdge({
      column: "VendorAccount.ledgerPartyId",
      from: "vendorAccount",
      to: "ledgerParty",
      toEnd: {
        role: "reference",
        label: "vendor accounts",
        description: "A member-owned login used for vendor import automation.",
      },
      order: 9,
      onDelete: {
        code: "block-vendor-accounts",
        effect: "block",
        description: "Member-owned vendor accounts retain their owner.",
        before: {
          module: "~/domains/ledger-party/server/repo/ledger-party",
          export: "beforeLedgerPartyDeletion",
        },
      },
      onMerge: {
        code: "block-vendor-accounts",
        effect: "block",
        description:
          "Vendor-account ownership must be reconciled before merging members.",
      },
    }),
    fkEdge({
      column: "Run.ledgerPartyId",
      from: "run",
      to: "ledgerParty",
      toEnd: {
        role: "history",
        label: "import runs",
        description:
          "The member whose evidence was processed by an import run.",
      },
      order: 10,
      onDelete: {
        code: "block-runs",
        effect: "block",
        description: "Import provenance retains the member scope.",
      },
      onMerge: {
        code: "block-runs",
        effect: "block",
        description: "Import provenance prevents member merges.",
      },
    }),
    fkEdge({
      column: "Device.ledgerPartyId",
      from: "device",
      to: "ledgerParty",
      toEnd: {
        role: "reference",
        label: "devices",
        description: "A native companion install owned by this member.",
      },
      order: 11,
      onDelete: {
        code: "clear-owner",
        effect: "detach",
        description:
          "Deleting a member clears its devices' owner rather than blocking the delete — a device survives as an unowned install.",
      },
      onMerge: {
        code: "repoint-devices",
        effect: "repoint",
        description: "A merged member's devices move to the surviving party.",
      },
    }),
    fkEdge({
      column: "Email.ledgerPartyId",
      from: "email",
      to: "ledgerParty",
      toEnd: {
        role: "metadata",
        label: "mailbox message status",
        description:
          "Minimal classification and recovery metadata for a member mailbox.",
      },
      order: 12,
      onDelete: {
        code: "block-mailbox-messages",
        effect: "block",
        description:
          "Mailbox classification and recovery metadata retain their member scope.",
      },
      onMerge: {
        code: "block-mailbox-messages",
        effect: "block",
        description:
          "Mailbox classification and recovery metadata prevent member merges.",
      },
    }),
    fkEdge({
      column: "PhotoGroupProposal.inventoryOwnerPartyId",
      from: "row:PhotoGroupProposal",
      to: "ledgerParty",
      ownership: { kind: "column", column: "PhotoGroupProposal.runId" },
      toEnd: {
        role: "metadata",
        label: "photo group proposals",
        description:
          "The member a proposed photo group's inventory will belong to; a merge follows it to the survivor.",
      },
      order: 13,
      onDelete: {
        code: "clear-proposal-owner",
        effect: "detach",
        description:
          "Deleting a member clears a photo group proposal's inventory owner; the group can still be approved without one.",
      },
      onMerge: {
        code: "repoint-proposal-owner",
        effect: "repoint",
        description:
          "A photo group proposed for a merged member is received by the surviving party.",
      },
    }),
    fkEdge({
      column: "ImportSourceClaim.ledgerPartyId",
      from: "row:ImportSourceClaim",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "import source claims",
        description: "The member scope for an idempotent imported source.",
      },
      order: 14,
      onDelete: {
        code: "block-import-claims",
        effect: "block",
        description: "Import source claims retain the member scope.",
      },
      onMerge: {
        code: "block-import-claims",
        effect: "block",
        description: "Import source identity prevents member merges.",
      },
    }),
    fkEdge({
      column: "MailboxCursor.ledgerPartyId",
      from: "row:MailboxCursor",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "metadata",
        label: "mailbox cursors",
        description: "A member mailbox's durable Gmail history cursor.",
      },
      order: 17,
      onDelete: {
        code: "block-mailbox-cursor",
        effect: "block",
        description: "Mailbox cursors retain their member scope.",
      },
      onMerge: {
        code: "block-mailbox-cursor",
        effect: "block",
        description: "Mailbox identity prevents member merges.",
      },
    }),
    fkEdge({
      column: "OrderMail.ledgerPartyId",
      from: "row:OrderMail",
      to: "ledgerParty",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "order mail",
        description: "Normalized order evidence from a member mailbox.",
      },
      order: 18,
      onDelete: {
        code: "block-order-mail",
        effect: "block",
        description: "Order mail retains its member scope.",
      },
      onMerge: {
        code: "block-order-mail",
        effect: "block",
        description: "Order mail provenance prevents member merges.",
      },
    }),
    fkEdge({
      column: "MealFoodEntry.ledgerPartyId",
      from: "row:MealFoodEntry",
      to: "ledgerParty",
      ownership: { kind: "column", column: "MealFoodEntry.mealId" },
      toEnd: {
        role: "association",
        label: "meal food entries",
        description:
          "A product or manual food amount naming this member or guest as its eater.",
      },
      order: 19,
      onDelete: {
        code: "block-meal-food-entries",
        effect: "block",
        description: "Live meal food entries retain their eater.",
      },
      onMerge: {
        code: "repoint-meal-food-entries",
        effect: "repoint",
        description:
          "Meal food entries move to the surviving party without changing their recorded amounts.",
      },
    }),
    fkEdge({
      column: "ExpenseAttribution.ledgerPartyId",
      from: "row:ExpenseAttribution",
      to: "ledgerParty",
      ownership: { kind: "column", column: "ExpenseAttribution.expenseId" },
      toEnd: {
        role: "ledger",
        label: "beneficiary attributions",
        description:
          "A weighted expense beneficiary or funder share; money remains on the expense itself.",
      },
      order: 20,
      onDelete: {
        code: "block-attributions",
        effect: "block",
        description: "Live expense shares retain their party.",
      },
      onMerge: {
        code: "merge-attributions",
        effect: "move-dedupe",
        description: "Colliding weighted shares are summed.",
        handler: {
          module: "~/domains/ledger-party/server/repo/ledger-party",
          export: "ledgerPartyMergeEdgeHandlers",
          member: "foldWeightedAttributions",
        },
      },
    }),
    fkEdge({
      column: "MealRecipePortion.ledgerPartyId",
      from: "row:MealRecipePortion",
      to: "ledgerParty",
      ownership: { kind: "column", column: "MealRecipePortion.mealId" },
      toEnd: {
        role: "association",
        label: "meal portions",
        description:
          "A planned or confirmed recipe portion naming this member or guest as its eater.",
      },
      order: 21,
      onDelete: {
        code: "block-meal-portions",
        effect: "block",
        description: "Live meal portions retain their eater.",
      },
      onMerge: {
        code: "merge-meal-portions",
        effect: "move-dedupe",
        description:
          "Colliding portions for one preparation and target meal are summed when their entered units match; confirmation survives only when every folded portion was confirmed.",
        handler: {
          module: "~/domains/ledger-party/server/repo/ledger-party",
          export: "ledgerPartyMergeEdgeHandlers",
          member: "foldPortions",
        },
      },
    }),
    fkEdge({
      column: "ImageSighting.ledgerPartyId",
      from: "row:ImageSighting",
      to: "ledgerParty",
      ownership: { kind: "column", column: "ImageSighting.imageId" },
      toEnd: {
        role: "reference",
        label: "image sightings",
        description:
          "The member whose photo library or cloud account a sighting was reported from.",
      },
      order: 22,
      onDelete: {
        code: "block-image-sightings",
        effect: "block",
        description:
          "A sighting's library owner retains its member scope; the reported evidence would be meaningless attached to no one.",
      },
      onMerge: {
        code: "repoint-image-sightings",
        effect: "repoint",
        description:
          "A merged member's reported image sightings move to the surviving party.",
      },
    }),
  ],

  names: { singular: "Person", plural: "People" },
  route: { basePath: "ledger-parties" },
  table: "LedgerParty",
  identifiers: {
    brand: "LedgerPartyId",
    shortcode: "LPY-",
    currentMember: true,
  },
  presentation: {
    list: {},
    titleField: "name",
    domain: "finance",
    description: "People represented in the contribution ledger.",
    emptyState: {
      title: "No ledger parties yet",
      description:
        "Household members, guests, and the household itself as a whole show up here once a contribution or transfer names them.",
    },
    sections: [
      {
        kind: "figures",
        id: "totals",
        title: "Totals",
        figures: [
          { title: "Assigned tasks", show: "relation:tasks", jump: "tasks" },
          {
            title: "Financial accounts",
            show: "relation:financial-accounts",
            jump: "financial-accounts",
          },
        ],
      },
      {
        kind: "report",
        id: "contribution",
        title: "Contribution",
        report: "ledgerParty.contribution-summary",
        weight: "reference",
      },
      {
        kind: "facts",
        id: "about",
        title: "About",
        fields: "stored-updates",
      },
      {
        kind: "relation",
        id: "tasks",
        title: "Tasks",
        relation: "tasks",
        filter: { descriptor: "assigneeId" },
        columns: ["name", "status", "dueDate", "projectId"],
      },
      {
        kind: "relation",
        id: "purchases",
        title: "Purchases",
        relation: "purchases",
        filter: { descriptor: "purchaserId" },
        columns: ["products", "date", "statedTotal"],
      },
      {
        kind: "relation",
        id: "financial-accounts",
        title: "Financial accounts",
        relation: "financial-accounts",
        filter: { descriptor: "ledgerPartyId" },
        columns: ["name", "identity", "providerVendorId", "transactionCount"],
      },
      {
        kind: "report",
        id: "owned-holdings",
        title: "Owned holdings",
        report: "ledgerParty.owned-holdings",
      },
      // Everything else a person is linked to opens in its own tab.
      {
        // Attributed to the party, not bought by them (`purchaserId`).
        kind: "relation",
        id: "expenses",
        title: "Attributed expenses",
        relation: "expenses",
        filter: { descriptor: "ledgerPartyId" },
        columns: ["name", "cost", "date", "spendingCategoryId", "purchaseId"],
        tab: "always",
        selfReporting: true,
      },
      {
        kind: "relation",
        id: "projects",
        title: "Projects",
        relation: "projects",
        filter: { descriptor: "assigneeId" },
        columns: ["name", "status", "taskProgress", "startDate"],
        tab: "always",
      },
      {
        kind: "relation",
        id: "meals",
        title: "Meals eaten",
        relation: "meals",
        filter: { descriptor: "eaterId" },
        columns: ["date", "mealType", "recipes"],
        tab: "always",
      },
      {
        kind: "relation",
        id: "outgoing-transfers",
        title: "Outgoing transfers",
        relation: "outgoing-transfers",
        filter: { descriptor: "fromPartyId" },
        columns: ["toPartyId", "amount", "date", "notes"],
        tab: "always",
      },
      {
        kind: "relation",
        id: "incoming-transfers",
        title: "Incoming transfers",
        relation: "incoming-transfers",
        filter: { descriptor: "toPartyId" },
        columns: ["fromPartyId", "amount", "date", "notes"],
        tab: "always",
      },
      {
        kind: "relation",
        id: "inventory",
        title: "Inventory",
        relation: "inventory",
        filter: { descriptor: "ownerLedgerPartyId" },
        columns: ["placement", "amount", "valuation", "verifiedAt"],
        tab: "always",
      },
      {
        // Held in their name, which can differ from whose money funds it.
        kind: "relation",
        id: "accounts",
        title: "Accounts as cardholder",
        relation: "accounts",
        filter: { descriptor: "primaryCardholderId" },
        columns: ["name", "identity", "ledgerPartyId", "transactionCount"],
        tab: "always",
      },
      {
        kind: "relation",
        id: "vendor-accounts",
        title: "Vendor accounts",
        relation: "vendor-accounts",
        filter: { descriptor: "ledgerPartyId" },
        columns: ["displayName", "vendorId", "purchaseCount", "lastSuccessAt"],
        tab: "always",
      },
      {
        kind: "relation",
        id: "wishlist",
        title: "Wishlist",
        relation: "wishlist",
        filter: { descriptor: "ledgerPartyId" },
        columns: ["displayName", "brandName", "price", "boughtAt"],
        tab: "always",
      },
      {
        kind: "relation",
        id: "shop-orders",
        title: "Shop orders",
        relation: "shop-orders",
        filter: { descriptor: "ledgerPartyId" },
        columns: ["displayName", "vendorId", "placedAt", "total"],
        tab: "always",
      },
      {
        kind: "relation",
        id: "emails",
        title: "Emails",
        relation: "emails",
        filter: { descriptor: "ledgerPartyId" },
        columns: ["sender", "subject", "receivedAt", "purchaseLinks"],
        tab: "always",
      },
      {
        kind: "relation",
        id: "devices",
        title: "Devices",
        relation: "devices",
        filter: { descriptor: "ledgerPartyId" },
        columns: ["name", "platform", "lastSeenAt"],
        tab: "always",
      },
      {
        kind: "relation",
        id: "runs",
        title: "Runs",
        relation: "runs",
        filter: { descriptor: "ledgerPartyId" },
        columns: ["purpose", "status", "outcomeLine", "startedAt"],
        tab: "always",
      },
    ],
    detail: {
      activityRelations: [
        { relation: "expenses", dateField: "date" },
        { relation: "outgoing-transfers", dateField: "date" },
        { relation: "incoming-transfers", dateField: "date" },
        { relation: "meals", dateField: "date" },
        { relation: "tasks", dateField: "dueDate" },
        { relation: "images", dateField: "capturedAt" },
        { relation: "emails", dateField: "receivedAt" },
      ],

      omitRelations: {
        "recipes-eaten":
          "Reachable through the Meals table on this page; the recipe rollup is three joins deep.",
      },
    },
    // Merge is a kernel capability with no browser operation yet.
  },
  model: {
    fields: [
      {
        key: "name",
        column: true,
        kind: "text",
        control: { kind: "text" },
        display: {},
        validation: {
          read: z.string(),
          create: z.string().trim().min(1, "Ledger party name is required"),
          update: z
            .string()
            .trim()
            .min(1, "Ledger party name is required")
            .optional(),
        },
      },
      {
        key: "kind",
        column: {
          specialized: "enum:kind",
          type: {
            module: "@cubby/schemas/ledger-party-fields",
            export: "LedgerPartyKind",
          },
        },
        kind: "enum",
        control: {
          kind: "select",
          options: selectControlOptions.ledgerPartyKind,
        },
        display: {
          columnGroup: "Party",
          mobile: { slot: "subtitle", priority: 10 },
        },
        validation: requiredVal(ledgerPartyKind),
      },
      {
        key: "activeFrom",
        column: true,
        kind: "date",
        nullable: true,
        control: { kind: "date" },
        display: {
          columnGroup: "Party",
          format: "plainDate",
        },
        validation: optionalVal(plainDate.nullable()),
      },
      {
        key: "notes",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "textarea" },
        display: { columnGroup: "Party", width: "xl" },
        validation: defaultVal(z.string().nullable(), null),
      },
      ...recordBaseFields(ledgerPartyShortcode),
    ],

    sort: {
      fields: ["name", "kind", "createdAt", "updatedAt"],
      // A name roster reads A→Z, unlike the blanket descending default.
    },
    intents: {
      fields: {
        full: "all-updates",
      },
      create: ["full"],
      update: ["full"],
    },
  },

  // A durable economic participant in the household ledger.
  storage: {
    columns: [
      { key: "activitySeenAt", kind: "timestamptz" },
      // Auth ownership is intentionally storage-only: a member claims it from
      // Settings, never through generic ledger-party create/update forms.
      {
        key: "userId",
        kind: "text",
        type: { module: "@cubby/schemas/identifiers", export: "UserId" },
        reference: "user",
      },
    ],
    indexes: [
      { on: ["kind"] },
      {
        name: "LedgerParty_household_singleton_key",
        on: ["kind"],
        unique: true,
        where: "{deletedAt} IS NULL AND {kind} = 'household'",
      },
      {
        name: "LedgerParty_member_user_key",
        on: ["userId"],
        unique: true,
        where: "{deletedAt} IS NULL AND {userId} IS NOT NULL",
      },
    ],
    checks: [
      { column: "kind" },
      {
        name: "LedgerParty_user_member_check",
        sql: "{userId} IS NULL OR {kind} = 'member'",
      },
      {
        name: "LedgerParty_active_from_household_check",
        sql: "{activeFrom} IS NULL OR {kind} = 'household'",
      },
    ],
    unindexedReferences: {
      userId:
        "a member's claim is found through the live partial unique LedgerParty_member_user_key",
    },
    relations: {
      accounts: { many: "financialAccount" },
      attributions: { many: "expenseAttribution" },
      mealRecipePortions: { many: "mealRecipePortion" },
      outgoingTransfers: {
        many: "ledgerTransfer",
        relationName: "LedgerTransferFromParty",
      },
      incomingTransfers: {
        many: "ledgerTransfer",
        relationName: "LedgerTransferToParty",
      },
    },
  },
  filters: {
    audit: true,

    descriptors: [
      {
        columnId: "name",
        field: "search",
        urlKey: "q",
        kind: "text",
        placeholder: "Search ledger parties...",
        deriveSchema: true,
        anyOf: ["name"],
      },
      {
        columnId: "kind",
        kind: "multiselect",
        placeholder: "Filter by kind...",
        deriveSchema: true,
        schemaRef: {
          module: "@cubby/schemas/ledger-party-fields",
          export: "ledgerPartyKind",
        },
        options: [
          { value: "member", label: "Member" },
          { value: "guest", label: "Guest" },
          { value: "household", label: "Household" },
        ],
      },
      ...relatedFilterTriplet({
        columnId: "related:ledgerParty.meals",
        field: "mealSearch",
        urlKey: "related-meal",
        entity: "meal",
        label: "related meals",
        idColumnId: "mealId",
        presenceColumnId: "mealPresenceFilter",
      }),
      ...relatedFilterTriplet({
        columnId: "related:ledgerParty.recipesEaten",
        field: "recipeSearch",
        urlKey: "related-recipe",
        entity: "recipe",
        label: "related recipes",
        idColumnId: "recipeId",
        presenceColumnId: "recipePresenceFilter",
      }),
    ],
  },

  search: false,
  capabilities: {
    suggestions: ["transfer_pair"],
    images: { storage: false },
    countable: false,
    delete: { mode: "soft", bulk: true },
    merge: true,
    dataQuality: {
      // A ledger party is a bookkeeping identity, not a thing to picture.
      displayImage: false,
      inputs: [
        {
          table: "FinancialAccount",
          match: { ledgerPartyId: "id" },
          columns: ["deletedAt"],
        },
      ],

      checks: [
        {
          id: "ledger_party_financial_account",
          satisfiedLabel: "Financial account linked",
          placement: { section: "financial-accounts" },
          facet: "linkage",
          kind: "defect",
          label: "Financial account",
          message: "No financial account is linked to this member.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      reports: true,
      repository: "~/domains/ledger-party/server/repo/ledger-party.repository",
    },
  },
});

export default defineEntity(
  definition,
  (r) => [
    // The Purchases whose effective purchaserId is this member (ADR 0011).
    r
      .derived("purchase", "many", "purchaserId", [
        "Purchase",
        "FinancialTransactionAllocation",
        "VendorAccount",
        "ImportSourceOrder",
        "OrderMailEvent",
      ])
      .named("purchases", "Purchases", {
        sources: [
          r
            .query("memberPurchases", "many")
            .source("effective-purchaser", "Effective purchaser"),
        ],
      }),
    r
      .path("expense", "many", [
        { edge: "ExpenseAttribution.ledgerPartyId", direction: "incoming" },
        { edge: "ExpenseAttribution.expenseId", direction: "outgoing" },
      ])
      .named("expenses", "Attributed expenses"),
    r
      .path("financialAccount", "many", [
        { edge: "FinancialAccount.ledgerPartyId", direction: "incoming" },
      ])
      .named("financial-accounts", "Financial accounts"),
    r
      .path("ledgerTransfer", "many", [
        { edge: "LedgerTransfer.fromPartyId", direction: "incoming" },
      ])
      .named("outgoing-transfers", "Outgoing transfers"),
    r
      .path("ledgerTransfer", "many", [
        { edge: "LedgerTransfer.toPartyId", direction: "incoming" },
      ])
      .named("incoming-transfers", "Incoming transfers"),
    r
      .path("meal", "many", [
        { edge: "MealFoodEntry.ledgerPartyId", direction: "incoming" },
        { edge: "MealFoodEntry.mealId", direction: "outgoing" },
      ])
      .named("meals", "Meals eaten", {
        view: {
          columnGroup: "Meals",
          order: "newest",
          inverseKey: "meal.eaters",
        },
        sourceKey: "food-entries",
        sources: [
          r
            .path("meal", "many", [
              {
                edge: "MealRecipePortion.ledgerPartyId",
                direction: "incoming",
              },
              { edge: "MealRecipePortion.mealId", direction: "outgoing" },
            ])
            .source("portions", "Served portions"),
        ],
      }),
    r
      .path("recipe", "many", [
        { edge: "MealRecipePortion.ledgerPartyId", direction: "incoming" },
        { edge: "MealRecipePortion.mealRecipeId", direction: "outgoing" },
        { edge: "MealRecipe.recipeId", direction: "outgoing" },
      ])
      .named("recipes-eaten", "Recipes eaten", {
        view: { key: "recipesEaten", columnGroup: "Meals" },
      }),
  ],
  readSchemas,
);
