import { z } from "zod";

/**
 * Defer building heavy multi-entity Zod schemas until first access while
 * preserving `instanceof`, `.constructor`, `.options`, `.def`, `z.clone`,
 * `z.toJSONSchema` (including top-level registry metadata), and MCP schema
 * walkers (`omitKernelVerbAction`, `pagedRead`, `toWire`).
 */
export function lazySchema<T extends z.ZodType>(build: () => T): T {
  let cached: T | undefined;
  const resolve = (): T => {
    if (!cached) {
      cached = build();
      const meta = z.globalRegistry.get(cached);
      if (meta && !z.globalRegistry.has(proxy)) {
        z.globalRegistry.add(proxy, meta);
      }
    }
    return cached;
  };
  // SAFETY: Proxy defers constructing heavy multi-entity Zod unions until
  // first access while forwarding all runtime property/prototype inspection
  // to the memoized underlying schema.
  const proxy: T = new Proxy({} as T, {
    get(_target, prop) {
      const target = resolve();
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" && prop !== "constructor"
        ? value.bind(target)
        : value;
    },
    has(_target, prop) {
      return Reflect.has(resolve(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(resolve());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const descriptor = Reflect.getOwnPropertyDescriptor(resolve(), prop);
      return descriptor ? { ...descriptor, configurable: true } : undefined;
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolve());
    },
  });
  return proxy;
}
