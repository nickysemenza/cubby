import { imageFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/image";
import type { ImageShortcode } from "@cubby/schemas/identifiers";

import {
  entityReadFixture,
  fieldValueFixture,
} from "~/entity/fields/field-envelope.fixtures";

const imageWithEntitySchema = imageFieldEnvelopeSchemas.detail;

/** What finalizing a stored upload answers. */
export function uploadedImageRow(imageId: ImageShortcode, file: File) {
  return entityReadFixture(imageWithEntitySchema, {
    id: imageId,
    fields: {
      url: fieldValueFixture(
        imageWithEntitySchema.shape.fields.shape.url,
        "https://storage.example.test/lemon.jpg",
      ),
    },
    key: "lemon.jpg",
    filename: "lemon.jpg",
    size: file.size,
    contentType: "image/jpeg",
    status: "UPLOADED" as const,
    useOriginal: false,
    width: null,
    height: null,
    detectedContentType: null,
    sha256: null,
    renderStatus: null,
    storageStatus: null,
    verifiedAt: null,
    source: "unknown" as const,
    sourcePageUrl: null,
    sourceAssetUrl: null,
    sourceName: null,
    capturedAt: null,
    capturedAtOffsetMinutes: null,
    captureLocation: null,
    capturePlaceName: null,
    captureDeviceLabel: null,
    capturedByPartyId: null,
    capturedByName: null,
    captureAttribution: "none" as const,
    provenanceEvidence: null,
    sourceEvidence: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    entityKind: null,
    entityId: null,
    entityName: null,
    associations: [],
    attachments: [],
  });
}
