import { inventoryFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/inventory";
import {
  locationShortcode,
  productCategoryShortcode,
} from "@cubby/schemas/identifiers";
import {
  inventoryBulkAddOut,
  inventoryBulkAddPayload,
  inventoryBulkDiscardOut,
  inventoryBulkDiscardPayload,
  inventoryDuplicateUniqueProductsOut,
  inventoryFindDuplicatesInput,
  inventoryLocationSnapshotInput,
  inventoryLocationSnapshotOut,
  inventoryWithLocationAndProductListAndSideEffectsOut,
  moveInventoryEntriesPayload,
  reconcileSessionPayload,
  inventoryReceiveExpenseInput,
  inventoryReceiveExpenseOut,
  inventoryReceivingContextInput,
  inventoryReceivingContextOut,
} from "@cubby/schemas/inventory";
import {
  confirmInventoryOwnershipInput,
  inventoryOwnershipMutationOut,
  productOwnerPlanInput,
  productOwnerPlanOut,
  productOwnerUndo,
  setInventoryOwnershipInput,
  setProductOwnerInput,
  setProductOwnerOut,
  setVendorAccountOwnerDefaultInput,
  setVendorAccountOwnerDefaultOut,
  undoProductOwnerOut,
} from "@cubby/schemas/inventory-ownership";
import {
  editInventoryShelfInput,
  editInventoryShelfOut,
  inventoryShelfInput,
  inventoryShelfOut,
  undoInventoryShelfInput,
  undoInventoryShelfOut,
} from "@cubby/schemas/inventory-shelf";
import {
  resolveScanStraysInput,
  resolveScanStraysOut,
  scanAtLocationInput,
  scanAtLocationOut,
} from "@cubby/schemas/scan";
import * as wardrobe from "@cubby/schemas/wardrobe";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";
const inventoryItemsRead = z.array(inventoryFieldEnvelopeSchemas.detail);

export const inventoryContract = defineContract(
  "inventory",
  {
    wardrobe: query({
      native: { method: "wardrobe" },
      exposure: "capability",
      description:
        "List the current member's apparel stock in primary color order. Search by name, brand, size, color or place with q. Filter by a listed color family or none. Pass nextCursor as cursor with the same filters to continue.",
      input: wardrobe.wardrobeInput,
      output: wardrobe.wardrobeOut,
      cache: {
        tags: [
          ["inventory"],
          ["product"],
          ["location"],
          ["image"],
          ["ledgerParty"],
          ["color"],
          ["productCategory"],
        ],
      },
    }),
    wardrobeFits: query({
      native: { method: "wardrobeFits" },
      exposure: "view",
      input: wardrobe.wardrobeFitsInput,
      output: wardrobe.wardrobeFitsOut,
      cache: { tags: [["inventory"], ["product"], ["ledgerParty"]] },
    }),
    setProductFit: mutation({
      note: "The interactive Wardrobe workflow records an explicit member decision and exposes its undo.",
      native: { method: "setProductFit" },
      exposure: "view",
      input: wardrobe.setProductFitInput,
      output: wardrobe.setProductFitOut,
      invalidates: ["inventory", "product"],
    }),
    wardrobeFitComparison: query({
      native: { method: "wardrobeFitComparison" },
      exposure: "view",
      input: wardrobe.wardrobeFitComparisonInput,
      output: wardrobe.wardrobeFitComparisonOut,
      cache: { tags: [["inventory"], ["product"], ["ledgerParty"]] },
    }),
    logProductUse: mutation({
      note: "The interactive Wardrobe workflow records an explicit member decision and exposes its undo.",
      native: { method: "logProductUse" },
      exposure: "view",
      input: wardrobe.logProductUseInput,
      output: wardrobe.logProductUseOut,
      invalidates: ["inventory", "product"],
    }),
    undoWardrobe: mutation({
      note: "The interactive Wardrobe workflow records an explicit member decision and exposes its undo.",
      native: { method: "undoWardrobe" },
      exposure: "view",
      input: wardrobe.undoWardrobeInput,
      output: wardrobe.undoWardrobeOut,
      invalidates: ["inventory", "product"],
    }),
    wardrobeLooks: query({
      native: { method: "wardrobeLooks" },
      exposure: "view",
      input: wardrobe.wardrobeLooksInput,
      output: wardrobe.wardrobeLooksOut,
      cache: { tags: [["inventory"], ["product"], ["ledgerParty"]] },
    }),
    saveWardrobeLook: mutation({
      note: "The interactive Wardrobe workflow records an explicit member decision and exposes its undo.",
      native: { method: "saveWardrobeLook" },
      exposure: "view",
      input: wardrobe.saveWardrobeLookInput,
      output: wardrobe.saveWardrobeLookOut,
      invalidates: ["inventory", "product"],
    }),
    deleteWardrobeLook: mutation({
      note: "The interactive Wardrobe workflow records an explicit member decision and exposes its undo.",
      native: { method: "deleteWardrobeLook" },
      exposure: "view",
      input: wardrobe.deleteWardrobeLookInput,
      output: wardrobe.deleteWardrobeLookOut,
      invalidates: ["inventory", "product"],
    }),
    wardrobeInsights: query({
      native: { method: "wardrobeInsights" },
      exposure: "view",
      input: wardrobe.wardrobeInsightsInput,
      output: wardrobe.wardrobeInsightsOut,
      cache: { tags: [["inventory"], ["product"], ["ledgerParty"]] },
    }),
    wardrobeOutfits: query({
      native: { method: "wardrobeOutfits" },
      exposure: "view",
      input: wardrobe.wardrobeOutfitsInput,
      output: wardrobe.wardrobeOutfitsOut,
      cache: {
        tags: [
          ["inventory"],
          ["product"],
          ["location"],
          ["image"],
          ["ledgerParty"],
          ["color"],
          ["productCategory"],
        ],
      },
    }),
    wardrobeStylePreview: query({
      native: { method: "wardrobeStylePreview" },
      exposure: "view",
      input: wardrobe.wardrobeStylePreviewInput,
      output: wardrobe.wardrobeStylePreviewOut,
    }),
    styleWardrobe: mutation({
      note: "The member previews and consents to the exact styling request.",
      modelBacked: true,
      native: { method: "styleWardrobe" },
      exposure: "view",
      input: wardrobe.styleWardrobeInput,
      output: wardrobe.styleWardrobeOut,
      invalidates: [],
    }),
    inventoryShelf: query({
      native: { method: "inventoryShelf" },
      exposure: "view",
      input: inventoryShelfInput,
      output: inventoryShelfOut,
      cache: {
        tags: [
          ["inventory"],
          ["product"],
          ["productCategory"],
          ["location"],
          ["vendor"],
          ["image"],
          ["task"],
        ],
      },
    }),
    editInventoryShelf: mutation({
      native: { method: "editInventoryShelf" },
      exposure: "view",
      note: "Inventory views present shared-product impact and require confirmation for physical disposal.",
      input: editInventoryShelfInput,
      output: editInventoryShelfOut,
      invalidates: ["inventory", "product", "task", "expense"],
    }),
    undoInventoryShelf: mutation({
      native: { method: "undoInventoryShelf" },
      exposure: "view",
      note: "Undo an inventory shelf edit using its undo token.",
      input: undoInventoryShelfInput,
      output: undoInventoryShelfOut,
      invalidates: ["inventory", "product", "task", "expense"],
    }),
    receiveExpense: mutation({
      native: { method: "receiveExpense" },
      description:
        "Receive the selected Purchase Expense quantity into an inventory location. This records stock and may merge it into an existing entry; inspect receiving_context first when the target is unclear.",
      command: { label: "Receive inventory", confirmation: null },
      input: inventoryReceiveExpenseInput,
      output: inventoryReceiveExpenseOut.extend({
        item: inventoryFieldEnvelopeSchemas.detail,
      }),
      invalidates: ["inventory", "product", "purchase", "problems"],
    }),
    receivingContext: query({
      native: { method: "inventoryReceivingContext" },
      description:
        "Read the purchase and inventory context for a proposed receipt, including existing matching stock. This is a preview; use receive_expense only for items the member confirms arrived.",
      input: inventoryReceivingContextInput,
      output: inventoryReceivingContextOut,
    }),
    bulkAdd: mutation({
      note: "Atomic add-or-sum is distinct from strict entity.create; user commands call inventory.bulkAdd",
      description:
        "Add or sum inventory entries atomically for a location. Existing matching Product entries increase rather than creating duplicates; use entity.create when an ordinary new entity is intended.",
      command: {
        label: "Add inventory",
        confirmation: null,
        affectedEntities: ["inventory", "location", "product"],
        resultFields: [
          { label: "Created", path: "createdCount" },
          { label: "Merged", path: "mergedCount" },
        ],
      },
      input: inventoryBulkAddPayload,
      output: inventoryBulkAddOut.extend({ items: inventoryItemsRead }),
      invalidates: ["inventory"],
    }),
    bulkDiscard: mutation({
      description:
        "Discard the selected inventory quantities. This reduces recorded stock and cannot be inferred from cooking or ordinary use; call only for a member-confirmed recount or discard.",
      destructive: true,
      command: { label: "Discard inventory", confirmation: null },
      input: inventoryBulkDiscardPayload,
      output: inventoryBulkDiscardOut,
      invalidates: ["expense"],
    }),
    moveEntries: mutation({
      native: true,
      description:
        "Move inventory entries to per-item destination locations in one atomic call. Each item names an entry and where it should end up, so one call can fan a location out across many, consolidate many into one, or both. Omit an item's quantity to move the whole entry; include it for a partial move, and list one entry twice to split it across destinations. Entries merge into an existing entry for the same product at the destination. The source location is not asked for — an entry already knows where it is.",
      destructive: true,
      command: { label: "Move inventory", confirmation: null },
      input: moveInventoryEntriesPayload,
      output: inventoryWithLocationAndProductListAndSideEffectsOut.extend({
        items: inventoryItemsRead,
      }),
      invalidates: ["inventory"],
    }),
    reconcileSession: mutation({
      native: true,
      description:
        "Commit a physical shelf audit of one location: the expected entry ids, the snapshot read before counting, and a resolution per entry. Only when the member counted that shelf.",
      input: reconcileSessionPayload,
      output: inventoryWithLocationAndProductListAndSideEffectsOut.extend({
        items: inventoryItemsRead,
      }),
      invalidates: ["inventory"],
    }),
    scanAtLocation: mutation({
      native: true,
      exposure: "view",
      note: "Native barcode capture",
      input: scanAtLocationInput,
      output: scanAtLocationOut,
      invalidates: ["inventory"],
    }),
    resolveScanStrays: mutation({
      native: true,
      description:
        "Move inventory entries a scan found out of place into targetLocationId (whole entries unless quantity is given).",
      input: resolveScanStraysInput,
      output: resolveScanStraysOut,
      invalidates: ["inventory"],
    }),
    // Interactive inventory work and integrity/repair diagnostics.
    findDuplicates: query({
      native: true,
      exposure: "view",
      input: inventoryFindDuplicatesInput,
      output: inventoryDuplicateUniqueProductsOut,
    }),
    insights: query({
      exposure: "view",
      input: z.object({}),
      output: z.array(
        z.object({
          month: z.string(),
          entries: z.number(),
          valuation: z.number().nullable(),
          unvalued: z.number(),
          lastUnit: z.number(),
        }),
      ),
      cache: { tags: [["inventory"]] },
    }),
    locationCategoryMatrix: query({
      exposure: "view",
      input: z.object({}),
      output: z.array(
        z.object({
          locationId: locationShortcode,
          productCategoryId: productCategoryShortcode.nullable(),
          entries: z.number(),
          valuation: z.number().nullable(),
          unvalued: z.number(),
        }),
      ),
      cache: {
        tags: [["inventory"], ["location"], ["product"], ["productCategory"]],
      },
    }),
    locationSnapshot: query({
      native: true,
      exposure: "view",
      input: inventoryLocationSnapshotInput,
      output: inventoryLocationSnapshotOut.extend({
        items: inventoryItemsRead,
      }),
    }),
    productOwnerPlan: query({
      native: true,
      description:
        "Where a Product's owner can be recorded: the one purchase line it was bought on (or why none can), its stock entries, and the fingerprint setProductOwner needs.",
      input: productOwnerPlanInput,
      output: productOwnerPlanOut,
      cache: { tags: [["inventory"], ["expense"], ["purchase"]] },
    }),
    setProductOwner: mutation({
      native: true,
      description:
        "Record whose a Product is. writeTo purchaseLine counts the purchase toward that person and stock inherits it; stock marks the entries and leaves spending alone. Never overwrites a recorded beneficiary. Returns an undo for undoProductOwner.",
      command: { label: "Set owner", confirmation: null },
      input: setProductOwnerInput,
      output: setProductOwnerOut,
      invalidates: ["inventory", "product", "expense", "purchase"],
    }),
    undoProductOwner: mutation({
      native: true,
      description:
        "Undo setProductOwner with the undo it returned. Refuses if the stock or its purchase line changed since.",
      command: { label: "Undo owner", confirmation: null },
      input: productOwnerUndo,
      output: undoProductOwnerOut,
      invalidates: ["inventory", "product", "expense", "purchase"],
    }),
    setVendorAccountOwnerDefault: mutation({
      exposure: "view",
      note: "entity.update on vendorAccount inventoryOwnerDefaultEnabled with stale-state guard",
      command: { label: "Toggle store owner default", confirmation: null },
      input: setVendorAccountOwnerDefaultInput,
      output: setVendorAccountOwnerDefaultOut,
      invalidates: ["vendorAccount", "inventory", "product"],
    }),
    setOwnership: mutation({
      exposure: "view",
      note: "entity.update on inventory ownershipMode and ownerLedgerPartyId",
      command: { label: "Set ownership", confirmation: null },
      input: setInventoryOwnershipInput,
      output: inventoryOwnershipMutationOut,
      invalidates: ["inventory"],
    }),
    confirmOwnership: mutation({
      description:
        "Confirm an inventory entry's inherited owner using the evidenceFingerprint its ownership context returned; quantity confirms part of the entry.",
      command: { label: "Confirm ownership", confirmation: null },
      input: confirmInventoryOwnershipInput,
      output: inventoryOwnershipMutationOut,
      invalidates: ["inventory"],
    }),
  },
  { exposure: "capability", mcpToolGroup: "entity" },
);
