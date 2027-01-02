import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";

import { HealthArchive } from "./health-archive";

it("distinguishes a stale empty read from denial and clears the filter when switching members", () => {
  const client = new QueryClient({
    defaultOptions: { queries: { refetchOnMount: false } },
  });
  const first = testShortcode("ledgerParty", "LPY-2222");
  const second = testShortcode("ledgerParty", "LPY-3333");
  const members = [
    { id: first, name: "First" },
    { id: second, name: "Second" },
  ];
  const type = "HKQuantityTypeIdentifierBodyMass";
  const status = {
    member: first,
    members,
    owner: true,
    generation: null,
    checks: [],
    run: null,
    reportedAt: null,
    connected: true,
    types: [type],
    coverage: [
      {
        type,
        count: 0,
        earliest: null,
        latest: null,
        complete: true,
        checkedAt: "2020-01-01T00:00:00.000Z",
      },
    ],
    presentation: {
      summary: {
        connected: true,
        isSyncing: false,
        isStale: false,
        hasIssues: false,
        hasUncheckedTypes: false,
        isAllChecked: true,
        totalTypes: 1,
        checkedTypes: 1,
        incompleteTypes: 0,
        failedTypes: 0,
        failedTitle: null,
        waitingForUnlockTypes: 0,
        needsAuthorizationTypes: 0,
        unavailableTypes: 0,
        limitedHistoryTypes: 0,
        totalSamples: 0,
        measurementsWithSamples: 0,
        oldestSample: null,
        lastCheckedAt: "2020-01-01T00:00:00.000Z",
        statusBadge: {
          text: "Up to date",
          tone: "positive" as const,
          icon: "check",
        },
        progressFraction: 1,
        progressHeadline: "History imported · 1 of 1 types",
        attentionSummary: null,
      },
      narrative: {
        title: "Up to date",
        tone: "positive" as const,
        syncing: false,
        historyDone: 1,
        historyTotal: 1,
        runLine: null,
        etaLine: null,
        nowLine: null,
        nextLine: null,
        keepOpenLine: null,
        freshnessLine: null,
        lastCheckedAt: "2020-01-01T00:00:00.000Z",
        stalledSince: null,
        retryAt: null,
      },
      measurements: [
        {
          type,
          title: "Weight",
          icon: "weight",
          supportsSeriesChart: true,
          stateLabel: "Possibly stale",
          tone: "warning" as const,
          isSyncing: false,
          dateSpan: null,
          checkedAt: "2020-01-01T00:00:00.000Z",
          earliestAuthorized: null,
          count: 0,
          complete: true,
        },
      ],
    },
  };
  client.setQueryData(health.status.queryKey({ member: undefined }), status);
  client.setQueryData(health.status.queryKey({ member: second }), {
    ...status,
    member: second,
    owner: false,
    types: [],
    coverage: [],
    presentation: {
      ...status.presentation,
      measurements: [],
    },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <HealthArchive />
    </QueryClientProvider>,
  );
  expect(screen.queryByText("No samples returned")).toBeNull();
  const search = screen.getByRole("textbox", { name: "Find a measurement" });
  fireEvent.change(search, { target: { value: "weight" } });
  expect(screen.getByText("Weight")).toBeTruthy();
  fireEvent.change(search, { target: { value: "" } });
  fireEvent.click(screen.getByText("Show all measurements"));
  expect(screen.getByText("No samples returned")).toBeTruthy();
  expect(screen.getByText(/Possibly stale/)).toBeTruthy();
  expect(screen.queryByText(/permission denied/i)).toBeNull();
  expect(screen.queryByText("Health client access")).toBeNull();
  fireEvent.change(
    screen.getByRole("textbox", { name: "Find a measurement" }),
    { target: { value: "sleep" } },
  );
  expect(screen.getByText("No matching measurements.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Second" }));
  expect(screen.getByText("No measurements shared yet.")).toBeTruthy();
  expect(screen.queryByText("No matching measurements.")).toBeNull();
  view.unmount();
  client.clear();
});

it("shows an unlock pause even when an incomplete batch just arrived", () => {
  const client = new QueryClient({
    defaultOptions: { queries: { refetchOnMount: false } },
  });
  const first = testShortcode("ledgerParty", "LPY-2222");
  const second = testShortcode("ledgerParty", "LPY-3333");
  const members = [
    { id: first, name: "First" },
    { id: second, name: "Second" },
  ];
  const type = "HKQuantityTypeIdentifierBodyMass";
  const status = {
    member: first,
    members,
    owner: true,
    generation: null,
    checks: [{ type, state: "waitingForUnlock" }],
    run: null,
    reportedAt: null,
    connected: true,
    types: [type],
    coverage: [
      {
        type,
        count: 0,
        earliest: null,
        latest: null,
        complete: false,
        checkedAt: new Date().toISOString(),
      },
    ],
    presentation: {
      summary: {
        connected: true,
        isSyncing: false,
        isStale: false,
        hasIssues: true,
        hasUncheckedTypes: true,
        isAllChecked: false,
        totalTypes: 1,
        checkedTypes: 0,
        incompleteTypes: 1,
        failedTypes: 0,
        failedTitle: null,
        waitingForUnlockTypes: 1,
        needsAuthorizationTypes: 0,
        unavailableTypes: 0,
        limitedHistoryTypes: 0,
        totalSamples: 0,
        measurementsWithSamples: 0,
        oldestSample: null,
        lastCheckedAt: new Date().toISOString(),
        statusBadge: { text: "Paused", tone: "warning" as const, icon: "lock" },
        progressFraction: 0,
        progressHeadline: "History imported · 0 of 1 types",
        attentionSummary: null,
      },
      narrative: {
        title: "Paused",
        tone: "warning" as const,
        syncing: false,
        historyDone: 0,
        historyTotal: 1,
        runLine:
          "Unlock your iPhone to continue. Health data is locked while it’s locked.",
        etaLine: null,
        nowLine: null,
        nextLine: null,
        keepOpenLine: null,
        freshnessLine: null,
        lastCheckedAt: new Date().toISOString(),
        stalledSince: null,
        retryAt: null,
      },
      measurements: [
        {
          type,
          title: "Weight",
          icon: "weight",
          supportsSeriesChart: true,
          stateLabel: "Waiting for iPhone unlock",
          tone: "warning" as const,
          isSyncing: false,
          dateSpan: null,
          checkedAt: new Date().toISOString(),
          earliestAuthorized: null,
          count: 0,
          complete: false,
        },
      ],
    },
  };
  client.setQueryData(health.status.queryKey({ member: undefined }), status);
  client.setQueryData(health.status.queryKey({ member: second }), {
    ...status,
    member: second,
    owner: false,
    checks: [],
    types: [],
    coverage: [],
    presentation: {
      ...status.presentation,
      measurements: [],
    },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <HealthArchive />
    </QueryClientProvider>,
  );
  expect(screen.getByText("Paused")).toBeTruthy();
  expect(screen.getByText(/Unlock your iPhone to continue/)).toBeTruthy();
  expect(screen.queryByText(/Importing|Checking/)).toBeNull();
  expect(screen.queryByText("No samples returned")).toBeNull();
  fireEvent.click(screen.getByText("Show all measurements"));
  expect(screen.getAllByText("Waiting for iPhone unlock")).toHaveLength(1);
  view.unmount();
  client.clear();
});

it("does not repeat No samples returned on both sides of an empty checked row", () => {
  const client = new QueryClient({
    defaultOptions: { queries: { refetchOnMount: false } },
  });
  const first = testShortcode("ledgerParty", "LPY-2222");
  const type = "HKQuantityTypeIdentifierStepCount";
  const checkedAt = new Date().toISOString();
  client.setQueryData(health.status.queryKey({ member: undefined }), {
    member: first,
    members: [{ id: first, name: "First" }],
    owner: true,
    generation: null,
    checks: [],
    run: null,
    reportedAt: null,
    connected: true,
    types: [type],
    coverage: [
      {
        type,
        count: 0,
        earliest: null,
        latest: null,
        complete: true,
        checkedAt,
      },
    ],
    presentation: {
      summary: {
        connected: true,
        isSyncing: false,
        isStale: false,
        hasIssues: false,
        hasUncheckedTypes: false,
        isAllChecked: true,
        totalTypes: 1,
        checkedTypes: 1,
        incompleteTypes: 0,
        failedTypes: 0,
        failedTitle: null,
        waitingForUnlockTypes: 0,
        needsAuthorizationTypes: 0,
        unavailableTypes: 0,
        limitedHistoryTypes: 0,
        totalSamples: 0,
        measurementsWithSamples: 0,
        oldestSample: null,
        lastCheckedAt: checkedAt,
        statusBadge: {
          text: "Up to date",
          tone: "positive" as const,
          icon: "check",
        },
        progressFraction: 1,
        progressHeadline: "History imported · 1 of 1 types",
        attentionSummary: null,
      },
      narrative: {
        title: "Up to date",
        tone: "positive" as const,
        syncing: false,
        historyDone: 1,
        historyTotal: 1,
        runLine: null,
        etaLine: null,
        nowLine: null,
        nextLine: null,
        keepOpenLine: null,
        freshnessLine: null,
        lastCheckedAt: checkedAt,
        stalledSince: null,
        retryAt: null,
      },
      measurements: [
        {
          type,
          title: "Steps",
          icon: "steps",
          supportsSeriesChart: true,
          stateLabel: "No samples returned",
          tone: "neutral" as const,
          isSyncing: false,
          dateSpan: null,
          checkedAt,
          earliestAuthorized: null,
          count: 0,
          complete: true,
        },
      ],
    },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <HealthArchive />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("Show all measurements"));
  expect(screen.getAllByText("No samples returned")).toHaveLength(1);
  expect(screen.getByText("Checked")).toBeTruthy();
  view.unmount();
  client.clear();
});
