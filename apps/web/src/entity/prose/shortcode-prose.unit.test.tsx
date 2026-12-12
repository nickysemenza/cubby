import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  referenceTitleQueryOptions,
  type ReferenceTitle,
} from "~/entity/components/ref-link/reference-title";
import { entityPreviewQueryOptions } from "~/entity/entity-query";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { MarkdownText } from "./markdown";
import { ShortcodeProse } from "./shortcode-prose";

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
  const images = [
    ["IMG-4S9Q", "Front photo"],
    ["IMG-R6MW", "Side photo"],
    ["IMG-4S9QZ", "Back photo"],
  ] as const;
  for (const [id, title] of images) {
    harness.queryClient.setQueryData(
      referenceTitleQueryOptions("image", id).queryKey,
      (): ReferenceTitle => ({
        title,
        emoji: null,
        qualifier: null,
        fact: null,
      }),
    );
  }
  harness.queryClient.setQueryData(
    entityPreviewQueryOptions("product", "PRD-4K7M").queryKey,
    { id: "PRD-4K7M", name: "Test paint", displayImages: [] },
  );
});

afterEach(() => {
  harness.dispose();
});

describe("shortcodes in prose", () => {
  it("links multiple canonical and legacy codes without swallowing punctuation or lookalikes", () => {
    render(
      <p>
        <ShortcodeProse>
          {
            "Compare IMG-4S9Q, img-r6mw, IMG-4S9QZ, and P-4K7M; leave XIMG-4S9Q, IMG-4S9QZZ, IMG-4I9Q, and /IMG-4S9Q alone."
          }
        </ShortcodeProse>
      </p>,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByRole("link", { name: "Front photo" })).toHaveAttribute(
      "href",
      "/images/IMG-4S9Q",
    );
    expect(screen.getByRole("link", { name: "Side photo" })).toHaveAttribute(
      "href",
      "/images/IMG-R6MW",
    );
    expect(screen.getByRole("link", { name: "Test paint" })).toHaveAttribute(
      "href",
      "/products/PRD-4K7M",
    );
    expect(screen.getByRole("link", { name: "Back photo" })).toHaveAttribute(
      "href",
      "/images/IMG-4S9QZ",
    );
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(4);
    expect(
      links.every((link) => link.querySelector("[data-entity-pill]")),
    ).toBe(true);
    expect(screen.getByText(/leave XIMG-4S9Q, IMG-4S9QZZ/)).toBeVisible();
  });

  it("uses pills for shortcode links and preserves custom link labels and code", () => {
    render(
      <MarkdownText>
        {
          "**IMG-4S9Q**, [IMG-R6MW](/images/IMG-R6MW), and [Photo notes](/images/IMG-4S9Q), then `IMG-2F9Q`.\n\n```\nIMG-3J8W\n```"
        }
      </MarkdownText>,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByRole("link", { name: "Front photo" })).toHaveAttribute(
      "href",
      "/images/IMG-4S9Q",
    );
    expect(screen.getByRole("link", { name: "Side photo" })).toHaveAttribute(
      "href",
      "/images/IMG-R6MW",
    );
    expect(screen.getByRole("link", { name: "Photo notes" })).toHaveAttribute(
      "href",
      "/images/IMG-4S9Q",
    );
    expect(screen.getAllByRole("link")).toHaveLength(3);
    expect(screen.getByText("IMG-2F9Q").closest("code")).toBeInTheDocument();
    expect(screen.getByText("IMG-3J8W").closest("pre")).toBeInTheDocument();
  });
});
