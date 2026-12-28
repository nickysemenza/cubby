import type { EntityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import type { QualityRuleSegment } from "@cubby/schemas/quality-rubric";

import { hasText } from "~/lib/text-whitespace";

/**
 * Quality rules as data: the evaluator runs the same object the Rubric page
 * prints, so the page cannot describe a rule the server does not apply. Rules
 * read a batch-loaded record and never perform I/O.
 */
type Scalar = string | number | boolean | null;
type Test =
  | { op: "present" | "filled" }
  | { op: "over" | "under" | "atMost"; than: number };
type Not<V> = { op: "not"; values: readonly V[] };

type Matcher<V> =
  | Extract<V, Scalar>
  | readonly Extract<V, Scalar>[]
  | Not<Extract<V, Scalar>>
  | Test;

/** A literal means equals; an array, one of; `false`, not true. */
type Facts<R> = { readonly [K in keyof R]?: Matcher<R[K]> };

/** Every entry must hold: each named fact, one of `any`, and `custom`. */
export type Condition<R> = Facts<R> & {
  readonly any?: readonly Condition<R>[];
  /** Logic no fact comparison can state; the page prints `label`. */
  readonly custom?: { label: string; test: (record: R) => boolean };
};

export type QualityRule<R> = {
  /** The record needs this check only while this holds; omitted, always. */
  when?: Condition<R>;
  pass: Condition<R>;
};

/** Wording for facts whose field name does not read as one. */
export type FactLabels<R> = { readonly [K in keyof R]?: string };

/** Not null. */
export const present: Test = { op: "present" };
/** Text that is not blank, a list that is not empty, or any other value. */
export const filled: Test = { op: "filled" };
export const over = (than: number): Test => ({ op: "over", than });
export const under = (than: number): Test => ({ op: "under", than });
export const atMost = (than: number): Test => ({ op: "atMost", than });
export const not = <const V extends Scalar>(...values: V[]): Not<V> => ({
  op: "not",
  values,
});

type AnyMatcher = Scalar | readonly Scalar[] | Not<Scalar> | Test;

const isList = (matcher: AnyMatcher): matcher is readonly Scalar[] =>
  Array.isArray(matcher);

// SQL booleans can load as null, which is not true: `false` accepts both.
const equals = (value: unknown, expected: Scalar) =>
  expected === false ? value !== true : value === expected;

function matches(value: unknown, matcher: AnyMatcher): boolean {
  if (isList(matcher)) return matcher.some((item) => equals(value, item));
  if (matcher === null || typeof matcher !== "object")
    return equals(value, matcher);
  switch (matcher.op) {
    case "not":
      return !matcher.values.some((item) => equals(value, item));
    case "present":
      return value !== null;
    case "filled":
      if (typeof value === "string") return hasText(value);
      return Array.isArray(value)
        ? value.length > 0
        : value !== null && value !== undefined;
    case "over":
      return typeof value === "number" && value > matcher.than;
    case "under":
      return typeof value === "number" && value < matcher.than;
    case "atMost":
      return typeof value === "number" && value <= matcher.than;
  }
}

function factsOf<R>({ any: _any, custom: _custom, ...facts }: Condition<R>) {
  // SAFETY: what remains is `Facts`, whose values are `Matcher`s; those are
  // exactly the `AnyMatcher` shapes once the record's value type is erased.
  return Object.entries(facts) as [string & keyof R, AnyMatcher][];
}

export const holds = <R>(condition: Condition<R>, record: R): boolean =>
  factsOf(condition).every(([key, matcher]) => matches(record[key], matcher)) &&
  (condition.any?.some((option) => holds(option, record)) ?? true) &&
  (condition.custom?.test(record) ?? true);

export const evaluateRule = <R>(
  rule: QualityRule<R>,
  record: R,
): Exclude<EntityQualityCheckState, "waived"> =>
  rule.when && !holds(rule.when, record)
    ? "not_applicable"
    : holds(rule.pass, record)
      ? "pass"
      : "gap";

const words = (key: string) =>
  key
    .replace(/Id$/u, "")
    .replaceAll("_", " ")
    .replaceAll(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase();

const oneOf = (values: readonly Scalar[]) =>
  values
    .map((value) => {
      const text = value === null ? "missing" : words(String(value));
      // `not_expected` would read as a second negation.
      return text.startsWith("not ") ? `“${text}”` : text;
    })
    .join(" or ");

/** "has price" / "no price"; "is food" / "not food"; "apparel" / "not apparel". */
function flagText(label: string, expected: boolean) {
  if (expected) return label;
  if (label.startsWith("has ")) return `no ${label.slice(4)}`;
  return `not ${label.startsWith("is ") ? label.slice(3) : label}`;
}

function factText(label: string, matcher: AnyMatcher): string {
  if (isList(matcher)) return `${label} is ${oneOf(matcher)}`;
  if (typeof matcher === "boolean") return flagText(label, matcher);
  if (matcher === null) return `no ${label}`;
  if (typeof matcher !== "object") return `${label} is ${oneOf([matcher])}`;
  switch (matcher.op) {
    case "not":
      return `${label} is not ${oneOf(matcher.values)}`;
    case "present":
    case "filled":
      return `${label} recorded`;
    case "over":
      return `${label} above ${matcher.than}`;
    case "under":
      return `${label} below ${matcher.than}`;
    case "atMost":
      return `${label} at most ${matcher.than}`;
  }
}

const join = (text: string): QualityRuleSegment => ({
  kind: "join",
  text,
  holds: null,
});

const joined = (
  parts: readonly QualityRuleSegment[][],
  word: "and" | "or",
): QualityRuleSegment[] =>
  parts.flatMap((part, index) => {
    // A compound part inside another list needs its own brackets.
    const bracketed =
      parts.length > 1 && part.length > 1
        ? [join("("), ...part, join(")")]
        : part;
    return index === 0 ? bracketed : [join(word), ...bracketed];
  });

/** The condition in words; with a record, whether each fact holds on it. */
export function describeCondition<R extends object>(
  condition: Condition<R>,
  labels: FactLabels<R> = {},
  record?: R,
): QualityRuleSegment[] {
  const parts: QualityRuleSegment[][] = factsOf(condition).map(
    ([key, matcher]) => [
      {
        kind: "fact",
        text: factText(labels[key] ?? words(key), matcher),
        holds: record === undefined ? null : matches(record[key], matcher),
      },
    ],
  );
  if (condition.any)
    parts.push(
      joined(
        condition.any.map((option) =>
          describeCondition(option, labels, record),
        ),
        "or",
      ),
    );
  if (condition.custom)
    parts.push([
      {
        kind: "fact",
        text: condition.custom.label,
        holds: record === undefined ? null : condition.custom.test(record),
      },
    ]);
  return joined(parts, "and");
}
