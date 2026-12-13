/**
 * The one precedence vocabulary every composition surface draws: rank, name
 * and ink. Higher layers shadow lower ones; peeling a layer falls through to
 * the next. Inks are Cubby's domain tokens, which hold AAA text contrast on
 * the card surface in both the light and the warm dark theme.
 */
export const PRECEDENCE_LAYERS = {
  member: {
    rank: 1,
    tag: "L1",
    name: "Member Override",
    short: "Override",
    ink: "var(--brand-domain-purchases)",
    surface: "var(--brand-domain-purchases-surface)",
  },
  evidence: {
    rank: 2,
    tag: "L2",
    name: "Primary Evidence",
    short: "Evidence",
    ink: "var(--brand-domain-finance)",
    surface: "var(--brand-domain-finance-surface)",
  },
  bank: {
    rank: 3,
    tag: "L3",
    name: "Bank & Settlement",
    short: "Bank",
    ink: "var(--brand-domain-plan)",
    surface: "var(--brand-domain-plan-surface)",
  },
  inherited: {
    rank: 4,
    tag: "L4",
    name: "Inherited Parent",
    short: "Inherited",
    ink: "var(--brand-domain-pantry)",
    surface: "var(--brand-domain-pantry-surface)",
  },
  derived: {
    rank: 5,
    tag: "L5",
    name: "Derived / Policy",
    short: "Rule",
    ink: "var(--brand-domain-house)",
    surface: "var(--brand-domain-house-surface)",
  },
} as const;

export type PrecedenceLayer = keyof typeof PRECEDENCE_LAYERS;

/** Top (highest authority) to bottom. */
export const PRECEDENCE_ORDER = (
  Object.keys(PRECEDENCE_LAYERS) as PrecedenceLayer[]
).toSorted((a, b) => PRECEDENCE_LAYERS[a].rank - PRECEDENCE_LAYERS[b].rank);
