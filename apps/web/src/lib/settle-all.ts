/**
 * `Promise.all` that waits for every read before failing, so none outlives the
 * request's database scope. Each entry is resolved once up front: a Drizzle
 * query is a lazy thenable that would run again on a second await.
 */
export async function settleAll<T extends readonly unknown[] | []>(reads: T) {
  const started = reads.map((read) => Promise.resolve(read));
  await Promise.allSettled(started);
  // `map` widens the tuple; the entries keep their order and types.
  return Promise.all(started as unknown as T);
}
