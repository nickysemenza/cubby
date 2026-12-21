import type { projectImageSummarySchema } from "@cubby/schemas/image";
import type { z } from "zod";

export type ReportPhoto = z.output<typeof projectImageSummarySchema>;
export type PhotoById = ReadonlyMap<string, ReportPhoto>;

/** The saved photo ids that are still attached, in order. */
export const photosOf = (
  photos: PhotoById,
  ids: readonly (string | null)[],
): ReportPhoto[] =>
  ids.flatMap((id) => {
    const photo = id === null ? undefined : photos.get(id);
    return photo ? [photo] : [];
  });
