import type { Entity } from "@cubby/schemas/entity";
import type {
  EntityGraphEdge,
  EntityGraphNode,
} from "@cubby/schemas/entity-graph";
import { round2 } from "@cubby/shared";
import { countLabel } from "@cubby/shared/pluralize";

import { formatCurrency } from "~/lib/number-format";

import type {
  GraphNodeViewModel,
  GraphSubgraphRollup,
} from "./graph-flow-types";

export interface GraphNodeHealth {
  status: "ok" | "warning" | "critical";
  label?: string;
}

export interface GraphSpotlightSpendPredicate {
  operator: ">" | ">=" | "<" | "<=";
  amount: number;
}

export type GraphSpotlightFlag =
  | "overdue"
  | "warning"
  | "pinned"
  | "hub"
  | "root"
  | "spend";

export interface ParsedGraphSpotlightQuery {
  raw: string;
  terms: string[];
  entityKinds: string[];
  flags: GraphSpotlightFlag[];
  spendPredicates: GraphSpotlightSpendPredicate[];
}

export interface GraphSubgraphAnswer {
  headline: string;
  bullets: string[];
  matchingNodeKeys: string[];
}

const SPEND_KEYS = [
  "amount",
  "total",
  "statedTotal",
  "stated_total",
  "price",
  "cost",
  "spend",
  "expenseTotal",
  "expense_total",
  "effectivePrice",
  "effective_price",
  "totalAmount",
  "total_amount",
] as const;

const DUE_DATE_KEYS = ["dueDate", "due_date", "dueAt", "due_at"] as const;

const STATUS_KEYS = [
  "status",
  "state",
  "health",
  "stockStatus",
  "stock_status",
] as const;

const QUANTITY_KEYS = [
  "quantity",
  "qty",
  "stock",
  "remainingQuantity",
  "remaining_quantity",
] as const;

const RECENCY_KEYS = [
  "updatedAt",
  "updated_at",
  "date",
  "purchasedAt",
  "purchased_at",
  "occurredAt",
  "occurred_at",
  "createdAt",
  "created_at",
] as const;

const COMPLETED_STATUSES = new Set([
  "done",
  "completed",
  "complete",
  "closed",
  "resolved",
  "archived",
  "cancelled",
  "canceled",
  "paid",
]);

const CRITICAL_STATUSES = new Set([
  "overdue",
  "failed",
  "error",
  "critical",
  "broken",
  "expired",
]);

const BLOCKED_STATUSES = new Set([
  "blocked",
  "problem",
  "stalled",
  "at_risk",
  "at-risk",
  "issue",
  "warning",
]);

const OUT_OF_STOCK_STATUSES = new Set([
  "out",
  "out_of_stock",
  "out-of-stock",
  "empty",
  "depleted",
]);

const LOW_STOCK_STATUSES = new Set([
  "low",
  "low_stock",
  "low-stock",
  "running_low",
  "running-low",
]);

const HUB_CONNECTION_THRESHOLD = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getFieldValue(
  node: EntityGraphNode,
  keys: readonly string[],
): unknown {
  if (node.preview) {
    for (const key of keys) {
      if (key in node.preview && node.preview[key] !== undefined) {
        return node.preview[key];
      }
    }
  }
  for (const key of keys) {
    if (key in node.metadata && node.metadata[key] !== undefined) {
      return node.metadata[key];
    }
  }
  return undefined;
}

function parseMoneyValue(raw: unknown, depth = 0): number | undefined {
  if (depth > 3 || raw === null || raw === undefined) return undefined;

  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    // Strip leading currency prefix such as "$", "USD ", or "US$"
    const normalized = trimmed
      .replace(/^(?:US\$|USD|\$)\s*/i, "")
      .replace(/\s*(?:USD)$/i, "")
      .trim();
    // Require a strict positive decimal format (reject dates like 2026-01-01 or codes)
    if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(normalized)) {
      return undefined;
    }
    const parsed = Number(normalized.replaceAll(",", ""));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }

  if (isRecord(raw)) {
    if ("value" in raw) {
      const fromValue = parseMoneyValue(raw.value, depth + 1);
      if (fromValue !== undefined) return fromValue;
    }
    if ("amount" in raw) {
      const fromAmount = parseMoneyValue(raw.amount, depth + 1);
      if (fromAmount !== undefined) return fromAmount;
    }
  }

  return undefined;
}

function parseNonNegativeNumber(raw: unknown, depth = 0): number | undefined {
  if (depth > 2 || raw === null || raw === undefined) return undefined;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  if (isRecord(raw) && "value" in raw) {
    return parseNonNegativeNumber(raw.value, depth + 1);
  }
  return undefined;
}

function parseStringValue(raw: unknown, depth = 0): string | undefined {
  if (depth > 2 || raw === null || raw === undefined) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (isRecord(raw)) {
    if ("value" in raw) return parseStringValue(raw.value, depth + 1);
    if ("label" in raw) return parseStringValue(raw.label, depth + 1);
    if ("name" in raw) return parseStringValue(raw.name, depth + 1);
  }
  return undefined;
}

function parseTimestampMs(raw: unknown, depth = 0): number | undefined {
  if (depth > 2 || raw === null || raw === undefined) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw >= 1e11) return raw;
    if (raw >= 1e9) return raw * 1000;
    return undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    // Require a date-like token so plain integers or shortcodes don't parse as dates
    if (
      !/^\d{4}-\d{2}-\d{2}/.test(trimmed) &&
      !/^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(trimmed) &&
      !/[a-z]{3}\s+\d{1,2},?\s+\d{4}/i.test(trimmed)
    ) {
      return undefined;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (isRecord(raw)) {
    if ("value" in raw) return parseTimestampMs(raw.value, depth + 1);
    if ("date" in raw) return parseTimestampMs(raw.date, depth + 1);
    if ("timestamp" in raw) return parseTimestampMs(raw.timestamp, depth + 1);
  }
  return undefined;
}

function capitalizeWord(word: string): string {
  if (!word) return word;
  return word.charAt(0).toUpperCase() + word.slice(1).replaceAll(/[_-]/g, " ");
}

/**
 * Inspects `node.preview` and `node.metadata` for common money fields and
 * returns a finite positive dollar amount when found.
 */
export function extractNodeSpend(node: EntityGraphNode): number | undefined {
  if (node.preview) {
    for (const key of SPEND_KEYS) {
      if (key in node.preview) {
        const value = parseMoneyValue(node.preview[key]);
        if (value !== undefined) return value;
      }
    }
  }
  for (const key of SPEND_KEYS) {
    if (key in node.metadata) {
      const value = parseMoneyValue(node.metadata[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

/**
 * Inspects `node.preview` and `node.metadata` for overdue dates, empty/low
 * stock, or blocked/problem statuses.
 */
export function extractNodeHealth(
  node: EntityGraphNode,
  nowMs = Date.now(),
): GraphNodeHealth {
  const rawStatus = parseStringValue(getFieldValue(node, STATUS_KEYS));
  const normalizedStatus = rawStatus?.toLowerCase();

  if (normalizedStatus && CRITICAL_STATUSES.has(normalizedStatus)) {
    return {
      status: "critical",
      label: capitalizeWord(normalizedStatus),
    };
  }

  const dueMs = parseTimestampMs(getFieldValue(node, DUE_DATE_KEYS));
  const isCompleted =
    normalizedStatus !== undefined && COMPLETED_STATUSES.has(normalizedStatus);
  if (dueMs !== undefined && dueMs < nowMs && !isCompleted) {
    return {
      status: "critical",
      label: "Overdue",
    };
  }

  if (normalizedStatus && BLOCKED_STATUSES.has(normalizedStatus)) {
    return {
      status: "warning",
      label: capitalizeWord(normalizedStatus),
    };
  }

  if (normalizedStatus && OUT_OF_STOCK_STATUSES.has(normalizedStatus)) {
    return {
      status: "warning",
      label: "Out of stock",
    };
  }

  const quantity = parseNonNegativeNumber(getFieldValue(node, QUANTITY_KEYS));
  if (quantity === 0) {
    return {
      status: "warning",
      label: "Out of stock",
    };
  }

  if (normalizedStatus && LOW_STOCK_STATUSES.has(normalizedStatus)) {
    return {
      status: "warning",
      label: "Low stock",
    };
  }

  return { status: "ok" };
}

/**
 * Extracts `updatedAt`, `date`, `purchasedAt`, `createdAt`, or `occurredAt`
 * timestamps from `node.preview` or `node.metadata` as epoch milliseconds.
 */
export function extractNodeRecencyMs(
  node: EntityGraphNode,
): number | undefined {
  if (node.preview) {
    for (const key of RECENCY_KEYS) {
      if (key in node.preview) {
        const ms = parseTimestampMs(node.preview[key]);
        if (ms !== undefined) return ms;
      }
    }
  }
  for (const key of RECENCY_KEYS) {
    if (key in node.metadata) {
      const ms = parseTimestampMs(node.metadata[key]);
      if (ms !== undefined) return ms;
    }
  }
  return undefined;
}

/**
 * Aggregates node/edge counts, total spend, warning counts, and sorted
 * per-entityKind counts for the visible subgraph.
 */
export function computeSubgraphRollup(
  nodes: readonly GraphNodeViewModel[],
  edges: readonly EntityGraphEdge[],
): GraphSubgraphRollup {
  let spendTotal = 0;
  let spendNodeCount = 0;
  let warningCount = 0;
  const kindCounts = new Map<Entity, number>();

  for (const node of nodes) {
    const spend = node.spendAmount ?? extractNodeSpend(node.record);
    if (spend !== undefined && Number.isFinite(spend) && spend > 0) {
      spendTotal += spend;
      spendNodeCount++;
    }

    const healthStatus =
      node.healthStatus ?? extractNodeHealth(node.record).status;
    if (healthStatus === "warning" || healthStatus === "critical") {
      warningCount++;
    }

    const kind = node.record.entityKind;
    kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
  }

  const byEntityKind = [...kindCounts.entries()]
    .map(([entityKind, count]) => ({ entityKind, count }))
    .sort(
      (a, b) => b.count - a.count || a.entityKind.localeCompare(b.entityKind),
    );

  return {
    nodeCount: nodes.length,
    edgeCount: edges.length,
    spendTotal: round2(spendTotal),
    spendNodeCount,
    warningCount,
    byEntityKind,
  };
}

function parseFlagName(token: string): GraphSpotlightFlag | undefined {
  const normalized = token.toLowerCase();
  if (normalized === "overdue" || normalized === "critical") return "overdue";
  if (
    normalized === "warning" ||
    normalized === "warnings" ||
    normalized === "issue" ||
    normalized === "issues" ||
    normalized === "problem" ||
    normalized === "blocked"
  ) {
    return "warning";
  }
  if (normalized === "pinned" || normalized === "pin") return "pinned";
  if (normalized === "hub" || normalized === "hubs") return "hub";
  if (normalized === "root" || normalized === "focus") return "root";
  if (normalized === "spend" || normalized === "priced") return "spend";
  return undefined;
}

function parseNumericToken(value: string): number | undefined {
  const cleaned = value.replaceAll(",", "");
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

/**
 * Parses a natural-language or structured spotlight query into spend
 * predicates, entity kind filters, boolean flags, and free-text terms.
 */
export function parseGraphSpotlightQuery(
  rawQuery: string,
): ParsedGraphSpotlightQuery {
  const raw = rawQuery.trim();
  const terms: string[] = [];
  const entityKinds: string[] = [];
  const flags: GraphSpotlightFlag[] = [];
  const spendPredicates: GraphSpotlightSpendPredicate[] = [];

  if (!raw) {
    return { raw, terms, entityKinds, flags, spendPredicates };
  }

  let remainder = raw;

  // Extract natural-language spend predicates first ("over $50", "under $20", "at least $100")
  const nlSpendPatterns: Array<{
    regex: RegExp;
    operator: GraphSpotlightSpendPredicate["operator"];
  }> = [
    {
      regex:
        /\b(?:at\s+least|min(?:imum)?)\s*\$?\s*(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)/gi,
      operator: ">=",
    },
    {
      regex:
        /\b(?:at\s+most|max(?:imum)?)\s*\$?\s*(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)/gi,
      operator: "<=",
    },
    {
      regex:
        /\b(?:over|above|more\s+than|greater\s+than)\s*\$?\s*(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)/gi,
      operator: ">",
    },
    {
      regex:
        /\b(?:under|below|less\s+than)\s*\$?\s*(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)/gi,
      operator: "<",
    },
  ];

  for (const { regex, operator } of nlSpendPatterns) {
    remainder = remainder.replace(regex, (_match, amountStr: string) => {
      const amount = parseNumericToken(amountStr);
      if (amount !== undefined) {
        spendPredicates.push({ operator, amount });
      }
      return " ";
    });
  }

  // Extract symbolic spend predicates (>$100, >= 50, <$20, <=100)
  remainder = remainder.replace(
    /(>=|<=|>|<)\s*\$?\s*(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)/g,
    (_match, op: string, amountStr: string) => {
      const amount = parseNumericToken(amountStr);
      if (
        amount !== undefined &&
        (op === ">" || op === ">=" || op === "<" || op === "<=")
      ) {
        spendPredicates.push({ operator: op, amount });
      }
      return " ";
    },
  );

  // Tokenize quoted phrases and individual words
  const tokenRegex = /"([^"]+)"|(\S+)/g;
  for (const match of remainder.matchAll(tokenRegex)) {
    const quoted = match[1];
    const bare = match[2];
    const token = (quoted ?? bare ?? "").trim();
    if (!token) continue;

    if (!quoted) {
      const colonIdx = token.indexOf(":");
      if (colonIdx > 0 && colonIdx < token.length - 1) {
        const prefix = token.slice(0, colonIdx).toLowerCase();
        const value = token.slice(colonIdx + 1).toLowerCase();
        if (prefix === "type" || prefix === "kind") {
          entityKinds.push(value);
          continue;
        }
        if (prefix === "is") {
          const flag = parseFlagName(value);
          if (flag) {
            if (!flags.includes(flag)) flags.push(flag);
            continue;
          }
        }
      }
    }

    terms.push(token.toLowerCase());
  }

  return { raw, terms, entityKinds, flags, spendPredicates };
}

function collectPreviewStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 3 || value === null || value === undefined) return;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPreviewStrings(item, out, depth + 1);
    return;
  }
  if (isRecord(value)) {
    for (const v of Object.values(value)) {
      collectPreviewStrings(v, out, depth + 1);
    }
  }
}

function buildNodeSearchHaystack(node: GraphNodeViewModel): string {
  const parts: string[] = [
    node.record.label,
    node.record.entityId,
    node.record.entityKind,
    countLabel(2, node.record.entityKind),
  ];

  if (node.healthLabel) parts.push(node.healthLabel);

  for (const [key, value] of Object.entries(node.record.metadata)) {
    parts.push(key, value);
  }
  if (node.record.preview) {
    collectPreviewStrings(node.record.preview, parts);
  }
  return parts.join(" ").toLowerCase();
}

function matchesSpendPredicate(
  spend: number | undefined,
  predicate: GraphSpotlightSpendPredicate,
): boolean {
  if (spend === undefined || !Number.isFinite(spend)) return false;
  switch (predicate.operator) {
    case ">":
      return spend > predicate.amount;
    case ">=":
      return spend >= predicate.amount;
    case "<":
      return spend < predicate.amount;
    case "<=":
      return spend <= predicate.amount;
  }
}

function matchesEntityKindFilter(
  entityKind: Entity,
  filterValue: string,
): boolean {
  const normalizedKind = entityKind.toLowerCase();
  const normalizedFilter = filterValue.toLowerCase();
  if (normalizedKind === normalizedFilter) return true;
  if (normalizedKind.includes(normalizedFilter)) return true;
  const pluralKind = countLabel(2, entityKind)
    .replace(/^\d+\s+/, "")
    .toLowerCase();
  return pluralKind === normalizedFilter;
}

/**
 * Evaluates a spotlight query (structured or natural language) against a graph
 * node using multi-term AND matching.
 */
export function matchesGraphSpotlight(
  node: GraphNodeViewModel,
  query: string,
): boolean {
  const parsed = parseGraphSpotlightQuery(query);
  if (
    parsed.terms.length === 0 &&
    parsed.entityKinds.length === 0 &&
    parsed.flags.length === 0 &&
    parsed.spendPredicates.length === 0
  ) {
    return true;
  }

  if (parsed.entityKinds.length > 0) {
    const matchesKind = parsed.entityKinds.some((kindFilter) =>
      matchesEntityKindFilter(node.record.entityKind, kindFilter),
    );
    if (!matchesKind) return false;
  }

  const spend = node.spendAmount ?? extractNodeSpend(node.record);
  for (const predicate of parsed.spendPredicates) {
    if (!matchesSpendPredicate(spend, predicate)) return false;
  }

  if (parsed.flags.length > 0) {
    const computedHealth =
      node.healthStatus !== undefined
        ? { status: node.healthStatus, label: node.healthLabel }
        : extractNodeHealth(node.record);

    for (const flag of parsed.flags) {
      if (flag === "pinned" && !node.isPinned) return false;
      if (flag === "root" && !node.isRoot) return false;
      if (flag === "hub" && node.totalConnections < HUB_CONNECTION_THRESHOLD) {
        return false;
      }
      if (flag === "spend" && !(spend !== undefined && spend > 0)) {
        return false;
      }
      if (
        flag === "overdue" &&
        computedHealth.status !== "critical" &&
        !(computedHealth.label ?? "").toLowerCase().includes("overdue")
      ) {
        return false;
      }
      if (
        flag === "warning" &&
        computedHealth.status !== "warning" &&
        computedHealth.status !== "critical"
      ) {
        return false;
      }
    }
  }

  if (parsed.terms.length > 0) {
    const haystack = buildNodeSearchHaystack(node);
    for (const term of parsed.terms) {
      if (!haystack.includes(term)) return false;
    }
  }

  return true;
}

const QUESTION_STOP_WORDS = new Set([
  "show",
  "me",
  "find",
  "list",
  "what",
  "which",
  "are",
  "is",
  "the",
  "all",
  "any",
  "records",
  "record",
  "items",
  "item",
  "nodes",
  "node",
  "in",
  "on",
  "this",
  "map",
  "graph",
  "with",
  "that",
  "have",
  "has",
  "of",
  "to",
  "for",
  "a",
  "an",
]);

function stripQuestionFiller(question: string): string {
  const cleaned = question.replace(/[?!.]+$/g, "").trim();
  const parsed = parseGraphSpotlightQuery(cleaned);
  const filteredTerms = parsed.terms.filter(
    (term) => !QUESTION_STOP_WORDS.has(term),
  );

  const rebuilt: string[] = [];
  for (const kind of parsed.entityKinds) rebuilt.push(`type:${kind}`);
  for (const flag of parsed.flags) rebuilt.push(`is:${flag}`);
  for (const pred of parsed.spendPredicates) {
    rebuilt.push(`${pred.operator}${pred.amount}`);
  }
  rebuilt.push(...filteredTerms);
  return rebuilt.join(" ");
}

function formatUsd(amount: number): string {
  return formatCurrency(amount);
}

/**
 * Deterministic instant local graph intelligence engine for the "Ask this map"
 * drawer. Answers spend totals, top hubs, entity breakdowns, overdue/warning
 * checks, and filtered spotlight queries, returning `matchingNodeKeys` so
 * clicking an answer spotlights those nodes on the canvas.
 */
export function summarizeSubgraphAnswer(
  question: string,
  nodes: readonly GraphNodeViewModel[],
  edges: readonly EntityGraphEdge[],
): GraphSubgraphAnswer {
  if (nodes.length === 0) {
    return {
      headline: "This map has no visible records yet.",
      bullets: [],
      matchingNodeKeys: [],
    };
  }

  const trimmed = question.trim();
  const lower = trimmed.toLowerCase();
  const rollup = computeSubgraphRollup(nodes, edges);

  // 1. Structured or spend-filtered queries (e.g. "expenses over $50", "type:product", "is:hub")
  const cleanedQuery = stripQuestionFiller(trimmed);
  const parsedQuery = parseGraphSpotlightQuery(cleanedQuery);
  const hasStructuredFilter =
    parsedQuery.spendPredicates.length > 0 ||
    parsedQuery.entityKinds.length > 0 ||
    parsedQuery.flags.length > 0;

  if (hasStructuredFilter) {
    const matches = nodes.filter((node) =>
      matchesGraphSpotlight(node, cleanedQuery),
    );
    if (matches.length === 0) {
      return {
        headline: `No records match "${trimmed}".`,
        bullets: [
          `Visible map contains ${countLabel(rollup.nodeCount, "record")} across ${countLabel(rollup.byEntityKind.length, "type")}.`,
        ],
        matchingNodeKeys: [],
      };
    }

    const matchRollup = computeSubgraphRollup(matches, []);
    const spendSuffix =
      matchRollup.spendNodeCount > 0
        ? ` totaling ${formatUsd(matchRollup.spendTotal)}`
        : "";
    const sortedMatches = [...matches].sort((a, b) => {
      const spendA = a.spendAmount ?? extractNodeSpend(a.record) ?? 0;
      const spendB = b.spendAmount ?? extractNodeSpend(b.record) ?? 0;
      return (
        spendB - spendA ||
        b.totalConnections - a.totalConnections ||
        a.record.label.localeCompare(b.record.label)
      );
    });

    const bullets = sortedMatches.slice(0, 5).map((node) => {
      const spend = node.spendAmount ?? extractNodeSpend(node.record);
      const detail =
        spend !== undefined
          ? formatUsd(spend)
          : countLabel(node.totalConnections, "connection");
      return `${node.record.label} (${node.record.entityId}) — ${detail}`;
    });

    return {
      headline: `Found ${countLabel(matches.length, "matching record")}${spendSuffix}`,
      bullets,
      matchingNodeKeys: sortedMatches.map((node) => node.key),
    };
  }

  // 2. Overdue / health / warnings intent
  if (
    /\b(overdue|warning|warnings|health|alert|alerts|problem|problems|issue|issues|blocked|low stock|out of stock|attention)\b/.test(
      lower,
    )
  ) {
    const flagged = nodes
      .map((node) => {
        const health =
          node.healthStatus !== undefined
            ? { status: node.healthStatus, label: node.healthLabel }
            : extractNodeHealth(node.record);
        return { node, health };
      })
      .filter(
        ({ health }) =>
          health.status === "critical" || health.status === "warning",
      )
      .sort((a, b) => {
        const rankA = a.health.status === "critical" ? 0 : 1;
        const rankB = b.health.status === "critical" ? 0 : 1;
        return (
          rankA - rankB ||
          a.node.record.label.localeCompare(b.node.record.label)
        );
      });

    if (flagged.length === 0) {
      return {
        headline: `All ${countLabel(rollup.nodeCount, "record")} look healthy`,
        bullets: ["No overdue dates, blocked statuses, or low-stock warnings."],
        matchingNodeKeys: [],
      };
    }

    return {
      headline: `${countLabel(flagged.length, "record")} need attention`,
      bullets: flagged
        .slice(0, 5)
        .map(
          ({ node, health }) =>
            `${node.record.label} (${node.record.entityId}) — ${health.label ?? capitalizeWord(health.status)}`,
        ),
      matchingNodeKeys: flagged.map(({ node }) => node.key),
    };
  }

  // 3. Spend / totals intent
  if (
    /\b(spend|spent|cost|costs|total|money|expensive|price|budget|dollar|dollars)\b/.test(
      lower,
    )
  ) {
    const spendNodes = nodes
      .map((node) => ({
        node,
        spend: node.spendAmount ?? extractNodeSpend(node.record),
      }))
      .filter(
        (entry): entry is { node: GraphNodeViewModel; spend: number } =>
          entry.spend !== undefined && entry.spend > 0,
      )
      .sort(
        (a, b) =>
          b.spend - a.spend ||
          a.node.record.label.localeCompare(b.node.record.label),
      );

    if (spendNodes.length === 0) {
      return {
        headline: `No spend amounts found across ${countLabel(rollup.nodeCount, "record")}`,
        bullets: [],
        matchingNodeKeys: [],
      };
    }

    const bullets = spendNodes
      .slice(0, 5)
      .map(
        ({ node, spend }) =>
          `${node.record.label} (${node.record.entityId}) — ${formatUsd(spend)}`,
      );
    if (spendNodes.length > 5) {
      bullets.push(
        `Plus ${countLabel(spendNodes.length - 5, "more record")} with spend recorded`,
      );
    }

    return {
      headline: `${formatUsd(rollup.spendTotal)} across ${countLabel(spendNodes.length, "record")}`,
      bullets,
      matchingNodeKeys: spendNodes.map(({ node }) => node.key),
    };
  }

  // 4. Top hubs / most connected intent
  if (
    /\b(hub|hubs|connected|connections|central|busiest|links|edges|degree)\b/.test(
      lower,
    )
  ) {
    const byConnections = [...nodes].sort(
      (a, b) =>
        b.totalConnections - a.totalConnections ||
        a.record.label.localeCompare(b.record.label),
    );
    const hubs = byConnections.filter(
      (node) => node.totalConnections >= HUB_CONNECTION_THRESHOLD,
    );
    const featured = hubs.length > 0 ? hubs : byConnections.slice(0, 5);
    const top = featured[0];

    return {
      headline: top
        ? `Most connected: ${top.record.label} (${countLabel(top.totalConnections, "connection")})`
        : "No connections found on this map",
      bullets: featured
        .slice(0, 5)
        .map(
          (node) =>
            `${node.record.label} (${node.record.entityId}) — ${countLabel(node.totalConnections, "connection")}`,
        ),
      matchingNodeKeys: featured.map((node) => node.key),
    };
  }

  // 5. Breakdown / summary / empty query intent
  const isSummaryIntent =
    trimmed.length === 0 ||
    /\b(breakdown|summary|overview|kinds|types|categories|how many|count|explain|describe)\b/.test(
      lower,
    );

  if (isSummaryIntent || parsedQuery.terms.length === 0) {
    const bullets = rollup.byEntityKind
      .slice(0, 5)
      .map((entry) => countLabel(entry.count, entry.entityKind));
    if (rollup.spendNodeCount > 0) {
      bullets.push(
        `${formatUsd(rollup.spendTotal)} total spend across ${countLabel(rollup.spendNodeCount, "record")}`,
      );
    }
    if (rollup.warningCount > 0) {
      bullets.push(
        `${countLabel(rollup.warningCount, "record")} with health warnings`,
      );
    }

    return {
      headline: `${countLabel(rollup.nodeCount, "record")} and ${countLabel(rollup.edgeCount, "connection")} across ${countLabel(rollup.byEntityKind.length, "type")}`,
      bullets,
      matchingNodeKeys: nodes.map((node) => node.key),
    };
  }

  // 6. Free-text spotlight fallback
  const matches = nodes.filter((node) =>
    matchesGraphSpotlight(node, cleanedQuery),
  );
  if (matches.length > 0) {
    return {
      headline: `${countLabel(matches.length, "record")} match "${trimmed}"`,
      bullets: matches.slice(0, 5).map((node) => {
        const spend = node.spendAmount ?? extractNodeSpend(node.record);
        return spend !== undefined
          ? `${node.record.label} (${node.record.entityId}) — ${formatUsd(spend)}`
          : `${node.record.label} (${node.record.entityId})`;
      }),
      matchingNodeKeys: matches.map((node) => node.key),
    };
  }

  return {
    headline: `No records matched "${trimmed}"`,
    bullets: rollup.byEntityKind
      .slice(0, 4)
      .map((entry) => countLabel(entry.count, entry.entityKind)),
    matchingNodeKeys: [],
  };
}
