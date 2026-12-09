import type * as RecipeBridge from "@cubby/recipebridge";
import { LRUCache } from "lru-cache";
import type { ReadonlyDeep } from "type-fest";

import { FLAGS } from "~/lib/flags";
import { recordWasmCache } from "~/lib/perf/perf-store";
import { executeWasm } from "~/lib/wasm-execution";

type WasmType = typeof RecipeBridge;

/**
 * The `wasm` proxy caches results for pure methods, so every object it returns
 * may be a SHARED reference. This wraps each method's return type in
 * `ReadonlyDeep` so the compiler rejects in-place mutation (`.pop()`, field
 * assignment, etc.) at the call site instead of relying on convention. (A runtime
 * deep-freeze was tried as a belt-and-suspenders guard but tripped a dev-only
 * React warning by freezing objects a library tags in place, with no real
 * mutation to catch — the compile-time types are the guarantee.)
 */
export type ImmutableWasm<T> = {
  [K in keyof T]: K extends CacheableMethod
    ? T[K] extends (...args: infer A) => infer R
      ? (...args: A) => ReadonlyDeep<R>
      : T[K]
    : T[K];
};

/**
 * Methods whose return types are exposed as `ReadonlyDeep` so callers do not
 * mutate cached/shared values in place.
 */
const IMMUTABLE_RESULT_METHODS = [
  "parse_ingredient",
  "parse_ingredient_lines",
  "decompose_ingredient",
  "parse_rich_text",
  "conv_amount_to_kind",
  "conv_amount_explain",
  "format_amount",
  "format_amount_labeled",
  "unit_mappings_from_food",
  "product_unit_mappings",
  "recipe_yield_fraction",
  "normalize_isbn",
  "isbn_from_gtin",
  "normalize_ingredient_line",
  "canonicalize_ingredient_name",
] as const;
type CacheableMethod = (typeof IMMUTABLE_RESULT_METHODS)[number];

/**
 * Pure scalar-arg methods memoized in `resultCache` via zero-JSON primitive keys.
 * Object-heavy methods are batched by callers instead of hashed into cache keys.
 */
const PRIMITIVE_CACHEABLE_METHODS = new Set<string>([
  "parse_ingredient",
  "decompose_ingredient",
  "normalize_isbn",
  "isbn_from_gtin",
  "normalize_ingredient_line",
  "canonicalize_ingredient_name",
  "unit_kind",
]);

type AmountLike = {
  readonly value: number;
  readonly unit: string;
  readonly upper_value?: number | null;
};

const isAmountLike = (value: unknown): value is AmountLike =>
  value !== null &&
  typeof value === "object" &&
  "value" in value &&
  "unit" in value &&
  typeof value.value === "number" &&
  typeof value.unit === "string";

type WasmMethod = Extract<
  WasmType[keyof WasmType],
  (...args: never[]) => string | number | boolean | null | undefined | object
>;
type WasmParameters = Parameters<WasmMethod>;
type WasmResult = ReturnType<WasmMethod>;

const isWasmFunction = (value: unknown): value is WasmMethod =>
  typeof value === "function";

// Both capability surfaces share pure results from the same module. A miss is
// unambiguous because cached methods never return nullish values.
// Node fixture writers import this module without Vite's import.meta.env.
const SERVER_RUNTIME = import.meta.env?.SSR ?? typeof window === "undefined";
// Browser production builds have no AsyncLocalStorage metrics and no dev flags,
// so uncached methods can invoke raw wasm-bindgen exports directly.
const DIRECT_BROWSER_PROD =
  !SERVER_RUNTIME && !FLAGS.perfOverlay && !FLAGS.wasmSlowWarn;

const resultCache = new LRUCache<string, NonNullable<WasmResult>>({
  // A browser owns one document; a Worker isolate retains this across callers.
  max: SERVER_RUNTIME ? 128 : 2048,
});
const SERVER_CACHE_KEY_LIMIT = 1024;

// Object-heavy work is batched by the caller. Primitive keys avoid allocating
// and retaining a serialized copy of each page's input graph.
const primitiveCacheKey = (
  name: string,
  args: WasmParameters,
): string | undefined => {
  let key = name;
  for (const arg of args) {
    if (arg !== null && typeof arg === "object") return undefined;
    const value = String(arg);
    const part = `:${typeof arg}:${value.length}:${value}`;
    // Long authored text must not fill the isolate with copies of inputs/results.
    if (SERVER_RUNTIME && key.length + part.length > SERVER_CACHE_KEY_LIMIT)
      return undefined;
    key += part;
  }
  return key;
};

const amountFormatCacheKey = (
  name: "format_amount" | "format_amount_labeled",
  args: WasmParameters,
): string | undefined => {
  const amount = args[0];
  if (!isAmountLike(amount)) return undefined;
  const upper = amount.upper_value ?? "";
  const label =
    name === "format_amount_labeled" ? `\0${String(args[1] ?? "")}` : "";
  const key = `${name}\0${amount.value}\0${amount.unit}\0${upper}${label}`;
  if (SERVER_RUNTIME && key.length > SERVER_CACHE_KEY_LIMIT) return undefined;
  return key;
};

type WasmWrapper = (...args: WasmParameters) => WasmResult;

/** Cache and trace every typed WASM capability surface with the same policy. */
export function instrumentWasm<T extends object>(instance: T): T {
  /**
   * Materialize a plain module object once rather than paying a Proxy get trap
   * on every `wasm.method` lookup. Iterating `Object.keys(instance)` only reads
   * ESM function references and does not trigger workerd's lazy instantiation.
   */
  const surface: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(instance)) {
    const value: unknown = Reflect.get(instance, key);
    if (isWasmFunction(value)) {
      // SAFETY: `isWasmFunction` checks `typeof value === "function"`, and every
      // callable export on `instance` accepts its own `WasmParameters` union.
      surface[key] = wrapMethod(key, value as WasmWrapper);
    } else {
      surface[key] = value;
    }
  }
  // SAFETY: `surface` preserves every own exported property of `instance`,
  // wrapping function exports with identical parameter and return types.
  return surface as T;
}

function wrapWithKey(
  name: string,
  fn: WasmWrapper,
  makeKey: (args: WasmParameters) => string | undefined,
): WasmWrapper {
  const invoke = DIRECT_BROWSER_PROD
    ? (args: WasmParameters) => fn(...args)
    : (args: WasmParameters) => executeWasm(name, fn, args);
  return (...args) => {
    const key = makeKey(args);
    if (key === undefined) return invoke(args);
    const cached = resultCache.get(key); // updates recency on hit
    if (cached !== undefined) {
      if (FLAGS.perfOverlay) recordWasmCache(name, true, resultCache.size);
      return cached;
    }
    const result = invoke(args);
    if (result !== null && result !== undefined) resultCache.set(key, result);
    if (FLAGS.perfOverlay) recordWasmCache(name, false, resultCache.size);
    return result;
  };
}

function wrapMethod(name: string, fn: WasmWrapper): WasmWrapper {
  if (PRIMITIVE_CACHEABLE_METHODS.has(name)) {
    return wrapWithKey(name, fn, (args) => primitiveCacheKey(name, args));
  }
  if (name === "format_amount" || name === "format_amount_labeled") {
    return wrapWithKey(name, fn, (args) => amountFormatCacheKey(name, args));
  }
  if (DIRECT_BROWSER_PROD) {
    return fn;
  }
  return (...args) => executeWasm(name, fn, args);
}
