import type { SuggestApplyPolicy } from "@cubby/schemas/field-suggestion-policy";

export function emptyFieldProposal(value: unknown): boolean {
  return (
    value == null ||
    (typeof value === "string" && value.trim() === "") ||
    (Array.isArray(value) && value.length === 0)
  );
}

/** The confidence at which Cubby saves an answer on its own. */
const AUTOMATIC_BAR = 0.85;
/** A revision of Cubby's own value must beat the runner-up by this much. */
const REPLACEMENT_MARGIN = 0.2;

export type FieldValue = string | number | boolean | string[] | null;

/** Cubby's answer for one field: the proposal, or null when it proposed nothing. */
type FieldProposal = {
  value: string | string[];
  label: string | null;
  confidence: number | null;
  runnerUp: {
    value: string | string[];
    label: string | null;
    confidence: number;
  } | null;
};

export type FieldInputs = {
  apply: SuggestApplyPolicy;
  fillOnly: boolean;
  /** The stored value. */
  current: FieldValue;
  /** Whether the stored value records no decision (blank, or the declared placeholder). */
  currentUndecided: boolean;
  /** An assignment decision is in force on the field. */
  personHolds: boolean;
  /** Values a person ruled out for this record and field. */
  vetoed: readonly string[];
  /** The record each vetoed or proposed reference id now stands for. */
  survivors?: ReadonlyMap<string, string>;
  /** Values this field held before a later write replaced them. */
  replaced: readonly string[];
  /** Stored answer outcome (`pick`, `guess`, `none`, etc.). Guesses never apply. */
  outcome?: string;
  proposal: FieldProposal | null;
};

export type FieldVerdict =
  | { kind: "keep"; reason: string }
  | { kind: "write"; value: FieldValue; reason: string }
  | { kind: "review"; proposal: FieldProposal };

/** A stored column value as JSON: the form an Ask input and a decision carry. */
export function fieldJson(value: unknown): FieldValue | string[] {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((entry) => valueKey(entry));
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return value;
  return JSON.stringify(value);
}

/** Values compare by their text, so an id read from a row equals the same id in a decision. */
export function valueKey(value: unknown): string {
  const json =
    value instanceof Date || typeof value === "bigint"
      ? fieldJson(value)
      : value;
  return typeof json === "string" ? json : JSON.stringify(json ?? null);
}

export function decideField(input: FieldInputs): FieldVerdict {
  const keep = (reason: string) => ({ kind: "keep" as const, reason });
  if (input.personHolds) return keep("A person holds this value");
  const vetoed = new Set(input.vetoed);
  const ruledOut =
    !input.currentUndecided && vetoed.has(valueKey(input.current));
  const empty = input.currentUndecided || ruledOut;
  const verdict = ((): FieldVerdict => {
    const proposal = input.proposal;
    if (input.outcome === "guess")
      return keep("Cubby made a low-confidence best guess");
    if (!proposal || emptyFieldProposal(proposal.value))
      return keep("Cubby proposed no value");
    // Merging a rejected record must not offer it again under its new id. Only
    // proposals follow merges: a stored value is never cleared by a merge.
    const survivor = (key: string) => input.survivors?.get(key) ?? key;
    if (
      new Set(input.vetoed.map(survivor)).has(
        survivor(valueKey(proposal.value)),
      )
    )
      return keep("A person ruled this value out");
    if (!empty && valueKey(proposal.value) === valueKey(input.current))
      return keep("Cubby's answer is the stored value");
    if (input.apply === "offer")
      return keep("Cubby's answer waits in the picker");
    if (proposal.confidence === null)
      return keep("The model supplied no probability");
    if (proposal.confidence < AUTOMATIC_BAR)
      return keep("Cubby is not confident enough to act");
    if (input.apply === "review") return { kind: "review", proposal };
    if (!empty) {
      if (input.fillOnly)
        return keep("Other records inherit this field; Cubby only fills it");
      if (
        proposal.confidence - (proposal.runnerUp?.confidence ?? 0) <
        REPLACEMENT_MARGIN
      )
        return keep("A replacement must clearly beat the runner-up");
      if (input.replaced.includes(valueKey(proposal.value)))
        return keep("This field already held that value once");
    }
    return {
      kind: "write",
      value: proposal.value,
      reason: empty ? "Cubby filled an open field" : "Cubby revised its value",
    };
  })();
  if (ruledOut && input.apply === "auto" && verdict.kind === "keep")
    return { kind: "write", value: null, reason: "A person ruled this out" };
  return verdict;
}
