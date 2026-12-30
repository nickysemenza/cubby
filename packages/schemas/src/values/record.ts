/**
 * Typed record builders for rosters keyed by a closed union.
 *
 * A `Record<K, V>` written out by hand is one line per key that has to be
 * re-typed whenever the union grows. Building it from the key list keeps the
 * literal key set — a missing key is a type error at the call site, not a
 * runtime `undefined` — and leaves exactly one place that enumerates it.
 */

/** Typed string key union of a record literal. */
export type RecordKey<T> = keyof T & string;

/** Build `{ [K]: fn(K) }` over a closed key list, preserving the literal keys. */
export const mapRecord = <K extends string, V>(
  keys: readonly K[],
  fn: (key: K) => V,
): { [P in K]: V } =>
  // SAFETY: `fromEntries` widens to `{ [k: string]: V }`; every key in `keys`
  // (and no other) is present by construction.
  Object.fromEntries(keys.map((key) => [key, fn(key)])) as { [P in K]: V };

/**
 * `mapRecord` that builds each value on its first read. For a roster whose
 * readers want one entry, so a cold isolate does not build the others.
 */
export const lazyRecord = <K extends string, V>(
  keys: readonly K[],
  fn: (key: K) => V,
): { readonly [P in K]: V } => {
  const built = new Map<K, V>();
  const record = {};
  for (const key of keys)
    Object.defineProperty(record, key, {
      enumerable: true,
      get: () => {
        if (!built.has(key)) built.set(key, fn(key));
        return built.get(key);
      },
    });
  // SAFETY: every key in `keys` (and no other) has a getter returning `V`.
  return record as { readonly [P in K]: V };
};

/** `lazyRecord` over one builder per key, for entries of different types. */
export const lazyEntries = <T extends Readonly<Record<string, () => unknown>>>(
  builders: T,
): { readonly [P in keyof T]: ReturnType<T[P]> } =>
  // SAFETY: each key holds the result of the builder under that key.
  lazyRecord(Object.keys(builders), (key) => builders[key]!()) as {
    readonly [P in keyof T]: ReturnType<T[P]>;
  };

/** The typed key list of a record, for iterating a roster without a cast. */
export const recordKeys = <K extends string, V>(record: {
  readonly [P in K]: V;
}): readonly K[] =>
  // SAFETY: `Object.keys` erases to `string[]`; a record typed by a closed
  // union has exactly those keys.
  Object.keys(record) as K[];

/** The value under `key` if the record holds it, reading no other entry. */
export const ownValue = <T extends object>(
  record: T,
  key: string,
): T[keyof T] | undefined =>
  // SAFETY: `hasOwn` proves `key` is one of the record's own keys.
  Object.hasOwn(record, key) ? record[key as keyof T] : undefined;
