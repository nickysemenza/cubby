import type { DehydratedState } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";

type TransportQuery = DehydratedState["queries"][number];
type TransportQueries = DehydratedState["queries"];

class InternPool {
  private readonly bySignature = new Map<string, object>();
  private readonly objectIds = new WeakMap<object, number>();
  private readonly visiting = new WeakSet<object>();
  private nextId = 0;

  private idOf(value: object): number {
    let id = this.objectIds.get(value);
    if (id === undefined) {
      id = this.nextId++;
      this.objectIds.set(value, id);
    }
    return id;
  }

  private scalarSignature(value: unknown): string | null {
    switch (typeof value) {
      case "string":
        return `s:${JSON.stringify(value)}`;
      case "number":
        if (Object.is(value, -0)) return "n:-0";
        if (Number.isNaN(value)) return "n:NaN";
        return `n:${value}`;
      case "boolean":
        return value ? "b:1" : "b:0";
      case "undefined":
        return "u";
      case "bigint":
        return `i:${value}`;
      default:
        return value === null ? "null" : null;
    }
  }

  /**
   * Deduplicate structurally identical plain objects and arrays so seroval emits
   * `$R[n]` back-references instead of repeating identical field envelopes,
   * action lists, and default records across every row of a dehydrated page.
   */
  intern(value: unknown): unknown {
    if (value === null || typeof value !== "object") return value;
    if (this.visiting.has(value)) return value;
    const proto = Object.getPrototypeOf(value);
    const isArray = Array.isArray(value);
    if (!isArray && proto !== Object.prototype && proto !== null) {
      return value;
    }

    this.visiting.add(value);
    try {
      if (isArray) {
        const items: unknown[] = [];
        let sig = "[";
        let internable = true;
        for (let index = 0; index < value.length; index++) {
          const item = this.intern(value[index]);
          items.push(item);
          if (!internable) continue;
          if (index > 0) sig += ",";
          if (item !== null && typeof item === "object") {
            sig += `#${this.idOf(item)}`;
          } else {
            const scalar = this.scalarSignature(item);
            if (scalar === null) internable = false;
            else sig += scalar;
          }
        }
        if (!internable) return items;
        sig += "]";
        const existing = this.bySignature.get(sig);
        if (existing !== undefined) return existing;
        this.bySignature.set(sig, items);
        this.idOf(items);
        return items;
      }

      const entries = Object.entries(value);
      const copy: Record<string, unknown> =
        proto === null ? Object.create(null) : {};
      let sig = proto === null ? "0{" : "{";
      let internable = true;
      for (let index = 0; index < entries.length; index++) {
        const [key, rawEntry] = entries[index]!;
        const entry = this.intern(rawEntry);
        copy[key] = entry;
        if (!internable) continue;
        if (index > 0) sig += ",";
        sig += `${JSON.stringify(key)}:`;
        if (entry !== null && typeof entry === "object") {
          sig += `#${this.idOf(entry)}`;
        } else {
          const scalar = this.scalarSignature(entry);
          if (scalar === null) internable = false;
          else sig += scalar;
        }
      }
      if (!internable) return copy;
      sig += "}";
      const existing = this.bySignature.get(sig);
      if (existing !== undefined) return existing;
      this.bySignature.set(sig, copy);
      this.idOf(copy);
      return copy;
    } finally {
      this.visiting.delete(value);
    }
  }
}

export function internDehydratedData<T>(value: T): T {
  // SAFETY: InternPool.intern preserves primitive values, non-plain objects, and
  // the exact keys/elements/prototypes of plain objects and arrays.
  return new InternPool().intern(value) as T;
}

function internQueryBatch(queries: TransportQueries): TransportQueries {
  const pool = new InternPool();
  return queries.map((query) => internQuery(query, pool));
}

function internQuery(query: TransportQuery, pool: InternPool): TransportQuery {
  const promise = query.promise?.then((resolved) =>
    new InternPool().intern(resolved),
  );
  void promise?.catch(() => {
    // SILENT: Preserve the rejection even if SSR cancels before consuming it.
  });
  return {
    ...query,
    state: {
      ...query.state,
      ...(query.state.data !== undefined
        ? { data: pool.intern(query.state.data) }
        : {}),
    },
    ...(promise ? { promise } : {}),
  };
}

/**
 * Install after TanStack's SSR Query integration and entity metadata transport.
 * Server-only: seroval natively reconstructs shared `$R[n]` references on the
 * client, so hydration needs no extra code or wire-contract changes.
 */
export function installSsrQueryDeduplication(router: AnyRouter) {
  if (!router.isServer) return;
  const dehydrate = router.options.dehydrate;
  router.options.dehydrate = async () => {
    const state = await dehydrate?.();
    if (!state) return state;
    const initial: TransportQueries | undefined = state.query.initial;
    const stream: ReadableStream<TransportQueries> = state.query.stream;
    return {
      ...state,
      query: {
        ...state.query,
        ...(initial ? { initial: internQueryBatch(initial) } : {}),
        stream: stream.pipeThrough(
          new TransformStream<TransportQueries, TransportQueries>({
            transform(queries, controller) {
              controller.enqueue(internQueryBatch(queries));
            },
          }),
        ),
      },
    };
  };
}
