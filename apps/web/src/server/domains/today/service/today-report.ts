import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { GROUP_ANSWER_FIELD } from "@cubby/schemas/kernel/stage";
import type { SuggestionListRow } from "@cubby/schemas/suggestion-list";
import type { workQueueOutSchema } from "@cubby/schemas/work-queue";
import { z } from "zod";

import {
  todayKind,
  todayTier,
  type TodayKind,
  type TodayNeedsYouOutput,
  type TodayRow,
  type TodayTier,
  type todayNeedsYouInput,
} from "~/contracts/today.contract";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { emailNeedsYouSources } from "~/server/domains/work/service/member-holds";
import { readWorkQueue } from "~/server/domains/work/service/work-queue-read";
import { listSuggestionPage } from "~/server/generic/suggestions/repo/suggestion-list";
import { workReadTransaction } from "~/server/generic/work-queue/repo/work-read-transaction";
import { jsonCursor } from "~/server/lib/json-cursor";

type WorkRow = z.output<typeof workQueueOutSchema>["items"][number];
type TodayInput = z.output<typeof todayNeedsYouInput>;

/**
 * Per-source caps: one page of each source plus its count. The work queue
 * reads at its page maximum; its per-kind counts cover the rows read when the
 * member's Review view holds more.
 */
const CAP = { work: 100, clusters: 100, suggestions: 100 };

/** Work queue reasons with a dedicated Today kind; the rest are Member holds. */
const WORK_KINDS = {
  settlement_reference: "statement_match",
  settlement_mismatch: "statement_match",
  settlement_party_conflict: "statement_match",
  settlement_tender_conflict: "statement_match",
  purchasesNotReconciling: "statement_match",
  // Private diagnostics, routed to the member who owns every referenced record.
  duplicateFinancialTransactionSourceRefs: "duplicate_claim",
  duplicateFinancialAccountSourceAliases: "duplicate_claim",
} as const satisfies Record<string, TodayKind>;
type WorkKind = (typeof WORK_KINDS)[keyof typeof WORK_KINDS];
const workKindOf = (key: string): WorkKind | undefined =>
  Object.entries(WORK_KINDS).find(([reason]) => reason === key)?.[1];
const TIER = {
  statement_match: "money",
  transfer_pair: "money",
  duplicate_claim: "money",
  product_merge: "other",
  suggestion: "other",
  member_hold: "other",
} as const satisfies Record<TodayKind, TodayTier>;
/** Money and identity reviews open their existing editor; never one key. */
const REVIEW_ACTIONS: TodayRow["actions"] = ["edit", "open", "skip"];

const recordOpen = (id: string): TodayRow["open"] => ({ to: `/${id}` });
const dayStart = (day: string) => `${day}T00:00:00.000Z`;

const fieldLabel = (entity: ShortcodeEntity, field: string) =>
  entityFieldModels[entity].fields.find((model) => model.key === field)
    ?.label ?? field;

const show = (value: unknown): string => {
  if (value === null || value === undefined || value === "") return "(empty)";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
};

function summaryText(row: SuggestionListRow): string {
  const text = row.summary
    .map((part) => {
      switch (part.kind) {
        case "text":
          return part.text;
        case "record":
          return part.ref.id;
        case "field":
          return fieldLabel(part.entity, part.field);
        case "value":
          return show(part.value);
        case "amount":
          return formatCurrency(part.amount);
        case "date":
          return part.date;
      }
    })
    .join("")
    .trim();
  return text || `${row.family} suggestion for ${row.record.id}`;
}

function suggestionRow(row: SuggestionListRow): TodayRow {
  const subject = {
    entity: row.record.entity,
    id: row.record.id,
    label: row.record.id,
  };
  const verbs = new Set(
    row.actions.filter((action) => !action.ownerOnly).map(({ verb }) => verb),
  );
  const open = recordOpen(row.record.id);
  const base = {
    since: row.createdAt,
    subject,
    title: summaryText(row),
    open,
  };
  switch (row.family) {
    case "field": {
      const accept = verbs.has("accept");
      return {
        ...base,
        id: `suggestion:${row.suggestionId}`,
        kind: "suggestion",
        tier: TIER.suggestion,
        title: `Review ${fieldLabel(row.record.entity, row.evidence.field)}`,
        detail: `on ${row.record.id}`,
        effect: accept
          ? [
              `${fieldLabel(row.record.entity, row.evidence.field)}: ${show(row.evidence.currentValue)} → ${show(row.evidence.suggestedValue)}`,
            ]
          : [],
        actions: [
          ...(accept ? (["accept"] as const) : []),
          ...(verbs.has("reject") || verbs.has("dismiss")
            ? (["reject"] as const)
            : []),
          ...REVIEW_ACTIONS,
        ],
        source: {
          suggestionId: row.suggestionId,
          fingerprint: row.fingerprint,
        },
      };
    }
    case "recommendation":
      return {
        ...base,
        id: `suggestion:${row.suggestionId}`,
        kind: "suggestion",
        tier: TIER.suggestion,
        detail: row.other ? `${row.record.id} ↔ ${row.other.id}` : null,
        effect: [],
        actions: [
          ...(verbs.has("reject") || verbs.has("dismiss")
            ? (["reject"] as const)
            : []),
          ...REVIEW_ACTIONS,
        ],
        source: {
          suggestionId: row.suggestionId,
          fingerprint: row.fingerprint,
        },
      };
    case "transfer_pair":
      return {
        ...base,
        id: `transfer_pair:${row.suggestionId}`,
        kind: "transfer_pair",
        tier: TIER.transfer_pair,
        detail: row.other ? `${row.record.id} ↔ ${row.other.id}` : null,
        effect: [],
        actions: REVIEW_ACTIONS,
        source: { transferPairKey: row.suggestionId },
      };
    case "product_pair":
      return {
        ...base,
        id: `product_merge:${row.suggestionId}`,
        kind: "product_merge",
        tier: TIER.product_merge,
        detail: row.other ? `${row.record.id} ↔ ${row.other.id}` : null,
        effect: [],
        actions: REVIEW_ACTIONS,
        source: { mergeKey: row.suggestionId },
      };
  }
}

function workRow(
  row: WorkRow,
  kind: WorkKind,
  reason: string,
): TodayRow | null {
  const since = row.cause?.since ?? (row.date ? dayStart(row.date) : null);
  if (!since) return null;
  const subject =
    row.entity && row.id
      ? { entity: row.entity, id: row.id, label: row.name }
      : null;
  const base = {
    kind,
    tier: TIER[kind],
    since,
    subject,
    title: row.name,
    detail: row.reason || null,
    effect: [],
    actions: REVIEW_ACTIONS,
  };
  if (kind === "duplicate_claim")
    return {
      ...base,
      id: `duplicate_claim:${row.key}`,
      open: { to: "/work/queue", search: { reason: [reason] } },
      source: { mergeKey: row.key },
    };
  if (!row.id) return null;
  const source =
    row.entity === "purchase"
      ? { purchaseId: row.id }
      : row.entity === "financialTransaction"
        ? { financialTransactionId: row.id }
        : null;
  if (!source) return null;
  return { ...base, id: `${kind}:${row.id}`, open: recordOpen(row.id), source };
}

const sortKey = (row: Pick<TodayRow, "tier" | "since" | "id">) =>
  [todayTier.options.indexOf(row.tier), row.since, row.id] as const;

type SortRow = Pick<TodayRow, "tier" | "since" | "id">;

function compareRows(a: SortRow, b: SortRow): number {
  const [at, as, ai] = sortKey(a);
  const [bt, bs, bi] = sortKey(b);
  if (at !== bt) return at - bt;
  const byTime = Date.parse(as) - Date.parse(bs);
  if (byTime !== 0) return byTime;
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

const todayCursor = jsonCursor(
  z.tuple([
    z.number().int().min(0),
    z.iso.datetime({ offset: true }),
    z.string().min(1),
  ]),
  { prefix: "today:", invalid: "Unknown Today cursor" },
);

function decodeCursor(cursor: string): Pick<TodayRow, "tier" | "since" | "id"> {
  const [tier, since, id] = todayCursor.decode(cursor);
  const tierName = todayTier.options[tier];
  if (!tierName) throw new Error("Unknown Today cursor");
  return { tier: tierName, since, id };
}

/**
 * Order, count and page the assembled rows: money first, then oldest `since`, ties
 * on id. Counts cover every kind before the kind filter; the cursor is the
 * last row's sort key, so a page stays stable while earlier rows resolve.
 */
function pageTodayRows(
  rows: readonly TodayRow[],
  counts: Record<TodayKind, number>,
  input: TodayInput,
  generatedAt: string,
): TodayNeedsYouOutput {
  const unique = [...rows].sort(compareRows);
  const kinds = input.kind ? new Set(input.kind) : null;
  const filtered = kinds ? unique.filter((row) => kinds.has(row.kind)) : unique;
  const after = input.cursor ? decodeCursor(input.cursor) : null;
  const start = after
    ? filtered.findIndex((row) => compareRows(row, after) > 0)
    : 0;
  const remaining = start < 0 ? [] : filtered.slice(start);
  const page = remaining.slice(0, input.limit);
  const total = kinds
    ? [...kinds].reduce((sum, kind) => sum + counts[kind], 0)
    : Object.values(counts).reduce((sum, count) => sum + count, 0);
  return {
    rows: page,
    counts,
    total,
    nextCursor:
      remaining.length > page.length && page.length
        ? todayCursor.encode([...sortKey(page[page.length - 1]!)])
        : null,
    generatedAt,
  };
}

type TodayRead = {
  db: Database;
  memberPartyId: LedgerPartyId | null;
  input: TodayInput;
  now?: Date;
};

/** Today's holds share the kernel cluster read and the owning domain actions. */
export function readTodayNeedsYou(
  args: TodayRead,
): Promise<TodayNeedsYouOutput> {
  return workReadTransaction(args.db, (db) => readTodayRows({ ...args, db }));
}

async function readTodayRows({
  db,
  memberPartyId,
  input,
  now = new Date(),
}: TodayRead): Promise<TodayNeedsYouOutput> {
  const generatedAt = now.toISOString();
  const work = await readWorkQueue(db, {
    input: {
      view: "human",
      executor: "human",
      reason: Object.keys(WORK_KINDS),
      pageSize: CAP.work,
    },
    summaryOnly: true,
    memberPartyId,
    memberOnly: true,
  });
  const reviewingSuggestions = input.kind?.includes("suggestion") ?? false;
  const suggestions = await listSuggestionPage(
    db,
    {
      status: "pending",
      limit: CAP.suggestions,
    },
    { reviewOptional: reviewingSuggestions },
  );

  const rows: TodayRow[] = [];
  const counts = z
    .record(todayKind, z.number())
    .parse(Object.fromEntries(todayKind.options.map((kind) => [kind, 0])));
  const seen = new Set<string>();
  // One row per id: a record failing two checks of one kind is one decision.
  const add = (row: TodayRow) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    rows.push(row);
    counts[row.kind] += 1;
  };

  for (const row of work.items) {
    const reason = row.reasonKeys.find((key) => workKindOf(key));
    const kind = reason ? workKindOf(reason) : undefined;
    if (reason && kind) {
      const mapped = workRow(row, kind, reason);
      if (mapped) add(mapped);
    }
  }

  const kernel = await import("~/server/kernel/api");
  const clusters = await kernel.needsYou(db, {
    limit: CAP.clusters,
    memberPartyId,
    ...(await emailNeedsYouSources(db, memberPartyId)),
  });
  for (const item of clusters.items)
    add({
      id: `member_hold:${item.cluster.key}`,
      kind: "member_hold",
      tier: TIER.member_hold,
      since: item.since,
      subject: {
        entity: item.entity,
        id: item.shortcode,
        label: item.shortcode,
      },
      title: item.firstGap,
      detail:
        item.cluster.count > 1
          ? `${item.cluster.count} records: ${item.cluster.sample.join(", ")}`
          : null,
      effect: [],
      actions: REVIEW_ACTIONS,
      open:
        item.holdKind === "paid_spend" ||
        item.actions.some(({ field }) => field === GROUP_ANSWER_FIELD)
          ? { to: "/work", search: { cluster: item.cluster.key } }
          : recordOpen(item.shortcode),
      source: { cluster: item.cluster.key },
    });
  counts.member_hold = clusters.clusterCount;

  for (const suggestion of suggestions.items) {
    if (
      suggestion.family === "field" ||
      suggestion.family === "recommendation"
    ) {
      if (reviewingSuggestions) add(suggestionRow(suggestion));
    } else if (
      suggestion.actions.some(
        ({ verb }) => verb === "accept" || verb === "dismiss",
      )
    ) {
      add(suggestionRow(suggestion));
    }
  }
  return pageTodayRows(rows, counts, input, generatedAt);
}
