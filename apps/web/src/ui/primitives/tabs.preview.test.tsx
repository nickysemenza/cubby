import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { Tabs, TabsList, TabsTrigger } from "./tabs";

const SHOT_DIR = import.meta.env.VITE_TABS_SHOT_DIR as string | undefined;

const VIEWS = [
  { value: "all", label: "All vendors", count: 1204 },
  { value: "charges", label: "Charges, no order", count: 14 },
  { value: "mail", label: "Order mail, no order", count: 418 },
  { value: "blocked", label: "Can't search this example mailbox", count: 0 },
  { value: "runs", label: "Runs", count: 3 },
] as const;

afterEach(() => cleanup());

const box = (element: Element) => element.getBoundingClientRect();

describe.each(["default", "pill", "line"] as const)("%s tabs", (variant) => {
  it.each([1440, 375])(
    "keep five long counted triggers apart at %i px",
    async (width) => {
      await page.viewport(width, 300);
      render(
        <div className="p-4">
          <Tabs defaultValue="all">
            <TabsList variant={variant} aria-label="Example views">
              {VIEWS.map(({ value, label, count }) => (
                <TabsTrigger key={value} value={value} count={count}>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>,
      );
      if (SHOT_DIR)
        await page.screenshot({
          path: `${SHOT_DIR}/tabs-${variant}-${width}.png`,
        });

      const list = screen.getByRole("tablist");
      const tabs = screen.getAllByRole("tab");
      // Content that outgrows its trigger is what ran into the next label.
      for (const tab of tabs)
        expect(tab.scrollWidth).toBeLessThanOrEqual(tab.clientWidth);
      for (const [index, tab] of tabs.slice(1).entries())
        expect(box(tab).left).toBeGreaterThanOrEqual(
          box(tabs[index]!).right - 0.5,
        );
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      expect(list.scrollWidth > list.clientWidth).toBe(width === 375);

      // Keyboard to the last tab: it scrolls fully into the list, so its inset
      // focus ring is whole, and the indicator lands on it.
      await userEvent.tab();
      await userEvent.keyboard("{End}{Enter}");
      const last = tabs.at(-1)!;
      expect(last).toHaveFocus();
      expect(last).toHaveAttribute("aria-selected", "true");
      const indicator = list.querySelector('[role="presentation"]')!;
      await waitFor(() => {
        expect(box(last).right).toBeLessThanOrEqual(box(list).right + 0.5);
        expect(box(last).left).toBeGreaterThanOrEqual(box(list).left - 0.5);
        expect(box(indicator).left).toBeCloseTo(box(last).left, 0);
        expect(box(indicator).width).toBeCloseTo(box(last).width, 0);
      });
      if (SHOT_DIR)
        await page.screenshot({
          path: `${SHOT_DIR}/tabs-${variant}-${width}-last.png`,
        });
    },
  );
});
