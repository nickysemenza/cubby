import type {
  EmailRuleMatch,
  FinanceRuleMatch,
  FinanceRulePatternKind,
  PurchaseRuleMatch,
  StandingRuleRecord,
} from "@cubby/schemas/standing-rule";

/**
 * Canonical comparison text: lowercase letters only, single-spaced. Digits
 * and punctuation drop out so store numbers, phone numbers and card suffixes
 * (`SHOP #0123`, `SHOP 0456`) collapse to one merchant. The SQL twin in
 * `previewStandingRuleClusters` and the NeedsYou consolidation migration is
 * `trim(regexp_replace(lower(x), '[^a-z]+', ' ', 'g'))`.
 */
export function normalizeRuleText(value: string): string {
  return value
    .toLowerCase()
    .replaceAll(/[^a-z]+/g, " ")
    .trim();
}

const CLUSTER_SLUG_MAX = 60;

/** `normalizeRuleText` as a dash slug capped at 60 characters. */
function normalizeClusterSlug(value: string): string {
  const slug = normalizeRuleText(value)
    .replaceAll(" ", "-")
    .slice(0, CLUSTER_SLUG_MAX)
    .replace(/-+$/, "");
  return slug || "unknown";
}

/**
 * Deterministic NeedsYou / preview cluster key for one finance record:
 * `finance:<account>:<normalizedMerchant>:<direction>`, all lowercase.
 */
export function financeClusterKey(input: {
  accountShortcode: string;
  descriptor: string;
  direction: "inflow" | "outflow";
}): string {
  const account = input.accountShortcode.trim().toLowerCase() || "unknown";
  return `finance:${account}:${normalizeClusterSlug(input.descriptor)}:${input.direction}`;
}

/** Inputs longer than this never reach a regex, bounding backtracking cost. */
const REGEX_INPUT_MAX = 512;
const REGEX_PATTERN_MAX = 200;
/** Nested quantifiers such as `(a+)+` or `(a*)*{` are refused outright. */
const NESTED_QUANTIFIER = /\([^)]*[+*}][^)]*\)\s*[+*{]/;

const regexCache = new Map<string, RegExp | null>();

/** Compile a member/AI pattern case-insensitively; null when unsafe or invalid. */
function compileRulePattern(pattern: string): RegExp | null {
  const cached = regexCache.get(pattern);
  if (cached !== undefined) return cached;
  let compiled: RegExp | null = null;
  if (pattern.length <= REGEX_PATTERN_MAX && !NESTED_QUANTIFIER.test(pattern)) {
    try {
      compiled = new RegExp(pattern, "i");
    } catch {
      // SILENT: an invalid member/AI pattern compiles to null and never matches.
      compiled = null;
    }
  }
  if (regexCache.size > 500) regexCache.clear();
  regexCache.set(pattern, compiled);
  return compiled;
}

/** Match one text value against a pattern; never throws. */
export function matchesRulePattern(
  value: string | null | undefined,
  patternKind: FinanceRulePatternKind,
  pattern: string,
): boolean {
  if (!value) return false;
  if (patternKind === "regex") {
    const regex = compileRulePattern(pattern);
    if (!regex) return false;
    try {
      return regex.test(value.slice(0, REGEX_INPUT_MAX));
    } catch {
      // SILENT: a pattern that fails at match time never matches.
      return false;
    }
  }
  const normalizedValue = normalizeRuleText(value);
  const normalizedPattern = normalizeRuleText(pattern);
  if (!normalizedPattern) return false;
  return patternKind === "exact"
    ? normalizedValue === normalizedPattern
    : normalizedValue.includes(normalizedPattern);
}

const PATTERN_KIND_RANK: Record<FinanceRulePatternKind, number> = {
  exact: 0,
  contains: 1,
  regex: 2,
};

/**
 * Lower sorts first: accountId > accountKind > source scoping, then
 * exact > contains > regex. Encoded as one number so ties fall to createdAt.
 */
function financeSpecificityRank(match: FinanceRuleMatch): number {
  const scope =
    (match.accountId ? 0 : 4) +
    (match.accountKind ? 0 : 2) +
    (match.source ? 0 : 1);
  return scope * 3 + PATTERN_KIND_RANK[match.patternKind];
}

function byPriorityThenCreated<T extends StandingRuleRecord>(
  rank: (rule: T) => number,
): (a: T, b: T) => number {
  return (a, b) =>
    a.priority - b.priority ||
    rank(a) - rank(b) ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.shortcode.localeCompare(b.shortcode);
}

type FinanceRule = StandingRuleRecord & { match: FinanceRuleMatch };

function isActiveFinanceRule(rule: StandingRuleRecord): rule is FinanceRule {
  return (
    rule.status === "active" &&
    rule.domain === "finance" &&
    rule.match.domain === "finance" &&
    rule.outcome.domain === "finance"
  );
}

export type FinanceRuleCandidate = {
  accountId?: string | null;
  accountKind?: string | null;
  source?: string | null;
  direction: "inflow" | "outflow";
  /** Raw statement description. */
  descriptor: string;
  merchant?: string | null;
  /** Provider category. */
  category?: string | null;
};

/** Whether one finance rule's `match` accepts the candidate, ignoring status. */
function financeRuleMatches(
  match: FinanceRuleMatch,
  candidate: FinanceRuleCandidate,
): boolean {
  if (match.accountId && match.accountId !== candidate.accountId) return false;
  if (match.accountKind && match.accountKind !== candidate.accountKind)
    return false;
  if (match.source && match.source !== candidate.source) return false;
  if (match.direction !== "either" && match.direction !== candidate.direction)
    return false;
  const value =
    match.field === "descriptor"
      ? candidate.descriptor
      : match.field === "merchant"
        ? candidate.merchant?.trim() || candidate.descriptor
        : candidate.category;
  return matchesRulePattern(value, match.patternKind, match.pattern);
}

/**
 * The winning active finance rule for one statement record, or null. Rules
 * sort by `priority` ascending, then specificity, then `createdAt` ascending.
 */
export function matchFinanceStandingRule(
  rules: readonly StandingRuleRecord[],
  candidate: FinanceRuleCandidate,
): StandingRuleRecord | null {
  const ordered = rules
    .filter(isActiveFinanceRule)
    .sort(byPriorityThenCreated((rule) => financeSpecificityRank(rule.match)));
  return (
    ordered.find((rule) => financeRuleMatches(rule.match, candidate)) ?? null
  );
}

type EmailRule = StandingRuleRecord & { match: EmailRuleMatch };

export type EmailRuleCandidate = {
  senderDomain?: string | null;
  subject?: string | null;
  classification?: string | null;
};

/** Email noise-pruning hook (#4882): the winning active email rule, or null. */
export function matchEmailStandingRule(
  rules: readonly StandingRuleRecord[],
  candidate: EmailRuleCandidate,
): StandingRuleRecord | null {
  const ordered = rules
    .filter(
      (rule): rule is EmailRule =>
        rule.status === "active" &&
        rule.domain === "email" &&
        rule.match.domain === "email",
    )
    .sort(
      byPriorityThenCreated(
        (rule) =>
          (rule.match.senderDomain ? 0 : 3) +
          PATTERN_KIND_RANK[rule.match.patternKind],
      ),
    );
  return (
    ordered.find(({ match }) => {
      if (
        match.senderDomain &&
        match.senderDomain.toLowerCase() !==
          candidate.senderDomain?.toLowerCase()
      )
        return false;
      if (
        match.classification &&
        match.classification !== candidate.classification
      )
        return false;
      if (
        match.subjectPattern &&
        !matchesRulePattern(
          candidate.subject,
          match.patternKind,
          match.subjectPattern,
        )
      )
        return false;
      return Boolean(
        match.senderDomain || match.subjectPattern || match.classification,
      );
    }) ?? null
  );
}

type PurchaseRule = StandingRuleRecord & { match: PurchaseRuleMatch };

export type PurchaseRuleCandidate = {
  vendorId?: string | null;
  merchant?: string | null;
};

/** Purchase categorization hook: the winning active purchase rule, or null. */
export function matchPurchaseStandingRule(
  rules: readonly StandingRuleRecord[],
  candidate: PurchaseRuleCandidate,
): StandingRuleRecord | null {
  const ordered = rules
    .filter(
      (rule): rule is PurchaseRule =>
        rule.status === "active" &&
        rule.domain === "purchase" &&
        rule.match.domain === "purchase",
    )
    .sort(
      byPriorityThenCreated(
        (rule) =>
          (rule.match.vendorId ? 0 : 3) +
          PATTERN_KIND_RANK[rule.match.patternKind],
      ),
    );
  return (
    ordered.find(({ match }) => {
      if (match.vendorId && match.vendorId !== candidate.vendorId) return false;
      if (
        match.merchantPattern &&
        !matchesRulePattern(
          candidate.merchant,
          match.patternKind,
          match.merchantPattern,
        )
      )
        return false;
      return Boolean(match.vendorId || match.merchantPattern);
    }) ?? null
  );
}
