import { z } from "zod";

/**
 * Server push is a doorbell: one socket per topic that only says "something
 * changed". Clients read the actual state through ordinary operations, so a
 * missed ring costs latency, never correctness.
 */
export const MUTATION_ORIGIN_HEADER = "x-cubby-mutation-origin";
export const mutationOrigin = z.uuid();

export const DOORBELL_PATH = "/api/doorbell";

export const doorbellTopic = z.enum([
  /** Household records changed; `changes` names changed records by ripple key. */
  "household.changed",
  /** Image-processing work may be claimable; the companion calls `imageProcessing.pull`. */
  "imageProcessing.work",
  "capture.commands",
]);
export type DoorbellTopic = z.infer<typeof doorbellTopic>;

/**
 * Public record shortcodes, or null when the entire category may have changed.
 * Non-entity image categories, both valued by image shortcodes (or null):
 * - `imageStatus`: processing state, analyses, description or identification changed; no list picture changed.
 * - `imagePicture`: displayed pixels changed (cutout ready or withdrawn); same image id, new representation.
 */
const databaseChanges = z.record(
  z.string().min(1),
  z.array(z.string().min(1)).max(200).nullable(),
);
export type DatabaseChanges = z.infer<typeof databaseChanges>;

const IMAGE_PROCESSING_CHANGE_CATEGORIES = new Set<string>([
  "imageStatus",
  "imagePicture",
  "imageJob",
]);

/** True when every category in a change hint is image-processing-only (never resets badges). */
export function isImageProcessingOnlyChanges(
  changes: DatabaseChanges,
): boolean {
  const categories = Object.keys(changes);
  return (
    categories.length > 0 &&
    categories.every((category) =>
      IMAGE_PROCESSING_CHANGE_CATEGORIES.has(category),
    )
  );
}

/** Entities whose detail reads display ancestor/parent fields from another record of the same type. */
const HIERARCHICAL_CHANGE_ENTITIES = new Set<string>([
  "location",
  "productCategory",
  "project",
  "product",
]);

/** Keep category-wide hints for hierarchical entities so open child details refresh on parent edits. */
export function scopedChangeIds(
  entity: string,
  ids: readonly string[],
): string[] | null {
  return HIERARCHICAL_CHANGE_ENTITIES.has(entity) ? null : [...ids];
}

/** Savepoint and notification batches use the same bounded, null-absorbing union. */
export function mergeDatabaseChanges(
  target: DatabaseChanges,
  incoming: DatabaseChanges,
): void {
  for (const [category, ids] of Object.entries(incoming)) {
    const previous = target[category];
    if (previous === null || ids === null) target[category] = null;
    else {
      const merged = [...new Set([...(previous ?? []), ...ids])];
      target[category] = merged.length > 200 ? null : merged;
    }
  }
}

// Opaque ids avoid accidentally matching a revision after a storage reset.
const doorbellRevision = z.uuid();

export const doorbellRing = z.object({
  type: z.literal("ring"),
  topic: doorbellTopic,
  /** A refetch hint; absent means the subscriber rereads everything it shows. */
  changes: databaseChanges.optional(),
  origin: mutationOrigin.optional(),
  /** The household stream's revision after this ring. */
  revision: doorbellRevision.optional(),
  previous: doorbellRevision.optional(),
});
export type DoorbellRing = z.infer<typeof doorbellRing>;

/**
 * The household greeting, sent only to a subscriber that asked with `since`
 * (an older tab cannot parse it). `changes` covers at most one publication after
 * `since`; absent means the gap is unknown, so the subscriber rereads
 * everything it shows.
 */
const doorbellGreeting = z.object({
  type: z.literal("greeting"),
  topic: z.literal("household.changed"),
  revision: doorbellRevision,
  changes: databaseChanges.optional(),
});
export type DoorbellGreeting = z.infer<typeof doorbellGreeting>;

/**
 * The image-work greeting when every kind was drained recently: a companion
 * that already pulled with its current hello has nothing to claim.
 */
const doorbellReady = z.object({
  type: z.literal("ready"),
  topic: z.enum(["imageProcessing.work", "capture.commands"]),
  revision: doorbellRevision.optional(),
});

export const doorbellFrame = z.discriminatedUnion("type", [
  doorbellRing,
  doorbellReady,
  doorbellGreeting,
]);
export type DoorbellFrame = z.infer<typeof doorbellFrame>;

/** Opt-in to the household greeting; an empty `since` asks only for the current revision. */
export const DOORBELL_SINCE_PARAM = "since";

export const doorbellUrl = (
  topic: DoorbellTopic,
  origin: string,
  since?: string,
): URL => {
  const url = new URL(DOORBELL_PATH, origin);
  url.searchParams.set("topic", topic);
  if (since !== undefined) url.searchParams.set(DOORBELL_SINCE_PARAM, since);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url;
};
