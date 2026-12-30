import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import * as echarts from "echarts/core";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { locationReadFixture } from "~/domains/location/ui/location-read.fixtures";
import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { HierarchySunburst } from "./hierarchy-view";

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

const node = (
  code: string,
  name: string,
  directItemCount: number,
  totalItemCount: number,
  children: ReturnType<typeof locationReadFixture>[] = [],
) =>
  locationReadFixture({
    id: testShortcode("location", code),
    name,
    type: "room",
    directItemCount,
    totalItemCount,
    children,
  });

it("adds a sunburst wedge for holdings directly in the focused location", async () => {
  const root = node("LOC-STRG", "Storage", 9, 10, [
    node("LOC-BOX1", "Box", 1, 1),
  ]);
  harness.queryClient.setQueryData(location.makeTree.queryKey(), [root]);

  render(<HierarchySunburst entity="location" />, {
    wrapper: harness.wrapper,
  });

  const chart = await screen.findByRole("img", {
    name: "Storage sunburst breakdown",
  });
  expect(chart).toBeVisible();

  await waitFor(() => {
    const instance = echarts.getInstanceByDom(chart);
    const option = instance?.getOption() as
      | { series?: Array<{ data?: Array<{ name?: string; value?: number }> }> }
      | undefined;
    expect(option?.series?.[0]?.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Held here", value: 9 }),
        expect.objectContaining({ name: "Box", value: 1 }),
      ]),
    );
  });

  const legend = within(screen.getByRole("list", { name: "Storage by level" }));
  expect(legend.getByText("Held here")).toBeVisible();
  expect(legend.getByText("Box")).toBeVisible();
});

it("goes back relative to the resolved hierarchy after a stale path is shortened", async () => {
  const item = node("LOC-ITEM", "Item", 1, 1);
  const bin = node("LOC-BIN1", "Bin", 0, 1, [item]);
  const shelf = node("LOC-SHLF", "Shelf", 0, 1, [bin]);
  const otherShelf = node("LOC-OTHR", "Other shelf", 1, 1);
  const root = node("LOC-STRG", "Storage", 0, 2, [shelf, otherShelf]);

  harness.queryClient.setQueryData(location.makeTree.queryKey(), [root]);
  render(<HierarchySunburst entity="location" />, {
    wrapper: harness.wrapper,
  });

  fireEvent.click(await screen.findByRole("button", { name: /Shelf/ }));
  fireEvent.click(await screen.findByRole("button", { name: /Bin/ }));
  expect(
    await screen.findByRole("img", { name: "Bin sunburst breakdown" }),
  ).toBeVisible();

  const shortenedRoot = node("LOC-STRG", "Storage", 0, 2, [
    node("LOC-SHLF", "Shelf", 0, 1, [item]),
    otherShelf,
  ]);
  act(() => {
    harness.queryClient.setQueryData(location.makeTree.queryKey(), [
      shortenedRoot,
    ]);
  });

  expect(
    await screen.findByRole("img", { name: "Shelf sunburst breakdown" }),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /Back to Storage/ }));
  expect(
    await screen.findByRole("img", { name: "Storage sunburst breakdown" }),
  ).toBeVisible();
});
