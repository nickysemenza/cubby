import { render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { COLOR_TREE } from "~/domains/color/ui/color.fixtures";
import { formatCount } from "~/lib/number-format";
import { FanChart } from "~/ui/data-ink/fan-chart";
import type { FanNode } from "~/ui/data-ink/fan-chart-layout";

import { buildColorFan } from "./category-chart-trees";

afterEach(() => document.documentElement.removeAttribute("data-theme"));

const node = (name: string, own: number, children?: FanNode[]): FanNode => ({
  id: name,
  name,
  linked: true,
  own,
  total: own + (children ?? []).reduce((sum, { total }) => sum + total, 0),
  ...(children ? { children } : {}),
});

const TREE: FanNode = {
  ...node("Everything", 0, [
    node("Kitchen", 12, [
      node("Cookware", 40, [node("Copper pans", 9), node("Stock pots", 14)]),
      node("Utensils & prep tools", 61),
      node("Small appliances", 8),
    ]),
    node("Workshop", 0, [
      node("Hand tools", 30, [node("Chisels", 12), node("Hand planes", 7)]),
      node("Abrasives", 22),
    ]),
    node("Garden", 35),
    node("Refunded", -6),
  ]),
  linked: false,
};

function show(root: FanNode, props: { compact?: boolean } = {}) {
  const onOpen = vi.fn();
  function Host() {
    const [focusId, setFocusId] = useState<string>();
    return (
      <div className="min-h-screen bg-background p-4 text-foreground">
        <FanChart
          root={root}
          focusId={focusId}
          onFocus={setFocusId}
          onOpen={onOpen}
          formatValue={formatCount}
          {...props}
        />
      </div>
    );
  }
  render(<Host />);
  return onOpen;
}

const wedge = (id: string) =>
  document.querySelector<SVGPathElement>(`[data-node="${id}"]`);

it.each([
  [1280, "light"],
  [1280, "dark"],
  [390, "light"],
  [390, "dark"],
] as const)("fits %i px in %s", async (width, theme) => {
  await page.viewport(width, 900);
  document.documentElement.setAttribute("data-theme", theme);
  show(TREE);
  await waitFor(() => expect(wedge("Kitchen")).toBeVisible());
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  for (const text of document.querySelectorAll("svg text"))
    expect(Number.parseFloat(getComputedStyle(text).fontSize)).toBeGreaterThan(
      10.9,
    );
});

it("zooms into a branch, opens an end wedge, and goes back", async () => {
  await page.viewport(1280, 900);
  const onOpen = show(TREE);
  await waitFor(() => expect(wedge("Kitchen")).toBeVisible());
  expect(wedge("Refunded")).toBeNull();
  expect(screen.getByText(/Not drawn/u)).toHaveTextContent("Refunded −6");

  await userEvent.click(wedge("Kitchen")!);
  await waitFor(() => expect(wedge("Workshop")).toBeNull());
  await userEvent.click(wedge("Stock pots")!);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: "Stock pots" }),
  );
  await userEvent.click(
    screen.getByRole("button", { name: "← Back to Everything" }),
  );
  await waitFor(() => expect(wedge("Workshop")).toBeVisible());
});

it("reaches every branch from the list with a keyboard", async () => {
  await page.viewport(1280, 900);
  const onOpen = show(TREE, { compact: true });
  (await screen.findByRole("button", { name: /^Workshop/u })).focus();
  await userEvent.keyboard("{Enter}");
  (await screen.findByRole("button", { name: /^Abrasives/u })).focus();
  await userEvent.keyboard("{Enter}");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: "Abrasives" }),
  );
});

it("paints colors in their real shade", async () => {
  await page.viewport(1280, 900);
  show(buildColorFan(COLOR_TREE));
  const red = COLOR_TREE.families.find(({ family }) => family === "Red");
  await waitFor(() => expect(wedge("family:Red")).toBeVisible());
  const probe = document.createElement("span");
  probe.style.color = red!.hex;
  document.body.append(probe);
  expect(wedge("family:Red")).toHaveAttribute(
    "fill",
    getComputedStyle(probe).color,
  );
  probe.remove();
});
