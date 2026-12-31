import { auditLogListOut } from "@cubby/schemas/audit";
import type { EntityReportOut, ReportSlot } from "@cubby/schemas/entity-report";
import { runShortcode } from "@cubby/schemas/identifiers";
import { type RunCommand, runCommandId } from "@cubby/schemas/run-commands";
import { runPurpose } from "@cubby/schemas/run-fields";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import type { RunDetail } from "~/domains/run/run.contract";
import {
  runCommandCopy,
  type RunCommandFacts,
  runCommandRefusal,
} from "~/domains/run/server/run-control-rules";
import { overviewReadSize } from "~/entity/entity-detail/plan/plan-detail-page";
import { entityMetadata } from "~/entity/metadata";
import { getEntityListItemSchema } from "~/entity/model/read-schemas/list-contracts";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import { mock } from "~/lib/test/mock-schema";
import { syntheticEndedRunHealth } from "~/lib/test/run-health.fixtures";

import {
  agentSnapshot,
  at,
  emptyRunPageRead,
  loadRunPage,
  makeRunDetail,
  RunPage,
  runPageRecord,
  syntheticAgent,
} from "./run-page.fixtures";

type Reports = Partial<Record<ReportSlot, EntityReportOut>>;
type Read = (operation: string, input: unknown) => unknown;

let harness: ReturnType<typeof createEditorBrowserTestHarness>;
let restoreDispatch: () => void;
let currentRun: RunDetail;
let reports: Reports;
/** Answers one operation instead of the empty page; `undefined` passes. */
let read: Read;

beforeAll(async () => {
  await loadRunPage();
  // Keep cold chunk evaluation outside the DOM wait for the first Telemetry tab.
  await import("./run-telemetry-deck");
});

beforeEach(() => {
  harness = createEditorBrowserTestHarness();
  reports = {};
  read = () => undefined;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    const answer = read(operation, input);
    if (answer !== undefined) return { ok: true, data: answer as never };
    if (operation === "run.work") return { ok: true, data: currentRun };
    if (operation === "entity.detail")
      return { ok: true, data: runPageRecord(currentRun) };
    return emptyRunPageRead(operation, input, reports);
  });
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
  vi.restoreAllMocks();
});

const renderPage = (run: RunDetail) => {
  currentRun = run;
  const view = render(<RunPage record={runPageRecord(run)} />, {
    wrapper: harness.wrapper,
  });
  return {
    ...view,
    /** What a member sees once the Run moves on while the page is open. */
    become: async (next: Partial<RunDetail>) => {
      currentRun = { ...currentRun, ...next };
      view.rerender(<RunPage record={runPageRecord(currentRun)} />);
      await invalidateOperationTags(harness.queryClient, ripple.runOnly);
    },
  };
};

const region = (name: string) => screen.findByRole("region", { name });
const settled = () =>
  waitFor(() => expect(harness.queryClient.isFetching()).toBe(0));

describe("Repair evidence on the Run page", () => {
  const id = runShortcode.parse(testShortcode("run", "evidence-run"));
  const evidenceSnapshot = () => {
    const snapshot = agentSnapshot("Read the synthetic order", "int-1");
    return {
      ...snapshot,
      browserState: {
        ...snapshot.browserState,
        visitedPages: [
          {
            pageRef: "p1",
            url: "https://shop.example.test/orders/SYN-1",
            title: "Synthetic order page",
            kind: "order",
            inspectedDetail: true,
          },
        ],
      },
    };
  };
  const repairRun = () =>
    makeRunDetail({
      publicId: id,
      purpose: "purchase_repair",
      dispatch: {
        eventId: "evt-evidence",
        state: "started",
        error: null,
        coordinatorStartedAt: at(-20),
      },
    });

  it("keeps Evidence on the page with its failure and Retry when live observation fails before any evidence", async () => {
    let fail = true;
    const encoder = new TextEncoder();
    vi.spyOn(window, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes(`/runs/${id}/agent`)) return Response.json(null);
      if (fail) return new Response("boom", { status: 500 });
      if (!url.includes("/stream")) return Response.json(evidenceSnapshot());
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) =>
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(evidenceSnapshot())}\n\n`),
            ),
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    renderPage(repairRun());

    const evidence = await region("Evidence");
    const retry = await within(evidence).findByRole(
      "button",
      { name: "Retry" },
      { timeout: 5_000 },
    );
    // Its heading is still the closed fold; the failure shows without opening.
    expect(
      within(evidence).getByRole("button", { name: "Evidence" }),
    ).toHaveAttribute("aria-expanded", "false");

    fail = false;
    fireEvent.click(retry);
    expect(await within(evidence).findByText("1 store page")).toBeVisible();
    await waitFor(() =>
      expect(
        within(evidence).queryByRole("button", { name: "Retry" }),
      ).toBeNull(),
    );
  });

  it("keeps the evidence already read when the live stream then drops", async () => {
    const agent = syntheticAgent(id);
    renderPage(repairRun());
    await waitFor(() => expect(agent.streams.length).toBeGreaterThan(0));
    agent.push(evidenceSnapshot());
    const evidence = await region("Evidence");
    expect(await within(evidence).findByText("1 store page")).toBeVisible();

    agent.streams.at(-1)!.error(new Error("Synthetic stream drop"));
    expect(
      await within(evidence).findByRole("button", { name: "Retry" }),
    ).toBeVisible();
    expect(within(evidence).getByText("1 store page")).toBeVisible();
    expect(screen.queryByTestId("repair-intervention")).toBeNull();
  });

  it("hides Evidence only once a settled conversation holds none", async () => {
    const agent = syntheticAgent(id);
    renderPage(repairRun());
    await region("Evidence");
    await waitFor(() => expect(agent.streams.length).toBeGreaterThan(0));
    agent.push(agentSnapshot("Nothing read yet"));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Evidence" })).toBeNull(),
    );
  });
});

describe("Child runs on the Run page", () => {
  const parent = runShortcode.parse(testShortcode("run", "family-parent"));
  const listItem = getEntityListItemSchema("run");
  const retry = (index: number): RunCommand => ({
    id: "retry",
    label: "Retry run",
    description: "Runs this same Run again from its saved progress.",
    confirm: true,
    tone: "outline",
    revision: `rev-${index}`,
  });
  const children = Array.from({ length: 30 }, (_, index) => ({
    ...mock(listItem, {
      seed: index + 1,
      overrides: {
        id: testShortcode("run", `family-child-${index}`),
        displayName: `Child ${String(index + 1).padStart(2, "0")}`,
        status: "failed",
      },
    }),
    availableCommands: [retry(index)],
    actions: [],
  }));

  interface ListInput {
    entity: string;
    filters?: Record<string, unknown>;
    pagination: { pageIndex: number; pageSize: number };
  }
  let lists: ListInput[];

  beforeEach(() => {
    lists = [];
    vi.spyOn(window, "fetch").mockImplementation(async () =>
      Response.json(null),
    );
    read = (operation, input) => {
      if (operation !== "entity.list") return undefined;
      const list = input as ListInput & { fields?: string[] };
      if (list.entity !== "run") return undefined;
      lists.push(list);
      const { pageIndex, pageSize } = list.pagination;
      const start = pageIndex * pageSize;
      // Acting on a selection reads the selected records again by id.
      const ids = list.filters?.ids as string[] | undefined;
      const matching = ids
        ? children.filter((child) => ids.includes(child.id))
        : children;
      const items = matching.slice(start, start + pageSize);
      return {
        items,
        selectedFields: list.fields ?? [],
        meta: {
          pageIndex,
          pageSize,
          totalCount: matching.length,
          hasNextPage: start + items.length < matching.length,
          sums: {},
        },
      };
    };
  });
  const parentRun = () =>
    makeRunDetail({
      publicId: parent,
      purpose: "background",
      status: "completed",
      endedAt: at(0),
    });

  it("shows the declared rows on the overview and reaches every child from View all", async () => {
    renderPage(parentRun());
    const section = await region("Child runs");
    await within(section).findByText("Child 06");
    expect(within(section).queryByText("Child 07")).toBeNull();
    expect(lists[0]).toMatchObject({
      filters: { parentRunId: [parent] },
      pagination: { pageIndex: 0, pageSize: overviewReadSize(6) },
    });

    fireEvent.click(
      within(section).getByRole("button", { name: "View all child runs" }),
    );
    await within(section).findByText("Child 25");
    expect(within(section).queryByText("Child 26")).toBeNull();
    fireEvent.click(
      within(section).getByRole("button", { name: "Load more (5 remaining)" }),
    );
    expect(await within(section).findByText("Child 30")).toBeTruthy();
    expect(within(section).getByText("Child 01")).toBeTruthy();
    expect(
      within(section).queryByRole("button", { name: /Load more/u }),
    ).toBeNull();
  });

  it("sorts the whole family on the server from a column heading", async () => {
    renderPage(parentRun());
    const section = await region("Child runs");
    await within(section).findByText("Child 01");
    expect(lists).toHaveLength(1);
    expect(lists[0]).toMatchObject({
      sort: [{ orderBy: "startedAt", direction: "desc" }],
    });
    // Newest first is the opening sort, so one press clears it and the next
    // asks for oldest first.
    const heading = () =>
      within(section).getByRole("button", { name: "Sort by Started" });
    fireEvent.click(heading());
    fireEvent.click(heading());
    await waitFor(() => expect(lists).toHaveLength(2));
    expect(lists[1]).toMatchObject({
      filters: { parentRunId: [parent] },
      sort: [{ orderBy: "startedAt", direction: "asc" }],
    });
  });

  it("selects children and runs a Run verb on them after confirmation", async () => {
    const executed: unknown[] = [];
    const list = read;
    read = (operation, input) => {
      if (operation !== "run.command") return list(operation, input);
      executed.push(input);
      const { runId } = input as { runId: string };
      return {
        run: {
          publicId: runId,
          status: "running",
          failureCode: null,
          endedAt: null,
        },
        successor: null,
      };
    };
    renderPage(parentRun());
    const section = await region("Child runs");
    await within(section).findByText("Child 01");
    fireEvent.click(
      within(section).getByRole("checkbox", { name: /^Select row 1\b/u }),
    );
    fireEvent.click(
      within(section).getByRole("checkbox", { name: /^Select row 2\b/u }),
    );
    const bar = await screen.findByLabelText("Selected rows");
    fireEvent.click(within(bar).getByRole("button", { name: "More" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Retry/u }));
    const dialog = await screen.findByRole("dialog");
    expect(executed).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: /Retry/u }));
    await waitFor(() =>
      expect(executed).toEqual([
        { runId: children[0]!.id, command: "retry", revision: "rev-0" },
        { runId: children[1]!.id, command: "retry", revision: "rev-1" },
      ]),
    );
  });
});

describe("Durable history for every kind of run", () => {
  const id = runShortcode.parse(testShortcode("run", "durable-run"));

  it.each(runPurpose.options)(
    "keeps durable history and operational details reachable for a %s run that opened live without its own agent",
    async (purpose) => {
      vi.spyOn(window, "fetch").mockImplementation(async () =>
        Response.json(null),
      );
      reports = {
        "run.import-timeline": {
          blocks: [
            {
              kind: "records",
              presentation: "timeline",
              empty: "",
              rows: [
                {
                  entity: null,
                  id: null,
                  title: "Synthetic durable fetch",
                  trailing: null,
                  key: "op-1",
                  detail: { label: "Arguments", text: "synthetic-argument" },
                },
              ],
            },
          ],
        },
        "run.diagnostics": {
          blocks: [
            {
              kind: "table",
              columns: ["Step", "State"],
              rows: [{ id: "step-1", cells: ["Synthetic step", "Done"] }],
            },
          ],
        },
      };
      const { become } = renderPage(
        makeRunDetail({
          publicId: id,
          purpose,
          dispatch: {
            eventId: null,
            state: "managed_by_parent",
            error: null,
            coordinatorStartedAt: null,
          },
        }),
      );

      const history = await region("Durable operations history");
      const heading = () =>
        within(history).getByRole("button", {
          name: "Durable operations history",
        });
      fireEvent.click(heading());
      expect(
        await within(history).findByText("Synthetic durable fetch"),
      ).toBeVisible();
      fireEvent.click(within(history).getByText("Arguments"));
      expect(
        await within(history).findByText("synthetic-argument"),
      ).toBeVisible();

      await become({ status: "completed", endedAt: at(0) });
      await settled();
      expect(history).toBeInTheDocument();
      expect(heading()).toHaveAttribute("aria-expanded", "true");
      expect(
        within(history).getByText("Synthetic durable fetch"),
      ).toBeVisible();

      const telemetry = screen.getByRole("tab", { name: "Telemetry" });
      fireEvent.click(telemetry);
      expect(telemetry).toHaveAttribute("aria-selected", "true");
      const deck = await screen.findByTestId("run-telemetry-deck");
      fireEvent.click(
        await within(deck).findByRole("button", {
          name: /Steps and operations/u,
        }),
      );
      expect(await within(deck).findByText("Synthetic step")).toBeVisible();
    },
  );
});

describe("Changes tab on the Run page", () => {
  const session = async (user: object | null) => {
    const view = renderHook(() => authClient.useSession());
    vi.spyOn(window, "fetch").mockImplementation(async () =>
      Response.json(
        user && {
          user,
          session: { id: "synthetic-session", userId: "user-1" },
        },
      ),
    );
    await act(async () => {
      await view.result.current.refetch();
    });
    view.unmount();
  };
  beforeEach(() => session({ id: "user-1", name: "Alex Morgan" }));
  // UI files share the auth client.
  afterEach(() => session(null));

  const entry = auditLogListOut.parse({
    entries: [
      {
        entryKey: "change-1",
        entityKind: "product",
        entityId: testShortcode("product", "changed"),
        canonicalEntityId: null,
        entityName: "Synthetic saw",
        displayImage: null,
        action: "update",
        changes: { name: { to: "Saw" } },
        references: {},
        userId: "user-1",
        channel: "api",
        source: { icon: "integration", label: "API" },
        oauthClient: null,
        device: null,
        runId: null,
        createdAt: new Date(),
        user: null,
        writeSource: null,
      },
    ],
  });
  const finished = () => makeRunDetail({ status: "completed", endedAt: at(0) });

  it("reads the run's audit log once, and shows a failure with Retry until it loads", async () => {
    let fail = true;
    const reads: unknown[] = [];
    read = (operation, input) => {
      if (operation !== "auditLog.list") return undefined;
      reads.push(input);
      if (fail) throw new Error("Synthetic audit failure");
      return entry;
    };
    renderPage(finished());
    fireEvent.click(await screen.findByRole("tab", { name: "Changes" }));
    const changes = await region("Changes");
    const retry = await within(changes).findByRole("button", {
      name: "Retry",
    });
    expect(
      within(changes).getAllByText(/Synthetic audit failure/u),
    ).toHaveLength(1);
    fail = false;
    fireEvent.click(retry);
    expect(await within(changes).findByText(/Synthetic saw/u)).toBeVisible();
    expect(within(changes).queryByRole("button", { name: "Retry" })).toBeNull();
    // A refresh that fails leaves the list the reader has.
    fail = true;
    await act(async () => {
      await harness.queryClient.refetchQueries({
        predicate: ({ queryKey }) => queryKey.includes("auditLog.list"),
      });
    });
    expect(
      await within(changes).findByRole("button", { name: "Retry" }),
    ).toBeVisible();
    expect(within(changes).getByText(/Synthetic saw/u)).toBeVisible();
    expect(reads.at(-1)).toMatchObject({ runId: currentRun.publicId });
    // The page declares the read this tab draws, not the unread report.
    const declared = entityMetadata(
      harness.queryClient,
      "run",
    ).summary.page.sections.find((section) => section.id === "changes");
    expect(declared?.draws).toContain("view:run-audit-log");
    expect(declared?.draws).not.toContain("report:run.changes");
  });
});

describe("Telemetry tab on the Run page", () => {
  it("draws its system log from the report the page declares, and retries a failed read", async () => {
    vi.spyOn(window, "fetch").mockImplementation(async () =>
      Response.json(null),
    );
    const operations: string[] = [];
    let fail = true;
    read = (operation, input) => {
      operations.push(operation);
      if (
        operation === "entityReport.getMany" &&
        fail &&
        (input as { slots: string[] }).slots.includes("run.import-debug-log")
      )
        throw new Error("Synthetic report failure");
      return undefined;
    };
    reports = {
      "run.import-debug-log": {
        blocks: [
          {
            kind: "records",
            empty: "",
            rows: ["log-1", "log-2", "log-3"].map((key) => ({
              entity: null,
              id: null,
              key,
              title: key === "log-3" ? "synthetic.failed" : "synthetic.tick",
              trailing: null,
              at: at(-10),
              state:
                key === "log-3"
                  ? ({ kind: "failed", label: "Error" } as const)
                  : undefined,
              lines: [
                { text: "server" },
                ...(key === "log-3" ? [{ text: "Synthetic refusal" }] : []),
              ],
            })),
          },
        ],
      },
    };
    renderPage(makeRunDetail({ status: "completed", endedAt: at(0) }));
    fireEvent.click(await screen.findByRole("tab", { name: "Telemetry" }));
    const deck = await screen.findByTestId("run-telemetry-deck");
    const log = await within(deck).findByRole("button", {
      name: /System log/u,
    });
    fireEvent.click(log);
    const retry = await within(deck).findByRole("button", { name: "Retry" });
    fail = false;
    fireEvent.click(retry);
    const events = await within(deck).findByRole("list", {
      name: "System log events",
    });
    expect(within(events).getByText("synthetic.tick")).toBeVisible();
    expect(within(events).getByText("×2")).toBeVisible();
    expect(within(events).getByText("Synthetic refusal")).toBeVisible();
    // One source: the page's own reports, never a second read of the log.
    expect(operations).not.toContain("run.logs");
    expect(operations).not.toContain("entityReport.get");
  });
});

describe("Run state and recovery on the page", () => {
  const id = runShortcode.parse(testShortcode("run", "recovery-run"));
  const member = {
    access: { member: true, controls: true, stopsAgent: true, pi: null },
    hosted: true,
    waiting: false,
    failedSteps: 0,
    blockedTargets: { retry: 0, restart: 0 },
    hasSuccessor: false,
  };
  /** What the server offers for `run`, by the rule its commands refuse with. */
  const offered = (
    run: RunDetail,
    facts: Partial<RunCommandFacts> = {},
  ): RunCommand[] => {
    const all = {
      ...member,
      purpose: run.purpose,
      status: run.status,
      failureCode: run.failureCode,
      ...facts,
    };
    return runCommandId.options
      .filter((command) => runCommandRefusal(command, all) === null)
      .map((command) => ({
        id: command,
        revision: `rev-${command}`,
        ...runCommandCopy(command, all),
      }));
  };
  const withCommands = (run: RunDetail, facts?: Partial<RunCommandFacts>) => ({
    ...run,
    availableCommands: offered(run, facts),
  });
  const verbs = () =>
    screen.getAllByRole("button").map((button) => button.textContent);

  beforeEach(() => {
    vi.spyOn(window, "fetch").mockImplementation(async () =>
      Response.json(null),
    );
  });

  it("lists every record a run changed beside the purchases it changed", async () => {
    reports = {
      "run.results": {
        blocks: [
          {
            kind: "records",
            title: "Records changed",
            empty: "",
            rows: [
              {
                entity: "product",
                id: testShortcode("product", "changed-with-purchase"),
                title: "Synthetic lamp",
                trailing: null,
              },
            ],
          },
        ],
      },
    };
    renderPage(makeRunDetail({ status: "completed", endedAt: at(0) }));
    expect(await screen.findByText("Synthetic Store Order")).toBeVisible();
    expect(await screen.findByText(/Synthetic lamp/u)).toBeVisible();
  });

  it("explains an erased retired run and offers no retry or restart", async () => {
    const run = makeRunDetail({
      publicId: id,
      status: "needs_review",
      endedAt: at(-60),
      retirementReason: "unrelated_source",
      restartInputs: null,
      targets: [],
    });
    // The same Run with its inputs would offer both.
    expect(offered(run).map((command) => command.id)).toEqual(
      expect.arrayContaining(["retry", "restart"]),
    );
    renderPage(
      withCommands(run, { unresolvedTargets: 0, hasOwnedInputs: false }),
    );
    expect(
      await screen.findByText(/inputs and targets were erased/u),
    ).toBeVisible();
    await settled();
    expect(
      verbs().filter((label) => /retry|start (new|another) run/iu.test(label)),
    ).toEqual([]);
  });

  it("counts down a Shop retry without offering Wake now", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const start = Date.now();
    const run = makeRunDetail({
      publicId: id,
      purpose: "shop_sync",
      failureCode: "rate_limited",
      health: {
        ...syntheticEndedRunHealth,
        verdict: "waiting",
        waitingOn: {
          cause: "shop_rate_limited",
          until: new Date(start + 12_000).toISOString(),
          detail: "Waiting for Shop",
        },
      },
    });
    // A timer or a hold would offer it; the Shop wait is neither.
    expect(offered(run, { waiting: true }).map(({ id }) => id)).toContain(
      "wake_now",
    );
    renderPage(withCommands(run));
    const alert = await screen.findByTestId("run-wait-alert");
    expect(alert.textContent).toMatch(/Retry at .+ \(\+12 s\)/u);
    act(() => void vi.advanceTimersByTime(5_000));
    expect(alert.textContent).toMatch(/Retry at .+ \(\+7 s\)/u);
    expect(verbs()).toContain("Stop run");
    expect(verbs()).not.toContain("Wake now");
    vi.useRealTimers();
  });

  it("states the hold, liveness, cost and a confirmed recovery together", async () => {
    const executed: unknown[] = [];
    read = (operation, input) => {
      if (operation !== "run.command") return undefined;
      executed.push(input);
      return {
        run: {
          publicId: id,
          status: "running",
          failureCode: null,
          endedAt: null,
        },
        successor: null,
      };
    };
    // Counted from here, not from when the fixtures loaded: a slow run outlasts it.
    const until = new Date(Date.now() + 38_000).toISOString();
    const run = makeRunDetail({
      publicId: id,
      purpose: "shop_sync",
      health: {
        ...syntheticEndedRunHealth,
        verdict: "held",
        waitingOn: { cause: "quiet_hours", until, detail: "shop_sync" },
        heartbeatAgeS: 12,
        lastProgressAgeS: 240,
        lease: { executor: "shop_sync", deadline: at(-60), expired: true },
        nextWakeAt: until,
        wakeSource: "cron",
        cost: {
          micros: 420_000,
          tokensIn: 12_000,
          tokensOut: 3_400,
          byTier: { standard: 420_000, flex: 0 },
        },
        externalGate: {
          gateKey: "shop:synthetic",
          provider: "shop",
          label: "Shop · Synthetic Member",
          connected: true,
          status: "rate_limited",
          blockedUntil: until,
          streak: 3,
          upstream429Count: 3,
          localDeferralCount: 2,
          lastErrorDetail: "Synthetic 429",
          waitingRunCount: 1,
          updatedAt: at(-10),
        },
      },
    });
    renderPage(withCommands(run, { waiting: true }));

    const alert = await screen.findByTestId("run-wait-alert");
    expect(alert.textContent).toMatch(
      /quiet hours · shop_sync until .+ \(\+\d+ s\)/iu,
    );
    expect(alert).toHaveTextContent(
      "External gate: Shop · Synthetic Member · Rate limited · 3× 429",
    );

    // The first click asks; only the confirmation wakes the Run.
    fireEvent.click(await screen.findByRole("button", { name: "Wake now" }));
    expect(executed).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm wake now" }));
    await waitFor(() =>
      expect(executed).toEqual([
        { runId: id, command: "wake_now", revision: "rev-wake_now" },
      ]),
    );

    fireEvent.click(screen.getByRole("tab", { name: "Telemetry" }));
    const band = await screen.findByTestId("run-annunciator-band");
    expect(band).toHaveTextContent("Held");
    expect(band).toHaveTextContent("12 s ago");
    expect(band).toHaveTextContent("Progress 4 min ago");
    expect(band).toHaveTextContent("Expired");
    expect(band).toHaveTextContent("cron");
    expect(band).toHaveTextContent("$0.42");
  });
});
