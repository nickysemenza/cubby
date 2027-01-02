import { testShortcode } from "@cubby/schemas/testing";
import { workLedgerRow } from "@cubby/schemas/work-ledger";
import { WORK_PRIORITY_BOOST_REASON } from "@cubby/schemas/work-priority";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vite-plus/test";

import { WORK_PRIORITY_TIMEOUT_WARNING } from "~/domains/work/work-ledger-warnings";
import { hubTabForPath } from "~/entity/navigation/hubs";
import { hubRowVisibility } from "~/entity/navigation/nav-items";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkLedger } from "./work-ledger";
import {
  matchesWork,
  workEntries,
  type WorkLedgerSearch,
} from "./work-ledger-model";

const now = "2026-12-30T17:00:00.000Z";
const itemId = testShortcode("product", "work-ledger-row");
const scopedId = testShortcode("product", "work-scoped-row");
const check = "product_image";
const row = workLedgerRow.parse({
  key: `${itemId}:${check}`,
  entity: "product",
  id: itemId,
  name: "Synthetic lamp",
  family: "research",
  executor: "agent",
  reason: "The catalogue has no verified image.",
  reasonKeys: [check],
  owners: [],
  shared: true,
  gaps: [{ check, message: "Verify the image source." }],
  dataQuality: {
    status: "needs_data",
    score: 80,
    passed: 4,
    missing: 1,
    exempt: 1,
    gaps: [],
  },
  amount: null,
  date: null,
  link: { kind: "record" },
  actions: [],
  displayImages: [],
  check,
  priority: null,
  rankReason: "Ranked by the check this step could resolve.",
  resource: "Agent",
  scoreAfter: 99,
});

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
});

function mount(
  initial: WorkLedgerSearch = {},
  initialPriority: typeof row.priority = null,
  executor: typeof row.executor = row.executor,
  initialPriorityRead: "ready" | "timeout" = "ready",
) {
  harness = createBrowserTestHarness();
  const ledgerInputs: OperationWireValue[] = [];
  const priorityInputs: OperationWireValue[] = [];
  const backgroundInputs: OperationWireValue[] = [];
  let priority = initialPriority;
  type PriorityRead = "ready" | "timeout" | "missing" | "missing-with-timeout";
  let priorityRead: PriorityRead = initialPriorityRead;
  const fixtureRow = { ...row, executor };
  const secondCheck = {
    ...fixtureRow,
    key: `${itemId}:product_package_size`,
    check: "product_package_size",
    reason: "The catalogue has no verified package size.",
  };
  const scopedItem = {
    ...fixtureRow,
    reason: "The retailer asked for sign-in before showing this listing.",
  };
  restore = overrideOperationDispatch(async (operation, input) => {
    switch (operation) {
      case "workQueue.ledger": {
        ledgerInputs.push(input);
        const { id, query } = input as WorkLedgerSearch & { id?: string };
        const visiblePriority = priorityRead === "ready" ? priority : null;
        return {
          ok: true,
          data: {
            items:
              priorityRead === "missing" ||
              priorityRead === "missing-with-timeout"
                ? priorityRead === "missing"
                  ? []
                  : [secondCheck]
                : id === scopedId
                  ? [
                      {
                        ...fixtureRow,
                        key: `${scopedId}:${check}`,
                        id: scopedId,
                        name: "Scoped lamp",
                      },
                    ]
                  : id === itemId
                    ? [
                        { ...scopedItem, priority: visiblePriority },
                        secondCheck,
                      ]
                    : query && query !== "lamp"
                      ? []
                      : [{ ...fixtureRow, priority: visiblePriority }],
            nextCursor: null,
            observedAt: now,
            partial:
              priorityRead === "timeout" ||
              priorityRead === "missing-with-timeout"
                ? [WORK_PRIORITY_TIMEOUT_WARNING]
                : [],
          },
        };
      }
      case "workQueue.priority": {
        priorityInputs.push(input);
        const { intent, reason } = input as {
          intent: string;
          reason?: string;
        };
        priority =
          intent === "boost"
            ? {
                mode: "boost",
                reason: reason ?? WORK_PRIORITY_BOOST_REASON,
                revision: "revision-2",
              }
            : null;
        return { ok: true, data: { priority } };
      }
      case "workQueue.attempts":
        return { ok: true, data: { items: [], more: false } };
      case "machinery.backgroundWork":
        backgroundInputs.push(input);
        return {
          ok: true,
          data: {
            count: 1,
            groups: [],
            items: [
              {
                id: "a".repeat(32),
                kind: "pass",
                workClass: "routine",
                label: "Synthetic parcel check",
                actor: null,
                state: "waiting",
                reason: "Waiting for carrier evidence.",
                record: null,
                run: null,
                eligibleAt: now,
                canRunNow: false,
              },
            ],
            observedAt: now,
            nextCursor: null,
            nextRelevantAt: null,
          },
        };
      case "observability.backgroundOverview":
        return {
          ok: true,
          data: {
            meta: {
              computedAt: now,
              fromCache: true,
              nightMode: false,
              quietHoursActive: false,
              quietHoursUntil: null,
            },
            data: null,
          },
        };
      case "machinery.scheduledJobs":
        return {
          ok: true,
          data: {
            observedAt: now,
            schedulerAvailable: true,
            runsAvailable: true,
            timeZone: "America/Los_Angeles",
            quietHours: {
              startHour: 23,
              endHour: 7,
              active: false,
              endsAt: null,
            },
            lastMailCheck: null,
            nextTickAt: now,
            maintenance: null,
            jobs: [],
          },
        };
      case "machinery.needsYou": {
        const paged = initial.state === "decision";
        const secondPage = (input as { offset?: number }).offset === 50;
        return {
          ok: true,
          data: {
            totalCount: paged ? 51 : 0,
            alertCount: 0,
            missingFactCount: paged ? 51 : 0,
            clusterCount: paged ? 51 : 0,
            items: paged
              ? [
                  {
                    id: `00000000-0000-4000-8000-00000000000${secondPage ? "2" : "1"}`,
                    clusterKey: secondPage
                      ? "lamp-label"
                      : "lamp-classification",
                    clusterCount: 1,
                    prompt: secondPage
                      ? "Confirm the lamp label"
                      : "Classify this lamp",
                    kind: "triage_decision",
                    primaryRef: {
                      entity: "product",
                      id: itemId,
                      label: "Synthetic lamp",
                    },
                    secondaryRef: null,
                    urgency: "missing_fact",
                    createdAt: now,
                    actions: [
                      {
                        id: "confirm",
                        kind: "classify_kind",
                        label: "Confirm",
                      },
                    ],
                  },
                ]
              : [],
            groups: [],
          },
        };
      }
      default:
        throw new Error(`Unexpected operation ${operation}`);
    }
  });
  function StatefulLedger() {
    const [search, setSearch] = useState(initial);
    return (
      <WorkLedger
        search={search}
        onSearch={(patch) =>
          setSearch((previous) => ({ ...previous, ...patch }))
        }
      />
    );
  }
  render(<StatefulLedger />, { wrapper: harness.wrapper });
  return {
    ledgerInputs,
    priorityInputs,
    backgroundInputs,
    setPriorityRead: (state: PriorityRead) => {
      priorityRead = state;
    },
  };
}

it("uses the scoped reason for the selected check even when ranked rows include it", async () => {
  const { ledgerInputs } = mount({ record: itemId });
  const casebook = screen.getByRole("complementary", { name: "Casebook" });
  expect(
    await within(casebook).findByText(/The retailer asked for sign-in/),
  ).toBeVisible();
  expect(
    ledgerInputs.filter((input) => (input as { id?: string }).id === itemId),
  ).toHaveLength(1);
});

it("keeps legacy member links in the queue and identifies All records", () => {
  expect(hubRowVisibility("/work")).toBe("always");
  expect(hubTabForPath("/work", { tab: "records" })?.tab.label).toBe(
    "All records",
  );
  for (const search of [
    {},
    { record: scopedId },
    { tab: "decide" },
    { domain: "finance" },
    { question: "question" },
    { cluster: "duplicates" },
    { piRecord: scopedId },
  ]) {
    expect(hubTabForPath("/work", search)?.tab.label).toBe(
      "Tasks and decisions",
    );
  }
});

it("preserves forecast positions and order when a resource is selected", () => {
  const filtered = workEntries({
    rows: [
      { ...row, key: "one", resource: "Mail" },
      { ...row, key: "two" },
      { ...row, key: "three", resource: "Mail" },
    ],
    scopedRows: [],
    live: [],
    goals: [],
    jobs: [],
    questions: [],
    ranked: true,
  }).filter((entry) => matchesWork(entry, { resource: "Mail" }));
  expect(
    filtered.map((entry) => (entry.kind === "record" ? entry.rank : null)),
  ).toEqual([1, 3]);
});

it("pages member decisions in the ledger with their selected details", async () => {
  mount({ state: "decision" });
  expect(
    await screen.findByRole("button", { name: /Classify this lamp/u }),
  ).toBeVisible();
  fireEvent.click(
    await screen.findByRole("button", { name: "Load more decisions" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: /Confirm the lamp label/u }),
  );
  const casebook = screen.getByRole("complementary", { name: "Casebook" });
  expect(
    within(casebook).getByRole("heading", {
      name: "Confirm the lamp label",
      level: 2,
    }),
  ).toBeVisible();
  expect(
    within(casebook).getByRole("button", { name: "Confirm" }),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Load more decisions" }),
  ).toBeNull();
});

it("offers dismissal for inherited priority using its revision", async () => {
  const { priorityInputs } = mount(
    {},
    {
      mode: "boost",
      reason: "Work inherited from the original order.",
      revision: "inherited:original-revision",
    },
  );
  fireEvent.click(
    await screen.findByRole("button", { name: /Synthetic lamp/ }),
  );
  const casebook = screen.getByRole("complementary", { name: "Casebook" });
  expect(await within(casebook).findByText("Inherited boost")).toBeVisible();
  expect(
    within(casebook).queryByRole("button", { name: "Undo move up" }),
  ).toBeNull();
  fireEvent.click(
    within(casebook).getByRole("button", { name: "Dismiss boost" }),
  );
  await waitFor(() =>
    expect(priorityInputs).toContainEqual({
      id: itemId,
      check,
      intent: "dismiss",
      revision: "inherited:original-revision",
    }),
  );
});

it("hides priority controls when the read times out, including for a retained row", async () => {
  const { setPriorityRead } = mount(
    { record: itemId },
    { mode: "boost", reason: "Synthetic boost", revision: "revision-1" },
  );
  const casebook = within(
    screen.getByRole("complementary", { name: "Casebook" }),
  );
  const refresh = async (state: Parameters<typeof setPriorityRead>[0]) => {
    setPriorityRead(state);
    const button = screen.getByRole("button", { name: "Refresh Work" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
  };
  const expectNoControls = async () => {
    await waitFor(() => {
      expect(
        casebook.queryByRole("button", { name: "Undo move up" }),
      ).toBeNull();
      expect(
        casebook.queryByRole("button", { name: "Dismiss boost" }),
      ).toBeNull();
      expect(casebook.queryByRole("button", { name: "Move up" })).toBeNull();
    });
    expect(
      casebook.getByRole("heading", { name: "Synthetic lamp" }),
    ).toBeVisible();
  };

  expect(
    await casebook.findByRole("button", { name: "Undo move up" }),
  ).toBeVisible();
  await refresh("timeout");
  await expectNoControls();
  await refresh("ready");
  expect(
    await casebook.findByRole("button", { name: "Undo move up" }),
  ).toBeVisible();
  await refresh("missing-with-timeout");
  await expectNoControls();
});

it("retains an unavailable priority until the deep-linked row returns with a successful read", async () => {
  const { setPriorityRead } = mount(
    { record: itemId },
    null,
    row.executor,
    "timeout",
  );
  const casebook = within(
    screen.getByRole("complementary", { name: "Casebook" }),
  );
  const refresh = screen.getByRole("button", { name: "Refresh Work" });
  const reread = async (state: Parameters<typeof setPriorityRead>[0]) => {
    setPriorityRead(state);
    await waitFor(() => expect(refresh).toBeEnabled());
    fireEvent.click(refresh);
    await waitFor(() => expect(refresh).toBeEnabled());
  };
  const expectRetained = () => {
    expect(screen.queryByRole("button", { name: /Synthetic lamp/ })).toBeNull();
    expect(casebook.getByRole("heading", { name: row.name })).toBeVisible();
  };

  expect(
    await casebook.findByRole("heading", { name: row.name }),
  ).toBeVisible();
  fireEvent.click(
    await screen.findByRole("button", { name: "Partial coverage" }),
  );
  expect(await screen.findByText(WORK_PRIORITY_TIMEOUT_WARNING)).toBeVisible();
  await reread("missing");
  expect(screen.queryByText(WORK_PRIORITY_TIMEOUT_WARNING)).toBeNull();
  expectRetained();
  expect(casebook.queryByRole("button", { name: "Move up" })).toBeNull();

  await reread("ready");
  expect(casebook.getByRole("button", { name: "Move up" })).toBeVisible();
  await reread("missing");
  expectRetained();
  expect(casebook.getByRole("button", { name: "Move up" })).toBeVisible();
});

it("keeps a human check ineligible for move up", async () => {
  mount({}, null, "human");
  fireEvent.click(
    await screen.findByRole("button", { name: /Synthetic lamp/ }),
  );
  const casebook = screen.getByRole("complementary", { name: "Casebook" });
  expect(
    await within(casebook).findByRole("heading", { name: "Synthetic lamp" }),
  ).toBeVisible();
  expect(
    within(casebook).queryByRole("button", { name: "Move up" }),
  ).toBeNull();
});

it("reads a deep-linked record outside the current page and keeps the ranked work available", async () => {
  const { ledgerInputs, priorityInputs } = mount({ record: scopedId });
  const casebook = screen.getByRole("complementary", { name: "Casebook" });
  expect(
    await within(casebook).findByRole("heading", { name: "Scoped lamp" }),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: /Synthetic lamp/ })).toBeVisible();
  expect(ledgerInputs).toContainEqual({ id: scopedId });
  expect(priorityInputs).toEqual([]);
  expect(
    within(casebook).getByText("80/100 · 1 open check · 1 exempt"),
  ).toBeVisible();
  const scoreAfter = within(casebook).getByText("99/100");
  expect(scoreAfter).toBeVisible();
  expect(scoreAfter.parentElement).toHaveTextContent(
    "+19 if verified · 99/100",
  );
  fireEvent.click(
    screen.getByRole("button", { name: /Synthetic parcel check/ }),
  );
  expect(
    within(casebook).getByText("Waiting for carrier evidence."),
  ).toBeVisible();
  expect(within(casebook).getByText(/^Earliest opportunity /u)).toBeVisible();
});

it("moves an outcome up in one click and uses the returned revision to undo", async () => {
  const { priorityInputs, ledgerInputs } = mount();
  fireEvent.click(
    await screen.findByRole("button", { name: /Synthetic lamp/ }),
  );
  const casebook = screen.getByRole("complementary", { name: "Casebook" });
  fireEvent.click(
    await within(casebook).findByRole("button", { name: "Move up" }),
  );
  await waitFor(() =>
    expect(priorityInputs).toEqual([
      {
        id: itemId,
        check,
        intent: "boost",
        revision: null,
      },
    ]),
  );
  const undo = await within(casebook).findByRole("button", {
    name: "Undo move up",
  });
  await waitFor(() => expect(undo).toBeEnabled());
  fireEvent.click(undo);
  await waitFor(() =>
    expect(priorityInputs).toContainEqual({
      id: itemId,
      check,
      intent: "undo",
      revision: "revision-2",
    }),
  );
  expect(
    await within(casebook).findByRole("button", { name: "Move up" }),
  ).toBeVisible();
  expect(
    ledgerInputs.filter((input) => !(input as { id?: string }).id),
  ).toHaveLength(1);
});

it("sends record search to the ledger operation and filters the live observations", async () => {
  const { ledgerInputs, backgroundInputs } = mount();
  expect(
    await screen.findByRole("button", { name: /Synthetic parcel check/ }),
  ).toBeVisible();
  expect(backgroundInputs).toContainEqual({
    includeItems: true,
    limit: 50,
    readOnly: true,
  });
  expect(screen.queryByText(/Showing the first .* live item/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Filters" }));
  fireEvent.click(await screen.findByRole("button", { name: "State" }));
  const waitingOption = await screen.findByRole("option", { name: "Waiting" });
  fireEvent.mouseMove(waitingOption);
  fireEvent.click(waitingOption);
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: /Synthetic lamp/ })).toBeNull(),
  );
  expect(
    screen.getByRole("button", { name: /Synthetic parcel check/ }),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Clear State filter" }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: /Synthetic lamp/ }),
    ).toBeVisible(),
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Search outcomes" }), {
    target: { value: "lamp" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await waitFor(() => expect(ledgerInputs).toContainEqual({ query: "lamp" }));
  expect(
    await screen.findByRole("button", { name: /Synthetic lamp/ }),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: /Synthetic parcel check/ }),
  ).toBeNull();
});

it("prioritizes a failed or expired source over a done sibling goal in the source strip", async () => {
  const { WorkSourceStrip } = await import("./work-source-strip");
  const baseGoal = {
    label: "Read mail",
    reason: "Ready",
    target: "Inbox",
    nextItemRule: "Newest first",
    schedule: null,
    nextAt: null,
    blocker: null,
    trend: null,
    secondaryMeasure: null,
    overlapNote: null,
    oldestWaitingAt: null,
    progress: {
      kind: "count" as const,
      value: 0,
      unit: "emails",
      shared: false,
      label: "0 left",
      detail: null,
    },
    sources: [],
  };
  render(
    <WorkSourceStrip
      entries={[]}
      sources={[
        {
          kind: "goal",
          key: "goal:find_old_order_email",
          title: "Backfill mail",
          step: "Done",
          resource: "Mail",
          state: "waiting",
          stateLabel: "Done",
          explanation: "Finished",
          next: null,
          goal: {
            ...baseGoal,
            id: "find_old_order_email",
            state: "done",
            stateLabel: "Done",
          },
        },
        {
          kind: "goal",
          key: "goal:read_new_mail",
          title: "Read new mail",
          step: "Expired",
          resource: "Mail",
          state: "waiting",
          stateLabel: "Token expired",
          explanation: "Reconnect mailbox",
          next: null,
          goal: {
            ...baseGoal,
            id: "read_new_mail",
            state: "failed",
            stateLabel: "Token expired",
            blocker: {
              summary: "Mailbox sign-in expired",
              actor: "member",
              untilAt: null,
              untilLabel: null,
            },
          },
        },
      ]}
      coverage
      onFilter={() => {}}
      onSelect={() => {}}
    />,
  );
  const mailButton = screen.getByRole("button", { name: /Mail/ });
  expect(mailButton).toHaveTextContent("Token expired");
  expect(mailButton).not.toHaveTextContent("Done");
  expect(mailButton).not.toHaveTextContent("No loaded work");
});
