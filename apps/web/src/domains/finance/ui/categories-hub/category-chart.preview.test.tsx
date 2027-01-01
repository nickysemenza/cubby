import { render, screen, waitFor } from "@testing-library/react";
import { getInstanceByDom } from "echarts/core";
import { type ComponentProps, useState } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { COLOR_TREE } from "~/domains/color/ui/color.fixtures";
import { formatCount } from "~/lib/number-format";
import type { RollupNode } from "~/ui/data-ink/rollup-tree";
import { type RecordSlice, SunburstChart } from "~/ui/data-ink/sunburst-chart";

import { buildColorTree } from "./category-chart-trees";

afterEach(() => document.documentElement.removeAttribute("data-theme"));

const node = (
  name: string,
  own: number,
  children?: RollupNode[],
): RollupNode => ({
  id: name,
  name,
  linked: true,
  own,
  total: own + (children ?? []).reduce((sum, { total }) => sum + total, 0),
  ...(children ? { children } : {}),
});

const TREE: RollupNode = {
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

function show(
  root: RollupNode,
  props: Partial<ComponentProps<typeof SunburstChart>> = {},
) {
  const onOpen = vi.fn();
  function Host() {
    const [focusId, setFocusId] = useState<string>();
    return (
      <div className="min-h-screen bg-background p-4 text-foreground">
        <SunburstChart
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

const chart = () =>
  getInstanceByDom(
    document.querySelector<HTMLElement>("[_echarts_instance_]")!,
  );

/** The names drawn in each ring, read back from the live chart. */
interface Drawn {
  id?: string;
  itemStyle: { color: string };
  children?: Drawn[];
}
const drawn = (): Drawn[] => {
  const option = chart()?.getOption() as
    | { series?: { data: Drawn[] }[] }
    | undefined;
  return option?.series?.[0]?.data ?? [];
};
const names = () => drawn().map(({ id }) => id);

/** Click the chart at an angle clockwise from the top, a share of the way out. */
async function clickAt(degrees: number, out: number) {
  const canvas = document.querySelector("canvas")!;
  const half = canvas.getBoundingClientRect().width / 2;
  const angle = (degrees * Math.PI) / 180;
  await userEvent.click(canvas, {
    position: {
      x: half + half * out * Math.sin(angle),
      y: half - half * out * Math.cos(angle),
    },
  });
}

it.each([
  [1280, "light"],
  [1280, "dark"],
  [390, "light"],
  [390, "dark"],
] as const)("fits %i px in %s", async (width, theme) => {
  await page.viewport(width, 900);
  document.documentElement.setAttribute("data-theme", theme);
  show(TREE);
  await waitFor(() => expect(names()).toContain("Kitchen"));
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
});

it("zooms into a branch, opens an end slice, and goes back", async () => {
  await page.viewport(1280, 900);
  const onOpen = show(TREE);
  await waitFor(() => expect(names()).toContain("Kitchen"));
  expect(names()).not.toContain("Refunded");
  expect(screen.getByText(/Not drawn/u)).toHaveTextContent("Refunded −6");

  // Kitchen is the largest branch, so it starts at the top.
  await clickAt(30, 0.3);
  await waitFor(() => expect(names()).not.toContain("Workshop"));
  // Cookware is now the largest, and Stock pots its largest child.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await clickAt(10, 0.75);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: "Stock pots" }),
  );
  await userEvent.click(
    screen.getByRole("button", { name: "← Back to Everything" }),
  );
  await waitFor(() => expect(names()).toContain("Workshop"));
});

it("keeps the zoomed-in controls on a phone screen", async () => {
  await page.viewport(390, 900);
  const long = "Replacement parts for small kitchen appliances";
  show(
    node("Everything in the house and the garden", 0, [
      node(long, 2, [node("Blades", 3)]),
    ]),
    { focusLink: ({ name }) => <a href="#record">{name}</a> },
  );
  (await screen.findByRole("button", { name: /^Replacement/u })).click();
  await screen.findByRole("button", { name: /Back to Everything/u });
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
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
  show(buildColorTree(COLOR_TREE));
  const red = COLOR_TREE.families.find(({ family }) => family === "Red");
  await waitFor(() => expect(names()).toContain("family:Red"));
  const probe = document.createElement("span");
  probe.style.color = red!.hex;
  document.body.append(probe);
  expect(drawn().find(({ id }) => id === "family:Red")?.itemStyle.color).toBe(
    getComputedStyle(probe).color,
  );
  probe.remove();
});

/** A host that keeps the open slice, as the page's URL does. */
function showRecords() {
  const preview = vi.fn(({ node, ownOnly }: RecordSlice) => (
    <p>{`Preview of ${node.name}${ownOnly ? " itself" : ""}`}</p>
  ));
  function Host() {
    const [focusId, setFocusId] = useState<string>();
    const [openId, setOpenId] = useState<string>();
    return (
      <div className="min-h-screen bg-background p-4 text-foreground">
        <SunburstChart
          root={TREE}
          focusId={focusId}
          onFocus={(id) => {
            setFocusId(id);
            setOpenId(undefined);
          }}
          formatValue={formatCount}
          records={{
            openId,
            onOpenChange: setOpenId,
            preview,
            list: ({ node, ownOnly }) => (
              <div>
                <h2>{`Records of ${node.name}${ownOnly ? " itself" : ""}`}</h2>
                <button type="button" onClick={() => setOpenId(undefined)}>
                  All slices
                </button>
              </div>
            ),
          }}
        />
      </div>
    );
  }
  render(<Host />);
  return preview;
}

it("previews a slice the mouse rests on, and none it passes over", async () => {
  await page.viewport(1280, 900);
  const preview = showRecords();
  await waitFor(() => expect(names()).toContain("Kitchen"));
  const canvas = document.querySelector("canvas")!;
  const half = canvas.getBoundingClientRect().width / 2;
  await userEvent.hover(canvas, { position: { x: half + 5, y: half * 0.7 } });
  expect(preview).not.toHaveBeenCalled();
  expect(await screen.findByText("Preview of Kitchen")).toBeVisible();
  await userEvent.hover(canvas, { position: { x: 2, y: 2 } });
  await waitFor(() =>
    expect(screen.queryByText("Preview of Kitchen")).toBeNull(),
  );
});

it("lists an end slice's records beside the chart and returns to the branches", async () => {
  await page.viewport(1280, 900);
  showRecords();
  (await screen.findByRole("button", { name: /^Garden/u })).focus();
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByText("Records of Garden")).toBeVisible();
  expect(screen.getByRole("region", { name: "Garden records" })).toHaveFocus();
  await userEvent.click(screen.getByRole("button", { name: "All slices" }));
  await userEvent.click(screen.getByRole("button", { name: /^Kitchen/u }));
  // What Kitchen holds outside its branches is a slice of its own.
  await userEvent.click(
    await screen.findByRole("button", { name: /^Directly here/u }),
  );
  expect(await screen.findByText("Records of Kitchen itself")).toBeVisible();
  // Zooming out leaves the slice behind.
  await userEvent.click(
    screen.getByRole("button", { name: "← Back to Everything" }),
  );
  expect(
    await screen.findByRole("button", { name: /^Workshop/u }),
  ).toBeVisible();
});
