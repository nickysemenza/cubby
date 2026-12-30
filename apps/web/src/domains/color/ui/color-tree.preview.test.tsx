import { render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import type { FamilyChoice } from "./color-tree-model";
import { ColorTreePage, ColorTreeView } from "./color-tree-page";
import { COLOR_TREE, largeColorTree } from "./color.fixtures";

const SHOTS = import.meta.env.VITE_COLOR_SHOT_DIR as string | undefined;

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  document.documentElement.removeAttribute("data-theme");
});

function show(tree = COLOR_TREE, initial?: FamilyChoice) {
  const harness = createEditorBrowserTestHarness();
  const calls: { operation: string; input: unknown }[] = [];
  const restoreDispatch = overrideOperationDispatch(
    async (operation, input) => {
      calls.push({ operation, input });
      return operation === "color.setColor"
        ? {
            ok: true,
            data: {
              ...tree.colors.find(({ record }) => record)?.record,
              changed: true,
            },
          }
        : { ok: true, data: [] };
    },
  );
  restore = () => {
    restoreDispatch();
    harness.dispose();
  };
  function Host() {
    const [choice, setChoice] = useState(initial);
    return (
      <div className="min-h-screen bg-background p-4 text-foreground md:p-6">
        <ColorTreeView tree={tree} choice={choice} onChoose={setChoice} />
      </div>
    );
  }
  render(<Host />, { wrapper: harness.wrapper });
  return calls;
}

async function capture(name: string) {
  if (!SHOTS) return;
  await waitFor(() =>
    expect(
      [...document.querySelectorAll("img")].filter(
        (img) =>
          !img.complete && img.getBoundingClientRect().top < window.innerHeight,
      ),
    ).toHaveLength(0),
  );
  await new Promise((resolve) => setTimeout(resolve, 350));
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

it.each([
  [1280, "light"],
  [1280, "dark"],
  [768, "light"],
  [768, "dark"],
  [390, "light"],
  [390, "dark"],
] as const)("fits %i px in %s", async (width, theme) => {
  await page.viewport(width, 900);
  document.documentElement.setAttribute("data-theme", theme);
  show();
  // Red has the most products, so it opens first.
  expect(await screen.findByRole("heading", { name: "Red" })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Blue" })).toBeNull();
  expect(document.documentElement.scrollWidth).toBe(width);
  await capture(`chart-${width}-${theme}`);

  await userEvent.click(screen.getByRole("button", { name: "All" }));
  expect(await screen.findByRole("heading", { name: "Blue" })).toBeVisible();
  expect(document.documentElement.scrollWidth).toBe(width);
  await capture(`chart-all-${width}-${theme}`);
  await userEvent.click(screen.getByRole("button", { name: /^Red/u }));

  await userEvent.click(
    await screen.findByRole("button", { name: /Bramble & Co burgundy/u }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(
    within(dialog).getByText(
      "From a photo. 9 products in this color, 1 with its own shade.",
    ),
  ).toBeVisible();
  await capture(`editor-${width}-${theme}`);
});

it("reads family, word, brand color, products and lights a node's path", async () => {
  await page.viewport(1280, 900);
  show();
  const node = await screen.findByRole("button", {
    name: /Bramble & Co burgundy/u,
  });
  const word = screen.getByRole("button", { name: /^burgundy Shared/u });
  const product = screen.getByRole("link", {
    name: "Crew tee, has its own shade",
  });
  expect(product).toHaveAttribute(
    "href",
    expect.stringMatching(/^\/products\/PRD-/u),
  );
  const order = [
    screen.getByRole("heading", { name: "Red" }),
    word,
    node,
    product,
  ];
  for (const [index, item] of order.slice(1).entries())
    expect(
      order[index]!.compareDocumentPosition(item) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

  const lit = () =>
    [...document.querySelectorAll(".ct-line")].filter(
      (line) => getComputedStyle(line).strokeWidth === "2px",
    ).length;
  await userEvent.hover(node);
  expect(lit()).toBe(2);
  await capture("chart-hover");
  // A word lights its own line and one per brand.
  await userEvent.hover(word);
  expect(lit()).toBe(3);
});

it("saves the color brands share", async () => {
  await page.viewport(1280, 900);
  const calls = show();
  const node = await screen.findByRole("button", {
    name: /^Other brands burgundy/u,
  });
  await userEvent.click(node);
  const dialog = await screen.findByRole("dialog");
  expect(
    within(dialog).getByText(
      "Suggested. 3 products in this color. Brands with a shade of their own keep it.",
    ),
  ).toBeVisible();
  const shade = within(dialog).getByRole("textbox", { name: "Shade" });
  await userEvent.fill(shade, "nope");
  const save = within(dialog).getByRole("button", { name: "Save color" });
  expect(save).toBeDisabled();
  expect(within(dialog).getByRole("alert")).toHaveTextContent("hex shade");
  await userEvent.fill(shade, "7a2036");
  await userEvent.click(save);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(calls.at(-1)).toMatchObject({
    operation: "color.setColor",
    input: {
      name: "burgundy",
      brandId: null,
      family: "Red",
      hex: "#7A2036",
    },
  });
  await waitFor(() => expect(node).toHaveFocus());
});

it("draws every family of a large chart quickly", async () => {
  await page.viewport(1280, 900);
  const start = performance.now();
  show(largeColorTree(400), "All");
  expect(await screen.findAllByRole("heading", { level: 2 })).toHaveLength(16);
  const took = performance.now() - start;
  console.info(`400 colors drew in ${Math.round(took)} ms`);
});

it("says when nothing is there", async () => {
  await page.viewport(390, 700);
  show({ families: [], words: [], colors: [] });
  expect(await screen.findByText("No colors yet.")).toBeVisible();
});

it("offers every color when a family has none", async () => {
  await page.viewport(390, 700);
  show(COLOR_TREE, "Purple");
  expect(await screen.findByText("No purple colors.")).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Show all colors" }),
  );
  expect(await screen.findByRole("heading", { name: "Red" })).toBeVisible();
});

it("shows the page loading, failing and recovering", async () => {
  await page.viewport(1280, 900);
  const path = "/_authenticated/categories/colors";
  const harness = createEditorBrowserTestHarness({
    initialPath: path,
    route: {
      path,
      component: ColorTreePage,
      validateSearch: (search) => search,
    },
  });
  let answer: (ok: boolean) => void = () => {};
  const restoreDispatch = overrideOperationDispatch((operation) =>
    operation === "color.colorTree"
      ? new Promise((resolve, reject) => {
          answer = (ok) =>
            ok
              ? resolve({ ok: true, data: COLOR_TREE })
              : reject(new Error("The server did not answer."));
        })
      : Promise.resolve({ ok: true, data: [] }),
  );
  restore = () => {
    restoreDispatch();
    harness.dispose();
  };
  render(null, { wrapper: harness.wrapper });
  expect(await screen.findByLabelText("Loading colors…")).toBeInTheDocument();
  await capture("page-loading");
  answer(false);
  const retry = await screen.findByRole("button", {
    name: /try again|retry/iu,
  });
  await capture("page-error");
  await userEvent.click(retry);
  answer(true);
  expect(await screen.findByRole("heading", { name: "Red" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /^Blue/u }));
  await waitFor(() =>
    expect(harness.router.state.location.search).toEqual({ family: "Blue" }),
  );
});
