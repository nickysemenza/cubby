import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { RecordPill, RecordPillHost } from "./record-pill";

const mark = <span aria-hidden="true">•</span>;

afterEach(() => {
  cleanup();
});

it("keeps default RecordPill to one truncated line and reveals the full name via accessible name, hover, and keyboard focus", async () => {
  await page.viewport(640, 480);
  const fullName =
    "Synthetic Cedar Garden Storage Bench With Hinged Weatherproof Lid";

  render(
    <div style={{ width: 160 }} className="p-2">
      <a href="#synthetic-record" className="inline-flex max-w-full min-w-0">
        <RecordPill name={fullName} mark={mark} />
      </a>
    </div>,
  );

  const link = screen.getByRole("link", { name: fullName });
  const pill = link.querySelector("[data-entity-pill]") as HTMLElement;
  const nameEl = link.querySelector("[data-record-pill-name]") as HTMLElement;

  expect(pill).toHaveAttribute("title", fullName);
  expect(pill.getBoundingClientRect().height).toBeLessThanOrEqual(28);
  expect(nameEl.scrollWidth).toBeGreaterThan(nameEl.clientWidth);
  // Truncation also clips vertically, so the line must fit descenders.
  expect(nameEl.scrollHeight).toBeLessThanOrEqual(nameEl.clientHeight);
  expect(nameEl.clientHeight).toBeGreaterThanOrEqual(16);

  // Keyboard focus reveals the full name tooltip and Escape closes it.
  await userEvent.tab();
  expect(document.activeElement).toBe(link);
  await waitFor(() =>
    expect(screen.getByRole("tooltip")).toHaveTextContent(fullName),
  );
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());

  // Blur then mouse hover also reveals the full name tooltip.
  link.blur();
  // The pointer may already rest here from an earlier test, and only an arrival counts.
  await userEvent.unhover(pill);
  await userEvent.hover(pill);
  await waitFor(() =>
    expect(screen.getByRole("tooltip")).toHaveTextContent(fullName),
  );
});

it("wraps words cleanly when opt-in wrap='words' is used on a full-width value", async () => {
  await page.viewport(640, 480);
  const fullName =
    "Synthetic Cedar Garden Storage Bench With Hinged Weatherproof Lid";

  render(
    <div style={{ width: 220 }} className="p-2">
      <RecordPillHost host="default" wrap="words">
        <RecordPill name={fullName} fact={{ text: "$48.00" }} mark={mark} />
      </RecordPillHost>
    </div>,
  );

  const nameEl = screen.getByText(fullName);
  const factEl = screen.getByText("$48.00");
  const pill = nameEl.closest("[data-entity-pill]") as HTMLElement;

  // Wraps across multiple lines instead of clipping to a single line.
  expect(pill.getBoundingClientRect().height).toBeGreaterThan(32);
  expect(nameEl.scrollWidth).toBeLessThanOrEqual(nameEl.clientWidth + 1);
  // Fact stays on one line.
  expect(factEl.getBoundingClientRect().height).toBeLessThanOrEqual(24);
});
