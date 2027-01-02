import type { Entity } from "@cubby/schemas/entity";
import type {
  EntityGraphEdge,
  EntityGraphNode,
} from "@cubby/schemas/entity-graph";
import { round2 } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { entityLabel, entityPluralLabel } from "~/entity/entity-identity";
import { householdLocalDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";

import type {
  GraphNodeViewModel,
  GraphSubgraphRollup,
} from "./graph-flow-types";

interface GraphNodeHealth {
  status: "ok" | "warning" | "critical";
  label?: string;
}

interface GraphSpotlightSpendPredicate {
  operator: ">" | ">=" | "<" | "<=";
  amount: number;
}

type GraphSpotlightFlag =
  | "overdue"
  | "critical"
  | "warning"
  | "pinned"
  | "hub"
  | "root"
  | "spend"
  | "priced";

interface ParsedGraphSpotlightQuery {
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

function firstParsedField<T>(
  node: EntityGraphNode,
  keys: readonly string[],
  parse: (raw: unknown, key: string) => T | undefined,
): T | undefined {
  for (const fields of [node.preview, node.metadata]) {
    if (!fields) continue;
    for (const key of keys) {
      const value = parse(fields[key], key);
      if (value !== undefined) return value;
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

/** Graph previews expose the ledger cost in signed dollars. */
export function extractNodeSpend(node: EntityGraphNode): number | undefined {
  const cost = node.preview?.cost;
  return node.entityKind === "expense" &&
    typeof cost === "number" &&
    Number.isFinite(cost)
    ? cost
    : undefined;
}

function getNodePrice(node: EntityGraphNode): number | undefined {
  const price = firstParsedField(
    node,
    ["price", "effectivePrice", "effective_price"],
    (raw) => parseNonNegativeNumber(raw),
  );
  return price !== undefined && price > 0 ? price : undefined;
}

function normalizedNodeStatus(node: EntityGraphNode): string | undefined {
  return firstParsedField(node, STATUS_KEYS, (raw) =>
    parseStringValue(raw)?.toLowerCase(),
  );
}

function isOverdue(
  node: EntityGraphNode,
  status = normalizedNodeStatus(node),
  nowMs = Date.now(),
): boolean {
  if (status === "overdue") return true;
  if (status && COMPLETED_STATUSES.has(status)) return false;
  return (
    firstParsedField(node, DUE_DATE_KEYS, (raw, key) => {
      const date = parseStringValue(raw);
      const instant = parseTimestampMs(raw);
      if (instant === undefined) return undefined;
      if (
        (key === "dueDate" || key === "due_date") &&
        date &&
        /^\d{4}-\d{2}-\d{2}$/.test(date)
      ) {
        return date < householdLocalDate(new Date(nowMs));
      }
      return instant < nowMs;
    }) ?? false
  );
}

/**
 * Inspects `node.preview` and `node.metadata` for overdue dates, empty/low
 * stock, or blocked/problem statuses.
 */
export function extractNodeHealth(
  node: EntityGraphNode,
  nowMs = Date.now(),
): GraphNodeHealth {
  const normalizedStatus = normalizedNodeStatus(node);

  if (normalizedStatus && CRITICAL_STATUSES.has(normalizedStatus)) {
    return {
      status: "critical",
      label: capitalizeWord(normalizedStatus),
    };
  }

  if (isOverdue(node, normalizedStatus, nowMs)) {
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

  const quantity = firstParsedField(node, QUANTITY_KEYS, (raw) =>
    parseNonNegativeNumber(raw),
  );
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
  return firstParsedField(node, RECENCY_KEYS, (raw) => parseTimestampMs(raw));
}

export function countGraphEntityKinds(kinds: Iterable<Entity>) {
  const counts = new Map<Entity, number>();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts]
    .map(([entityKind, count]) => ({ entityKind, count }))
    .sort(
      (a, b) => b.count - a.count || a.entityKind.localeCompare(b.entityKind),
    );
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
  const expenseIds = new Set<string>();
  let warningCount = 0;

  for (const node of nodes) {
    const spend = extractNodeSpend(node.record);
    if (spend !== undefined && !expenseIds.has(node.record.entityId)) {
      spendTotal += spend;
      expenseIds.add(node.record.entityId);
    }

    const healthStatus = nodeHealth(node).status;
    if (healthStatus === "warning" || healthStatus === "critical") {
      warningCount++;
    }
  }

  const byEntityKind = countGraphEntityKinds(
    nodes.map((node) => node.record.entityKind),
  );

  return {
    nodeCount: nodes.length,
    edgeCount: edges.length,
    spendTotal: round2(spendTotal),
    spendNodeCount: expenseIds.size,
    warningCount,
    byEntityKind,
  };
}

function parseFlagName(normalized: string): GraphSpotlightFlag | undefined {
  if (normalized === "overdue" || normalized === "critical") return normalized;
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
  if (normalized === "spend" || normalized === "priced") return normalized;
  return undefined;
}

function parseNumericToken(value: string): number | undefined {
  const cleaned = value.replaceAll(",", "");
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

const SPEND_AMOUNT_PATTERN = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)`;
const NL_SPEND_PATTERN_SPECS: ReadonlyArray<{
  source: string;
  operator: GraphSpotlightSpendPredicate["operator"];
}> = [
  {
    source: String.raw`\b(?:at\s+least|min(?:imum)?)\s*\$?\s*${SPEND_AMOUNT_PATTERN}`,
    operator: ">=",
  },
  {
    source: String.raw`\b(?:at\s+most|max(?:imum)?)\s*\$?\s*${SPEND_AMOUNT_PATTERN}`,
    operator: "<=",
  },
  {
    source: String.raw`\b(?:over|above|more\s+than|greater\s+than)\s*\$?\s*${SPEND_AMOUNT_PATTERN}`,
    operator: ">",
  },
  {
    source: String.raw`\b(?:under|below|less\s+than)\s*\$?\s*${SPEND_AMOUNT_PATTERN}`,
    operator: "<",
  },
];
const SYMBOLIC_SPEND_SOURCE = String.raw`(>=|<=|>|<)\s*\$?\s*${SPEND_AMOUNT_PATTERN}`;

function stripSpendPredicatesFromSegment(
  segment: string,
  spendPredicates: GraphSpotlightSpendPredicate[],
): string {
  let remainder = segment;
  for (const { source, operator } of NL_SPEND_PATTERN_SPECS) {
    remainder = remainder.replace(
      new RegExp(source, "gi"),
      (_match, amountStr: string) => {
        const amount = parseNumericToken(amountStr);
        if (amount !== undefined) spendPredicates.push({ operator, amount });
        return " ";
      },
    );
  }
  return remainder.replace(
    new RegExp(SYMBOLIC_SPEND_SOURCE, "g"),
    (
      _match,
      operator: GraphSpotlightSpendPredicate["operator"],
      amountStr: string,
    ) => {
      const amount = parseNumericToken(amountStr);
      if (amount !== undefined) spendPredicates.push({ operator, amount });
      return " ";
    },
  );
}

function classifyStructuredToken(
  token: string,
  entityKinds: string[],
  flags: GraphSpotlightFlag[],
): boolean {
  const colonIdx = token.indexOf(":");
  if (colonIdx <= 0 || colonIdx >= token.length - 1) return false;
  const prefix = token.slice(0, colonIdx).toLowerCase();
  const value = token.slice(colonIdx + 1).toLowerCase();
  if (prefix === "type" || prefix === "kind") {
    entityKinds.push(value);
    return true;
  }
  if (prefix === "is") {
    const flag = parseFlagName(value);
    if (flag) {
      if (!flags.includes(flag)) flags.push(flag);
      return true;
    }
  }
  return false;
}

/**
 * Parses a natural-language or structured spotlight query into spend
 * predicates, entity kind filters, boolean flags, and free-text terms.
 */
function parseGraphSpotlightQuery(
  rawQuery: string,
  omitQuestionFiller = false,
): ParsedGraphSpotlightQuery {
  const raw = rawQuery.trim();
  const terms: string[] = [];
  const entityKinds: string[] = [];
  const flags: GraphSpotlightFlag[] = [];
  const spendPredicates: GraphSpotlightSpendPredicate[] = [];

  if (!raw) {
    return { terms, entityKinds, flags, spendPredicates };
  }

  const remainder = raw
    .split(/("[^"]+")/g)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : stripSpendPredicatesFromSegment(part, spendPredicates),
    )
    .join("");

  // Tokenize quoted phrases and individual words
  for (const match of remainder.matchAll(/"([^"]+)"|(\S+)/g)) {
    const quoted = match[1];
    const token = (quoted ?? match[2] ?? "").trim();
    if (!token) continue;
    if (!quoted && classifyStructuredToken(token, entityKinds, flags)) continue;

    const normalized = token.toLowerCase();
    if (quoted || !omitQuestionFiller || !QUESTION_STOP_WORDS.has(normalized)) {
      terms.push(normalized);
    }
  }

  return { terms, entityKinds, flags, spendPredicates };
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

function entityKindCountLabel(count: number, entityKind: Entity): string {
  const label =
    count === 1
      ? entityLabel(entityKind).toLowerCase()
      : entityPluralLabel(entityKind).toLowerCase();
  return `${count} ${label}`;
}

function buildNodeSearchHaystack(node: GraphNodeViewModel): string {
  const parts: string[] = [
    node.record.label,
    node.record.entityId,
    node.record.entityKind,
    entityLabel(node.record.entityKind),
    entityPluralLabel(node.record.entityKind),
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
  if (normalizedKind.includes(filterValue)) return true;
  if (entityLabel(entityKind).toLowerCase().includes(filterValue)) return true;
  if (entityPluralLabel(entityKind).toLowerCase().includes(filterValue))
    return true;
  const pluralKind = countLabel(2, entityKind)
    .replace(/^\d+\s+/, "")
    .toLowerCase();
  return pluralKind === filterValue;
}

/**
 * Evaluates a spotlight query (structured or natural language) against a graph
 * node using multi-term AND matching.
 */
export function compileGraphSpotlight(query: string) {
  const parsed = parseGraphSpotlightQuery(query);
  return (node: GraphNodeViewModel) => matchesParsedSpotlight(node, parsed);
}

function nodeHealth(node: GraphNodeViewModel): GraphNodeHealth {
  return node.healthStatus
    ? { status: node.healthStatus, label: node.healthLabel }
    : extractNodeHealth(node.record);
}

function matchesParsedSpotlight(
  node: GraphNodeViewModel,
  parsed: ParsedGraphSpotlightQuery,
): boolean {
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

  const spend = extractNodeSpend(node.record);
  for (const predicate of parsed.spendPredicates) {
    if (!matchesSpendPredicate(spend, predicate)) return false;
  }

  if (parsed.flags.length > 0) {
    const computedHealth = nodeHealth(node);
    for (const flag of parsed.flags) {
      if (flag === "pinned" && !node.isPinned) return false;
      if (flag === "root" && !node.isRoot) return false;
      if (flag === "hub" && node.totalConnections < HUB_CONNECTION_THRESHOLD) {
        return false;
      }
      if (flag === "spend" && spend === undefined) return false;
      if (flag === "priced" && getNodePrice(node.record) === undefined) {
        return false;
      }
      if (flag === "overdue" && !isOverdue(node.record)) return false;
      if (flag === "critical" && computedHealth.status !== "critical")
        return false;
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

function compareOptionalSpend(
  a: number | undefined,
  b: number | undefined,
): number {
  if (a !== undefined && b !== undefined) return b - a;
  if (a !== undefined) return -1;
  if (b !== undefined) return 1;
  return 0;
}

function answerStructuredSubgraphQuery(
  trimmed: string,
  nodes: readonly GraphNodeViewModel[],
  rollup: ReturnType<typeof computeSubgraphRollup>,
  matchesQuestion: (node: GraphNodeViewModel) => boolean,
): GraphSubgraphAnswer {
  const matches = nodes.filter(matchesQuestion);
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
      ? ` totaling ${formatCurrency(matchRollup.spendTotal)}`
      : "";
  const sortedMatches = matches
    .map((node) => ({ node, spend: extractNodeSpend(node.record) }))
    .sort(
      (a, b) =>
        compareOptionalSpend(a.spend, b.spend) ||
        b.node.totalConnections - a.node.totalConnections ||
        a.node.record.label.localeCompare(b.node.record.label),
    );

  const bullets = sortedMatches.slice(0, 5).map(({ node, spend }) => {
    const detail =
      spend !== undefined
        ? formatCurrency(spend)
        : countLabel(node.totalConnections, "connection");
    return `${node.record.label} (${node.record.entityId}) — ${detail}`;
  });

  return {
    headline: `Found ${countLabel(matches.length, "matching record")}${spendSuffix}`,
    bullets,
    matchingNodeKeys: sortedMatches.map(({ node }) => node.key),
  };
}

function answerHealthSubgraphQuery(
  lower: string,
  nodes: readonly GraphNodeViewModel[],
  rollup: ReturnType<typeof computeSubgraphRollup>,
): GraphSubgraphAnswer {
  const overdue = /\boverdue\b/.test(lower);
  const outOfStock = /\bout of stock\b/.test(lower);
  const lowStock = /\blow stock\b/.test(lower);
  const blocked = /\bblocked\b/.test(lower);
  const specific = overdue || outOfStock || lowStock || blocked;
  const flagged = nodes
    .map((node) => ({ node, health: nodeHealth(node) }))
    .filter(({ node, health }) => {
      if (!specific) return health.status !== "ok";
      return (
        (overdue && isOverdue(node.record)) ||
        (outOfStock && health.label === "Out of stock") ||
        (lowStock && health.label === "Low stock") ||
        (blocked && normalizedNodeStatus(node.record) === "blocked")
      );
    })
    .sort((a, b) => {
      const rankA = a.health.status === "critical" ? 0 : 1;
      const rankB = b.health.status === "critical" ? 0 : 1;
      return (
        rankA - rankB || a.node.record.label.localeCompare(b.node.record.label)
      );
    });

  if (flagged.length === 0) {
    return {
      headline: specific
        ? "No records match that health condition"
        : `All ${countLabel(rollup.nodeCount, "record")} look healthy`,
      bullets: [],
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

function answerPriceSubgraphQuery(
  nodes: readonly GraphNodeViewModel[],
): GraphSubgraphAnswer {
  const priced = nodes.flatMap((node) => {
    const price = getNodePrice(node.record);
    return price === undefined ? [] : [{ node, price }];
  });
  return {
    headline: priced.length
      ? `Prices for ${countLabel(priced.length, "record")}`
      : "No prices found",
    bullets: priced
      .slice(0, 5)
      .map(
        ({ node, price }) =>
          `${node.record.label} (${node.record.entityId}) — ${formatCurrency(price)}`,
      ),
    matchingNodeKeys: priced.map(({ node }) => node.key),
  };
}

function answerSpendSubgraphQuery(
  nodes: readonly GraphNodeViewModel[],
  rollup: ReturnType<typeof computeSubgraphRollup>,
): GraphSubgraphAnswer {
  const spendNodes = nodes
    .map((node) => ({
      node,
      spend: extractNodeSpend(node.record),
    }))
    .filter(
      (entry): entry is { node: GraphNodeViewModel; spend: number } =>
        entry.spend !== undefined,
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
        `${node.record.label} (${node.record.entityId}) — ${formatCurrency(spend)}`,
    );
  if (spendNodes.length > 5) {
    bullets.push(
      `Plus ${countLabel(spendNodes.length - 5, "more record")} with spend recorded`,
    );
  }

  return {
    headline: `${formatCurrency(rollup.spendTotal)} across ${countLabel(spendNodes.length, "record")}`,
    bullets,
    matchingNodeKeys: spendNodes.map(({ node }) => node.key),
  };
}

function answerHubsSubgraphQuery(
  nodes: readonly GraphNodeViewModel[],
): GraphSubgraphAnswer {
  const byConnections = nodes
    .filter((node) => node.totalConnections > 0)
    .sort(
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

function answerSummarySubgraphQuery(
  nodes: readonly GraphNodeViewModel[],
  rollup: ReturnType<typeof computeSubgraphRollup>,
): GraphSubgraphAnswer {
  const bullets = rollup.byEntityKind
    .slice(0, 5)
    .map((entry) => entityKindCountLabel(entry.count, entry.entityKind));
  if (rollup.spendNodeCount > 0) {
    bullets.push(
      `${formatCurrency(rollup.spendTotal)} total spend across ${countLabel(rollup.spendNodeCount, "record")}`,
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

function answerFallbackSubgraphQuery(
  trimmed: string,
  nodes: readonly GraphNodeViewModel[],
  rollup: ReturnType<typeof computeSubgraphRollup>,
  matchesQuestion: (node: GraphNodeViewModel) => boolean,
): GraphSubgraphAnswer {
  const matches = nodes.filter(matchesQuestion);
  if (matches.length > 0) {
    return {
      headline: `${countLabel(matches.length, "record")} match "${trimmed}"`,
      bullets: matches.slice(0, 5).map((node) => {
        const spend = extractNodeSpend(node.record);
        return spend !== undefined
          ? `${node.record.label} (${node.record.entityId}) — ${formatCurrency(spend)}`
          : `${node.record.label} (${node.record.entityId})`;
      }),
      matchingNodeKeys: matches.map((node) => node.key),
    };
  }

  return {
    headline: `No records matched "${trimmed}"`,
    bullets: rollup.byEntityKind
      .slice(0, 4)
      .map((entry) => entityKindCountLabel(entry.count, entry.entityKind)),
    matchingNodeKeys: [],
  };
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
  const lower = trimmed.replace(/"[^"]+"/g, " ").toLowerCase();
  const rollup = computeSubgraphRollup(nodes, edges);

  const parsedQuery = parseGraphSpotlightQuery(
    trimmed.replace(/[?!.]+$/g, ""),
    true,
  );
  const matchesQuestion = (node: GraphNodeViewModel) =>
    matchesParsedSpotlight(node, parsedQuery);
  const hasStructuredFilter =
    parsedQuery.spendPredicates.length > 0 ||
    parsedQuery.entityKinds.length > 0 ||
    parsedQuery.flags.length > 0;

  if (hasStructuredFilter) {
    return answerStructuredSubgraphQuery(
      trimmed,
      nodes,
      rollup,
      matchesQuestion,
    );
  }
  if (
    /\b(overdue|warning|warnings|health|alert|alerts|problem|problems|issue|issues|blocked|low stock|out of stock|attention)\b/.test(
      lower,
    )
  ) {
    return answerHealthSubgraphQuery(lower, nodes, rollup);
  }
  if (/\bprices?\b/.test(lower) && !/\b(?:spend|spent)\b/.test(lower)) {
    return answerPriceSubgraphQuery(nodes);
  }
  if (
    /\b(spend|spent|cost|costs|total|money|expensive|budget|dollar|dollars)\b/.test(
      lower,
    )
  ) {
    return answerSpendSubgraphQuery(nodes, rollup);
  }
  if (
    /\b(hub|hubs|connected|connections|central|busiest|links|edges|degree)\b/.test(
      lower,
    )
  ) {
    return answerHubsSubgraphQuery(nodes);
  }
  const isSummaryIntent =
    trimmed.length === 0 ||
    /\b(breakdown|summary|overview|kinds|types|categories|how many|count|explain|describe)\b/.test(
      lower,
    );
  if (isSummaryIntent || parsedQuery.terms.length === 0) {
    return answerSummarySubgraphQuery(nodes, rollup);
  }
  return answerFallbackSubgraphQuery(trimmed, nodes, rollup, matchesQuestion);
}
