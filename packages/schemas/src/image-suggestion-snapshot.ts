import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";

/** Up to 20 per photo, five visible batch matches and the chosen record. */
const SUGGESTION_SNAPSHOT_CANDIDATES_MAX = 26;

const suggestionComponents = withNativeMeta(
  z
    .object({
      identity: z.number(),
      text: z.number(),
      date: z.number(),
      batch: z.number(),
      classifier: z.number(),
    })
    .meta({ id: "ImageSuggestionComponents" }),
  { nativeCodable: true },
);

const suggestionScoreFields = {
  /** 0–1 after combining the evidence families; what candidates are ordered by within a tier. */
  combined: z.number().min(0).max(1),
  /** The evidence the engine named as its reason, e.g. `barcode` or `sameDay`. */
  reason: z.string().max(64).nullable(),
  /** Decisive identity evidence, which outranks any `combined` score. */
  identityTier: z.boolean(),
  components: suggestionComponents,
};

const suggestionSnapshotCandidate = withNativeMeta(
  z
    .object({
      /** Position in this photo's own ranking, from 1. */
      rank: z.int().positive(),
      /** Entity key. A plain string: entity declarations import this file, so it cannot read the roster. */
      entity: z.string().min(1).max(64),
      id: z.string().min(1).max(64),
      title: z.string().max(300),
      ...suggestionScoreFields,
      /** Whole days between capture and the record's closest date. */
      dayDistance: z.int().nullable(),
      /** The record this photo was assigned through when it was imported. */
      assigned: z.boolean(),
      /** Where this record stood in the shared ranking the member saw for the whole batch. */
      batch: z
        .object({
          rank: z.int().positive(),
          ...suggestionScoreFields,
          supportingPhotos: z.int().nonnegative(),
        })
        .nullable(),
    })
    .meta({ id: "ImageSuggestionCandidate" }),
  { nativeCodable: true },
);

/**
 * What the device's suggestion engine ranked for one photo when its import was
 * committed. A debugging record, never an input to ranking. Retained inside the
 * image's `photo-local-analysis` result.
 */
export const imageSuggestionSnapshotSchema = withNativeMeta(
  z
    .object({
      capturedAt: z.iso.datetime(),
      /**
       * - `ranked`: the engine scored at least one candidate.
       * - `no_candidates`: analysis finished and found nothing to score.
       * - `not_ranked`: the photo was committed before analysis finished.
       */
      state: z.enum(["ranked", "no_candidates", "not_ranked"]),
      /** Whether other photos shared the ranking the member saw. */
      scope: z.enum(["single", "batch"]),
      /** Photos that shared that ranking, this one included. */
      photoCount: z.int().positive(),
      /** Candidates scored for this photo, including any not kept below. */
      candidateCount: z.int().nonnegative(),
      /** Best first. The assigned record is kept even when it ranked below the cut. */
      candidates: z
        .array(suggestionSnapshotCandidate)
        .max(SUGGESTION_SNAPSHOT_CANDIDATES_MAX),
    })
    .meta({ id: "ImageSuggestionSnapshot" }),
  { nativeCodable: true },
);
export type ImageSuggestionSnapshot = z.infer<
  typeof imageSuggestionSnapshotSchema
>;
