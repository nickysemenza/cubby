import type { Amount } from "@cubby/schemas/codec";
import type {
  EditInventoryShelfInput,
  InventoryShelfCare,
} from "@cubby/schemas/inventory-shelf";
import {
  inventoryTag,
  type InventoryTagGroup,
} from "@cubby/schemas/inventory-tags";

import { createAppError } from "~/server/errors/app-error";

import { sumStockQuantities } from "./stock-quantity";

export const emptyInventoryShelfCare: InventoryShelfCare = {
  groups: [],
  notes: null,
  reminders: [],
};

type CareChange = Extract<
  EditInventoryShelfInput["change"],
  { kind: "tags" | "notes" }
>;

export const careError = (message: string) =>
  createAppError("CONSTRAINT_VIOLATION", message);

export const undatedReminderError = () =>
  careError(
    "Review the undated stock reminder in Tasks before moving its link.",
  );

function assertStockQuantity(quantity: number) {
  if (!Number.isFinite(quantity) || quantity < 0)
    throw careError("Use a valid quantity for this stock.");
}

export const isPieceStock = (quantity: number, unit: string) =>
  unit === "each" && Number.isSafeInteger(quantity);

const groupKey = (tags: string[]) => JSON.stringify(tags);

export const compareInventoryTags = (left: string, right: string) =>
  left < right ? -1 : Number(left > right);

/** Tag sets pair with disjoint quantities. Repeated sets collapse into one group. */
function canonicalInventoryTagGroups(
  groups: readonly InventoryTagGroup[],
): InventoryTagGroup[] {
  const grouped = new Map<string, InventoryTagGroup>();
  for (const { tags, quantity } of groups) {
    const normalized = [
      ...new Set(tags.map((tag) => inventoryTag.parse(tag))),
    ].sort();
    if (!normalized.length || !Number.isFinite(quantity) || quantity <= 0) {
      throw careError(
        "Each stock tag group needs tags and a positive quantity.",
      );
    }
    const key = groupKey(normalized);
    const existing = grouped.get(key);
    if (existing)
      existing.quantity = sumStockQuantities(existing.quantity, quantity);
    else grouped.set(key, { tags: normalized, quantity });
  }
  return [...grouped]
    .sort(([left], [right]) => compareInventoryTags(left, right))
    .map(([, group]) => group);
}

function groupsForAmount(
  groups: InventoryTagGroup[],
  quantity: number,
  unit: string,
) {
  assertStockQuantity(quantity);
  const tagged = sumStockQuantities(...groups.map(({ quantity }) => quantity));
  if (isPieceStock(quantity, unit)) {
    if (
      groups.some((group) => !Number.isSafeInteger(group.quantity)) ||
      tagged > quantity
    ) {
      throw careError(
        "Stock tag groups must use whole pieces and fit the stock quantity.",
      );
    }
  } else if (groups.length && (groups.length !== 1 || tagged !== quantity)) {
    throw careError("Tags on measured stock must apply to the whole entry.");
  }
  const untagged = sumStockQuantities(quantity, -tagged);
  return untagged > 0 ? [...groups, { tags: [], quantity: untagged }] : groups;
}

export function validatedInventoryTagGroups(
  groups: InventoryTagGroup[],
  quantity: number,
  unit: string,
) {
  if (
    isPieceStock(quantity, unit) &&
    groups.some((group) => !Number.isSafeInteger(group.quantity))
  ) {
    throw careError("Stock tag groups must use whole pieces.");
  }
  const canonical = canonicalInventoryTagGroups(groups);
  groupsForAmount(canonical, quantity, unit);
  return canonical;
}

function withGroups(care: InventoryShelfCare, groups: InventoryTagGroup[]) {
  const tagged = groups.filter(({ tags }) => tags.length > 0);
  const tags = new Set(tagged.flatMap((group) => group.tags));
  return {
    ...care,
    groups: tagged,
    reminders: care.reminders.filter((reminder) => tags.has(reminder.tag)),
  };
}

export function nextInventoryShelfCare(
  current: InventoryShelfCare | undefined,
  change: CareChange,
  quantity: number,
  unit: string,
): InventoryShelfCare {
  const care = current ?? emptyInventoryShelfCare;
  if (change.kind === "notes") {
    return { ...care, notes: change.notes?.trim() || null };
  }
  return withGroups(
    care,
    validatedInventoryTagGroups(change.groups, quantity, unit),
  );
}

/** A partial quantity can only be identified within one group of identical tags. */
function takeFromGroups(
  groups: InventoryTagGroup[],
  quantity: number,
): { taken: InventoryTagGroup[]; remaining: InventoryTagGroup[] } {
  if (quantity === 0) return { taken: [], remaining: groups };
  if (
    sumStockQuantities(...groups.map((group) => group.quantity)) === quantity
  ) {
    return { taken: groups, remaining: [] };
  }
  const [group] = groups;
  if (!group || groups.length > 1) {
    throw careError(
      "This stock has groups with different tags. Identify the pieces before changing the quantity.",
    );
  }
  return {
    taken: [{ ...group, quantity }],
    remaining: [
      { ...group, quantity: sumStockQuantities(group.quantity, -quantity) },
    ],
  };
}

export function inventoryShelfCareAfterDiscard(
  care: InventoryShelfCare | undefined,
  quantity: number,
  discarded: number,
  unit: string,
): InventoryShelfCare | undefined {
  assertStockQuantity(quantity);
  if (
    !Number.isFinite(discarded) ||
    (isPieceStock(quantity, unit) && !Number.isSafeInteger(discarded)) ||
    discarded <= 0 ||
    discarded > quantity
  ) {
    throw careError("Choose a quantity to discard that is in stock.");
  }
  if (!care) return undefined;
  if (discarded === quantity) return emptyInventoryShelfCare;

  const groups = groupsForAmount(care.groups, quantity, unit);
  const preferred = groups.filter(({ tags }) => tags.includes("To discard"));
  const others = groups.filter(({ tags }) => !tags.includes("To discard"));
  const markedQuantity = Math.min(
    discarded,
    sumStockQuantities(...preferred.map(({ quantity }) => quantity)),
  );
  const marked = takeFromGroups(preferred, markedQuantity);
  const rest = takeFromGroups(
    others,
    sumStockQuantities(discarded, -markedQuantity),
  );
  const remaining = canonicalInventoryTagGroups(
    [...marked.remaining, ...rest.remaining].filter(({ tags }) => tags.length),
  );
  return withGroups(care, remaining);
}

export function splitInventoryShelfCare(
  care: InventoryShelfCare | undefined,
  amount: Amount,
  movedQuantity: number,
): {
  remaining: InventoryShelfCare | undefined;
  moved: InventoryShelfCare | undefined;
} {
  if (!care) return { remaining: undefined, moved: undefined };
  const groups = groupsForAmount(care.groups, amount.value, amount.unit);
  assertStockQuantity(movedQuantity);
  if (
    care.groups.length &&
    isPieceStock(amount.value, amount.unit) &&
    !Number.isSafeInteger(movedQuantity)
  )
    throw careError("Move a whole number of pieces for this stock.");
  if (movedQuantity > amount.value)
    throw careError("Only stocked quantities can be moved.");
  if (movedQuantity === amount.value)
    return { remaining: undefined, moved: care };
  if (movedQuantity === 0) return { remaining: care, moved: undefined };

  const selection = takeFromGroups(groups, movedQuantity);
  const moved = withGroups(care, selection.taken);
  const remaining = withGroups(care, selection.remaining);
  if (moved.reminders.length && remaining.reminders.length) {
    throw careError(
      "Clear the linked stock reminders before splitting this quantity.",
    );
  }
  return { remaining, moved };
}

export function mergeInventoryShelfCare(
  target: InventoryShelfCare | undefined,
  targetAmount: Amount,
  incoming: InventoryShelfCare | undefined,
  incomingAmount: Amount,
): InventoryShelfCare | undefined {
  if (!target && !incoming) return undefined;
  if (targetAmount.unit !== incomingAmount.unit)
    throw careError("Reconcile the stock units before merging.");
  const unit = targetAmount.unit;
  const left = target ?? emptyInventoryShelfCare;
  const right = incoming ?? emptyInventoryShelfCare;
  groupsForAmount(left.groups, targetAmount.value, unit);
  groupsForAmount(right.groups, incomingAmount.value, unit);
  if (
    left.notes !== null &&
    right.notes !== null &&
    left.notes !== right.notes
  ) {
    throw careError(
      "These entries have different stock notes. Reconcile the notes before merging.",
    );
  }

  const reminders = new Map(
    left.reminders.map((reminder) => [reminder.tag, reminder]),
  );
  for (const reminder of right.reminders) {
    const existing = reminders.get(reminder.tag);
    if (existing && existing.id !== reminder.id) {
      throw careError(
        `“${reminder.tag}” has different stock reminders on these entries. Review the reminders before merging.`,
      );
    }
    reminders.set(reminder.tag, existing ?? reminder);
  }
  if ([...reminders.values()].some(({ dueDate }) => dueDate === null))
    throw undatedReminderError();

  const groups = canonicalInventoryTagGroups([...left.groups, ...right.groups]);
  groupsForAmount(
    groups,
    sumStockQuantities(targetAmount.value, incomingAmount.value),
    unit,
  );
  return {
    groups,
    notes: left.notes ?? right.notes,
    reminders: [...reminders.values()].sort((left, right) =>
      compareInventoryTags(left.tag, right.tag),
    ),
  };
}

export function inventoryShelfCareAfterRecount(
  care: InventoryShelfCare | undefined,
  before: Amount,
  after: Amount,
): InventoryShelfCare | undefined {
  if (!care?.groups.length) return care;
  const groups = groupsForAmount(care.groups, before.value, before.unit);
  assertStockQuantity(after.value);
  if (before.unit !== after.unit)
    throw careError("Clear the stock tags before changing the unit.");
  let remaining = care;
  if (
    !isPieceStock(before.value, before.unit) ||
    !isPieceStock(after.value, after.unit)
  ) {
    // A measured amount cannot represent different tags on parts of the entry.
    if (groups.length > 1)
      throw careError(
        "This stock has groups with different tags. Reconcile the tags before changing to a measured quantity.",
      );
    remaining = withGroups(
      care,
      care.groups.flatMap(({ tags }) =>
        after.value > 0 ? [{ tags, quantity: after.value }] : [],
      ),
    );
  } else if (after.value < before.value) {
    const selected = takeFromGroups(
      groups,
      sumStockQuantities(before.value, -after.value),
    );
    remaining = withGroups(care, selected.remaining);
  }
  assertInventoryShelfReminderRetained(care, remaining);
  return remaining;
}

export function assertInventoryShelfReminderRetained(
  before: InventoryShelfCare | undefined,
  after?: InventoryShelfCare,
): void {
  const retained = new Map(after?.reminders.map(({ tag, id }) => [tag, id]));
  const removed = before?.reminders.find(
    ({ tag, id }) => retained.get(tag) !== id,
  );
  if (removed) {
    throw careError(
      `Clear the stock reminder for “${removed.tag}” before removing this quantity.`,
    );
  }
}
