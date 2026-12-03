import { z } from "zod";

export type UnionOf<T extends readonly unknown[]> = T[number];

type LiteralObjectShape<Spec extends Readonly<Record<string, string>>> = {
  [K in keyof Spec]: z.ZodLiteral<Spec[K]>;
};

/** Build a Zod object schema whose properties are string literal schemas. */
export function literalObjectSchema<
  const Spec extends Readonly<Record<string, string>>,
>(spec: Spec): z.ZodObject<LiteralObjectShape<Spec>> {
  const shape: Record<string, z.ZodType> = {};
  for (const [key, value] of Object.entries(spec)) {
    shape[key] = z.literal(value);
  }
  // SAFETY: each key maps to `z.literal(spec[key])`.
  return z.object(shape) as z.ZodObject<LiteralObjectShape<Spec>>;
}
