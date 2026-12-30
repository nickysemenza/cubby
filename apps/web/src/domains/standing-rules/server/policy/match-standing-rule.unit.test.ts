/** Synthetic StandingRules: ordering, specificity and safe pattern matching. */
import {
  financialAccountShortcode,
  spendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import type {
  FinanceRuleMatch,
  StandingRuleRecord,
} from "@cubby/schemas/standing-rule";
import { describe, expect, it } from "vite-plus/test";

import {
  financeClusterKey,
  matchEmailStandingRule,
  matchFinanceStandingRule,
  matchPurchaseStandingRule,
  matchesRulePattern,
  normalizeRuleText,
} from "~/domains/standing-rules/server/policy/match-standing-rule";

let sequence = 0;

function financeRule(
  match: Partial<FinanceRuleMatch> & Pick<FinanceRuleMatch, "pattern">,
  overrides: Partial<StandingRuleRecord> = {},
): StandingRuleRecord {
  sequence += 1;
  const shortcode = `RUL-T${String(sequence).padStart(4, "0")}`;
  return {
    id: shortcode,
    shortcode,
    domain: "finance",
    status: "active",
    source: "member",
    priority: 100,
    label: `Synthetic rule ${sequence}`,
    match: {
      domain: "finance",
      direction: "either",
      field: "descriptor",
      patternKind: "contains",
      ...match,
    },
    outcome: { domain: "finance", kind: "purchase" },
    confidence: null,
    hitCount: 0,
    lastMatchedAt: null,
    createdAt: `2026-01-01T00:00:${String(sequence % 60).padStart(2, "0")}.000Z`,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const candidate = {
  accountId: "FAC-AA22",
  accountKind: "credit_card",
  source: "synthetic-bank",
  direction: "outflow" as const,
  descriptor: "EXAMPLE COFFEE #0042 SPRINGFIELD",
  merchant: "Example Coffee",
  category: "Food & Drink",
};

describe("normalizeRuleText", () => {
  it("drops digits and punctuation and collapses whitespace", () => {
    expect(normalizeRuleText("  EXAMPLE-COFFEE #0042 ")).toBe("example coffee");
  });
});

describe("financeClusterKey", () => {
  it("is a deterministic lowercase slug", () => {
    const key = financeClusterKey({
      accountShortcode: "FAC-AB12",
      descriptor: "Example Coffee #0042",
      direction: "outflow",
    });
    expect(key).toBe("finance:fac-ab12:example-coffee:outflow");
    expect(
      financeClusterKey({
        accountShortcode: "FAC-AB12",
        descriptor: "EXAMPLE COFFEE 0099",
        direction: "outflow",
      }),
    ).toBe(key);
  });

  it("falls back to unknown for descriptors without letters", () => {
    expect(
      financeClusterKey({
        accountShortcode: "FAC-AB12",
        descriptor: "#1234",
        direction: "inflow",
      }),
    ).toBe("finance:fac-ab12:unknown:inflow");
  });
});

describe("matchesRulePattern", () => {
  it("compares exact and contains on normalized text", () => {
    expect(
      matchesRulePattern("Example Coffee #1", "exact", "example coffee"),
    ).toBe(true);
    expect(
      matchesRulePattern("Example Coffee Roasters", "exact", "example coffee"),
    ).toBe(false);
    expect(
      matchesRulePattern("Example Coffee Roasters", "contains", "COFFEE"),
    ).toBe(true);
  });

  it("never throws on invalid or catastrophic regex", () => {
    expect(matchesRulePattern("anything", "regex", "([a-z")).toBe(false);
    expect(matchesRulePattern("a".repeat(5_000), "regex", "(a+)+$")).toBe(
      false,
    );
    expect(
      matchesRulePattern("Example Coffee", "regex", "^example\\s+cof"),
    ).toBe(true);
  });
});

describe("matchFinanceStandingRule", () => {
  it("prefers lower priority, then specificity, then createdAt", () => {
    const broad = financeRule({ pattern: "coffee" }, { priority: 10 });
    const scoped = financeRule({
      pattern: "coffee",
      accountId: financialAccountShortcode.parse("FAC-AA22"),
    });
    const exact = financeRule({
      pattern: "example coffee",
      patternKind: "exact",
      field: "merchant",
    });
    expect(matchFinanceStandingRule([scoped, exact, broad], candidate)).toBe(
      broad,
    );
    expect(matchFinanceStandingRule([exact, scoped], candidate)).toBe(scoped);

    const older = financeRule(
      { pattern: "coffee" },
      {
        shortcode: "RUL-T9000",
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    );
    const newer = financeRule(
      { pattern: "coffee" },
      {
        shortcode: "RUL-T1000",
        createdAt: "2026-01-01T00:00:02.000Z",
      },
    );
    expect(matchFinanceStandingRule([newer, older], candidate)).toBe(older);
  });

  it("skips disabled, proposed and non-finance rules and wrong direction", () => {
    const rules = [
      financeRule({ pattern: "coffee" }, { status: "disabled" }),
      financeRule({ pattern: "coffee" }, { status: "proposed" }),
      financeRule(
        { pattern: "coffee" },
        {
          domain: "purchase",
          match: {
            domain: "purchase",
            merchantPattern: "coffee",
            patternKind: "contains",
          },
          outcome: { domain: "purchase" },
        },
      ),
      financeRule({ pattern: "coffee", direction: "inflow" }),
      financeRule({
        pattern: "coffee",
        accountId: financialAccountShortcode.parse("FAC-BB33"),
      }),
    ];
    expect(matchFinanceStandingRule(rules, candidate)).toBeNull();
  });

  it("can preview a proposed rule without making it eligible for live matching", () => {
    const proposal = financeRule({ pattern: "coffee" }, { status: "proposed" });
    const active = financeRule({ pattern: "coffee" });
    expect(matchFinanceStandingRule([proposal], candidate)).toBeNull();
    expect(matchFinanceStandingRule([proposal, active], candidate)).toBe(
      active,
    );
    expect(
      matchFinanceStandingRule([proposal, active], candidate, "proposed"),
    ).toBe(proposal);
  });

  it.each(["", "   ", null])(
    "uses the statement description when the merchant is blank (%j)",
    (merchant) => {
      const rule = financeRule({
        field: "merchant",
        pattern: "statement coffee",
      });
      expect(
        matchFinanceStandingRule([rule], {
          ...candidate,
          merchant,
          descriptor: "Synthetic statement coffee",
        }),
      ).toBe(rule);
    },
  );

  it("matches on provider category", () => {
    const rule = financeRule({
      pattern: "food drink",
      field: "category",
      patternKind: "exact",
    });
    expect(matchFinanceStandingRule([rule], candidate)).toBe(rule);
  });
});

describe("domain hooks", () => {
  it("matches email rules by sender domain and subject", () => {
    const rule = financeRule(
      { pattern: "unused" },
      {
        domain: "email",
        match: {
          domain: "email",
          senderDomain: "news.example.com",
          subjectPattern: "weekly digest",
          patternKind: "contains",
        },
        outcome: { domain: "email", action: "ignore_noise" },
      },
    );
    expect(
      matchEmailStandingRule([rule], {
        senderDomain: "NEWS.example.com",
        subject: "Your Weekly Digest #12",
      }),
    ).toBe(rule);
    expect(
      matchEmailStandingRule([rule], {
        senderDomain: "other.example.com",
        subject: "Your Weekly Digest",
      }),
    ).toBeNull();
  });

  it("matches purchase rules by merchant pattern", () => {
    const rule = financeRule(
      { pattern: "unused" },
      {
        domain: "purchase",
        match: {
          domain: "purchase",
          merchantPattern: "hardware",
          patternKind: "contains",
        },
        outcome: {
          domain: "purchase",
          spendingCategoryId: spendingCategoryShortcode.parse("SPC-AA22"),
        },
      },
    );
    expect(
      matchPurchaseStandingRule([rule], { merchant: "Example Hardware Co" }),
    ).toBe(rule);
  });
});
