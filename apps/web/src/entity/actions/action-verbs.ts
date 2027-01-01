import type { Icon } from "~/ui/icon";
import { AddFolderIcon } from "~/ui/icons/add-folder.gen";
import { AddToStackIcon } from "~/ui/icons/add-to-stack.gen";
import { AdjustIcon } from "~/ui/icons/adjust.gen";
import { AiIcon } from "~/ui/icons/ai.gen";
import { ArtistIcon } from "~/ui/icons/artist.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { ItemIcon } from "~/ui/icons/item.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { MaintenanceIcon } from "~/ui/icons/maintenance.gen";
import { MergeIcon } from "~/ui/icons/merge.gen";
import { NoteIcon } from "~/ui/icons/note.gen";
import { PauseIcon } from "~/ui/icons/pause.gen";
import { PhotosIcon } from "~/ui/icons/photos.gen";
import { PlanIcon } from "~/ui/icons/plan.gen";
import { PlayIcon } from "~/ui/icons/play.gen";
import { PrintIcon } from "~/ui/icons/print.gen";
import { ReimbursementIcon } from "~/ui/icons/reimbursement.gen";
import { RemoveFromStackIcon } from "~/ui/icons/remove-from-stack.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { SidebarIcon } from "~/ui/icons/sidebar.gen";
import { SplitIcon } from "~/ui/icons/split.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { SyncIcon } from "~/ui/icons/sync.gen";
import { TaskIcon } from "~/ui/icons/task.gen";
import { TransferIcon } from "~/ui/icons/transfer.gen";
import { UnlinkIcon } from "~/ui/icons/unlink.gen";
import { VerifiedIcon } from "~/ui/icons/verified.gen";

/**
 * The canonical presentation of a user-visible action verb: one label, one
 * icon, one tone, wherever it is offered.
 *
 * ## Why presentation only
 *
 * These declare how an action *reads*, not what it does. Behavior stays at the
 * call site because most of it cannot be data: "Discard…" opens a component's
 * own dialog, "Move to project…" sets local state a mutation later reads. An
 * earlier sketch modelled the whole action as a record with a `run` union, and
 * every non-navigation entry degenerated into a handler id the call site had to
 * resolve anyway — indirection with no single source of truth gained. The
 * drift was never in the behavior; it was in the words and the glyphs.
 *
 * ## The drift this closes
 *
 * Print Label shipped as "Print Label", "Print Labels" and "Print labels"
 * across seven sites — `labels.tsx` disagreed with *itself*, titling the route
 * one way and its `<Page>` the other. Move appeared as "Move", "Move to...",
 * "Move to project..." and "Move under...", and the same operation was spelled
 * differently in a row menu and the bulk bar of the *same file*
 * (`product-stocked-at`, `location-inventory-table`). Discard carried two
 * different icons — `PackageX` on products, `PackageMinus` on the inventory
 * tables; `PackageMinus` wins, since a discard removes *some* of a holding
 * rather than voiding the record.
 *
 * ## Conventions
 *
 * - **Sentence case.** "Print label", not "Print Label". The majority of
 *   existing labels already read this way; the Title Case ones were the
 *   outliers.
 * - **A trailing `...` means the action needs more input** — it opens a dialog
 *   or a picker rather than acting immediately. ASCII, not `…`, matching every
 *   existing label rather than churning them for typography.
 * - **No icon sizing here.** `DropdownMenuItem` and `BulkActionBar` already
 *   size their icon slot; a per-site `size-4` was an unintended override.
 */
interface ActionVerb {
  label: string;
  icon: Icon;
  /** Renders destructive. Only for actions that remove or unlink a record. */
  tone?: "destructive";
  /** Browser presentation action and the records it needs to run. */
  local?: "identity" | "complete";
}

export const actionVerbs = {
  // — navigation ————————————————————————————————————————————————————
  fetchLogo: { label: "Fetch logo", icon: PhotosIcon },
  refreshLogo: { label: "Refresh logo", icon: SyncIcon },
  printLabel: { local: "complete", label: "Print label", icon: PrintIcon },
  printLabels: { local: "identity", label: "Print labels", icon: PrintIcon },
  addToInventory: { label: "Add to inventory", icon: ItemIcon },
  inspect: { label: "Inspect", icon: SidebarIcon },

  // — opens a dialog or picker (trailing `...`) —————————————————————
  edit: { label: "Edit", icon: EditIcon },
  editLocations: { label: "Edit locations", icon: EditIcon },
  discard: { label: "Discard...", icon: RemoveFromStackIcon },
  moveTo: { label: "Move to...", icon: TransferIcon },
  moveUnder: { label: "Move under...", icon: AddFolderIcon },
  setStatus: { label: "Set status...", icon: TaskIcon },
  adjustAmount: { label: "Adjust amount...", icon: AdjustIcon },
  bulkEdit: { label: "Bulk edit...", icon: NoteIcon },
  createProjectFrom: {
    label: "Create project from selected...",
    icon: PlanIcon,
  },
  recordSale: { label: "Record sale...", icon: ReimbursementIcon },
  split: { label: "Split...", icon: SplitIcon },
  receive: { label: "Receive into inventory...", icon: AddToStackIcon },
  logEntry: { label: "Log entry...", icon: NoteIcon },
  importPhotos: { label: "Import photos...", icon: PhotosIcon },
  setProjectUses: { label: "Set project uses...", icon: MaintenanceIcon },
  linkArtists: { label: "Link artists...", icon: ArtistIcon },
  groupWithProduct: { label: "Same item as...", icon: LinkIcon },
  setTradeCost: { label: "Set trade cost...", icon: ReimbursementIcon },
  reclassify: { label: "Reclassify selected...", icon: SyncIcon },
  linkToPurchase: { label: "Link to this Purchase", icon: LinkIcon },
  dismissForPurchase: {
    label: "Dismiss for this Purchase",
    icon: UnlinkIcon,
  },

  // — AI ——————————————————————————————————————————————————————————————
  //
  // Every AI trigger is `Sparkles`. Before this the AI surfaces used seven
  // trigger verbs and a non-Sparkles glyph — inventory detection wore
  // `PackagePlus`, so it did not read as AI at all.
  // The icon is the recognition; the label says what it will produce.
  //
  // `suggest` is the only AI verb with more than one object (product category,
  // location type, put-away location, USDA food), so it carries the bare verb
  // and each surface names its own object through `VerbButton`'s `object` prop
  // — which is also what keeps its accessible name specific on a phone, where
  // the text is hidden. The single-object verbs bake the object into the label.
  suggest: { label: "Suggest", icon: AiIcon },
  analyze: { label: "Analyze photos", icon: AiIcon },
  identify: { label: "Identify product", icon: AiIcon },
  detect: { label: "Detect items", icon: AiIcon },
  regenerate: { label: "Regenerate flow", icon: AiIcon },
  findReceipt: { label: "Find receipt", icon: AiIcon },
  findPurchase: { label: "Find purchase", icon: AiIcon },
  investigateOnly: { label: "Investigate only", icon: AiIcon },

  // — immediate ——————————————————————————————————————————————————————
  complete: { label: "Complete", icon: SuccessIcon },
  markPurchased: { label: "Mark purchased", icon: SuccessIcon },
  markInstalled: { label: "Mark installed", icon: MaintenanceIcon },
  markAsStock: { label: "Mark as stock", icon: MaintenanceIcon },
  markAsEstimate: { label: "Mark as estimate", icon: AdjustIcon },
  markAsRealPrice: { label: "Mark as a real price", icon: VerifiedIcon },
  merge: { label: "Merge", icon: MergeIcon },
  copyCode: { local: "identity", label: "Copy code", icon: CopyIcon },
  copyCodes: { local: "identity", label: "Copy codes", icon: CopyIcon },
  copyIdentifiers: {
    local: "identity",
    label: "Copy identifiers",
    icon: CopyIcon,
  },
  duplicate: { label: "Duplicate", icon: CopyIcon },
  pause: { label: "Pause", icon: PauseIcon },
  resume: { label: "Resume", icon: PlayIcon },
  retry: { label: "Retry", icon: ResetIcon },
  restart: { label: "Restart", icon: SyncIcon },

  // — removal ————————————————————————————————————————————————————————
  delete: { label: "Delete", icon: DeleteIcon, tone: "destructive" },
  deleteCookbook: { label: "Delete", icon: DeleteIcon, tone: "destructive" },
  removeComponent: { label: "Remove component", icon: CloseIcon },
  removeFromKit: { label: "Remove from kit", icon: CloseIcon },
  removeFromPurchase: { label: "Remove from purchase", icon: CloseIcon },
  removeFromProject: { label: "Remove from project", icon: CloseIcon },
} as const satisfies Record<string, ActionVerb>;

export type ActionVerbId = keyof typeof actionVerbs;

/**
 * Widen a verb to {@link ActionVerb}. The registry is `as const` so ids stay
 * literal, which also narrows each entry to exactly the keys it declares —
 * making `tone` unreadable on the ones that omit it.
 */
export const verbDef = (id: ActionVerbId): ActionVerb => actionVerbs[id];
