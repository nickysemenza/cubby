import { z } from "zod";

import type { EntityDeclarationMetadata } from "./entity-definitions/definition";

export type DataQualityCheckPresentation = Pick<
  NonNullable<
    EntityDeclarationMetadata["capabilities"]["dataQuality"]
  >["checks"][number],
  "satisfiedLabel" | "placement"
>;

export type ElementOf<T extends readonly unknown[]> = T[number];
export type EnumOutput<S extends z.ZodType> = z.infer<S>;
export type EntityDataCheckOf<
  Checks extends Readonly<Record<string, z.ZodType>>,
  E extends keyof Checks,
> = z.infer<Checks[E]>;

export const buildEnum = <const Values extends readonly [string, ...string[]]>(
  values: Values,
) => z.enum(values);

type EnumMap<
  Map extends Readonly<Record<string, readonly [string, ...string[]]>>,
> = {
  readonly [K in keyof Map]: ReturnType<typeof buildEnum<Map[K]>>;
};

export function buildEnumMap<
  const Map extends Readonly<Record<string, readonly [string, ...string[]]>>,
>(map: Map): EnumMap<Map> {
  // SAFETY: each entry's key and tuple preserve its exact `z.enum` type.
  return Object.fromEntries(
    Object.entries(map).map(([key, values]) => [key, z.enum(values)]),
  ) as EnumMap<Map>;
}
