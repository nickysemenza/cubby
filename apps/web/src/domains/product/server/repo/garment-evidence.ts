import type { GarmentPhotoObservation } from "@cubby/schemas/image-processing";
import { productColorFamily } from "@cubby/schemas/product-color";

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
    ? productColorFamily.options.find(
        (family) => family.toLowerCase() === color.trim().toLowerCase(),
      )
    : undefined;
}

function matchingGarmentType(
  row: Readonly<Record<string, unknown>>,
  photos: readonly GarmentPhoto[],
) {
  const type = photos.find(({ observation }) => observation.type)?.observation
    .type;
  return type &&
    (row.garmentType == null || row.garmentType === type) &&
    photos.every(
      ({ observation }) =>
        observation.type == null || observation.type === type,
    )
    ? type
    : null;
}

/** A missing observation is unknown; a conflicting observation blocks a fill.
 * A model's apparent certainty is never itself an automatic acceptance gate. */
export function corroboratedGarmentColor(
  row: Readonly<Record<string, unknown>>,
  photos: readonly GarmentPhoto[],
) {
  const type = matchingGarmentType(row, photos);
  if (!type) return null;
  // A poorly lit or reflective view is insufficient for color. Even if such
  // a view guessed a family, it can't establish agreement or disagreement.
  const colorPhotos = photos.filter(
    ({ observation }) =>
      !observation.colorUncertain && observation.primary !== null,
  );
  const primary = colorPhotos[0]?.observation.primary;
  const colorway = explicitColorway(row.color);
  if (
    !primary ||
    (colorway && colorway !== primary) ||
    (row.colorFamily != null && row.colorFamily !== primary) ||
    row.secondaryColorFamily === primary ||
    colorPhotos.some(({ observation }) => observation.primary !== primary)
  )
    return null;
  const supporting = colorPhotos.filter(
    ({ observation }) => observation.type === type,
  );
  return independentViews(supporting)
    ? { primary, colorPhotos, supporting }
    : null;
}

export function garmentEvidenceValue(
  field: GarmentDecisionField,
  row: Readonly<Record<string, unknown>>,
  photos: readonly GarmentPhoto[],
): string | null {
  if (field === "garmentType") {
    const type = matchingGarmentType(row, photos);
    return type &&
      independentViews(
        photos.filter(({ observation }) => observation.type === type),
      )
      ? type
      : null;
  }

  const color = corroboratedGarmentColor(row, photos);
  if (!color) return null;
  if (field === "colorFamily") {
    return color.primary;
  }

  const secondary = color.supporting[0]?.observation.secondary;
  return row.colorFamily === color.primary &&
    secondary &&
    secondary !== color.primary &&
    color.colorPhotos.every(
      ({ observation }) => observation.secondary === secondary,
    )
    ? secondary
    : null;
}
