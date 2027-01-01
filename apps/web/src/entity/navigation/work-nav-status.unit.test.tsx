import type { BackgroundWork } from "@cubby/schemas/background-work";
import { dashboardLocalCounts } from "@cubby/schemas/dashboard";
import type { WorkStatus } from "@cubby/schemas/work-status";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { subscribeDatabaseChanges } from "~/integrations/tanstack-query/database-changes";
import { evictActorOperationQueries } from "~/integrations/tanstack-query/operation-cache";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { QUERY_CLIENT_DEFAULT_OPTIONS } from "~/integrations/tanstack-query/query-policy";
import { useActorOperationScope } from "~/integrations/tanstack-query/use-actor-operation-scope";
import {
  beginShellBadgeSnapshot,
  commitShellBadgeSnapshot,
  invalidateShellBadgeSnapshots,
  setShellBadgeActorScope,
} from "~/lib/shell-badge-snapshot";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { WarningIcon } from "~/ui/icons/warning.gen";

import { useNavigationCounts } from "./navigation-count-badge";
import { ShellWorkStatus } from "./work-nav-status";

function makeDashboardCounts(purchase: number) {
  const counts: Record<string, number | boolean> = {
    usdaFoods: 0,
    usdaFoodsAvailable: true,
  };
  for (const entity of dashboardLocalCounts.keyof().options) counts[entity] = 0;
  counts.purchase = purchase;
  return counts;
}

const now = "2026-12-19T12:00:00.000Z";
const idleStatus: WorkStatus = {
  readAt: now,
  lastFinishedAt: null,
  behind: false,
  needsYouCount: 0,
  alertCount: 0,
  stuckGroups: [],
  stuckCount: 0,
  sources: { runsAvailable: true, providersAvailable: true },
};
const idleWork: BackgroundWork = {
  observedAt: now,
  groups: [],
  items: [],
  count: 0,
  nextCursor: null,
  nextRelevantAt: null,
  sources: { runsAvailable: true, passesAvailable: true, runsTruncated: false },
};
const activeWork: BackgroundWork = {
  observedAt: now,
  groups: [
    {
      id: "0123456789abcdef0123456789abcdef",
      kind: "run",
      workClass: "immediate",
      label: "Import orders",
      actor: null,
      state: "active",
      reason: "In progress",
      count: 2,
      unknownTargetCount: 0,
      canRunNowCount: 0,
      nextEligibleAt: null,
      samples: [],
    },
  ],
  items: [],
  count: 2,
  nextCursor: null,
  nextRelevantAt: null,
  sources: { runsAvailable: true, passesAvailable: true, runsTruncated: false },
};

class DoorbellSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static current: DoorbellSocket;
  readyState = DoorbellSocket.OPEN;
  private revision?: string;
  constructor() {
    super();
    DoorbellSocket.current = this;
  }
  close() {}
  greet(revision: string) {
    this.revision = revision;
    this.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "greeting",
          topic: "household.changed",
          revision,
        }),
      }),
    );
  }
  ring(changes: Record<string, string[] | null>) {
    const revision = crypto.randomUUID();
    this.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "ring",
          topic: "household.changed",
          changes,
          revision,
          previous: this.revision,
        }),
      }),
    );
    this.revision = revision;
  }
}

function PurchaseCountObserver({ label }: { label: string }) {
  const countFor = useNavigationCounts();
  const { count } = countFor({
    to: "/purchases",
    label: "Purchases",
    entity: "purchase",
    icon: WarningIcon,
  });
  return (
    <output aria-label={label}>
      {count === undefined ? "loading" : String(count)}
    </output>
  );
}

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
  harness?.dispose();
  harness = undefined;
  setShellBadgeActorScope(null);
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("shell badge snapshot invalidation and doorbell refresh", () => {
  it("does not re-persist stale cached observer data after a write and rejects stale data on reload", async () => {
    setShellBadgeActorScope("user-a");
    let serverCount = 5;
    let calls = 0;
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "dashboard.counts") {
        calls += 1;
        return { ok: true, data: makeDashboardCounts(serverCount) };
      }
      return { ok: true, data: {} };
    });

    const client1 = new QueryClient({
      defaultOptions: QUERY_CLIENT_DEFAULT_OPTIONS,
    });
    const view1 = render(
      <QueryClientProvider client={client1}>
        <PurchaseCountObserver label="first" />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(screen.getByLabelText("first")).toHaveTextContent("5"),
    );
    expect(calls).toBe(1);

    // A write occurs: server state is now 6 and session snapshots are cleared.
    serverCount = 6;
    invalidateShellBadgeSnapshots();

    // Mounting a second observer against the old pre-write cached query data
    // must NOT re-persist the stale count into sessionStorage.
    const view2 = render(
      <QueryClientProvider client={client1}>
        <PurchaseCountObserver label="stale-observer" />
      </QueryClientProvider>,
    );
    expect(screen.getByLabelText("stale-observer")).toHaveTextContent("5");
    view2.unmount();
    view1.unmount();
    client1.clear();

    // Simulate a page reload with a fresh QueryClient in the same session:
    // it must NOT hydrate stale count 5 from sessionStorage, and must fetch 6.
    const client2 = new QueryClient({
      defaultOptions: QUERY_CLIENT_DEFAULT_OPTIONS,
    });
    const view3 = render(
      <QueryClientProvider client={client2}>
        <PurchaseCountObserver label="reloaded" />
      </QueryClientProvider>,
    );
    expect(screen.getByLabelText("reloaded")).toHaveTextContent("loading");
    await waitFor(() =>
      expect(screen.getByLabelText("reloaded")).toHaveTextContent("6"),
    );
    expect(calls).toBe(2);
    view3.unmount();
    client2.clear();
  });

  it("refreshes a mounted idle useShellWork query when a doorbell ring signals newly active work", async () => {
    setShellBadgeActorScope("user-a");
    vi.stubGlobal("WebSocket", DoorbellSocket);
    let currentWork: BackgroundWork = idleWork;
    let backgroundCalls = 0;
    harness = createBrowserTestHarness();
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "workQueue.status") {
        return { ok: true, data: idleStatus };
      }
      if (operation === "machinery.backgroundWork") {
        backgroundCalls += 1;
        return { ok: true, data: currentWork };
      }
      return { ok: true, data: {} };
    });

    const stopDoorbell = subscribeDatabaseChanges(harness.queryClient);
    DoorbellSocket.current.greet(crypto.randomUUID());

    try {
      render(<ShellWorkStatus variant="line" />, { wrapper: harness.wrapper });
      await waitFor(() => expect(backgroundCalls).toBe(1));
      expect(screen.queryByText(/2 running/i)).toBeNull();

      // Background work starts while the shell is idle (no polling timer).
      currentWork = activeWork;
      await act(async () => {
        DoorbellSocket.current.ring({ run: ["RUN-NEW01"] });
      });

      await waitFor(() => expect(backgroundCalls).toBe(2));
      expect(await screen.findByText(/2 running/i)).toBeTruthy();
    } finally {
      stopDoorbell();
    }
  });

  it("requests read-only Work status and background reads on the Work route", async () => {
    harness = createBrowserTestHarness({
      initialPath: "/work",
      route: {
        path: "/work",
        component: () => <ShellWorkStatus variant="line" />,
      },
    });
    const requests = vi.fn();
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      requests(operation, input);
      return {
        ok: true,
        data: operation === "workQueue.status" ? idleStatus : idleWork,
      };
    });
    render(null, { wrapper: harness.wrapper });
    await waitFor(() => {
      expect(requests).toHaveBeenCalledWith("workQueue.status", {
        readOnly: true,
      });
      expect(requests).toHaveBeenCalledWith(
        "machinery.backgroundWork",
        expect.objectContaining({ readOnly: true }),
      );
    });
  });

  it("evicts retained QueryClient shell badge queries across A -> signed out -> B transitions", async () => {
    const retainedClient = new QueryClient({
      defaultOptions: QUERY_CLIENT_DEFAULT_OPTIONS,
    });
    let currentUser: "user-a" | "user-b" = "user-a";
    let countsCalls = 0;
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "dashboard.counts") {
        countsCalls += 1;
        return {
          ok: true,
          data: makeDashboardCounts(currentUser === "user-a" ? 41 : 9),
        };
      }
      return { ok: true, data: {} };
    });

    // Session A loads counts into the retained QueryClient and sessionStorage.
    setShellBadgeActorScope("user-a");
    const viewA = render(
      <QueryClientProvider client={retainedClient}>
        <PurchaseCountObserver label="session-a" />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(screen.getByLabelText("session-a")).toHaveTextContent("41"),
    );
    expect(countsCalls).toBe(1);
    viewA.unmount();
    const live = [
      "operation",
      "machinery.backgroundWork",
      { input: { includeItems: true, limit: 50, readOnly: true } },
    ];
    const ledger = ["operation", "workQueue.ledger", "infinite", { input: {} }];
    retainedClient.setQueryData(live, "private live row");
    retainedClient.setQueryData(ledger, "private ledger page");

    // Sign out unbinds actor scope and evicts retained in-memory badge queries.
    if (setShellBadgeActorScope(null)) {
      evictActorOperationQueries(retainedClient);
    }

    // Session B mounts against the exact same retained QueryClient: must NOT
    // render A's count (41) and must issue a fresh fetch returning B's count (9).
    currentUser = "user-b";
    setShellBadgeActorScope("user-b");
    expect(retainedClient.getQueryData(live)).toBeUndefined();
    expect(retainedClient.getQueryData(ledger)).toBeUndefined();
    const viewB = render(
      <QueryClientProvider client={retainedClient}>
        <PurchaseCountObserver label="session-b" />
      </QueryClientProvider>,
    );
    expect(screen.getByLabelText("session-b")).toHaveTextContent("loading");
    await waitFor(() =>
      expect(screen.getByLabelText("session-b")).toHaveTextContent("9"),
    );
    expect(countsCalls).toBe(2);
    viewB.unmount();
    retainedClient.clear();
  });

  it("replaces mounted Work rows on a direct account switch", async () => {
    const client = new QueryClient();
    let session = "a";
    function Rows() {
      const { data } = useQuery({
        queryKey: [
          "operation",
          "machinery.backgroundWork",
          { input: { includeItems: true } },
        ],
        queryFn: () => Promise.resolve(session),
        staleTime: Infinity,
      });
      return <span>{data}</span>;
    }
    const outlet = <Rows />;
    function Shell({ actor }: { actor: string }) {
      const ready = useActorOperationScope(client, actor);
      return ready ? (
        <QueryClientProvider client={client}>{outlet}</QueryClientProvider>
      ) : null;
    }
    const view = render(<Shell actor="a" />);
    await screen.findByText("a");
    session = "b";
    view.rerender(<Shell actor="b" />);
    expect(screen.queryByText("a")).toBeNull();
    await screen.findByText("b");
    view.unmount();
    client.clear();
  });

  it("drops A's memoized snapshot on a direct A -> B switch without unmounting the observer", async () => {
    const retainedClient = new QueryClient({
      defaultOptions: QUERY_CLIENT_DEFAULT_OPTIONS,
    });
    let countsCalls = 0;
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "dashboard.counts") {
        countsCalls += 1;
        return { ok: true, data: makeDashboardCounts(13) };
      }
      return { ok: true, data: {} };
    });

    // Seed Session A's snapshot in sessionStorage so the mounted observer
    // hydrates directly from its memoized `snapshot` (0 network calls).
    setShellBadgeActorScope("user-a");
    const attemptA = beginShellBadgeSnapshot("dashboard.counts", undefined);
    commitShellBadgeSnapshot(attemptA!, makeDashboardCounts(77));

    const view = render(
      <QueryClientProvider client={retainedClient}>
        <PurchaseCountObserver label="retained-mounted" />
      </QueryClientProvider>,
    );
    expect(screen.getByLabelText("retained-mounted")).toHaveTextContent("77");
    expect(countsCalls).toBe(0);

    // Direct A -> B switch WITHOUT unmounting the component: actor scope
    // updates and retained badge queries are evicted. Because the hook tracks
    // actorScope via useSyncExternalStore, the memoized snapshot for A is
    // dropped and B fetches its own count (13) instead of re-seeding 77.
    await act(async () => {
      if (setShellBadgeActorScope("user-b")) {
        evictActorOperationQueries(retainedClient);
      }
    });

    await waitFor(() =>
      expect(screen.getByLabelText("retained-mounted")).toHaveTextContent("13"),
    );
    expect(countsCalls).toBe(1);
    view.unmount();
    retainedClient.clear();
  });
});
