import type { HistoryOrder } from "./order-history.ts";
import {
  evidencePage,
  type EvidenceAccess,
  type EvidenceKind,
} from "./page-evidence.ts";
import type { ExtensionState } from "./state.ts";

export type OrderGap = {
  orderId: string;
  products: string[];
  shipment: boolean;
  return: boolean;
  gift_card: boolean;
  review: boolean;
};

// A missing tracking link alone is not evidence of a package (e.g. store pickup).
export function needsLinks(
  order: HistoryOrder,
  gap: OrderGap | undefined,
  access: EvidenceAccess | undefined,
) {
  if (!gap) return false;
  return (["shipment", "return"] as const).some(
    (kind) =>
      access?.[kind] &&
      gap[kind] &&
      (kind === "return" || order.hasPackage) &&
      !order.links.some((link) => {
        const page = evidencePage(link);
        return page?.kind === kind && page.orderId === order.orderId;
      }),
  );
}

type Job = { kind: EvidenceKind; url: string; ids: string[] };

// Navigation targets come from this browser, never from a server-provided URL.
// One page can fill several orders (shared ASIN, gift activity).
export function planEvidence(
  orders: HistoryOrder[],
  gaps: OrderGap[],
  state: ExtensionState,
) {
  const jobs = new Map<string, Job>();
  const access = state.approvals.amazon;
  const statuses: Record<string, string> = {};
  for (const order of orders) {
    const id = order.orderId;
    const gap = gaps.find((g) => g.orderId === id);
    if (!gap || (order.kind === "Whole Foods" && !access?.wholeFoods)) continue;
    // Ownership holds never reach this planner. A tender under review does
    // not prevent a verified product or package from supplying other facts.
    if (gap.review) statuses[id] = "Review";
    const localProducts = new Set(order.products);
    for (const record of state.captures) {
      if (
        record.orderId === id &&
        record.kind === order.kind &&
        record.outcome !== "refused" &&
        record.outcome !== "failed"
      ) {
        for (const asin of record.products ?? []) localProducts.add(asin);
      }
    }
    const add = (url: string) => {
      const page = evidencePage(url);
      if (
        !page ||
        !access?.evidence?.[page.kind] ||
        (page.kind === "product" && !localProducts.has(page.asin))
      )
        return;
      const job = jobs.get(url) ?? {
        kind: page.kind,
        url,
        ids: [] as string[],
      };
      if (!job.ids.includes(id)) job.ids.push(id);
      jobs.set(url, job);
      if (!gap.review) statuses[id] = "Pending";
    };
    for (const link of order.links) {
      const page = evidencePage(link);
      if (
        !page ||
        (page.kind !== "shipment" && page.kind !== "return") ||
        !gap[page.kind] ||
        page.orderId !== id
      )
        continue;
      const target = new URL(link);
      target.searchParams.delete("ref");
      target.hash = "";
      add(target.href);
    }
    if (gap.gift_card) add("https://www.amazon.com/gc/balance");
    for (const asin of gap.products)
      if (/^[A-Z0-9]{10}$/u.test(asin))
        add("https://www.amazon.com/dp/" + asin);
    if (!statuses[id])
      statuses[id] =
        (access?.evidence?.product && gap.products.length) ||
        (access?.evidence?.gift_card && gap.gift_card) ||
        (access?.evidence?.return && gap.return) ||
        (access?.evidence?.shipment && gap.shipment && order.hasPackage)
          ? "Partial"
          : "Complete";
  }
  // Give each approved kind a turn before taking another page of the same kind.
  // Keep order within a kind and apply the tab budget after cooldown checks.
  const rounds: Job[][] = [];
  const counts = new Map<EvidenceKind, number>();
  for (const job of jobs.values()) {
    const index = counts.get(job.kind) ?? 0;
    (rounds[index] ??= []).push(job);
    counts.set(job.kind, index + 1);
  }
  return {
    jobs: rounds.flat(),
    statuses,
  };
}

export function summarizeChecks(states: Record<string, string>) {
  const values = Object.values(states);
  const complete = values.filter((v) => v === "Complete").length;
  const enriching = values.filter((v) => v === "Enriching").length;
  const review = values.filter(
    (v) => v === "Review" || v === "Payment needs review",
  ).length;
  const waiting = values.length - complete - review - enriching;
  return {
    message: [
      values.length + " checked",
      complete + " complete",
      enriching && enriching + " enriching",
      waiting && waiting + " pending",
      review && review + (review === 1 ? " needs review" : " need review"),
    ]
      .filter(Boolean)
      .join(" · "),
    badge: waiting || review ? "!" : "✓",
  };
}
