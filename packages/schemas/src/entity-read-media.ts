import { z } from "zod";

import type { displayCoverField, displayImagesField } from "./display-images";
import type { detailBreadcrumbSchema } from "./entity-detail-summary";
import {
  withEmbeddedFieldEnvelopes,
  withFieldEnvelopes,
} from "./field-envelope";
import type { machineryListFields } from "./field-provenance";
import { imageAttachmentReadSchema } from "./entity-image-attachment";
import { createEntityReadMedia } from "./entity-read-media-factory";
import type { EntityAttachmentRole } from "./entity-attachment";
import type { ParseableSchema } from "./parseable-schema";

export type EntityAttachmentRead = z.output<
  typeof imageAttachmentReadSchema
> & {
  role: EntityAttachmentRole;
  position: number;
};

// SAFETY: imageAttachmentReadSchema is a runtime ZodObject behind EnvelopeObjectSchema.
const media = createEntityReadMedia(
  imageAttachmentReadSchema as unknown as z.ZodObject,
);
export const entityAttachmentRead =
  media.entityAttachmentRead as unknown as ParseableSchema<EntityAttachmentRead>;
z.globalRegistry.add(media.entityAttachmentList, {
  ...z.globalRegistry.get(media.entityAttachmentList),
  id: "EntityAttachmentList",
});
export const withEntityListMedia: typeof media.withEntityListMedia =
  media.withEntityListMedia;
const withEntityDetailMedia: typeof media.withEntityDetailMedia =
  media.withEntityDetailMedia;

export type EntityDisplayImagesOut = z.output<typeof displayImagesField>;

export type EntityListMediaFields = {
  displayCover?: z.output<typeof displayCoverField>;
  machinery?: z.output<typeof machineryListFields> | null;
};

export type EntityDetailMediaFields = {
  displayCover?: z.output<typeof displayCoverField>;
  displayFallbacks?: z.output<typeof displayImagesField>;
  attachments: EntityAttachmentRead[];
  breadcrumb?: z.output<typeof detailBreadcrumbSchema>;
};

/** Register standard native model names on an entity's six envelope schemas. */
function nameFieldEnvelopeSchemas<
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

interface EmbeddedFieldEnvelopeSpec {
  readonly path: readonly string[];
  readonly fields: Readonly<Record<string, z.ZodType | null>>;
  readonly publicReads: z.ZodRawShape;
}

interface RecursiveFieldEnvelopeEdge {
  readonly key: string;
  readonly array: boolean;
  readonly optional: boolean;
}

export interface EntityFieldEnvelopeSpec {
  readonly name?: string;
  readonly output: z.ZodObject;
  readonly list: z.ZodObject;
  readonly detail: z.ZodObject;
  readonly mcpOutput: z.ZodObject;
  readonly mcpList: z.ZodObject;
  readonly mcpDetail: z.ZodObject;
  readonly fields: Readonly<Record<string, z.ZodType | null>>;
  readonly publicReads: z.ZodRawShape;
  readonly embedded?: Readonly<
    Partial<
      Record<
        "output" | "list" | "detail" | "mcpOutput" | "mcpList" | "mcpDetail",
        readonly EmbeddedFieldEnvelopeSpec[]
      >
    >
  >;
  readonly recursive?: Readonly<
    Partial<
      Record<"detail" | "mcpDetail", readonly RecursiveFieldEnvelopeEdge[]>
    >
  >;
}

export interface CompiledFieldEnvelopeSchemas {
  readonly output: z.ZodObject;
  readonly list: z.ZodObject;
  readonly detail: z.ZodObject;
  readonly mcpOutput: z.ZodObject;
  readonly mcpList: z.ZodObject;
  readonly mcpDetail: z.ZodObject;
  readonly detailNode?: z.ZodObject;
}

const applyEmbedded = (
  schema: z.ZodObject,
  bindings?: readonly EmbeddedFieldEnvelopeSpec[],
): z.ZodObject => {
  let current = schema;
  if (!bindings) return current;
  for (const binding of bindings) {
    current = withEmbeddedFieldEnvelopes(
      current,
      binding.path,
      binding.fields,
      binding.publicReads,
    );
  }
  return current;
};

const buildRecursiveEnvelope = (
  schema: z.ZodObject,
  edges: readonly RecursiveFieldEnvelopeEdge[],
  fields: Readonly<Record<string, z.ZodType | null>>,
  publicReads: z.ZodRawShape,
): z.ZodObject => {
  const omitted = Object.fromEntries(
    edges.map((edge) => [edge.key, true as const]),
  );
  const base = withFieldEnvelopes(
    schema.omit(omitted as Parameters<typeof schema.omit>[0]),
    fields,
    publicReads,
  ) as z.ZodObject;
  const node: z.ZodObject = base.extend(
    Object.fromEntries(
      edges.map((edge) => {
        const lazy = z.lazy(() => (edge.array ? node.array() : node));
        return [edge.key, edge.optional ? lazy.optional() : lazy];
      }),
    ),
  );
  return node;
};

/**
 * Build an entity's six public field-envelope projections from data-only generated
 * specs. Returns unparameterized runtime `z.ZodObject`s; generated modules layer
 * explicit named output interfaces on top to avoid chained Zod AST inference.
 */
export function compileFieldEnvelopeSchemas(
  spec: EntityFieldEnvelopeSpec,
): CompiledFieldEnvelopeSchemas {
  const outputEmbedded = applyEmbedded(spec.output, spec.embedded?.output);
  const listEmbedded = applyEmbedded(spec.list, spec.embedded?.list);
  const detailEmbedded = applyEmbedded(spec.detail, spec.embedded?.detail);
  const mcpOutputEmbedded = applyEmbedded(
    spec.mcpOutput,
    spec.embedded?.mcpOutput,
  );
  const mcpListEmbedded = applyEmbedded(spec.mcpList, spec.embedded?.mcpList);
  const mcpDetailEmbedded = applyEmbedded(
    spec.mcpDetail,
    spec.embedded?.mcpDetail,
  );

  const detailNode = spec.recursive?.detail
    ? buildRecursiveEnvelope(
        detailEmbedded,
        spec.recursive.detail,
        spec.fields,
        spec.publicReads,
      )
    : undefined;
  const mcpDetailNode = spec.recursive?.mcpDetail
    ? buildRecursiveEnvelope(
        mcpDetailEmbedded,
        spec.recursive.mcpDetail,
        spec.fields,
        spec.publicReads,
      )
    : undefined;

  const result: CompiledFieldEnvelopeSchemas = {
    output: withFieldEnvelopes(
      outputEmbedded,
      spec.fields,
      spec.publicReads,
    ) as z.ZodObject,
    list: withFieldEnvelopes(
      withEntityListMedia(listEmbedded),
      spec.fields,
      spec.publicReads,
    ) as z.ZodObject,
    detail: detailNode
      ? (withEntityDetailMedia(detailNode) as z.ZodObject).omit({
          displayImages: true,
        })
      : (withFieldEnvelopes(
          withEntityDetailMedia(detailEmbedded),
          spec.fields,
          spec.publicReads,
        ) as z.ZodObject),
    mcpOutput: withFieldEnvelopes(
      mcpOutputEmbedded,
      spec.fields,
      spec.publicReads,
    ) as z.ZodObject,
    mcpList: withFieldEnvelopes(
      withEntityListMedia(mcpListEmbedded),
      spec.fields,
      spec.publicReads,
    ) as z.ZodObject,
    mcpDetail: mcpDetailNode
      ? (withEntityDetailMedia(mcpDetailNode) as z.ZodObject).omit({
          displayImages: true,
        })
      : (withFieldEnvelopes(
          withEntityDetailMedia(mcpDetailEmbedded),
          spec.fields,
          spec.publicReads,
        ) as z.ZodObject),
    ...(detailNode ? { detailNode } : {}),
  };
  return spec.name ? nameFieldEnvelopeSchemas(spec.name, result) : result;
}
