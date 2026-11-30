/**
 * Who decides a Drift (ADR 0029 section 11): what a newer derivation of a scope
 * with accepted history would change, and who decides it. Pure; the version
 * sweep and the held apply classify the same way.
 */
import type { Computed } from "./compute";
import type { ColumnRef } from "./define";
import { isEmptyDifference, type Difference } from "./diff";

/**
 * `clean`: nothing to write or ask. `fill`: only empty values filled, or asks
 * that fill them; a normal run applies it under the kept baseline. `asks`:
 * only asks that would re-ask accepted history; a normal run advances without
 * filing them. `rewrite`: a record change Cubby approves when the scope's
 * money facts read back unchanged. `hold`: a member decides. `disagreement`:
 * accepted inputs contradict each other; the reconciler's own gaps say who
 * resolves it.
 */
export type DriftRuling =
  | "clean"
  | "fill"
  | "asks"
  | "rewrite"
  | "hold"
  | "disagreement";

const factEvent = (entry: {
  fact: { kind: string; id: string };
  eventKey: string;
}) => `${entry.fact.kind}:${entry.fact.id}:${entry.eventKey}`;

/** A baseline binding replaced by an equal derived one is not a disagreement. */
export function semanticallyEmpty(diff: Difference): boolean {
  const added = new Set(diff.bindingsAdd.map(factEvent));
  const agreeing = new Set(
    diff.bindingsRemove
      .filter(
        (entry) => entry.basis === "baseline" && added.has(factEvent(entry)),
      )
      .map(factEvent),
  );
  return isEmptyDifference({
    ...diff,
    bindingsAdd: diff.bindingsAdd.filter(
      (entry) => !agreeing.has(factEvent(entry)),
    ),
    bindingsRemove: diff.bindingsRemove.filter(
      (entry) =>
        // Accepted manual snapshots are baseline metadata, not record differences.
        !(
          entry.basis === "baseline" &&
          (entry.fact.kind === "manualEntry" ||
            entry.eventKey.startsWith("baseline:empty:") ||
            entry.eventKey.startsWith("baseline:snapshot:"))
        ) && !agreeing.has(factEvent(entry)),
    ),
  });
}

/**
 * Existing records the scope would take ownership of. Publication writes
 * their `RecordKey` rows outside the difference, so they are a change.
 */
export function newAttachments(computed: Computed) {
  return (computed.desired?.attachments ?? []).filter(
    (entry) =>
      !computed.owned.some(
        (record) =>
          record.target.name === entry.target.name &&
          record.entityId === entry.id,
      ),
  );
}

/** Whether the scope owns a live record: accepted history a change could rewrite. */
const ownsLiveRecords = (computed: Computed) =>
  computed.owned.some(
    (record) =>
      !record.rejected &&
      !!record.stored &&
      (record.stored.deletedAt === undefined ||
        record.stored.deletedAt === null),
  );

/**
 * Whether the scope's baseline protects accepted history. A cutover
 * placeholder for a scope that had no records protects nothing until the
 * scope owns a live record: its first booking is a normal run.
 */
export function protectsHistory(computed: Computed): boolean {
  const owns = ownsLiveRecords(computed);
  return computed.storedBindings.some(
    (binding) =>
      binding.basis === "baseline" &&
      (owns || !binding.eventKey.startsWith("baseline:empty:")),
  );
}

const emptyValue = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

/** Whether the reconciler may fill this column's empty value without a member. */
function fillable(computed: Computed, target: ColumnRef, column: string) {
  const reconciler = computed.reconciler;
  if (reconciler.lane !== "money") return true;
  return reconciler.drift?.fills?.[target.name]?.includes(column) ?? false;
}

/**
 * The field fills an empty value in a fillable column, or belongs to a
 * projection: a derived read model is never accepted history.
 */
export function fillsEmpty(
  computed: Computed,
  update: Difference["updates"][number],
  field: string,
): boolean {
  return (
    update.target.projection ||
    (emptyValue(update.seen[field]) && fillable(computed, update.target, field))
  );
}

/** Every record change only fills empty values or projections; bindings agree. */
function onlyFills(computed: Computed, diff: Difference) {
  return (
    diff.inserts.every((entry) => entry.target.projection) &&
    !diff.removals.length &&
    !diff.merges.length &&
    !diff.rejections.length &&
    diff.updates.every((update) =>
      Object.keys(update.set).every((field) =>
        fillsEmpty(computed, update, field),
      ),
    ) &&
    semanticallyEmpty({
      inserts: [],
      updates: [],
      removals: [],
      rejections: [],
      merges: [],
      bindingsAdd: diff.bindingsAdd,
      bindingsRemove: diff.bindingsRemove,
    })
  );
}

/**
 * Who decides a baseline-released derivation against what the scope owns.
 * Ownership writes (new attachments, rejections) and merges always wait on a
 * member: neither the conservation read nor a fill covers them.
 */
export function driftRuling(computed: Computed, diff: Difference): DriftRuling {
  const desired = computed.desired!;
  if (desired.disagreements.length) return "disagreement";
  const ownership =
    diff.rejections.length > 0 || newAttachments(computed).length > 0;
  const fillAsks = computed.missing.every((missing) => missing.fill);
  if (!ownership && semanticallyEmpty(diff)) {
    if (!computed.missing.length) return "clean";
    return fillAsks ? "fill" : "asks";
  }
  if (!ownership && fillAsks && onlyFills(computed, diff)) return "fill";
  // A scope that owns no live record has no history to rewrite: its first
  // booking is a normal run.
  if (!ownership && !diff.merges.length && !ownsLiveRecords(computed))
    return "fill";
  // A Cubby approval never re-asks accepted history (ADR 0028 item 6).
  if (
    ownership ||
    diff.merges.length ||
    !fillAsks ||
    !computed.reconciler.drift?.conserved
  )
    return "hold";
  return "rewrite";
}
