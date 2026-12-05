import { vendorShortcode } from "@cubby/schemas/identifiers";
import type {
  NocTopology,
  NocTopologyData,
} from "@cubby/schemas/observability";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { NocCanvas, type NocSelection } from "./noc-canvas";
import type { NocLens, NocNode, NocWindow } from "./noc-model";

const meta: NocTopology["meta"] = {
  computedAt: "2026-03-02T18:00:00.000Z",
  fromCache: false,
  nightMode: false,
  quietHoursActive: false,
  quietHoursUntil: null,
  window: "7d",
  vendorId: null,
};

function node(
  id: string,
  stageId: NocNode["stageId"],
  title: string,
  verdict: NocNode["verdict"],
  extra: Partial<NocNode> = {},
): NocNode {
  return {
    id,
    stageId,
    title,
    subtitle: `${title} subtitle`,
    domain: "system",
    verdict,
    primaryMetric: "12",
    deltaLabel: "+2 this week",
    qualityMetric: `${title} 80% complete`,
    completenessPct: 80,
    meter: { done: 80, active: 10, warn: 10, err: 0, drop: 0 },
    tags: ["system"],
    healthTags: [verdict],
    qualityTags: ["identity"],
    facts: [{ label: "Retained", value: "12" }],
    breakdown: [{ label: "done", value: "10" }],
    drillLink: "/system/pipelines",
    ...extra,
  };
}

const edge = (
  id: string,
  source: string,
  target: string,
  volume: number,
  extra: Partial<NocTopologyData["edges"][number]> = {},
): NocTopologyData["edges"][number] => ({
  id,
  source,
  target,
  volume,
  active: false,
  label: "records",
  funnel: null,
  dropReasons: [],
  proofClass: null,
  ...extra,
});

const data: NocTopologyData = {
  neonState: "awake",
  availableVendors: [
    {
      shortcode: vendorShortcode.parse("VEN-2345"),
      name: "Example Grocer",
      emailCount: 12,
      purchaseCount: 4,
    },
  ],
  stages: [
    { id: "sources", title: "Sources" },
    { id: "runtime", title: "Workers, Queues & Schedules" },
    { id: "pipelines", title: "Pipelines & Runs" },
    { id: "entities", title: "Canonical Entities & ExternalIds" },
    { id: "projections", title: "Downstream Projections" },
  ],
  nodes: [
    node("gmail", "sources", "Example Mail", "healthy", {
      domain: "purchases",
    }),
    node("bank", "sources", "Example Bank", "healthy", { domain: "finance" }),
    node("cron", "runtime", "Example Schedules", "waiting", {
      scheduledJobs: {
        observedAt: "2026-03-02T18:00:00.000Z",
        timeZone: "America/Los_Angeles",
        quietHours: { active: false, startHour: 23, endHour: 7, endsAt: null },
        lastMailCheck: null,
        nextTickAt: "2026-03-02T19:00:00.000Z",
        maintenance: null,
        jobs: [
          {
            key: "example-sweep",
            label: "Example sweep",
            description: "A synthetic job.",
            cadence: "hourly",
            carrier: "pass",
            schedule: "Hourly 07:00–22:00 PT",
            quietHoursGated: true,
            passName: null,
            outcome: "done",
            lastStartedAt: null,
            lastDoneAt: null,
            lastDurationMs: null,
            durationHistoryMs: [],
            availableAt: null,
            waitCause: null,
            attempts: null,
            lastError: null,
            nextRunAt: null,
          },
        ],
      },
    }),
    node("mailImport", "pipelines", "Example Import", "stalled", {
      domain: "purchases",
    }),
    node("shopSync", "pipelines", "Example Sync", "healthy"),
    node("purchases", "entities", "Example Purchases", "healthy", {
      domain: "finance",
    }),
    node("attention", "projections", "Example Attention", "needs_you"),
    node("calendar", "projections", "Example Calendar", "healthy", {
      domain: "plan",
    }),
  ],
  edges: [
    edge("gmail-import", "gmail", "mailImport", 64, {
      active: true,
      funnel: { kept: 44, disregarded: 18, failed: 2 },
      dropReasons: [
        { reason: "Example newsletter", count: 18, link: "/system/sources" },
      ],
      proofClass: "email",
    }),
    edge("cron-import", "cron", "mailImport", 3),
    edge("import-purchases", "mailImport", "purchases", 44),
    edge("purchases-attention", "purchases", "attention", 5),
    edge("bank-purchases", "bank", "purchases", 20),
    edge("sync-calendar", "shopSync", "calendar", 2),
  ],
  neonTimeline: Array.from({ length: 24 }, (_, hour) => ({
    hourPacific: hour,
    wakes: hour === 3 ? 1 : hour >= 7 && hour < 23 ? 2 : 0,
    maxAcquireMs: 120,
    quietHour: hour >= 23 || hour < 7,
    quietNoProgressClaims: 0,
    unexpectedQuietWake: hour === 3,
  })),
  neonTimelineObserved: true,
  providerGates: [],
  summary: {
    activeRuns: 0,
    stalledRuns: 1,
    needsYouCount: 1,
    openQualityChecks: 2,
    upstream429Count: 0,
    quietHeldCount: 0,
    nextScheduledLabel: "Next tick 19:00 PT",
  },
};

function Harness({ topology }: { topology: NocTopology }) {
  const [lens, setLens] = useState<NocLens>("flow");
  const [timeWindow, setTimeWindow] = useState<NocWindow>("7d");
  const [vendor, setVendor] = useState<string | undefined>();
  const [selection, setSelection] = useState<NocSelection>({});
  return (
    <div style={{ height: 800, display: "flex" }}>
      <NocCanvas
        topology={topology}
        lens={lens}
        onLensChange={setLens}
        window={timeWindow}
        onWindowChange={setTimeWindow}
        vendor={vendor}
        onVendorChange={setVendor}
        selection={selection}
        onSelectionChange={setSelection}
        refreshing={false}
        onRefresh={() => {}}
      />
    </div>
  );
}

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => harness.dispose());

const card = (id: string) => {
  const element = document.querySelector<HTMLElement>(
    `[data-noc-node="${id}"]`,
  );
  if (!element) throw new Error(`No card for ${id}`);
  return element;
};

it("pins five stages, switches lenses, isolates lineage and inspects nodes and flows", async () => {
  render(<Harness topology={{ meta, data }} />, { wrapper: harness.wrapper });

  expect(document.querySelectorAll("[data-noc-stage]")).toHaveLength(5);
  expect(document.querySelectorAll("[data-noc-node]")).toHaveLength(8);
  expect(screen.getByText("Downstream Projections")).toBeTruthy();
  const before =
    card("gmail").closest<HTMLElement>(".react-flow__node")?.style.transform;

  // Health lens: healthy nodes recede, stalled and needs-you stay in contrast.
  fireEvent.keyDown(window, { key: "2" });
  expect(card("gmail").dataset.emphasis).toBe("dim");
  expect(card("mailImport").dataset.emphasis).toBe("full");
  expect(card("attention").dataset.emphasis).toBe("full");
  // Quality lens swaps the headline figure and keeps every node pinned.
  fireEvent.keyDown(window, { key: "3" });
  expect(
    within(card("gmail")).getByText("Example Mail 80% complete"),
  ).toBeTruthy();
  expect(
    card("gmail").closest<HTMLElement>(".react-flow__node")?.style.transform,
  ).toBe(before);
  fireEvent.keyDown(window, { key: "1" });

  // Selecting the stalled import and pressing I isolates its lineage.
  fireEvent.click(card("mailImport"));
  const inspector = await screen.findByRole("heading", {
    name: "Example Import",
  });
  expect(inspector).toBeTruthy();
  fireEvent.keyDown(window, { key: "i" });
  expect(card("gmail").dataset.emphasis).toBe("full");
  expect(card("cron").dataset.emphasis).toBe("full");
  expect(card("attention").dataset.emphasis).toBe("full");
  expect(card("bank").dataset.emphasis).toBe("faint");
  expect(card("calendar").dataset.emphasis).toBe("faint");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(card("bank").dataset.emphasis).toBe("full");

  // The cron node carries the embedded schedule.
  fireEvent.click(card("cron"));
  expect(await screen.findByText("Example sweep")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Scheduled jobs" })).toBeTruthy();

  // A flow's split-funnel pill opens its drop reasons.
  fireEvent.click(
    screen.getByRole("button", {
      name: "Inspect flow 64 · 69% kept · 28% drop",
    }),
  );
  expect(await screen.findByText("Example newsletter")).toBeTruthy();
  expect(
    document.querySelector('[data-noc-inspector="edge"]')?.textContent,
  ).toContain("Example Mail");

  // The 24h strip flags the unexpected quiet-hour wake.
  const flagged = document.querySelectorAll('[data-unexpected="true"]');
  expect(flagged).toHaveLength(1);
  expect(flagged[0]?.textContent).toContain("unexpected quiet-hour wake");
  expect(screen.getByText(/1 unexpected/)).toBeTruthy();
});

it("explains a cold night when no snapshot is retained", () => {
  render(
    <Harness
      topology={{
        meta: {
          ...meta,
          nightMode: true,
          quietHoursActive: true,
          fromCache: true,
          computedAt: null,
        },
        data: null,
      }}
    />,
    { wrapper: harness.wrapper },
  );
  expect(screen.getByText("Night cache empty")).toBeTruthy();
  expect(screen.getByText(/Neon sleeps 23:00–07:00 PT/)).toBeTruthy();
  expect(screen.getByText("Neon: Sleeping")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: /Refresh/ }).hasAttribute("disabled"),
  ).toBe(true);
  expect(document.querySelector("[data-noc-node]")).toBeNull();
});

it("flags blocked provider gates with a live countdown in the toolbar", () => {
  const blockedUntil = new Date(Date.now() + 5 * 60_000).toISOString();
  const gate = (status: "rate_limited" | "disconnected", key: string) => ({
    gateKey: key,
    provider: "shop" as const,
    label: `Shop · ${key}`,
    connected: status !== "disconnected",
    status,
    blockedUntil: status === "rate_limited" ? blockedUntil : null,
    streak: 2,
    upstream429Count: 2,
    localDeferralCount: 0,
    lastErrorDetail: null,
    waitingRunCount: 1,
    updatedAt: null,
  });
  render(
    <Harness
      topology={{
        meta,
        data: {
          ...data,
          providerGates: [
            gate("rate_limited", "one"),
            gate("disconnected", "two"),
          ],
        },
      }}
    />,
    { wrapper: harness.wrapper },
  );
  // Disconnected is not "blocked": only the rate-limited gate counts.
  const pill = screen.getByText(/^1 gate blocked · \+[45] min/);
  expect(pill.getAttribute("title")).toContain("Shop · one");
  expect(pill.getAttribute("title")).not.toContain("Shop · two");
});
