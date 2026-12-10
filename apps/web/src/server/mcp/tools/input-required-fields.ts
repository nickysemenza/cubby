import type { z } from "zod";

/**
 * The fields an action input always needs, read straight from its Zod tree.
 *
 * A compact tool's description names each action's required fields. Reading
 * them from `z.toJSONSchema(toWire(schema, "input"))` converted every action
 * of every tool on each isolate's first `tools/list` (seconds of CPU and tens
 * of MiB of transient heap); this walk answers the same question without
 * building either. It mirrors the two projections it replaces:
 * - `toWire(schema, "input")` collapses a pipe to its input side (a
 *   preprocessor's target), and rebuilds every other wrapper around its
 *   projected child;
 * - Zod's input JSON Schema lists an object key as required when the
 *   projected field's static `optin` is unset, peeling `catch` first, and
 *   publishes unions as `anyOf`/`oneOf`, intersections as `allOf` and
 *   nullables as `anyOf: [inner, { type: "null" }]`.
 * `requiredFields` then keeps the keys every alternative requires.
 */

interface WalkDef {
  type: string;
  innerType?: z.core.$ZodType;
  shape?: Record<string, z.core.$ZodType>;
  options?: readonly z.core.$ZodType[];
  left?: z.core.$ZodType;
  right?: z.core.$ZodType;
  getter?: () => z.core.$ZodType;
  in?: z.core.$ZodType;
  out?: z.core.$ZodType;
}

// SAFETY: `_zod.def` is the runtime def; `type` names which child slots it
// carries, and every read below checks `type` before reading a slot.
const defOf = (schema: z.core.$ZodType): WalkDef =>
  schema._zod.def as unknown as WalkDef;

function child(schema: z.core.$ZodType | undefined): z.core.$ZodType {
  if (!schema) throw new Error("A Zod wrapper is missing its inner schema");
  return schema;
}

/** The schema `toWire(…, "input")` projects a pipe onto. */
function pipeInput(def: WalkDef): z.core.$ZodType {
  const inbound = child(def.in);
  return defOf(inbound).type === "transform" ? child(def.out) : inbound;
}

/** Whether the wire projection's static `optin` is set (Zod's class rules). */
function projectedOptin(
  schema: z.core.$ZodType,
  seen: Set<z.core.$ZodType>,
): boolean {
  if (seen.has(schema)) return false;
  const def = defOf(schema);
  const next = (inner: z.core.$ZodType) =>
    projectedOptin(inner, new Set([...seen, schema]));
  switch (def.type) {
    case "optional":
    case "default":
    case "prefault":
    case "catch":
      return true;
    case "nonoptional":
    case "date":
      return false;
    case "nullable":
    case "readonly":
      return next(child(def.innerType));
    case "lazy":
      return next(child(def.getter?.()));
    case "pipe":
      return next(pipeInput(def));
    case "union":
      return (def.options ?? []).some(next);
    default:
      return schema._zod.optin !== undefined;
  }
}

/** Whether Zod's input JSON Schema leaves this object field out of `required`. */
function optionalInput(field: z.core.$ZodType): boolean {
  const def = defOf(field);
  if (def.type === "catch") return optionalInput(child(def.innerType));
  if (def.type === "pipe") return optionalInput(pipeInput(def));
  return projectedOptin(field, new Set());
}

/** The `required` list of every object alternative, as `leaves()` reads it. */
function requiredLeaves(
  schema: z.core.$ZodType,
  seen: ReadonlySet<z.core.$ZodType>,
): string[][] {
  if (seen.has(schema)) return [[]];
  const def = defOf(schema);
  const next = (inner: z.core.$ZodType) =>
    requiredLeaves(inner, new Set([...seen, schema]));
  switch (def.type) {
    case "object":
      return [
        Object.entries(def.shape ?? {})
          .filter(([, field]) => !optionalInput(field))
          .map(([key]) => key),
      ];
    case "union": {
      const options = def.options ?? [];
      return options.length ? options.flatMap(next) : [[]];
    }
    case "intersection": {
      const left = next(child(def.left));
      const right = next(child(def.right));
      return left.flatMap((l) => right.map((r) => [...new Set([...l, ...r])]));
    }
    case "nullable":
      return [...next(child(def.innerType)), []];
    case "optional":
    case "nonoptional":
    case "default":
    case "prefault":
    case "catch":
    case "readonly":
      return next(child(def.innerType));
    case "pipe":
      return next(pipeInput(def));
    case "lazy":
      return next(child(def.getter?.()));
    default:
      return [[]];
  }
}

/**
 * The keys every input alternative requires, minus `action` — equal to
 * `requiredFields(safeToJsonSchema(schema, "input"))` without converting.
 */
export function inputRequiredFields(schema: z.core.$ZodType): string[] {
  return requiredLeaves(schema, new Set())
    .map((keys) => keys.filter((key) => key !== "action"))
    .reduce((common, keys) => common.filter((key) => keys.includes(key)));
}
