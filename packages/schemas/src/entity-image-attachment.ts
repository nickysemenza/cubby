import { withFieldEnvelopes } from "./field-envelope";
import {
  imageFieldEnvelopeFields,
  imagePublicReadFields,
} from "./generated/entity-field-envelope-fields.image.gen";
import { rawImageOutput } from "./image-raw-read";

export const imageAttachmentReadSchema = /* @__PURE__ */ withFieldEnvelopes(
  rawImageOutput,
  imageFieldEnvelopeFields,
  imagePublicReadFields,
);
