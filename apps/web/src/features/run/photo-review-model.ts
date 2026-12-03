import type {
  PhotoGroupProposal,
  PhotoGroupProposalGroup,
  PhotoRunImage,
  ReviewPhotoGroupsOutput,
} from "@cubby/schemas/photo-import-run";

export type ImagesById = ReadonlyMap<string, PhotoRunImage>;

/**
 * Pure edits over a run's proposed groups. Each returns the `save` payload —
 * the rewritten groups plus any groupKeys that became empty — so one POST
 * applies a move, split or merge atomically and the server re-checks that
 * every image still sits in exactly one group.
 */
export type ProposalEdit = {
  groups: PhotoGroupProposalGroup[];
  removeGroupKeys: string[];
};

type ImageId = PhotoGroupProposalGroup["images"][number]["id"];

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
  let inventory: PhotoGroupProposalGroup["inventory"];
  if ("inventory" in replace) inventory = replace.inventory;
  else if (proposal.inventory && !proposal.inventory.locationId)
    throw new Error(
      `Group ${proposal.groupKey}'s inventory location was deleted; pick another location or clear it first`,
    );
  else if (proposal.inventory?.locationId)
    inventory = {
      locationId: proposal.inventory.locationId,
      quantity: proposal.inventory.quantity,
      ownershipMode: proposal.inventory.ownershipMode,
      ownerPartyId: proposal.inventory.ownerPartyId,
      mode: proposal.inventory.mode,
      existingEntryId: proposal.inventory.existingEntryId,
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

const withoutImage = (
  group: PhotoGroupProposalGroup,
  imageId: ImageId,
): PhotoGroupProposalGroup => ({
  ...group,
  images: group.images.filter((image) => image.id !== imageId),
  skip: (group.skip ?? []).filter((image) => image.id !== imageId),
});

const isEmpty = (group: PhotoGroupProposalGroup) =>
  group.images.length === 0 && (group.skip ?? []).length === 0;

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
 * classified photo retains its purpose; an unassigned photo starts as an item.
 */
export function moveImage(
  proposals: readonly PhotoGroupProposal[],
  imageId: ImageId,
  toGroupKey: string | null,
): ProposalEdit {
  const source = proposals.find(
    (proposal) =>
      proposal.state === "proposed" &&
      [...proposal.images, ...proposal.skip].some(
        (image) => image.id === imageId,
      ),
  );
  const purpose =
    source?.images.find((entry) => entry.id === imageId)?.purpose ?? "item";
  const groups: PhotoGroupProposalGroup[] = [];
  const removeGroupKeys: string[] = [];
  if (source) {
    const trimmed = withoutImage(toGroupInput(source), imageId);
    if (isEmpty(trimmed)) removeGroupKeys.push(source.groupKey);
    else groups.push(trimmed);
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
    });
    return { groups, removeGroupKeys };
  }
  const target = proposals.find((proposal) => proposal.groupKey === toGroupKey);
  if (!target) throw new Error(`Group ${toGroupKey} is not on this page`);
  const targetInput = withoutImage(toGroupInput(target), imageId);
  groups.push({
    ...targetInput,
    images: [...targetInput.images, { id: imageId, purpose }],
  });
  return { groups, removeGroupKeys };
}

/** Fold every photo of `fromGroupKey` into `intoGroupKey`, dropping the emptied group. */
export function mergeGroups(
  proposals: readonly PhotoGroupProposal[],
  fromGroupKey: string,
  intoGroupKey: string,
): ProposalEdit {
  const from = proposals.find((proposal) => proposal.groupKey === fromGroupKey);
  const into = proposals.find((proposal) => proposal.groupKey === intoGroupKey);
  if (!from || !into) throw new Error("Both groups must be on this page");
  const target = toGroupInput(into);
  return {
    groups: [
      {
        ...target,
        images: [...target.images, ...from.images],
        skip: [...(target.skip ?? []), ...from.skip],
      },
    ],
    removeGroupKeys: [fromGroupKey],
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

/** Unsaved inputs and selection only; saved proposals and receipts live in the query. */
type PhotoReviewDraftState = {
  selected: Set<string>;
  drafts: Map<string, { groupKey: string; value: string }>;
  saves: Set<Promise<void>>;
  approving: readonly string[] | null;
};
export class PhotoReviewDraftSession {
  private snapshot: PhotoReviewDraftState = {
    selected: new Set<string>(),
    drafts: new Map<string, { groupKey: string; value: string }>(),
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
    this.publish({ selected: new Set(groupKeys) });
  }
  settleSelection(submitted: readonly string[], failed: readonly string[]) {
    this.select([
      ...[...this.snapshot.selected].filter((key) => !submitted.includes(key)),
      ...failed,
    ]);
  }
  edit(fieldId: string, groupKey: string, value: string, saved: string) {
    const drafts = new Map(this.snapshot.drafts);
    if (value.trim() === saved.trim()) drafts.delete(fieldId);
    else drafts.set(fieldId, { groupKey, value });
    this.publish({ drafts });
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
