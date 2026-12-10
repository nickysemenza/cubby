import { z } from "zod";

import { withFieldEnvelopes } from "./field-envelope";
import { imageAttachmentReadSchema } from "./generated/entity-image-attachment.gen";
import { createEntityReadMedia } from "./entity-read-media-factory";
const media: ReturnType<
  typeof createEntityReadMedia<typeof imageAttachmentReadSchema.shape>
> = createEntityReadMedia(imageAttachmentReadSchema);
export const entityAttachmentRead: typeof media.entityAttachmentRead =
  media.entityAttachmentRead;
z.globalRegistry.add(media.entityAttachmentList, {
  ...z.globalRegistry.get(media.entityAttachmentList),
  id: "EntityAttachmentList",
});
export const withEntityListMedia: typeof media.withEntityListMedia =
  media.withEntityListMedia;
export const withEntityDetailMedia: typeof media.withEntityDetailMedia =
  media.withEntityDetailMedia;

/** Register standard native model names on an entity's six envelope schemas. */
export function nameFieldEnvelopeSchemas<
  const T extends {
    readonly output: z.ZodType;
    readonly list: z.ZodType;
    readonly detail: z.ZodType;
    readonly mcpOutput: z.ZodType;
    readonly mcpList: z.ZodType;
    readonly mcpDetail: z.ZodType;
  },
>(name: string, schemas: T): T {
  const entries = [
    [schemas.output, `${name}Out`],
    [schemas.list, `${name}ListItemOut`],
    [schemas.detail, `${name}DetailOut`],
    [schemas.mcpOutput, `${name}McpOut`],
    [schemas.mcpList, `${name}McpListItemOut`],
    [schemas.mcpDetail, `${name}McpDetailOut`],
  ] as const;
  for (const [schema, id] of entries) {
    if (z.globalRegistry.get(schema)?.id === undefined) {
      z.globalRegistry.add(schema, { ...z.globalRegistry.get(schema), id });
    }
  }
  return schemas;
}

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
  readonly name?: string;
  readonly output: z.ZodObject<OutputShape>;
  readonly list: z.ZodObject<ListShape>;
  readonly detail: z.ZodObject<DetailShape>;
  readonly mcpOutput: z.ZodObject<McpOutputShape>;
  readonly mcpList: z.ZodObject<McpListShape>;
  readonly mcpDetail: z.ZodObject<McpDetailShape>;
  readonly fields: Fields;
  readonly publicReads: PublicReads;
}) {
  const result = {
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
  return spec.name ? nameFieldEnvelopeSchemas(spec.name, result) : result;
}
