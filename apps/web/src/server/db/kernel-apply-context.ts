/**
 * Marks the evidence-facts kernel's apply step (ADR 0029 section 2). Inside
 * it, writes to reconciler-owned columns are allowed and audit rows carry the
 * apply's provenance; everywhere else such writes are refused.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import type { AuditProvenance as KernelAuditProvenance } from "@cubby/schemas/field-provenance";

const kernelApply = new AsyncLocalStorage<{
  provenance: KernelAuditProvenance | null;
  records?: ReadonlyMap<string, KernelAuditProvenance>;
}>();

/** Runs `work` with active kernel-apply audit provenance. */
export const withKernelApply = <T>(
  provenance: KernelAuditProvenance | null,
  work: () => Promise<T>,
  records?: ReadonlyMap<string, KernelAuditProvenance>,
): Promise<T> => kernelApply.run({ provenance, records }, work);

/** The running apply's provenance, for the audit rows it writes. */
export const kernelApplyProvenance = (entity?: string, id?: string) => {
  const context = kernelApply.getStore();
  return (
    (entity && id ? context?.records?.get(`${entity}:${id}`) : null) ??
    context?.provenance ??
    null
  );
};
