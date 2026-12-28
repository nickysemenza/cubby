import { garmentColorFamily } from "@cubby/schemas/garment";
import type { GarmentPhotoObservation } from "@cubby/schemas/image-processing";

export const garmentDecisionFields = [
  "colorFamily",
  "secondaryColorFamily",
  "garmentType",
] as const;
export type GarmentDecisionField = (typeof garmentDecisionFields)[number];

export function isGarmentDecisionField(
  entity: string,
  field: string,
): field is GarmentDecisionField {
  return (
    entity === "product" && garmentDecisionFields.some((name) => name === field)
  );
}

export type GarmentPhoto = {
  analysisId: string;
  sourceHash: string;
  observation: GarmentPhotoObservation;
  cutout: { key: string; hash: string } | null;
};

function independentViews(photos: readonly GarmentPhoto[]): boolean {
  return photos.some((first) =>
    photos.some(
      (second) =>
        first.sourceHash !== second.sourceHash &&
        first.observation.view !== second.observation.view &&
        ![first.observation.view, second.observation.view].some(
          (view) => view === "unknown" || view === "detail",
        ),
    ),
  );
}

function explicitColorway(color: unknown) {
  return typeof color === "string"
    ? garmentColorFamily.options.find(
        (family) => family.toLowerCase() === color.trim().toLowerCase(),
      )
    : undefined;
}

/** A missing observation is unknown; a conflicting observation blocks a fill.
 * A model's apparent certainty is never itself an automatic acceptance gate. */
export function garmentEvidenceValue(
  field: GarmentDecisionField,
  row: Readonly<Record<string, unknown>>,
  photos: readonly GarmentPhoto[],
): string | null {
  if (field === "garmentType") {
    const types = photos.filter(({ observation }) => observation.type !== null);
    const type = types[0]?.observation.type;
    return type &&
      types.every(({ observation }) => observation.type === type) &&
      independentViews(types)
      ? type
      : null;
  }

  // A poorly lit or reflective view is insufficient for color. Even if such
  // a view guessed a family, it can't establish agreement or disagreement.
  const colorPhotos = photos.filter(
    ({ observation }) =>
      !observation.colorUncertain && observation.primary !== null,
  );
  const primary = colorPhotos[0]?.observation.primary;
  if (
    !primary ||
    colorPhotos.some(({ observation }) => observation.primary !== primary)
  )
    return null;
  if (field === "colorFamily") {
    const colorway = explicitColorway(row.color);
    if (colorway && colorway !== primary) return null;
    if (row.secondaryColorFamily === primary) return null;
    return independentViews(colorPhotos) ? primary : null;
  }

  const secondary = colorPhotos[0]?.observation.secondary;
  return row.colorFamily === primary &&
    secondary &&
    secondary !== primary &&
    colorPhotos.every(
      ({ observation }) => observation.secondary === secondary,
    ) &&
    independentViews(colorPhotos)
    ? secondary
    : null;
}
