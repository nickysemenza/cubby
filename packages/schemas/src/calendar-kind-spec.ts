/**
 * How each calendar kind draws, as data: its colour token, when its edge is
 * dashed, how it ranks against other items for a lane, and where its section
 * sits in a day's list. Web and Apple both read this table (Apple through the
 * generated `CalendarKindSpec.swift`), so the two cannot drift. Glyphs, card
 * lines and anything else that needs a component stay with each client.
 */
import type { CalendarItem, CalendarItemKind } from "./calendar";

/** A colour role in `packages/design-tokens/tokens.json`. */
type CalendarColorToken =
  | "domain-plan"
  | "domain-cook"
  | "domain-garden"
  | "domain-purchases"
  | "domain-finance"
  | "warning"
  | "destructive";

/** Planned spend that is still ahead, or past its date and unpaid. */
type CalendarPlannedState = "planned" | "overdue";

type CalendarKindPriority =
  | { rule: "fixed"; value: number }
  /**
   * Larger spend ranks higher, inside `[base, base + 1)`:
   * `base + amount / (amount + halfAt)` over the absolute cost.
   */
  | { rule: "spend"; base: number; halfAt: number };

export type CalendarKindSpec = {
  /** Lower sorts first: among items that start the same day, and between a day's sections. */
  sectionOrder: number;
  colorToken: CalendarColorToken;
  /** Colour tokens that replace `colorToken` while the item is planned spend. */
  plannedColorTokens?: Record<CalendarPlannedState, CalendarColorToken>;
  /** When the edge and bar draw dashed: for planned spend, or for a delivery estimate. */
  dashed: "never" | "planned" | "eta";
  /** Higher takes a lane first and lists first within a day. */
  priority: CalendarKindPriority;
};

export const CALENDAR_KIND_SPECS = {
  // Google Calendar events head the day beside projects, above tasks.
  event: {
    sectionOrder: 0,
    colorToken: "domain-plan",
    dashed: "never",
    priority: { rule: "fixed", value: 60 },
  },
  project: {
    sectionOrder: 0,
    colorToken: "domain-plan",
    dashed: "never",
    priority: { rule: "fixed", value: 100 },
  },
  outing: {
    sectionOrder: 0,
    colorToken: "domain-plan",
    dashed: "never",
    priority: { rule: "fixed", value: 70 },
  },
  task: {
    sectionOrder: 1,
    colorToken: "domain-plan",
    dashed: "never",
    priority: { rule: "fixed", value: 50 },
  },
  planting: {
    sectionOrder: 2,
    colorToken: "domain-garden",
    dashed: "never",
    priority: { rule: "fixed", value: 10 },
  },
  meal: {
    sectionOrder: 3,
    colorToken: "domain-cook",
    dashed: "never",
    priority: { rule: "fixed", value: 10 },
  },
  shipment: {
    sectionOrder: 4,
    colorToken: "domain-purchases",
    dashed: "eta",
    priority: { rule: "fixed", value: 15 },
  },
  // Spending ranks largest first, below every fixed priority of 10 or more.
  expense: {
    sectionOrder: 5,
    colorToken: "domain-finance",
    plannedColorTokens: { planned: "warning", overdue: "destructive" },
    dashed: "planned",
    priority: { rule: "spend", base: 9, halfAt: 1000 },
  },
  purchase: {
    sectionOrder: 5,
    colorToken: "domain-purchases",
    dashed: "never",
    priority: { rule: "spend", base: 9, halfAt: 1000 },
  },
} as const satisfies Record<CalendarItemKind, CalendarKindSpec>;

/** The facts about one item that the table's rules read. */
export type CalendarKindFacts = {
  planned: CalendarPlannedState | null;
  /** A delivery estimate rather than a delivery. */
  eta: boolean;
  cost: number | null;
};

export type CalendarKindEvent = {
  colorToken: CalendarColorToken;
  dashed: boolean;
  priority: number;
};

/** `today` is a plain date; without one, planned spend is never overdue. */
function calendarItemFacts(item: CalendarItem, today = ""): CalendarKindFacts {
  return {
    planned:
      item.kind === "expense" && item.future
        ? today && item.startDate < today
          ? "overdue"
          : "planned"
        : null,
    eta: item.kind === "shipment" && item.stage === "eta",
    cost:
      item.kind === "expense" || item.kind === "purchase" ? item.cost : null,
  };
}

function calendarKindEvent(
  kind: CalendarItemKind,
  facts: CalendarKindFacts,
): CalendarKindEvent {
  const spec: CalendarKindSpec = CALENDAR_KIND_SPECS[kind];
  const amount = Math.abs(facts.cost ?? 0);
  return {
    colorToken:
      (facts.planned && spec.plannedColorTokens?.[facts.planned]) ||
      spec.colorToken,
    dashed:
      spec.dashed === "planned"
        ? facts.planned !== null
        : spec.dashed === "eta" && facts.eta,
    priority:
      spec.priority.rule === "fixed"
        ? spec.priority.value
        : spec.priority.base + amount / (amount + spec.priority.halfAt),
  };
}

export const calendarItemEvent = (
  item: CalendarItem,
  today = "",
): CalendarKindEvent =>
  calendarKindEvent(item.kind, calendarItemFacts(item, today));
