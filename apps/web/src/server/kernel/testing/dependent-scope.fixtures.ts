/**
 * A reader of one kernel key, for writer tests that assert a write reports
 * its rows: it is dirty afterwards exactly when a later `markDirty` resolved
 * that key. Dependents resolve from current rows (ADR 0029), so the key, not
 * a stored subscription, is what a writer must report.
 */
import { observeDirtyKeys } from "~/server/kernel/dirty";

export async function dependentScope(
  _db: unknown,
  _kind: string,
  key: string,
): Promise<{ dirty(): Promise<boolean>; release(): Promise<void> }> {
  let raised = false;
  const stop = observeDirtyKeys((keys) => {
    if (keys.includes(key)) raised = true;
  });
  return {
    async dirty() {
      return raised;
    },
    async release() {
      stop();
    },
  };
}
