/**
 * Who decides a Drift (ADR 0029 section 11): what a newer derivation of a scope
 * with accepted history would change, and who decides it. Reconciliation and
 * approval classify the difference the same way.
 */
import type { Computed } from "./compute";
import { difference, isEmptyDifference, type Difference } from "./diff";

/**
 * `clean`: nothing to write or ask. `fill`: only empty values filled, or asks
 * that fill them; a normal run applies it under the kept baseline. `rewrite`: a record change Cubby approves when the scope's
 * money facts read back unchanged, a first booking over an empty baseline it
 * approves when the reconciler proves it settles recorded money exactly, or a
 * correction of its own proofs it approves when a current decision binding
 * corroborates each one; a kept-baseline change of evidence bindings alone
 * rests on the same proofs.
 * `hold`: a member decides. `disagreement`:
 * accepted inputs contradict each other; the reconciler's own gaps say who
 * resolves it.
 */
export type DriftRuling =
  | "clean"
  | "fill"
  | "rewrite"
  | "hold"
  | "disagreement";

const factEvent = (entry: {
  fact: { kind: string; id: string };
  eventKey: string;
}) => `${entry.fact.kind}:${entry.fact.id}:${entry.eventKey}`;

/** A baseline binding replaced by an equal derived one is not a disagreement. */
function semanticallyEmpty(diff: Difference): boolean {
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
 * New RecordKey attachments fall outside the field difference.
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

/** Member approval for a first booking can authorize its proven attachment. */
export function needsAttachmentApproval(computed: Computed): boolean {
  return newAttachments(computed).some(
    (entry) =>
      !computed.decisions.some((decision) => decision.id === entry.decision),
  );
}

/** Whether a cutover baseline protects the scope's accepted history. */
export const protectsHistory = (computed: Computed): boolean =>
  computed.storedBindings.some((binding) => binding.basis === "baseline");

/** Baseline snapshots remain in place on a bookkeeping-only publication. */
function noEffects(computed: Computed, diff: Difference): boolean {
  return (
    !newAttachments(computed).length &&
    isEmptyDifference({
      ...diff,
      bindingsRemove: diff.bindingsRemove.filter(
        (entry) =>
          entry.basis !== "baseline" ||
          !(
            entry.fact.kind === "manualEntry" ||
            entry.eventKey.startsWith("baseline:empty:") ||
            entry.eventKey.startsWith("baseline:snapshot:")
          ),
      ),
    })
  );
}

export type DriftPlan = {
  computed: Computed;
  diff: Difference;
  releaseBaseline: boolean;
  ruling: DriftRuling;
};

/**
 * The difference writes no record and attaches none: it only adds or removes
 * evidence bindings, so it cannot change money, an account or ownership.
 */
const onlyBindings = (computed: Computed, diff: Difference) =>
  !diff.inserts.length &&
  !diff.updates.length &&
  !diff.removals.length &&
  !diff.rejections.length &&
  !diff.merges.length &&
  !newAttachments(computed).length;

/**
 * A kept-baseline proposal goes to Cubby's drift check only when it moves
 * evidence bindings alone and its own proof rules a rewrite. Any record
 * effect, a disagreement on either side, or an ask stays with a member.
 */
function keptRuling(
  visible: Computed,
  hidden: Computed,
  kept: Difference,
): DriftRuling {
  if (visible.desired?.disagreements.length) return "disagreement";
  return !hidden.desired?.disagreements.length &&
    onlyBindings(visible, kept) &&
    driftRuling(visible, kept) === "rewrite"
    ? "rewrite"
    : "hold";
}

/** The computation whose effects a proposal can replay, including visible-only writes. */
export function driftPlan(visible: Computed, hidden: Computed): DriftPlan {
  const kept = difference(visible, { releaseBaseline: false });
  const released = difference(hidden, { releaseBaseline: true });
  if (
    visible.desired?.disagreements.length ||
    (noEffects(visible, kept) &&
      noEffects(hidden, released) &&
      !hidden.desired?.disagreements.length &&
      visible.missing.some(
        (ask) =>
          !ask.fill &&
          !hidden.missing.some((other) => other.inputHash === ask.inputHash),
      )) ||
    (!noEffects(visible, kept) &&
      (noEffects(hidden, released) ||
        newAttachments(visible).some(
          (attachment) =>
            !newAttachments(hidden).some(
              (other) =>
                other.target.name === attachment.target.name &&
                other.id === attachment.id,
            ),
        ) ||
        kept.bindingsRemove.some(
          (binding) =>
            binding.basis !== "baseline" &&
            !released.bindingsRemove.some(
              (other) =>
                other.basis === binding.basis &&
                factEvent(other) === factEvent(binding),
            ),
        )))
  ) {
    return {
      computed: visible,
      diff: kept,
      releaseBaseline: false,
      ruling: keptRuling(visible, hidden, kept),
    };
  }
  return {
    computed: hidden,
    diff: released,
    releaseBaseline: true,
    ruling: driftRuling(hidden, released),
  };
}

export function noChangeDrift(visible: Computed, hidden: Computed): boolean {
  if (
    !visible.desired ||
    !hidden.desired ||
    visible.desired.disagreements.length ||
    hidden.desired.disagreements.length
  )
    return false;
  const released = difference(hidden, { releaseBaseline: true });
  return (
    noEffects(visible, difference(visible, { releaseBaseline: false })) &&
    !newAttachments(hidden).length &&
    released.bindingsAdd.every(
      (binding) =>
        binding.basis === "proven" && binding.fact.kind === "manualEntry",
    ) &&
    semanticallyEmpty(released)
  );
}

const emptyValue = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

/**
 * The field belongs to a projection, a derived read model that is never
 * accepted history, or fills an empty value on a lane other than money.
 */
export function fillsEmpty(
  computed: Computed,
  update: Difference["updates"][number],
  field: string,
): boolean {
  return (
    update.target.projection !== undefined ||
    // A money lane fills nothing on accepted history without a proposal.
    (emptyValue(update.seen[field]) && computed.reconciler.lane !== "money")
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

export type ProofCorrection = {
  fact: { kind: string; id: string };
  from: string;
  to: string;
};

function isolatedInsert(computed: Computed, diff: Difference) {
  if (
    diff.inserts.length !== 1 ||
    !isEmptyDifference({ ...diff, inserts: [] }) ||
    newAttachments(computed).length ||
    computed.missing.length ||
    computed.desired?.disagreements.length
  )
    return null;
  const row = diff.inserts[0]!;
  return { table: row.target.name, id: row.id, values: row.values };
}

/**
 * The records a first booking over an empty cutover baseline inserts, when
 * that is all the change does: the scope owns no accepted record and keeps no
 * other baseline, and the change only inserts records and gives up its
 * `baseline:empty:` binding, with no record update, removal, rejection, merge,
 * attachment, ask or disagreement. Null otherwise. Whether the inserts
 * conserve money already recorded is the reconciler's own read-back.
 */
export function firstAllocationRows(computed: Computed, diff: Difference) {
  const prefix = `baseline:empty:${computed.scope.kind}:`;
  const emptyBaseline = (binding: { basis: string; eventKey: string }) =>
    binding.basis === "baseline" && binding.eventKey.startsWith(prefix);
  const rows = diff.inserts.filter((entry) => !entry.target.projection);
  if (
    !rows.length ||
    diff.updates.some((entry) => !entry.target.projection) ||
    diff.removals.length ||
    diff.rejections.length ||
    diff.merges.length ||
    newAttachments(computed).length ||
    computed.missing.length ||
    computed.desired?.disagreements.length ||
    computed.owned.some((record) => !record.target.projection) ||
    !computed.storedBindings.some(emptyBaseline) ||
    computed.storedBindings.some(
      (binding) => binding.basis === "baseline" && !emptyBaseline(binding),
    ) ||
    !diff.bindingsRemove.length ||
    !diff.bindingsRemove.every(emptyBaseline)
  )
    return null;
  return rows.map((entry) => ({
    table: entry.target.name,
    id: entry.id,
    values: entry.values,
  }));
}

/**
 * The proofs a change corrects when it does nothing else: each replaces the
 * scope's own `proven` binding of a fact with a `proven` binding of that fact
 * to another event. Null for any record, ownership, baseline, decision or ask
 * effect, so those keep their own ruling.
 */
function proofCorrections(
  computed: Computed,
  diff: Difference,
): ProofCorrection[] | null {
  if (
    !diff.bindingsRemove.length ||
    diff.bindingsAdd.length !== diff.bindingsRemove.length ||
    !isEmptyDifference({ ...diff, bindingsAdd: [], bindingsRemove: [] }) ||
    newAttachments(computed).length ||
    computed.missing.length ||
    computed.desired?.disagreements.length
  )
    return null;
  const corrections: ProofCorrection[] = [];
  for (const removed of diff.bindingsRemove) {
    const added = diff.bindingsAdd.filter(
      (entry) =>
        entry.fact.kind === removed.fact.kind &&
        entry.fact.id === removed.fact.id,
    );
    if (
      removed.basis !== "proven" ||
      added.length !== 1 ||
      added[0]!.basis !== "proven"
    )
      return null;
    corrections.push({
      fact: removed.fact,
      from: removed.eventKey,
      to: added[0]!.eventKey,
    });
  }
  return corrections;
}

/**
 * Who decides a baseline-released derivation against what the scope owns.
 * Attachments without current member authority, rejections and merges need
 * their own ruling. Conservation and a blank fill cannot authorize ownership.
 */
export function driftRuling(computed: Computed, diff: Difference): DriftRuling {
  const desired = computed.desired!;
  if (desired.disagreements.length) return "disagreement";
  const ownership =
    diff.rejections.length > 0 || needsAttachmentApproval(computed);
  const fillAsks = computed.missing.every((missing) => missing.fill);
  if (!ownership && semanticallyEmpty(diff)) {
    if (!computed.missing.length) return "clean";
    return fillAsks ? "fill" : "hold";
  }
  if (!ownership && fillAsks && onlyFills(computed, diff)) return "fill";
  // A Cubby approval never re-asks accepted history (ADR 0028 item 6).
  if (ownership || diff.merges.length || !fillAsks) return "hold";
  // Without a money read-back Cubby corrects only its own proofs.
  return driftProof(computed, diff) ? "rewrite" : "hold";
}

/** The one proof a Cubby rewrite rests on, in precedence order. */
export type DriftProof =
  | { kind: "conserved" }
  | { kind: "insert"; insert: NonNullable<ReturnType<typeof isolatedInsert>> }
  | {
      kind: "firstAllocation";
      rows: NonNullable<ReturnType<typeof firstAllocationRows>>;
    }
  | { kind: "corrections"; corrections: ProofCorrection[] };

/**
 * An isolated insert the reconciler can prove, else corrections of the
 * scope's own proofs it declares, else a first booking over an empty baseline
 * it proves conserved, else its money read-back, else corrections of the
 * scope's own proofs. Whether current evidence holds the proof is read
 * separately inside each transaction that relies on it.
 */
export function driftProof(
  computed: Computed,
  diff: Difference,
): DriftProof | null {
  const policy = computed.reconciler.drift;
  const insert = policy?.provesInsert ? isolatedInsert(computed, diff) : null;
  if (insert) return { kind: "insert", insert };
  const declaredCorrections = policy?.provesCorrections
    ? proofCorrections(computed, diff)
    : null;
  if (declaredCorrections)
    return { kind: "corrections", corrections: declaredCorrections };
  // A rewrite read-back sees no money before a first booking, so the booking
  // rests on its own conservation proof instead.
  const first = policy?.conservesFirstAllocation
    ? firstAllocationRows(computed, diff)
    : null;
  if (first) return { kind: "firstAllocation", rows: first };
  if (policy?.conserved) return { kind: "conserved" };
  const corrections = proofCorrections(computed, diff);
  return corrections ? { kind: "corrections", corrections } : null;
}
