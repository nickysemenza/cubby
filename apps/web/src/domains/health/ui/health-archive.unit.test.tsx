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
    grants: [],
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
  };
  client.setQueryData(health.status.queryKey({ member: undefined }), status);
  client.setQueryData(health.status.queryKey({ member: second }), {
    ...status,
    member: second,
    owner: false,
    types: [],
    coverage: [],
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
    grants: [],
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
  };
  client.setQueryData(health.status.queryKey({ member: undefined }), status);
  client.setQueryData(health.status.queryKey({ member: second }), {
    ...status,
    member: second,
    owner: false,
    checks: [],
    types: [],
    coverage: [],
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
  view.unmount();
  client.clear();
});
