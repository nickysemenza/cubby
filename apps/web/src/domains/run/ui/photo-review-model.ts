import type { ImageProcessingJobState } from "@cubby/schemas/image-processing";
import type { ProductImagePurpose } from "@cubby/schemas/image-summary";
import type {
  PhotoExtraViewMerge,
  PhotoGroupProposal,
  PhotoGroupProposalGroup,
  PhotoGroupRevisions,
  PhotoRunDefaults,
  PhotoRunImage,
  PhotoRunLifecyclePhase,
  ReviewPhotoGroupsOutput,
} from "@cubby/schemas/photo-import-run";

export const PHOTO_APPAREL_FIELDS = [
  "color",
  "size",
  "sizeSystem",
  "fit",
  "materialComposition",
  "careInstructions",
] as const;

export type PhotoApparelFieldKey = (typeof PHOTO_APPAREL_FIELDS)[number];

export type ImagesById = ReadonlyMap<string, PhotoRunImage>;

/**
 * Pure edits over a run's proposed groups. Each returns the `save` payload —
 * the rewritten groups plus any groupKeys that became empty — so one POST
 * applies a move, split, set-aside or merge atomically and the server re-checks
 * that every image still sits in exactly one group.
 */
export type ProposalEdit = {
  groups: PhotoGroupProposalGroup[];
  removeGroupKeys: string[];
  /** Set only when the member said the merged photos show the same item. */
  extraViewMerges?: PhotoExtraViewMerge[];
};

export type MergeStockMode = "extra_views" | "additional_copies";

type ImageId = PhotoGroupProposalGroup["images"][number]["id"];

const DESCRIPTION_BLOCKING = new Set<ImageProcessingJobState>([
  "pending",
  "waiting_for_device",
  "leased",
  "failed",
]);

/** The brand choice the proposal carries: its new Product, or its changes. */
export const brandChoice = (proposal: PhotoGroupProposal) =>
  proposal.product.kind === "create"
    ? proposal.product.create
    : proposal.review?.productChanges;

export const proposalDisplayName = (proposal: PhotoGroupProposal): string =>
  proposal.product.kind === "create"
    ? proposal.product.create.name
    : (proposal.product.existing?.name ?? "Deleted product — pick another");

export function awaitingDescriptions(
  proposal: PhotoGroupProposal,
  imagesById: ImagesById,
) {
  return proposal.images.filter((entry) => {
    const state = imagesById.get(entry.id)?.describe;
    return state != null && DESCRIPTION_BLOCKING.has(state);
  });
}

export function isStaleGroup(
  proposal: PhotoGroupProposal,
  imagesById: ImagesById,
  runStatus: string,
) {
  return (
    proposal.missingImageCount > 0 ||
    [...proposal.images, ...proposal.skip].some((entry) => {
      const photo = imagesById.get(entry.id);
      return (
        photo !== undefined &&
        photo.targetState !== "pending" &&
        !(runStatus === "needs_review" && photo.targetState === "unresolved")
      );
    })
  );
}

export type ProposalAttentionClassification = {
  kind: "blocked" | "failed" | "ready" | "settled";
  /** Concise card badge label for exceptions. */
  badge: string | null;
  /** Full detail explanation for the exception. */
  issue: string | null;
  /** Whether the group can be selected for batch approval / batch retry. */
  selectable: boolean;
};

function shortIssueBadge(reason: string): string {
  const normalized = reason.trim();
  if (/size/i.test(normalized) && /mismatch|conflict|differ/i.test(normalized))
    return "Size mismatch";
  if (
    /color|colour/i.test(normalized) &&
    /mismatch|conflict|differ/i.test(normalized)
  )
    return "Color mismatch";
  if (/location|closet/i.test(normalized)) return "Check location";
  if (
    /already counted|existing stock|already on hand|another copy|same item|duplicate|re-photograph|second view|compare the similar/i.test(
      normalized,
    )
  )
    return "Check count";
  if (/\bbrand\b|authenticity/i.test(normalized)) return "Check brand";
  if (/\bsize\b/i.test(normalized)) return "Check size";
  if (/\bcolou?r\b/i.test(normalized)) return "Check color";
  if (/\b(tags?|labels?|unattached|barcode)\b/i.test(normalized))
    return "Check label";
  if (/description/i.test(normalized)) return "Description pending";
  if (/live product|deleted/i.test(normalized)) return "Pick product";
  if (/\bmove\b/i.test(normalized)) return "Check move";
  return "Review item";
}

/**
 * Separates blocked exceptions, failed retryable proposals, ready proposals,
 * and settled groups in one place. The server's `blockedReason` owns what
 * approval needs; only a changed photo roster and a recorded name conflict are
 * added here, because the server does not report those as blocks.
 */
export function classifyProposalAttention(
  proposal: PhotoGroupProposal,
  imagesById: ImagesById,
  runStatus: string,
): ProposalAttentionClassification {
  if (proposal.state !== "proposed") {
    return {
      kind: "settled",
      badge: proposal.state === "committed" ? "Applied" : "Discarded",
      issue: null,
      selectable: false,
    };
  }
  const blocked = (badge: string, issue: string) =>
    ({ kind: "blocked", badge, issue, selectable: false }) as const;
  if (isStaleGroup(proposal, imagesById, runStatus))
    return blocked(
      "Photos changed",
      "Photos changed — review or remove this group.",
    );
  if (proposal.blockedReason)
    return blocked(
      proposal.blockedReason === proposal.sizeConflict
        ? "Size mismatch"
        : shortIssueBadge(proposal.blockedReason),
      proposal.blockedReason,
    );
  if (proposal.conflict?.length)
    return blocked(
      "Name conflict",
      "Name matches an existing Product — compare or rename.",
    );
  if (proposal.lastError) {
    return {
      kind: "failed",
      badge: "Approval failed",
      issue: `Last approval failed: ${proposal.lastError}`,
      selectable: true,
    };
  }
  return {
    kind: "ready",
    badge: null,
    issue: null,
    selectable: true,
  };
}

/**
 * Bulk approval waits until grouping finishes, so it cannot cut off in-flight
 * grouping. After that, photos left outside a group only warn: a label the
 * reviewer set aside must not hold back the groups that are ready.
 */
export function bulkApprovalNotice({
  lifecyclePhase,
  unassignedCount,
  groupingActive,
}: {
  lifecyclePhase?: PhotoRunLifecyclePhase | null;
  unassignedCount: number;
  groupingActive?: boolean;
}): { blocked: boolean; message: string } | null {
  if (
    groupingActive ||
    lifecyclePhase === "grouping" ||
    lifecyclePhase === "waiting_for_upload" ||
    lifecyclePhase === "describing"
  ) {
    return {
      blocked: true,
      message: "Bulk approval waits until grouping finishes.",
    };
  }
  if (unassignedCount > 0) {
    return {
      blocked: false,
      message:
        unassignedCount === 1
          ? "1 photo is not in a group. It stays set aside when you approve; attach it first if it belongs to one of these items."
          : `${unassignedCount} photos are not in a group. They stay set aside when you approve; attach them first if they belong to these items.`,
    };
  }
  return null;
}

/**
 * Builds `expectedRevisions` matching `approveGroups` for every existing group
 * touched or removed by one save call.
 */
export function buildExpectedRevisions(
  proposals: readonly PhotoGroupProposal[],
  edit: ProposalEdit,
): PhotoGroupRevisions {
  const byKey = new Map(
    proposals.map((proposal) => [proposal.groupKey, proposal.updatedAt]),
  );
  const keys = new Set<string>([
    ...edit.groups.map((group) => group.groupKey),
    ...edit.removeGroupKeys,
  ]);
  const revisions: PhotoGroupRevisions = [];
  for (const groupKey of keys) {
    const updatedAt = byKey.get(groupKey);
    if (updatedAt) revisions.push({ groupKey, updatedAt });
  }
  return revisions;
}

const ownSaveKey = (groupKey: string, updatedAt: string) =>
  `${groupKey}\n${updatedAt}`;

/**
 * The revision a held one stands for now. It moves only along this session's
 * own accepted saves, so a change made elsewhere is never taken as reviewed.
 */
export function followOwnSaves(
  ownSaves: ReadonlyMap<string, string>,
  held: PhotoGroupRevisions[number],
): string {
  let { updatedAt } = held;
  for (;;) {
    const next = ownSaves.get(ownSaveKey(held.groupKey, updatedAt));
    if (!next) return updatedAt;
    updatedAt = next;
  }
}

/** Detects server stale-revision save rejections so unsaved input stays comparable. */
export function isStaleRevisionError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return /revision|changed since|reload before|stale|conflicts with a member-reviewed group|already settled|updated elsewhere/i.test(
    message,
  );
}

/**
 * A proposal as the `save` action accepts it, with `replace` swapping in a
 * newly picked Product or inventory. A Product or Location deleted after
 * proposing has no faithful input form, so any other save of that group
 * throws until the reviewer picks a replacement — never silently turning it
 * into a new Product or dropping its inventory.
 */
export function toGroupInput(
  proposal: PhotoGroupProposal,
  replace: Partial<Pick<PhotoGroupProposalGroup, "product" | "inventory">> = {},
): PhotoGroupProposalGroup {
  let product: PhotoGroupProposalGroup["product"];
  if ("product" in replace && replace.product) product = replace.product;
  else if (proposal.product.kind === "create") product = proposal.product;
  else if (proposal.product.existing)
    product = { kind: "existing", existingId: proposal.product.existing.id };
  else
    throw new Error(
      `Group ${proposal.groupKey}'s product was deleted; pick another product first`,
    );
  const currentInventory = proposal.inventory;
  let inventory: PhotoGroupProposalGroup["inventory"];
  if ("inventory" in replace) inventory = replace.inventory;
  else if (currentInventory && !currentInventory.locationId)
    throw new Error(
      `Group ${proposal.groupKey}'s inventory location was deleted; pick another location or clear it first`,
    );
  else if (currentInventory?.locationId)
    inventory = {
      locationId: currentInventory.locationId,
      quantity: currentInventory.quantity,
      ownershipMode: currentInventory.ownershipMode,
      ownerPartyId: currentInventory.ownerPartyId,
      mode: currentInventory.mode,
      existingEntryId: currentInventory.existingEntryId,
      ...(currentInventory.anotherCopy !== undefined
        ? { anotherCopy: currentInventory.anotherCopy }
        : {}),
    };
  return {
    groupKey: proposal.groupKey,
    images: proposal.images,
    skip: proposal.skip,
    product,
    inventory,
    evidence: proposal.evidence,
    review: proposal.review,
  };
}

/** What a group keeps once a photo leaves. Skipped photos alone stage no stock. */
function withoutImage(
  source: PhotoGroupProposal,
  imageId: ImageId,
): PhotoGroupProposal {
  const images = source.images.filter((image) => image.id !== imageId);
  return {
    ...source,
    images,
    skip: source.skip.filter((image) => image.id !== imageId),
    inventory: images.length ? source.inventory : null,
  };
}

const isEmpty = (group: PhotoGroupProposal) =>
  group.images.length === 0 && group.skip.length === 0;

/** A groupKey no proposal in the run uses yet. */
function freshGroupKey(taken: readonly string[], base: string): string {
  const used = new Set(taken);
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}`;
    if (!used.has(candidate)) return candidate;
  }
}

/**
 * Move one image into `toGroupKey` (or a brand-new group when it is null),
 * from whichever proposed group holds it — or from the unassigned pool. The
 * classified photo retains its purpose unless `options.purpose` overrides it;
 * an unassigned photo defaults to `"item"`.
 */
export function moveImage(
  proposals: readonly PhotoGroupProposal[],
  imageId: ImageId,
  toGroupKey: string | null,
  options?: { purpose?: ProductImagePurpose },
): ProposalEdit {
  const source = proposals.find(
    (proposal) =>
      proposal.state === "proposed" &&
      [...proposal.images, ...proposal.skip].some(
        (image) => image.id === imageId,
      ),
  );
  const purpose =
    options?.purpose ??
    source?.images.find((entry) => entry.id === imageId)?.purpose ??
    "item";
  const groups: PhotoGroupProposalGroup[] = [];
  const removeGroupKeys: string[] = [];
  if (source) {
    const trimmed = withoutImage(source, imageId);
    if (isEmpty(trimmed)) removeGroupKeys.push(source.groupKey);
    else groups.push(toGroupInput(trimmed));
  }
  if (toGroupKey === null) {
    const base = source?.groupKey ?? "group";
    const groupKey = freshGroupKey(
      proposals.map((proposal) => proposal.groupKey),
      base,
    );
    const sourceProduct = source ? toGroupInput(source).product : null;
    groups.push({
      groupKey,
      images: [{ id: imageId, purpose }],
      skip: [],
      product:
        sourceProduct?.kind === "create"
          ? {
              kind: "create",
              create: { name: `${sourceProduct.create.name} (split)` },
            }
          : { kind: "create", create: { name: groupKey } },
      // A label alone is not another item, so the run's default receipt must
      // not count one.
      ...(purpose === "label"
        ? {
            review: {
              observedName: groupKey,
              unresolvedReason: null,
              stockIntent: "evidence" as const,
            },
          }
        : {}),
    });
    return { groups, removeGroupKeys };
  }
  const target = proposals.find((proposal) => proposal.groupKey === toGroupKey);
  if (!target) throw new Error(`Group ${toGroupKey} is not on this page`);
  groups.push({
    ...toGroupInput(target),
    images: [...target.images, { id: imageId, purpose }],
  });
  return { groups, removeGroupKeys };
}

/**
 * Detach a photo (such as a loose care or size label) from its current group
 * so it waits in the unassigned pool for later manual attachment without
 * guessing which item it belongs to.
 */
export function setAsideImage(
  proposals: readonly PhotoGroupProposal[],
  imageId: ImageId,
): ProposalEdit {
  const source = proposals.find(
    (proposal) =>
      proposal.state === "proposed" &&
      [...proposal.images, ...proposal.skip].some(
        (image) => image.id === imageId,
      ),
  );
  if (!source) throw new Error(`Photo ${imageId} is not in a proposed group`);
  const trimmed = withoutImage(source, imageId);
  if (isEmpty(trimmed)) {
    return { groups: [], removeGroupKeys: [source.groupKey] };
  }
  return { groups: [toGroupInput(trimmed)], removeGroupKeys: [] };
}

/** Both groups were matched to the same live Product, so its entries apply to both. */
const sameExistingProduct = (a: PhotoGroupProposal, b: PhotoGroupProposal) =>
  a.product.kind === "existing" &&
  b.product.kind === "existing" &&
  a.product.existing !== null &&
  a.product.existing.id === b.product.existing?.id;

/** The reviewer or run decided this group changes no stock. */
const declinesStock = (proposal: PhotoGroupProposal) =>
  !proposal.inventory &&
  Boolean(proposal.review && proposal.review.stockIntent !== "receive");

/** Meant to be received, but no location was chosen to stage a count at. */
const awaitsLocation = (proposal: PhotoGroupProposal) =>
  !proposal.inventory &&
  proposal.images.length > 0 &&
  proposal.review?.stockIntent === "receive";

const needsMergeStockChoice = (
  from: PhotoGroupProposal,
  into: PhotoGroupProposal,
) =>
  [from, into].some(
    (group) => group.inventory !== null || awaitsLocation(group),
  );

/**
 * Why two groups cannot merge under one stock answer, or null. A staged move
 * relocates a whole counted entry, so its quantity is never copies to add.
 * Without a location no combined count can be saved, so one would be lost.
 */
function mergeStockBlock(
  from: PhotoGroupProposal,
  into: PhotoGroupProposal,
  stockMode: MergeStockMode,
): string | null {
  if (stockMode === "additional_copies") {
    if (from.inventory?.mode === "move" || into.inventory?.mode === "move")
      return "One group has a staged move, which adds no copies. Apply or cancel the move first.";
    return !from.inventory &&
      !into.inventory &&
      (awaitsLocation(from) || awaitsLocation(into))
      ? "Choose a location on one of these groups first, so both counts can be combined."
      : null;
  }
  return from.inventory?.mode === "move" &&
    !into.inventory &&
    !sameExistingProduct(from, into)
    ? "The staged move belongs to a different Product. Apply or cancel the move first."
    : null;
}

/** With an explicit additional-copies choice, an undecided group adds one. */
const copiesAdded = (group: PhotoGroupProposal) =>
  group.inventory?.quantity ??
  (declinesStock(group) || !group.images.length ? 0 : 1);

/** Whose staged entry the kept group ends with and its count, or null for none. */
function mergedStock(
  from: PhotoGroupProposal,
  into: PhotoGroupProposal,
  stockMode: MergeStockMode | undefined,
) {
  const copies = stockMode === "additional_copies";
  // Extra views keep the destination's own decision, including no stock.
  const group =
    into.inventory || (declinesStock(into) && !copies) ? into : from;
  if (!group.inventory) return null;
  return {
    group,
    inventory: group.inventory,
    quantity: copies
      ? copiesAdded(from) + copiesAdded(into)
      : group.inventory.quantity,
  };
}

/**
 * Fold every photo of `fromGroupKey` into `intoGroupKey`, dropping the emptied
 * group. Explicit `stockMode` distinguishes extra views of the same physical
 * item from additional copies so counts are never silently summed or dropped;
 * it is required once either group stages or intends to receive stock.
 */
export function mergeGroups(
  proposals: readonly PhotoGroupProposal[],
  fromGroupKey: string,
  intoGroupKey: string,
  options: { stockMode?: MergeStockMode | undefined } = {},
): ProposalEdit {
  const from = proposals.find((proposal) => proposal.groupKey === fromGroupKey);
  const into = proposals.find((proposal) => proposal.groupKey === intoGroupKey);
  if (!from || !into) throw new Error("Both groups must be on this page");
  const target = toGroupInput(into);
  const source = toGroupInput(from);
  const { stockMode } = options;
  if (!stockMode && needsMergeStockChoice(from, into))
    throw new Error(
      "Choose whether these photos are extra views or additional copies",
    );
  const block = stockMode && mergeStockBlock(from, into, stockMode);
  if (block) throw new Error(block);
  // Another copy is a decision about the kept group's Product and count, so
  // only the target's own choice survives a merge.
  let inventory = target.inventory;
  let review = target.review;
  const staged = mergedStock(from, into, stockMode);
  if (target.inventory && staged) {
    inventory = { ...target.inventory, quantity: staged.quantity };
  } else if (source.inventory && staged) {
    inventory = {
      ...source.inventory,
      quantity: staged.quantity,
      anotherCopy: undefined,
      ...(sameExistingProduct(from, into)
        ? {}
        : { mode: "create", existingEntryId: undefined }),
    };
    review = {
      observedName: proposalDisplayName(into),
      unresolvedReason: null,
      ...review,
      stockIntent: "receive",
    };
  }

  return {
    groups: [
      {
        ...target,
        inventory,
        review,
        images: [...target.images, ...from.images],
        skip: [...(target.skip ?? []), ...from.skip],
      },
    ],
    removeGroupKeys: [fromGroupKey],
    ...(stockMode === "extra_views"
      ? {
          extraViewMerges: [
            {
              from: { groupKey: from.groupKey, updatedAt: from.updatedAt },
              into: { groupKey: into.groupKey, updatedAt: into.updatedAt },
            },
          ],
        }
      : {}),
  };
}

export type RegroupAction =
  | {
      kind: "move";
      imageId: ImageId;
      fromGroupKey: string | null;
      toGroupKey: string;
      purpose?: ProductImagePurpose;
    }
  | {
      kind: "split";
      imageId: ImageId;
      fromGroupKey: string;
    }
  | {
      kind: "set_aside";
      imageId: ImageId;
      fromGroupKey: string;
    }
  | {
      kind: "merge";
      fromGroupKey: string;
      intoGroupKey: string;
    };

type RegroupSidePreview = {
  role: "source" | "destination";
  groupKey: string | null;
  title: string;
  coverImageId: ImageId | null;
  photosBefore: string;
  photosAfter: string;
  riskyFacts: string[];
  matchBefore: string;
  matchAfter: string;
  stockBefore: string;
  stockAfter: string;
  removedAfter?: boolean;
};

export type RegroupPreview = {
  title: string;
  summary: string;
  movedLabelText: string | null;
  needsMergeStockChoice: boolean;
  /** Why an answer is unavailable for this merge. */
  mergeBlocks: Record<MergeStockMode, string | null>;
  sides: RegroupSidePreview[];
};

const FIELD_LABELS: Record<PhotoApparelFieldKey | "model", string> = {
  model: "Model",
  color: "Color",
  size: "Size",
  sizeSystem: "Size system",
  fit: "Fit",
  materialComposition: "Material",
  careInstructions: "Care",
};

function photoRosterLabel(
  images: readonly { purpose: ProductImagePurpose }[],
  skipCount: number,
): string {
  const items = images.filter((image) => image.purpose === "item").length;
  const packaging = images.filter(
    (image) => image.purpose === "packaging",
  ).length;
  const labels = images.filter((image) => image.purpose === "label").length;
  const parts: string[] = [];
  if (items)
    parts.push(`${items} ${items === 1 ? "item photo" : "item photos"}`);
  if (packaging)
    parts.push(
      `${packaging} ${packaging === 1 ? "packaging photo" : "packaging photos"}`,
    );
  if (labels) parts.push(`${labels} ${labels === 1 ? "label" : "labels"}`);
  if (skipCount) parts.push(`${skipCount} skipped`);
  return parts.length ? parts.join(" + ") : "0 photos";
}

function riskyFactsForProposal(proposal: PhotoGroupProposal): string[] {
  const facts: string[] = [];
  const sourceFields =
    proposal.product.kind === "create"
      ? proposal.product.create
      : {
          ...proposal.review?.observedIdentity,
          ...proposal.review?.productChanges,
        };
  for (const key of ["model", ...PHOTO_APPAREL_FIELDS] as const) {
    const value = sourceFields[key];
    if (typeof value === "string" && value.trim()) {
      facts.push(`${FIELD_LABELS[key]}: ${value.trim()}`);
    }
  }
  const externalIds =
    proposal.product.kind === "create"
      ? proposal.product.create.externalIds
      : proposal.review?.observedIdentity?.externalIds;
  if (externalIds?.length) {
    facts.push(
      `Barcode: ${externalIds.map((entry) => entry.externalId).join(", ")}`,
    );
  }
  return facts;
}

function matchSummary(proposal: PhotoGroupProposal): string {
  if (proposal.product.kind === "existing") {
    const name = proposal.product.existing?.name ?? "Deleted product";
    return proposal.review?.provenMatch
      ? `Proven match: ${name}`
      : `Matched Product: ${name}`;
  }
  return "New Product draft";
}

const AWAITS_LOCATION = "Add to inventory once you choose a location";

function stockSummary(proposal: PhotoGroupProposal): string {
  const inv = proposal.inventory;
  if (!inv?.locationId) {
    const intent = proposal.review?.stockIntent ?? "evidence";
    if (intent === "counted") return "Already counted (no stock change)";
    if (intent === "historical") return "Historical (no stock change)";
    if (awaitsLocation(proposal)) return AWAITS_LOCATION;
    return "No stock change";
  }
  const place = inv.locationName ?? inv.locationId;
  if (inv.mode === "move") return `Move ${inv.quantity} to ${place}`;
  if (inv.anotherCopy) return `Add ${inv.quantity} (another copy) at ${place}`;
  return `Add ${inv.quantity} at ${place}`;
}

/** The kept group's stock once `mergeGroups` applies this answer. */
function mergedStockSummary(
  from: PhotoGroupProposal,
  into: PhotoGroupProposal,
  stockMode: MergeStockMode,
): string {
  const staged = mergedStock(from, into, stockMode);
  if (!staged) return stockSummary(into);
  const { group, inventory, quantity } = staged;
  const place = inventory.locationName ?? inventory.locationId;
  if (quantity !== inventory.quantity)
    return `Add ${quantity} (combined copies) at ${place}`;
  return group === into || inventory.mode === "move"
    ? stockSummary(group)
    : `Add ${quantity} at ${place} (kept from the merged group)`;
}

/** What becomes of the emptied group's own count. */
function mergeSourceStockSummary(
  from: PhotoGroupProposal,
  into: PhotoGroupProposal,
  stockMode: MergeStockMode,
): string {
  if (stockMode === "additional_copies")
    return copiesAdded(from)
      ? "Count combined into destination"
      : "No copies to add";
  return mergedStock(from, into, stockMode)?.group === from
    ? "Count kept on the combined group"
    : "Treated as extra views (count not added)";
}

/** What the server stages for a new group once it applies the run's defaults. */
function newGroupStockSummary(
  purpose: ProductImagePurpose,
  defaults: PhotoRunDefaults | null,
): string {
  if (purpose === "label" || defaults?.stockIntent !== "receive")
    return "No stock change";
  return defaults.locationId
    ? "Add 1 at this run's default location"
    : AWAITS_LOCATION;
}

const NO_MERGE_BLOCKS = { extra_views: null, additional_copies: null };

function firstPhotoId(
  images: readonly { id: ImageId; purpose: ProductImagePurpose }[],
): ImageId | null {
  return (
    images.find((entry) => entry.purpose === "item")?.id ??
    images.find((entry) => entry.purpose === "packaging")?.id ??
    images[0]?.id ??
    null
  );
}

/**
 * Builds a paired before/after comparison for regrouping confirmation so both
 * sides' photo rosters, risky structured fields, matches, and stock impacts
 * are reviewed before saving.
 */
export function buildRegroupPreview(
  proposals: readonly PhotoGroupProposal[],
  imagesById: ImagesById,
  action: RegroupAction,
  mergeStockMode: MergeStockMode = "extra_views",
  defaults: PhotoRunDefaults | null = null,
): RegroupPreview {
  if (action.kind === "merge") {
    const from = proposals.find((p) => p.groupKey === action.fromGroupKey);
    const into = proposals.find((p) => p.groupKey === action.intoGroupKey);
    if (!from || !into) throw new Error("Both groups must be on this page");
    const combinedImages = [...into.images, ...from.images];
    const combinedSkip = into.skip.length + from.skip.length;
    return {
      title: `Combine into ${proposalDisplayName(into)}?`,
      summary:
        "Review both drafts before combining. Confirming saves the updated draft for recheck and leaves approval separate.",
      movedLabelText: null,
      needsMergeStockChoice: needsMergeStockChoice(from, into),
      mergeBlocks: {
        extra_views: mergeStockBlock(from, into, "extra_views"),
        additional_copies: mergeStockBlock(from, into, "additional_copies"),
      },
      sides: [
        {
          role: "source",
          groupKey: from.groupKey,
          title: proposalDisplayName(from),
          coverImageId: firstPhotoId(from.images),
          photosBefore: photoRosterLabel(from.images, from.skip.length),
          photosAfter: "Group removed (photos moved into destination)",
          riskyFacts: riskyFactsForProposal(from),
          matchBefore: matchSummary(from),
          matchAfter: "Merged into destination",
          stockBefore: stockSummary(from),
          stockAfter: mergeSourceStockSummary(from, into, mergeStockMode),
          removedAfter: true,
        },
        {
          role: "destination",
          groupKey: into.groupKey,
          title: proposalDisplayName(into),
          coverImageId: firstPhotoId(combinedImages),
          photosBefore: photoRosterLabel(into.images, into.skip.length),
          photosAfter: photoRosterLabel(combinedImages, combinedSkip),
          riskyFacts: riskyFactsForProposal(into),
          matchBefore: matchSummary(into),
          matchAfter: `${matchSummary(into)} · rechecked after merge`,
          stockBefore: stockSummary(into),
          stockAfter: mergedStockSummary(from, into, mergeStockMode),
        },
      ],
    };
  }

  const photo = imagesById.get(action.imageId);
  const movedLabelText = photo?.recognizedText?.trim() || null;
  const source = action.fromGroupKey
    ? proposals.find((p) => p.groupKey === action.fromGroupKey)
    : undefined;
  const currentPurpose =
    (action.kind === "move" ? action.purpose : undefined) ??
    source?.images.find((entry) => entry.id === action.imageId)?.purpose ??
    "item";
  const isLabel = currentPurpose === "label" || Boolean(movedLabelText);

  const sourceSide = (): RegroupSidePreview => {
    if (!source) {
      return {
        role: "source",
        groupKey: null,
        title: "Not in a group",
        coverImageId: action.imageId,
        photosBefore: isLabel ? "1 unattached label" : "1 unassigned photo",
        photosAfter: "Attached to destination",
        riskyFacts: movedLabelText ? [`Label text: ${movedLabelText}`] : [],
        matchBefore: "Unassigned",
        matchAfter: "Attached to destination",
        stockBefore: "No stock change",
        stockAfter: "No stock change",
      };
    }
    const after = withoutImage(source, action.imageId);
    const emptied = isEmpty(after);
    return {
      role: "source",
      groupKey: source.groupKey,
      title: proposalDisplayName(source),
      coverImageId: firstPhotoId(source.images),
      photosBefore: photoRosterLabel(source.images, source.skip.length),
      photosAfter: emptied
        ? "Group removed (no photos left)"
        : photoRosterLabel(after.images, after.skip.length),
      riskyFacts: riskyFactsForProposal(source),
      matchBefore: matchSummary(source),
      matchAfter: emptied
        ? "Group removed"
        : `${matchSummary(source)} · rechecked without this ${isLabel ? "label" : "photo"}`,
      stockBefore: stockSummary(source),
      stockAfter: emptied ? "Group removed" : stockSummary(after),
      removedAfter: emptied,
    };
  };

  if (action.kind === "set_aside") {
    return {
      title: isLabel
        ? "Set aside this label for later?"
        : "Set aside this photo?",
      summary:
        "Facts and matches supported only by this photo will be rechecked before approval. The photo stays in Not in a group for manual attachment even after other items are approved.",
      movedLabelText,
      needsMergeStockChoice: false,
      mergeBlocks: NO_MERGE_BLOCKS,
      sides: [
        sourceSide(),
        {
          role: "destination",
          groupKey: null,
          title: "Not in a group",
          coverImageId: action.imageId,
          photosBefore: "Waiting pool",
          photosAfter: isLabel
            ? "+1 label waiting for manual attachment"
            : "+1 photo waiting for manual attachment",
          riskyFacts: movedLabelText ? [`Label text: ${movedLabelText}`] : [],
          matchBefore: "None",
          matchAfter: "No guess — waits until you attach it",
          stockBefore: "No stock change",
          stockAfter: "No stock change",
        },
      ],
    };
  }

  if (action.kind === "split") {
    const nextName = source
      ? `${proposalDisplayName(source)} (split)`
      : "New group";
    return {
      title: `Split ${isLabel ? "label" : "photo"} into a new group?`,
      summary:
        "Check both drafts before splitting. Unsupported facts and matches on the original group will be rechecked. Final approval stays separate.",
      movedLabelText,
      needsMergeStockChoice: false,
      mergeBlocks: NO_MERGE_BLOCKS,
      sides: [
        sourceSide(),
        {
          role: "destination",
          groupKey: null,
          title: nextName,
          coverImageId: action.imageId,
          photosBefore: "New draft",
          photosAfter: photoRosterLabel([{ purpose: currentPurpose }], 0),
          riskyFacts: movedLabelText ? [`Label text: ${movedLabelText}`] : [],
          matchBefore: "None",
          matchAfter: "New Product draft · matches checked after save",
          stockBefore: "None",
          stockAfter: newGroupStockSummary(currentPurpose, defaults),
        },
      ],
    };
  }

  const dest = proposals.find((p) => p.groupKey === action.toGroupKey);
  if (!dest) throw new Error(`Group ${action.toGroupKey} is not on this page`);
  const destAfterImages = [
    ...dest.images.filter((entry) => entry.id !== action.imageId),
    { id: action.imageId, purpose: currentPurpose },
  ];
  return {
    title: isLabel
      ? `Move this label to ${proposalDisplayName(dest)}?`
      : `Move photo to ${proposalDisplayName(dest)}?`,
    summary:
      "Check both drafts before confirming. Facts, barcodes, and matches on both sides will be rechecked. Final approval stays separate.",
    movedLabelText,
    needsMergeStockChoice: false,
    mergeBlocks: NO_MERGE_BLOCKS,
    sides: [
      sourceSide(),
      {
        role: "destination",
        groupKey: dest.groupKey,
        title: proposalDisplayName(dest),
        coverImageId: firstPhotoId(destAfterImages),
        photosBefore: photoRosterLabel(dest.images, dest.skip.length),
        photosAfter: photoRosterLabel(destAfterImages, dest.skip.length),
        riskyFacts: [
          ...riskyFactsForProposal(dest),
          ...(movedLabelText ? [`Incoming label: ${movedLabelText}`] : []),
        ],
        matchBefore: matchSummary(dest),
        matchAfter: `${matchSummary(dest)} · rechecked with this ${isLabel ? "label" : "photo"}`,
        stockBefore: stockSummary(dest),
        stockAfter: stockSummary(dest),
      },
    ],
  };
}

export type ReviewOutcomeToast = {
  tone: "success" | "warning";
  title: string;
  description?: string;
};

/** The toasts a review action's result earns: approvals, per-group problems, and groups a save left frozen. */
export function reviewOutcomeToasts(
  data: Pick<ReviewPhotoGroupsOutput, "results" | "frozenGroupKeys">,
): ReviewOutcomeToast[] {
  const toasts: ReviewOutcomeToast[] = [];
  const problems = data.results.filter(
    (result) => result.outcome === "conflict" || result.outcome === "failed",
  );
  const committed = data.results.length - problems.length;
  if (problems.length) {
    toasts.push({
      tone: "warning",
      title: `${committed} approved · ${problems.length} need attention`,
      description: problems
        .map(
          (result) =>
            `${result.groupKey}: ${result.outcome === "conflict" ? "name matches an existing product" : result.error}`,
        )
        .join("\n"),
    });
  } else if (committed) {
    toasts.push({
      tone: "success",
      title:
        committed === 1 ? "Group approved" : `${committed} groups approved`,
    });
  }
  if (data.frozenGroupKeys.length) {
    toasts.push({
      tone: "warning",
      title: "Some groups were already settled",
      description: `Left unchanged: ${data.frozenGroupKeys.join(", ")}`,
    });
  }
  return toasts;
}

type PhotoReviewDraft = {
  groupKey: string;
  value: string;
  /** The group's `updatedAt` when this edit started. */
  revision?: string | undefined;
};

/** Unsaved inputs and selection only; saved proposals and receipts live in the query. */
type PhotoReviewDraftState = {
  selected: Set<string>;
  /** Every selected item left on its own; do not fall back to all ready items. */
  selectionEmptied: boolean;
  drafts: Map<string, PhotoReviewDraft>;
  /** Accepted saves from this session: the revision each replaced → its result. */
  ownSaves: ReadonlyMap<string, string>;
  saves: Set<Promise<void>>;
  approving: readonly string[] | null;
};
export class PhotoReviewDraftSession {
  private snapshot: PhotoReviewDraftState = {
    selected: new Set<string>(),
    selectionEmptied: false,
    drafts: new Map<string, PhotoReviewDraft>(),
    ownSaves: new Map<string, string>(),
    saves: new Set<Promise<void>>(),
    approving: null,
  };
  private listeners = new Set<() => void>();
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(update: Partial<typeof this.snapshot>) {
    this.snapshot = { ...this.snapshot, ...update };
    for (const listener of this.listeners) listener();
  }
  select(groupKeys: Iterable<string>) {
    this.publish({ selected: new Set(groupKeys), selectionEmptied: false });
  }
  /** Drops selected groups that stopped being approvable, so they cannot silently rejoin. */
  retainSelection(selectable: readonly string[]) {
    const selected = new Set(
      [...this.snapshot.selected].filter((key) => selectable.includes(key)),
    );
    if (selected.size === this.snapshot.selected.size) return;
    this.publish({ selected, selectionEmptied: selected.size === 0 });
  }
  settleSelection(submitted: readonly string[], failed: readonly string[]) {
    this.select([
      ...[...this.snapshot.selected].filter((key) => !submitted.includes(key)),
      ...failed,
    ]);
  }
  /** `revision` is kept from the first keystroke until the draft is settled. */
  edit(
    fieldId: string,
    groupKey: string,
    value: string,
    saved: string,
    revision?: string,
  ) {
    const drafts = new Map(this.snapshot.drafts);
    if (value.trim() === saved.trim()) drafts.delete(fieldId);
    else
      drafts.set(fieldId, {
        groupKey,
        value,
        revision: drafts.get(fieldId)?.revision ?? revision,
      });
    this.publish({ drafts });
  }
  /** The reviewer saw the newer saved group and chose to keep this edit. */
  rebase(fieldId: string, revision: string | undefined) {
    const draft = this.snapshot.drafts.get(fieldId);
    if (!draft) return;
    this.publish({
      drafts: new Map(this.snapshot.drafts).set(fieldId, {
        ...draft,
        revision,
      }),
    });
  }
  /** Call before publishing the saved proposals, so no render sees them as foreign. */
  recordOwnSave(
    submitted: PhotoGroupRevisions,
    saved: readonly PhotoGroupProposal[],
  ) {
    const ownSaves = new Map(this.snapshot.ownSaves);
    for (const { groupKey, updatedAt } of submitted) {
      const next = saved.find((row) => row.groupKey === groupKey)?.updatedAt;
      if (next && next > updatedAt)
        ownSaves.set(ownSaveKey(groupKey, updatedAt), next);
    }
    this.publish({ ownSaves });
  }
  acknowledge(fieldId: string, submitted: string) {
    if (this.snapshot.drafts.get(fieldId)?.value.trim() !== submitted.trim())
      return;
    this.forget(fieldId);
  }
  forget(fieldId: string) {
    if (!this.snapshot.drafts.has(fieldId)) return;
    const drafts = new Map(this.snapshot.drafts);
    drafts.delete(fieldId);
    this.publish({ drafts });
  }
  forgetGroup(groupKey: string) {
    const drafts = new Map(this.snapshot.drafts);
    let changed = false;
    for (const [id, entry] of drafts) {
      if (entry.groupKey === groupKey) {
        drafts.delete(id);
        changed = true;
      }
    }
    if (changed) this.publish({ drafts });
  }
  hasDraftsForGroup(groupKey: string): boolean {
    for (const entry of this.snapshot.drafts.values()) {
      if (entry.groupKey === groupKey) return true;
    }
    return false;
  }
  async save(work: () => Promise<void>) {
    const pending = Promise.resolve().then(work);
    this.publish({ saves: new Set([...this.snapshot.saves, pending]) });
    try {
      await pending;
    } finally {
      const saves = new Set(this.snapshot.saves);
      saves.delete(pending);
      this.publish({ saves });
    }
  }
  async flushSaves() {
    while (this.snapshot.saves.size) await Promise.all(this.snapshot.saves);
  }
  async approve(groupKeys: readonly string[], work: () => Promise<void>) {
    if (this.snapshot.approving) return;
    this.publish({ approving: groupKeys });
    try {
      await work();
    } finally {
      this.publish({ approving: null });
    }
  }
}
