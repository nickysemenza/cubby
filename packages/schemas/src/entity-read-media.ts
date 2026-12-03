import type { z } from "zod";

import { withFieldEnvelopes } from "./field-envelope";
import { imageAttachmentReadSchema } from "./generated/entity-image-attachment.gen";
import { createEntityReadMedia } from "./entity-read-media-factory";
/** @public Names a generated native model. */
export { entityAttachmentRole } from "./entity-read-media-factory";
const media: ReturnType<
  typeof createEntityReadMedia<typeof imageAttachmentReadSchema.shape>
> = createEntityReadMedia(imageAttachmentReadSchema);
export const entityAttachmentRead: typeof media.entityAttachmentRead =
  media.entityAttachmentRead;
/** @public Names a generated native model. */
export const entityAttachmentList: typeof media.entityAttachmentList =
  media.entityAttachmentList;
export const withEntityListMedia: typeof media.withEntityListMedia =
  media.withEntityListMedia;
export const withEntityDetailMedia: typeof media.withEntityDetailMedia =
  media.withEntityDetailMedia;

/** Build an entity's six public field-envelope projections from data-only generated refs. */
export function compileFieldEnvelopeSchemas<
  const OutputShape extends z.ZodRawShape,
  const ListShape extends z.ZodRawShape,
  const DetailShape extends z.ZodRawShape,
  const McpOutputShape extends z.ZodRawShape,
  const McpListShape extends z.ZodRawShape,
  const McpDetailShape extends z.ZodRawShape,
  const Fields extends Readonly<Record<string, z.ZodType | null>>,
  const PublicReads extends Readonly<Record<string, z.ZodType>>,
>(spec: {
  readonly output: z.ZodObject<OutputShape>;
  readonly list: z.ZodObject<ListShape>;
  readonly detail: z.ZodObject<DetailShape>;
  readonly mcpOutput: z.ZodObject<McpOutputShape>;
  readonly mcpList: z.ZodObject<McpListShape>;
  readonly mcpDetail: z.ZodObject<McpDetailShape>;
  readonly fields: Fields;
  readonly publicReads: PublicReads;
}) {
  return {
    output: withFieldEnvelopes(spec.output, spec.fields, spec.publicReads),
    list: withFieldEnvelopes(
      withEntityListMedia(spec.list),
      spec.fields,
      spec.publicReads,
    ),
    detail: withFieldEnvelopes(
      withEntityDetailMedia(spec.detail),
      spec.fields,
      spec.publicReads,
    ),
    mcpOutput: withFieldEnvelopes(
      spec.mcpOutput,
      spec.fields,
      spec.publicReads,
    ),
    mcpList: withFieldEnvelopes(
      withEntityListMedia(spec.mcpList),
      spec.fields,
      spec.publicReads,
    ),
    mcpDetail: withFieldEnvelopes(
      withEntityDetailMedia(spec.mcpDetail),
      spec.fields,
      spec.publicReads,
    ),
  };
}
