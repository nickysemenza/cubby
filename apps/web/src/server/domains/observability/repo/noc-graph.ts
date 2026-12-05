import type { ExecutionMetrics } from "@cubby/schemas/ai";
import type { CalendarFeedInspection } from "@cubby/schemas/calendar";
import type {
  NocTopologyData,
  NocTopologyInput,
} from "@cubby/schemas/observability";
import type { ScheduledJobs } from "@cubby/schemas/scheduled-jobs";

import { formatInstant } from "~/lib/date-format";

import type { readNocEvidence } from "./noc-evidence";
import type { shopTimeline } from "./sources";

type Node = NocTopologyData["nodes"][number];
type Edge = NocTopologyData["edges"][number];
type Stage = NocTopologyData["stages"][number];
type Reading = {
  value: number | string;
  scope: string;
  deltaLabel?: string;
  verdict?: Node["verdict"];
  counts?: Partial<Node["meter"]>;
  quality?: { done: number; total: number; label: string };
  facts?: Record<string, string | number>;
  breakdown?: Node["breakdown"];
  scheduledJobs?: ScheduledJobs;
  /** Operational signals, most urgent first; empty entries are skipped. */
  signals?: readonly (string | null)[];
  /** The selected vendor's name, on readings scoped to that vendor. */
  slice?: string;
};
const fmt = (value: number | string) =>
  typeof value === "number" ? value.toLocaleString("en-US") : value;
/** `6 unlinked`, or nothing when there is none. */
const tally = (count: number, label: string) =>
  count > 0 ? fmt(count) + " " + label : null;
/** `29% disregarded`, or nothing when the share rounds to zero. */
const share = (part: number, total: number, label: string) => {
  const pct = total ? Math.round((100 * part) / total) : 0;
  return pct > 0 ? pct + "% " + label : null;
};
const source = "/system/sources";
const pipeline = "/system/pipelines";
const quality = "/system/quality";
const infra = "/system/infra";
const work = "/work";
const runs = "/system/runs";

const stages: Stage[] = [
  { id: "sources", title: "Sources" },
  { id: "runtime", title: "Workers, Queues & Schedules" },
  { id: "pipelines", title: "Pipelines & Runs" },
  { id: "entities", title: "Canonical Entities & ExternalIds" },
  { id: "projections", title: "Downstream Projections" },
];
type Definition = [Node["stageId"], string, string, Node["domain"], string];
// Rows run in bands so related flows stay horizontal: mail on top, then Shop,
// bank and enrichment, then photos and household upkeep. This order has the
// fewest edge crossings that keeps mail in the top row.
const registry = {
  gmail: [
    "sources",
    "Gmail + inbox@",
    "Retained messages received",
    "purchases",
    source,
  ],
  shop: ["sources", "Shop MCP DO", "Retained Shop orders", "purchases", source],
  bank: [
    "sources",
    "Bank & Monarch",
    "Allocated bank transactions",
    "finance",
    source,
  ],
  media: [
    "sources",
    "Photos & Media R2",
    "Uploaded images and documents",
    "house",
    source,
  ],
  cron: ["runtime", "Cron & Schedules", "Registered jobs", "system", pipeline],
  ai: ["runtime", "AI Funding Ladder", "Observed AI calls", "system", infra],
  queue: [
    "runtime",
    "Queues & Kernel",
    "Queue and continuation wakes",
    "system",
    pipeline,
  ],
  mailImport: [
    "pipelines",
    "Mail Discovery & Import",
    "Messages with accepted evidence",
    "purchases",
    source,
  ],
  shopSync: [
    "pipelines",
    "Shop Sync",
    "Orders linked to a purchase",
    "purchases",
    pipeline,
  ],
  enrichment: [
    "pipelines",
    "Enrichment & Photos",
    "Ready photo vectors",
    "pantry",
    quality,
  ],
  maintenance: [
    "pipelines",
    "Maintenance & Reconcile",
    "Running runs",
    "system",
    runs,
  ],
  messages: [
    "entities",
    "Email & ShopOrder",
    "Source records",
    "purchases",
    source,
  ],
  purchases: [
    "entities",
    "Purchase & Expense",
    "Recorded purchases",
    "finance",
    source,
  ],
  products: [
    "entities",
    "Product & EntityExternalId",
    "Products",
    "pantry",
    quality,
  ],
  household: [
    "entities",
    "Household",
    "Inventory, recipes, plantings and projects",
    "house",
    quality,
  ],
  attention: [
    "projections",
    "Needs You & MCP",
    "Actionable record holds",
    "system",
    work,
  ],
  spending: [
    "projections",
    "Spending & Cash Flow",
    "Purchases with bank allocations",
    "finance",
    source,
  ],
  search: [
    "projections",
    "Search, Vectors & PDF",
    "Current text vectors",
    "system",
    source,
  ],
  calendar: [
    "projections",
    "CalDAV & Reminders DO",
    "Published reminders",
    "plan",
    infra,
  ],
} as const satisfies Record<string, Definition>;
type NodeId = keyof typeof registry;

function makeNode(id: NodeId, reading: Reading): Node {
  const [stageId, title, subtitle, domain, drillLink] = registry[id];
  const counts = {
    done: 0,
    active: 0,
    warn: 0,
    err: 0,
    drop: 0,
    ...reading.counts,
  };
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const pct = (n: number) => (total ? (100 * n) / total : 0);
  const meter = {
    done: pct(counts.done),
    active: pct(counts.active),
    warn: pct(counts.warn),
    err: pct(counts.err),
    drop: pct(counts.drop),
  };
  const q = reading.quality;
  const completenessPct =
    q && q.total ? Math.round((1000 * q.done) / q.total) / 10 : null;
  const qualityMetric =
    completenessPct !== null && q
      ? fmt(completenessPct) + "% " + q.label
      : q
        ? "No eligible records"
        : "Unassessed";
  // Stalled is never inferred from counts: retained failures and parked items
  // are history, so only a reading that sees a stuck Run or broken feed says so.
  const verdict =
    reading.verdict ??
    (counts.err || counts.warn
      ? "waiting"
      : counts.active
        ? "progressing"
        : "healthy");
  const signals = (reading.signals ?? []).filter((tag) => tag !== null);
  return {
    id,
    stageId,
    title,
    subtitle,
    domain,
    drillLink,
    verdict,
    primaryMetric: fmt(reading.value),
    deltaLabel: reading.deltaLabel ?? reading.scope,
    qualityMetric,
    completenessPct,
    meter,
    tags: [...signals, ...(reading.slice ? [reading.slice] : [])].slice(0, 2),
    healthTags: [verdict],
    qualityTags: q ? [q.label] : [],
    facts: Object.entries(reading.facts ?? {}).map(([label, value]) => ({
      label,
      value: fmt(value),
    })),
    breakdown:
      reading.breakdown ??
      Object.entries(counts)
        .filter(([, v]) => v > 0)
        .map(([label, value]) => ({ label, value: fmt(value) })),
    ...(reading.scheduledJobs ? { scheduledJobs: reading.scheduledJobs } : {}),
  };
}

type Inputs = {
  evidence: Awaited<ReturnType<typeof readNocEvidence>>;
  shop: Awaited<ReturnType<typeof shopTimeline>>;
  schedule: ScheduledJobs;
  metrics: Omit<ExecutionMetrics, "fundingPausedRuns">;
  funding: { runs: number; work: number };
  calendar: CalendarFeedInspection | null;
  input: NocTopologyInput;
};
export function buildNocGraph({
  evidence: e,
  shop,
  schedule,
  metrics,
  funding,
  calendar,
  input,
}: Inputs) {
  const { mail, media } = e;
  const scope = [
    input.vendorId ? "Vendor" : "Household",
    input.window === "all" ? "all time" : input.window,
  ].join(" · ");
  const runtime = "Household · current";
  const day = "Household · 24h";
  const live = input.vendorId ? "Vendor · current" : runtime;
  const slice = input.vendorId
    ? (e.availableVendors.find((v) => v.shortcode === input.vendorId)?.name ??
      "Vendor slice")
    : undefined;
  const period =
    input.window === "all" ? "all time" : "last " + (input.window ?? "7d");
  const current = (value: number, label: string) => ({
    value,
    scope,
    facts: { [label]: value },
    ...(slice ? { slice } : {}),
  });
  const mailQuality = {
    done: mail.linked,
    total: mail.known,
    label: "purchase-linked",
  };
  const shopQuality = {
    done: e.linkedOrders,
    total: e.orders,
    label: "purchase-linked",
  };
  const idQuality = {
    done: e.identifiedProducts,
    total: e.products,
    label: "identified",
  };
  const bankQuality = {
    done: e.fundedPurchases,
    total: e.purchases,
    label: "bank-backed",
  };
  const photoTotal =
    media.photoVectorsReady +
    media.photoVectorsPending +
    media.photoVectorsBackingOff +
    media.photoVectorsParked;
  const photoCounts = {
    done: media.photoVectorsReady,
    active: media.photoVectorsPending,
    warn: media.photoVectorsBackingOff,
    err: media.photoVectorsParked,
  };
  const calls = metrics.asks.reduce((n, r) => n + r.calls, 0);
  const limited = metrics.asks.reduce((n, r) => n + r.rateLimited, 0);
  const queueWakes = metrics.wakes
    .filter((row) => row.source !== "cron")
    .reduce((n, r) => n + r.count, 0);
  const quietHeldJobs = schedule.jobs.filter(
    (j) => j.outcome === "waiting" && j.waitCause === "quiet_hours",
  ).length;
  const unfinished = schedule.jobs.filter(
    (j) => j.outcome === "running",
  ).length;
  const failures = schedule.jobs.filter((j) => j.outcome === "failed").length;
  // A failed discovery job is a broken mailbox cursor; failed messages are not.
  const discoveryFailed = schedule.jobs.some(
    (j) => j.key === "mailbox-discovery" && j.outcome === "failed",
  );
  const shopRetry = shop.activeRetryAt
    ? "429 until " + formatInstant(shop.activeRetryAt, "clock")
    : tally(shop.totalUpstream429s, "429s");
  const unlinkedOrders = e.orders - e.linkedOrders;
  const contentions = metrics.laneContention.reduce((n, r) => n + r.count, 0);
  const next = schedule.jobs
    .filter((j) => j.nextRunAt !== null)
    .sort((a, b) => a.nextRunAt!.localeCompare(b.nextRunAt!))[0];
  const nextScheduledLabel = next?.nextRunAt
    ? next.label + " · " + formatInstant(next.nextRunAt, "monthDayTime") + " PT"
    : "No scheduled start";
  const textTotal =
    media.textVectorsReady + media.textVectorsStale + media.textVectorsMissing;
  const cal = calendar?.caldav;
  const readings: Record<NodeId, Reading> = {
    gmail: {
      ...current(mail.known, "Received"),
      deltaLabel: "received · " + period,
      verdict: discoveryFailed
        ? "stalled"
        : mail.pending
          ? "progressing"
          : "healthy",
      signals: [
        tally(mail.pending, "pending"),
        share(mail.disregarded, mail.known, "disregarded"),
      ],
      counts: { done: mail.kept, err: mail.failed, drop: mail.dropped },
      quality: mailQuality,
      facts: {
        Related: mail.related,
        Disregarded: mail.disregarded,
        Pending: mail.pending,
      },
    },
    shop: {
      ...current(e.orders, "Orders"),
      deltaLabel: fmt(e.linkedOrders) + " purchase-linked",
      quality: shopQuality,
      counts: { done: e.linkedOrders, active: unlinkedOrders },
      signals: [tally(unlinkedOrders, "unlinked"), shopRetry],
      facts: {
        "Household connected members": shop.connectedMembers,
        "Household upstream 429s": shop.totalUpstream429s,
      },
    },
    bank: {
      ...current(e.transactions, "Distinct allocated transactions"),
      quality: bankQuality,
      counts: { done: e.fundedPurchases },
      facts: { "Bank-backed purchases": e.fundedPurchases },
    },
    media: {
      ...current(media.totalImages, "Uploaded"),
      counts: photoCounts,
      signals: [tally(media.photoVectorsPending, "vectors pending")],
      facts: {
        PDFs: media.pdfTotal,
        "Ready photo vectors": media.photoVectorsReady,
      },
    },
    cron: {
      value: schedule.jobs.length,
      scope: runtime,
      scheduledJobs: schedule,
      deltaLabel: fmt(unfinished) + " running",
      verdict: failures ? "stalled" : undefined,
      signals: [
        tally(failures, "failed"),
        tally(unfinished, "active"),
        tally(quietHeldJobs, "quiet-held"),
      ],
      counts: {
        done: schedule.jobs.filter((j) => j.outcome === "done").length,
        active: unfinished,
        warn: schedule.jobs.filter((j) => j.outcome === "waiting").length,
        err: failures,
      },
      facts: {
        "Next job": nextScheduledLabel,
        "Jobs held for quiet hours": quietHeldJobs,
      },
    },
    queue: {
      value: queueWakes,
      scope: day,
      counts: { active: queueWakes },
      signals: [tally(contentions, "contentions")],
      facts: { "Lane contentions": contentions },
      breakdown: metrics.laneContention.map((r) => ({
        label: r.lane,
        value: fmt(r.count),
      })),
    },
    ai: {
      value: calls,
      scope: day,
      verdict:
        funding.runs + funding.work
          ? "held"
          : calls
            ? "progressing"
            : "waiting",
      counts: { done: Math.max(0, calls - limited), warn: limited },
      signals: [
        tally(limited, "429s"),
        tally(funding.runs + funding.work, "funding-paused"),
      ],
      facts: {
        "Funding-paused runs": funding.runs,
        "Funding-paused work": funding.work,
      },
      breakdown: metrics.asks.map((r) => ({
        label: [r.feature, r.rung, r.tier].join(" · "),
        value: fmt(r.calls),
      })),
    },
    mailImport: {
      ...current(mail.accepted, "Accepted"),
      quality: mailQuality,
      counts: { done: mail.kept, err: mail.failed, drop: mail.dropped },
      verdict: mail.pending
        ? "progressing"
        : mail.failed
          ? "waiting"
          : "healthy",
      signals: [
        tally(mail.failed, "failed"),
        tally(mail.previewSkipped, "preview-skipped"),
      ],
      facts: {
        "Preview ready": mail.previewReady,
        "Preview skipped": mail.previewSkipped,
        "Purchase-linked": mail.linked,
      },
    },
    shopSync: {
      ...current(e.linkedOrders, "Linked"),
      quality: shopQuality,
      counts: { done: e.linkedOrders, active: unlinkedOrders },
      verdict: shop.activeRetryAt ? "held" : undefined,
      signals: [
        tally(unlinkedOrders, "unlinked"),
        shopRetry ?? tally(shop.totalLocalDeferrals, "deferred"),
      ],
      facts: {
        "Household retry": shop.activeRetryAt ?? "None",
        "Household local deferrals": shop.totalLocalDeferrals,
      },
    },
    enrichment: {
      ...current(media.photoVectorsReady, "Ready vectors"),
      quality: {
        done: media.photoVectorsReady,
        total: photoTotal,
        label: "photo vectors ready",
      },
      counts: photoCounts,
      signals: [
        tally(media.photoVectorsParked, "parked"),
        tally(media.photoVectorsBackingOff, "backing off"),
      ],
    },
    maintenance: {
      value: e.activeRuns,
      scope: live,
      counts: { active: e.activeRuns - e.stalledRuns, err: e.stalledRuns },
      verdict: e.stalledRuns ? "stalled" : undefined,
      signals: [
        tally(e.stalledRuns, "stalled"),
        tally(e.activeRuns - e.stalledRuns, "active"),
      ],
      facts: {
        "Stalled runs": e.stalledRuns,
        "Last household maintenance":
          schedule.maintenance?.status ?? "No retained run",
      },
    },
    messages: {
      ...current(mail.known + e.orders, "Source records"),
      signals: [tally(mail.unsettled, "unsettled")],
      facts: { Emails: mail.known, "Shop orders": e.orders },
    },
    purchases: {
      ...current(e.purchases, "Recorded purchases"),
      deltaLabel: "recorded · " + period,
      quality: bankQuality,
      facts: {
        Expenses: e.expenses,
        "Bank-backed purchases": e.fundedPurchases,
      },
    },
    products: {
      ...current(e.products, "Products"),
      quality: idQuality,
      signals: [tally(e.products - e.identifiedProducts, "unidentified")],
      facts: {
        "External IDs": e.externalIds,
        "Identified products": e.identifiedProducts,
      },
    },
    household: current(e.household, "Household records"),
    search: {
      ...current(media.textVectorsReady, "Current text vectors"),
      quality: {
        done: media.textVectorsReady,
        total: textTotal,
        label: "text vectors current",
      },
      counts: {
        done: media.textVectorsReady,
        active: media.textVectorsMissing,
        warn: media.textVectorsStale,
      },
      signals: [
        tally(media.textVectorsStale, "stale"),
        tally(media.textVectorsMissing, "missing"),
      ],
      facts: {
        "Photo vectors": media.photoVectorsReady,
        "PDFs with Markdown": media.pdfMarkdownCached,
      },
    },
    calendar: {
      value: cal ? cal.counts.reminders : "Unavailable",
      scope: runtime,
      verdict: cal?.uncertainWrites.length
        ? "needs_you"
        : cal?.refreshFailedAt
          ? "stalled"
          : !cal?.ready || calendar?.dirty
            ? "waiting"
            : "healthy",
      signals: [
        tally(cal?.uncertainWrites.length ?? 0, "uncertain writes"),
        cal?.refreshFailedAt
          ? "refresh failed"
          : calendar?.dirty
            ? "republish pending"
            : null,
      ],
      facts: cal
        ? {
            "Published tasks": cal.counts.tasks,
            "Uncertain writes": cal.uncertainWrites.length,
            "Snapshot revision": calendar?.snapshot?.revision ?? "None",
          }
        : {},
    },
    spending: {
      ...current(e.fundedPurchases, "Bank-backed purchases"),
      quality: bankQuality,
      counts: {
        done: e.fundedPurchases,
        warn: e.purchases - e.fundedPurchases,
      },
      signals: [tally(e.purchases - e.fundedPurchases, "unbacked")],
    },
    attention: {
      ...current(e.needsYouCount, "Actionable holds"),
      verdict: e.needsYouCount ? "needs_you" : "healthy",
      counts: { warn: e.needsYouCount },
      signals: [tally(e.openQualityChecks, "open checks")],
      facts: { "Open quality checks": e.openQualityChecks },
    },
  };
  // SAFETY: NodeId is the key union of this module's closed registry.
  const nodes = (Object.keys(registry) as NodeId[]).map((id) =>
    makeNode(id, readings[id]),
  );
  function edge(
    from: NodeId,
    to: NodeId,
    label: string,
    volume: number,
    proofClass: string | null = null,
  ): Edge {
    return {
      id: from + "-" + to,
      source: from,
      target: to,
      label,
      volume,
      active: volume > 0,
      proofClass,
      funnel: null,
      dropReasons: [],
    };
  }
  const mailEdge = edge(
    "gmail",
    "mailImport",
    "Received messages",
    mail.known,
    "email",
  );
  mailEdge.funnel = {
    kept: mail.kept,
    disregarded: mail.dropped,
    failed: mail.failed,
  };
  mailEdge.dropReasons = [
    { reason: "Classified unrelated", count: mail.dropped, link: source },
    { reason: "Import failed", count: mail.failed, link: source },
  ].filter((reason) => reason.count > 0);
  const edges = [
    mailEdge,
    edge(
      "gmail",
      "cron",
      "Messages in the discovery window",
      mail.known,
      "email",
    ),
    edge("shop", "cron", "Orders in the sync window", e.orders, "shop_order"),
    edge(
      "media",
      "queue",
      "Photo vectors pending",
      media.photoVectorsPending,
      "image",
    ),
    edge("shop", "shopSync", "Shop order evidence", e.orders, "shop_order"),
    edge(
      "bank",
      "purchases",
      "Allocated transactions",
      e.transactions,
      "bank_statement",
    ),
    edge("media", "enrichment", "Uploaded media", media.totalImages, "image"),
    edge(
      "cron",
      "mailImport",
      "Gmail discovery jobs",
      schedule.jobs.filter((j) => j.key === "mailbox-discovery").length,
    ),
    edge(
      "cron",
      "shopSync",
      "Shop sync jobs",
      schedule.jobs.filter((j) => j.key === "shop-sync").length,
    ),
    edge("queue", "maintenance", "Running runs", e.activeRuns),
    edge("ai", "enrichment", "Photo vector backlog", media.photoVectorsPending),
    edge("mailImport", "messages", "Retained emails", mail.known, "email"),
    edge(
      "mailImport",
      "purchases",
      "Purchase-linked messages",
      mail.linked,
      "email",
    ),
    edge(
      "shopSync",
      "messages",
      "Retained Shop orders",
      e.orders,
      "shop_order",
    ),
    edge(
      "shopSync",
      "purchases",
      "Purchase-linked orders",
      e.linkedOrders,
      "shop_order",
    ),
    edge(
      "enrichment",
      "products",
      "Identified products",
      e.identifiedProducts,
      "external_id",
    ),
    edge("maintenance", "household", "Household records in scope", e.household),
    edge(
      "products",
      "search",
      "Product external IDs",
      e.externalIds,
      "external_id",
    ),
    edge(
      "messages",
      "attention",
      "Unsettled messages",
      mail.unsettled,
      "email",
    ),
    edge(
      "household",
      "calendar",
      "Published household tasks",
      cal?.counts.tasks ?? 0,
    ),
    edge(
      "purchases",
      "spending",
      "Purchases with bank evidence",
      e.fundedPurchases,
      "bank_statement",
    ),
  ];
  return {
    stages,
    nodes,
    edges,
    summary: {
      activeRuns: e.activeRuns,
      stalledRuns: e.stalledRuns,
      needsYouCount: e.needsYouCount,
      openQualityChecks: e.openQualityChecks,
      upstream429Count: shop.totalUpstream429s,
      quietHeldCount: e.quietHeldCount,
      nextScheduledLabel,
    },
  };
}
