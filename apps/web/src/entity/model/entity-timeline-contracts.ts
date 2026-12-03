import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  entityTimelineOut,
  entityTimelinePagination,
  entityTimelineWindowFor,
} from "@cubby/schemas/entity-timeline";
import { shortcodeSchema } from "@cubby/schemas/identifiers";
import { z } from "zod";

export type TimelineEntityOf<T extends readonly string[]> = T[number];

type TimelineVariantSpec = Readonly<{
  entity: ShortcodeEntity;
  filters: z.ZodRawShape | null;
}>;

type TimelineWindowOf<S> =
  S extends z.ZodType<string>
    ? ReturnType<typeof entityTimelineWindowFor<S>>
    : never;

type TimelineVariantSchema<Spec extends TimelineVariantSpec> = z.ZodObject<{
  entity: z.ZodLiteral<Spec["entity"]>;
  filters: Spec["filters"] extends z.ZodRawShape
    ? z.ZodObject<Spec["filters"]>
    : z.ZodRecord<z.ZodString, z.ZodUnknown>;
  window: TimelineWindowOf<ReturnType<typeof shortcodeSchema<Spec["entity"]>>>;
  pagination: typeof entityTimelinePagination;
}>;

type TimelineVariantsTuple<Specs extends readonly TimelineVariantSpec[]> = {
  [K in keyof Specs]: Specs[K] extends TimelineVariantSpec
    ? TimelineVariantSchema<Specs[K]>
    : never;
};

type CompiledTimelineInputSchema<Specs extends readonly TimelineVariantSpec[]> =
  Specs extends readonly [TimelineVariantSpec, ...TimelineVariantSpec[]]
    ? z.ZodDiscriminatedUnion<
        TimelineVariantsTuple<Specs> & readonly [z.ZodObject, ...z.ZodObject[]],
        "entity"
      >
    : z.ZodNever;

/** Build the correlated per-entity timeline input discriminated union from data specs. */
export function compileEntityTimelineInputSchema<
  const Specs extends readonly TimelineVariantSpec[],
>(specs: Specs): CompiledTimelineInputSchema<Specs> {
  if (specs.length === 0) {
    // SAFETY: empty roster returns `z.never()`.
    return z.never() as CompiledTimelineInputSchema<Specs>;
  }
  const variants = specs.map(({ entity, filters }) =>
    z.object({
      entity: z.literal(entity),
      filters:
        filters === null
          ? z.record(z.string(), z.unknown())
          : z.object(filters),
      window: entityTimelineWindowFor(shortcodeSchema(entity)),
      pagination: entityTimelinePagination,
    }),
  );
  // SAFETY: every variant preserves its literal `entity` and filter shape.
  return z.discriminatedUnion(
    "entity",
    variants as unknown as [z.ZodObject, ...z.ZodObject[]],
  ) as unknown as CompiledTimelineInputSchema<Specs>;
}

export type EntityTimelineInputByEntityOf<
  S extends z.ZodType,
  E extends string,
> = {
  [K in E]: Extract<z.input<S>, { entity: K }>;
};

export type ParsedEntityTimelineInputByEntityOf<
  S extends z.ZodType,
  E extends string,
> = {
  [K in E]: Extract<z.output<S>, { entity: K }>;
};

export type EntityTimelineParamsByEntityOf<
  M extends Record<string, { entity: string }>,
> = {
  [K in keyof M]: Omit<M[K], "entity">;
};

export function createEntityTimelineInputFor<
  S extends z.ZodType,
  E extends string = z.output<S> extends { entity: infer K extends string }
    ? K
    : never,
>(
  _schema: S,
): <K extends E>(
  entity: K,
  input: EntityTimelineParamsByEntityOf<EntityTimelineInputByEntityOf<S, E>>[K],
) => EntityTimelineInputByEntityOf<S, E>[K] {
  return (entity, input) =>
    // SAFETY: spreading `input` with its matching literal `entity` constructs that variant.
    ({ entity, ...input }) as EntityTimelineInputByEntityOf<
      S,
      E
    >[typeof entity];
}

export function createParseEntityTimelineInput<
  S extends z.ZodType,
  E extends string = z.output<S> extends { entity: infer K extends string }
    ? K
    : never,
>(
  schema: S,
): <K extends E>(
  entity: K,
  value: EntityTimelineInputByEntityOf<S, E>[K],
) => ParsedEntityTimelineInputByEntityOf<S, E>[K] {
  return (entity, value) => {
    // SAFETY: every variant of `entityTimelineInputSchema` carries an `entity` discriminator string.
    const parsed = schema.parse(value) as { entity: string };
    if (parsed.entity !== entity)
      throw new Error("Entity timeline input discriminator mismatch");
    // SAFETY: runtime discriminator check above proves `parsed` is the `entity` variant.
    return parsed as ParsedEntityTimelineInputByEntityOf<S, E>[typeof entity];
  };
}

/** One output shape for every entity's timeline. */
export const getEntityTimelineOutputSchema = (_entity: string) =>
  entityTimelineOut;
