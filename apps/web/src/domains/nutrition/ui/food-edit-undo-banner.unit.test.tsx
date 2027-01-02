import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { exactRippleTags } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { FoodEditUndoBanner } from "./food-edit-undo-banner";

const RECEIPT_ID = "00000000-0000-4000-8000-000000000042";

describe("FoodEditUndoBanner", () => {
  it("stays quiet when no food edit receipt exists", async ({
    onTestFinished,
  }) => {
    const harness = createBrowserTestHarness();
    const subject = {
      kind: "product",
      productId: testShortcode("product", "PRD-2AAA"),
    } as const;
    const restore = overrideOperationDispatch(async (operation) => {
      if (operation === "foodEditUndo.latestFoodEdit") {
        return { ok: true, data: { status: "none", subject } };
      }
      throw new Error(operation);
    });
    onTestFinished(() => {
      restore();
      harness.dispose();
    });

    const { container } = render(<FoodEditUndoBanner subject={subject} />, {
      wrapper: harness.wrapper,
    });
    await waitFor(() => {
      expect(container.textContent).toBe("");
    });
  });

  it("undoes an edit, surfaces pending nutrition recalculation, and retries it", async ({
    onTestFinished,
  }) => {
    const harness = createBrowserTestHarness();
    const subject = {
      kind: "recipe",
      recipeId: testShortcode("recipe", "RCP-2AAA"),
    } as const;
    let state: "undoable" | "pending" | "fresh" = "undoable";
    const calls: string[] = [];

    const restore = overrideOperationDispatch(async (operation) => {
      calls.push(operation);
      if (operation === "foodEditUndo.latestFoodEdit") {
        if (state === "undoable") {
          return {
            ok: true,
            data: {
              status: "undoable",
              subject,
              receiptId: RECEIPT_ID,
              createdAt: "2027-01-01T12:00:00.000Z",
              summary: "Ingredients and steps",
              changedFields: ["ingredients", "instructions"],
              recalculation: {
                status: "fresh",
                pendingRecipeCount: 0,
                pendingMealRecipeCount: 0,
              },
            },
          };
        }
        return {
          ok: true,
          data: {
            status: "already_undone",
            subject,
            receiptId: RECEIPT_ID,
            createdAt: "2027-01-01T12:00:00.000Z",
            undoneAt: "2027-01-01T12:01:00.000Z",
            summary: "Ingredients and steps",
            recalculation:
              state === "pending"
                ? {
                    status: "pending",
                    pendingRecipeCount: 1,
                    pendingMealRecipeCount: 0,
                    message: "Edit undone · Nutrition update pending",
                    error: "Synthetic recalc outage",
                  }
                : {
                    status: "fresh",
                    pendingRecipeCount: 0,
                    pendingMealRecipeCount: 0,
                  },
          },
        };
      }
      if (operation === "foodEditUndo.undoFoodEdit") {
        state = "pending";
        return {
          ok: true,
          data: {
            status: "undone",
            subject,
            receiptId: RECEIPT_ID,
            alreadyUndone: false,
            summary: "Ingredients and steps",
            recalculation: {
              status: "pending",
              pendingRecipeCount: 1,
              pendingMealRecipeCount: 0,
              message: "Edit undone · Nutrition update pending",
              error: "Synthetic recalc outage",
            },
          },
        };
      }
      if (operation === "foodEditUndo.retryFoodEditRecalculation") {
        state = "fresh";
        return {
          ok: true,
          data: {
            subject,
            recomputedRecipes: 1,
            recomputedMealRecipes: 0,
            recalculation: {
              status: "fresh",
              pendingRecipeCount: 0,
              pendingMealRecipeCount: 0,
            },
          },
        };
      }
      throw new Error(operation);
    });
    onTestFinished(() => {
      restore();
      harness.dispose();
    });

    render(<FoodEditUndoBanner subject={subject} />, {
      wrapper: harness.wrapper,
    });

    expect(
      await screen.findByText("Last edit · Ingredients and steps"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));

    expect(
      await screen.findByText("Edit undone · Nutrition update pending"),
    ).toBeVisible();
    expect(screen.getByText("Synthetic recalc outage")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry nutrition update" }),
    );
    expect(
      await screen.findByText("Edit undone · Ingredients and steps"),
    ).toBeVisible();
    expect(calls).toContain("foodEditUndo.undoFoodEdit");
    expect(calls).toContain("foodEditUndo.retryFoodEditRecalculation");
  });

  it("renders refused conflicts with entity pills and no raw shortcodes", async ({
    onTestFinished,
  }) => {
    const harness = createBrowserTestHarness();
    const subject = {
      kind: "recipe",
      recipeId: testShortcode("recipe", "RCP-2AAA"),
    } as const;
    const mealCode = testShortcode("meal", "MEL-2AAA");
    const restore = overrideOperationDispatch(async (operation) => {
      if (operation === "foodEditUndo.latestFoodEdit") {
        return {
          ok: true,
          data: {
            status: "blocked",
            subject,
            receiptId: RECEIPT_ID,
            createdAt: "2027-01-01T12:00:00.000Z",
            summary: "Ingredients",
            reason:
              "Cannot undo because a cooked meal preparation depends on an ingredient line added in this edit.",
            conflicts: [
              {
                kind: "preparation_decision",
                entity: "meal",
                id: mealCode,
                label: "2027-01-02 · dinner",
                detail:
                  "A cooked meal preparation decision references an ingredient line added in this edit.",
              },
            ],
          },
        };
      }
      throw new Error(operation);
    });
    onTestFinished(() => {
      restore();
      harness.dispose();
    });

    render(<FoodEditUndoBanner subject={subject} />, {
      wrapper: harness.wrapper,
    });

    expect(
      await screen.findByText(/cooked meal preparation depends/u),
    ).toBeVisible();
    const mealLink = screen.getByRole("link", { name: /2027-01-02 · dinner/u });
    expect(mealLink).toBeVisible();
    expect(mealLink).toHaveAttribute("href", expect.stringContaining(mealCode));
    expect(screen.queryByText(mealCode)).toBeNull();
    expect(document.body.textContent).not.toContain(mealCode);
  });

  it("surfaces retry recalculation mutation errors to the user", async ({
    onTestFinished,
  }) => {
    const harness = createBrowserTestHarness();
    const subject = {
      kind: "recipe",
      recipeId: testShortcode("recipe", "RCP-2BBB"),
    } as const;
    const restore = overrideOperationDispatch(async (operation) => {
      if (operation === "foodEditUndo.latestFoodEdit") {
        return {
          ok: true,
          data: {
            status: "already_undone",
            subject,
            receiptId: RECEIPT_ID,
            createdAt: "2027-01-01T12:00:00.000Z",
            undoneAt: "2027-01-01T12:01:00.000Z",
            summary: "Ingredients",
            recalculation: {
              status: "pending",
              pendingRecipeCount: 1,
              pendingMealRecipeCount: 0,
              message: "Edit undone · Nutrition update pending",
            },
          },
        };
      }
      if (operation === "foodEditUndo.retryFoodEditRecalculation") {
        return {
          ok: false,
          error: {
            code: "INTERNAL",
            message: "Synthetic retry failure",
          },
        };
      }
      throw new Error(operation);
    });
    onTestFinished(() => {
      restore();
      harness.dispose();
    });

    render(<FoodEditUndoBanner subject={subject} />, {
      wrapper: harness.wrapper,
    });

    const retryButton = await screen.findByRole("button", {
      name: "Retry nutrition update",
    });
    fireEvent.click(retryButton);
    expect(await screen.findByText(/Synthetic retry failure/u)).toBeVisible();
  });

  it("ignores in-flight undo completion for a previous subject after subject switches", async ({
    onTestFinished,
  }) => {
    const harness = createBrowserTestHarness();
    const subjectA = {
      kind: "product",
      productId: testShortcode("product", "PRD-2AAA"),
    } as const;
    const subjectB = {
      kind: "product",
      productId: testShortcode("product", "PRD-2BBB"),
    } as const;
    const RECEIPT_B = "00000000-0000-4000-8000-000000000077";
    let resolveUndoA!: (value: unknown) => void;

    const restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "foodEditUndo.latestFoodEdit") {
        const subject = (input as { subject: typeof subjectA }).subject;
        const isA = subject.productId === subjectA.productId;
        return {
          ok: true,
          data: {
            status: "undoable",
            subject,
            receiptId: isA ? RECEIPT_ID : RECEIPT_B,
            createdAt: "2027-01-01T12:00:00.000Z",
            summary: isA ? "Edit A" : "Edit B",
            changedFields: ["labelNutrition"],
            recalculation: {
              status: "fresh",
              pendingRecipeCount: 0,
              pendingMealRecipeCount: 0,
            },
          },
        };
      }
      if (operation === "foodEditUndo.undoFoodEdit") {
        return new Promise((resolve) => {
          resolveUndoA = resolve;
        }) as never;
      }
      throw new Error(operation);
    });
    onTestFinished(() => {
      restore();
      harness.dispose();
    });

    const { rerender } = render(<FoodEditUndoBanner subject={subjectA} />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText("Last edit · Edit A")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));

    rerender(<FoodEditUndoBanner subject={subjectB} />);
    expect(await screen.findByText("Last edit · Edit B")).toBeVisible();

    resolveUndoA({
      ok: true,
      data: {
        status: "undone",
        subject: subjectA,
        receiptId: RECEIPT_ID,
        alreadyUndone: false,
        summary: "Edit A",
        recalculation: {
          status: "fresh",
          pendingRecipeCount: 0,
          pendingMealRecipeCount: 0,
        },
      },
    });

    await waitFor(() => {
      expect(screen.getByText("Last edit · Edit B")).toBeVisible();
    });
    expect(screen.queryByText("Edit undone · Edit A")).toBeNull();
  });

  it("clears a prior undone outcome when a newer receipt arrives while mounted", async ({
    onTestFinished,
  }) => {
    const harness = createBrowserTestHarness();
    const subject = {
      kind: "product",
      productId: testShortcode("product", "PRD-2AAA"),
    } as const;
    const NEW_RECEIPT_ID = "00000000-0000-4000-8000-000000000099";
    let phase: "first" | "undone" | "second" = "first";

    const restore = overrideOperationDispatch(async (operation) => {
      if (operation === "foodEditUndo.latestFoodEdit") {
        if (phase === "first") {
          return {
            ok: true,
            data: {
              status: "undoable",
              subject,
              receiptId: RECEIPT_ID,
              createdAt: "2027-01-01T12:00:00.000Z",
              summary: "First edit",
              changedFields: ["labelNutrition"],
              recalculation: {
                status: "fresh",
                pendingRecipeCount: 0,
                pendingMealRecipeCount: 0,
              },
            },
          };
        }
        if (phase === "undone") {
          return {
            ok: true,
            data: {
              status: "already_undone",
              subject,
              receiptId: RECEIPT_ID,
              createdAt: "2027-01-01T12:00:00.000Z",
              undoneAt: "2027-01-01T12:01:00.000Z",
              summary: "First edit",
              recalculation: {
                status: "fresh",
                pendingRecipeCount: 0,
                pendingMealRecipeCount: 0,
              },
            },
          };
        }
        return {
          ok: true,
          data: {
            status: "undoable",
            subject,
            receiptId: NEW_RECEIPT_ID,
            createdAt: "2027-01-01T12:02:00.000Z",
            summary: "Second edit",
            changedFields: ["labelNutrition"],
            recalculation: {
              status: "fresh",
              pendingRecipeCount: 0,
              pendingMealRecipeCount: 0,
            },
          },
        };
      }
      if (operation === "foodEditUndo.undoFoodEdit") {
        phase = "undone";
        return {
          ok: true,
          data: {
            status: "undone",
            subject,
            receiptId: RECEIPT_ID,
            alreadyUndone: false,
            summary: "First edit",
            recalculation: {
              status: "fresh",
              pendingRecipeCount: 0,
              pendingMealRecipeCount: 0,
            },
          },
        };
      }
      throw new Error(operation);
    });
    onTestFinished(() => {
      restore();
      harness.dispose();
    });

    render(<FoodEditUndoBanner subject={subject} />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText("Last edit · First edit")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Edit undone · First edit")).toBeVisible();

    // Simulate a new edit saved while the component remains mounted.
    phase = "second";
    await invalidateOperationTags(
      harness.queryClient,
      exactRippleTags([["foodEditUndo"]]),
    );
    expect(await screen.findByText("Last edit · Second edit")).toBeVisible();
    expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
  });
});
