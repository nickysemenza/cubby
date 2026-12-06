import {
  displayCoverField,
  displayImagesField,
  type DisplayCover,
  type DisplayImageSummary,
} from "@cubby/schemas/display-images";
import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";

/** Selected covers are authoritative; complete reads retain their full image envelope. */
export function rowDisplayCover<Row extends object>(row: Row): DisplayCover {
  if ("displayCover" in row) return displayCoverField.parse(row.displayCover);
  const envelope = fieldEnvelopeFor(row, "displayImages");
  const images = envelope
    ? (displayImagesField.nullable().parse(fieldValueOf(envelope)) ?? [])
    : [];
  return { image: images[0] ?? null, count: images.length, coverMode: "auto" };
}

export function rowDisplayImages<Row extends object>(
  row: Row,
): DisplayImageSummary[] {
  const envelope = fieldEnvelopeFor(row, "displayImages");
  if (!envelope) return [];
  return displayImagesField.nullable().parse(fieldValueOf(envelope)) ?? [];
}

export function rowDisplayFallbacks<Row extends object>(
  row: Row,
): DisplayImageSummary[] {
  if ("displayFallbacks" in row) {
    return displayImagesField.nullable().parse(row.displayFallbacks) ?? [];
  }
  return [];
}
