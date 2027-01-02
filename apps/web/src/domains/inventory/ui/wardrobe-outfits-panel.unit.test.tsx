import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { WardrobeOutfitsOut } from "@cubby/schemas/wardrobe";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { WardrobeOutfitsView } from "./wardrobe-outfits-panel";

afterEach(() => {
  cleanup();
});

describe("WardrobeOutfitsView", () => {
  it("renders server outfit suggestions and allows swapping and excluding pieces", () => {
    const onExclude = vi.fn();
    const onSubmitPrompt = vi.fn();
    const data: WardrobeOutfitsOut = {
      outfits: [
        {
          id: "PRD-2A3B|PRD-2A3C",
          explanation: "Green cotton tee matches the green color cue.",
          gaps: ["No footwear in this pairing."],
          pieces: [
            {
              id: parseShortcodeFor("inventory", "INV-2A3B"),
              productId: parseShortcodeFor("product", "PRD-2A3B"),
              title: "Green cotton tee",
              type: "t-shirt",
              slot: "top",
              color: "green",
              secondaryColor: null,
              photoUrl: null,
              availableQuantity: 1,
            },
            {
              id: parseShortcodeFor("inventory", "INV-2A3C"),
              productId: parseShortcodeFor("product", "PRD-2A3C"),
              title: "Navy jeans",
              type: "jeans",
              slot: "bottom",
              color: "navy",
              secondaryColor: null,
              photoUrl: null,
              availableQuantity: 1,
            },
          ],
        },
      ],
      swapsByProductId: {
        "PRD-2A3B": [
          {
            id: parseShortcodeFor("inventory", "INV-2A3D"),
            productId: parseShortcodeFor("product", "PRD-2A3D"),
            title: "White linen shirt",
            type: "shirt",
            slot: "top",
            color: "white",
            secondaryColor: null,
            photoUrl: null,
            availableQuantity: 1,
          },
        ],
      },
      hostedCandidates: [],
      eligibleCount: 3,
      excludedByPromptCount: 0,
    };

    render(
      <WardrobeOutfitsView
        data={data}
        isPending={false}
        error={null}
        hasActiveFilters={false}
        onRetry={() => {}}
        onSubmitPrompt={onSubmitPrompt}
        onReset={() => {}}
        onExclude={onExclude}
        renderPieceLink={(piece, children) => (
          <a href={`/inventory/${piece.id}`}>{children}</a>
        )}
      />,
    );

    expect(
      screen.getByText("Green cotton tee matches the green color cue."),
    ).toBeTruthy();
    expect(screen.getByText("No footwear in this pairing.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Swap (1)" }));
    fireEvent.click(screen.getByRole("button", { name: "White linen shirt" }));
    expect(screen.getByText("White linen shirt")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Exclude White linen shirt" }),
    );
    expect(onExclude).toHaveBeenCalledWith(
      parseShortcodeFor("product", "PRD-2A3D"),
    );

    fireEvent.change(screen.getByLabelText("Outfit prompt"), {
      target: { value: "casual warm weather" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Match outfits" }));
    expect(onSubmitPrompt).toHaveBeenCalledWith("casual warm weather");
  });
});
