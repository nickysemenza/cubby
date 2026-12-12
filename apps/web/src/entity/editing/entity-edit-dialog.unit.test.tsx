import { act, render, renderHook, screen } from "@testing-library/react";
import { type FieldValues, useForm } from "react-hook-form";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/features/registry";

import { useDisplaysFieldError } from "./displayed-errors";
import { EntityEditDialog } from "./entity-edit-dialog";
import { entityEditBannerIssues } from "./use-entity-edit-session";

installFeatures();

// The dialog suspends while Vite transforms the editor and the intent's
// lazy controls. Wait for the actual title, including on a cold CI worker.
const editorTitle = (title: string) =>
  screen.findByText(title, {}, { timeout: 5000 });

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

describe("EntityEditDialog", () => {
  it("mounts the real capture presentation when opened", async () => {
    await act(async () => {
      render(
        <EntityEditDialog
          open
          onOpenChange={() => undefined}
          request={{ entity: "meal", operation: "create", intent: "capture" }}
        />,
        { wrapper: harness.wrapper },
      );
    });

    expect(await editorTitle("New Meal")).toBeInTheDocument();
    expect(screen.getByLabelText("Date")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).toBeInTheDocument();
  });

  it("renders the generic photo field below the presentation's own fields when the create roster includes pendingImageIds", async () => {
    render(
      <EntityEditDialog
        open
        onOpenChange={() => undefined}
        request={{ entity: "meal", operation: "create", intent: "capture" }}
      />,
      { wrapper: harness.wrapper },
    );

    expect(await editorTitle("New Meal")).toBeInTheDocument();
    // The generic photo field (G5) — meal's own `MealCaptureFields` presentation
    // never mentions images, so this only renders because the resolved
    // "capture" intent's field roster carries `pendingImageIds`.
    expect(screen.getByLabelText("Choose image")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /camera/i })).toBeInTheDocument();
  });

  it("omits the generic photo field for a create intent whose roster has no pendingImageIds", async () => {
    render(
      <EntityEditDialog
        open
        onOpenChange={() => undefined}
        request={{ entity: "vendor", operation: "create", intent: "capture" }}
      />,
      { wrapper: harness.wrapper },
    );

    expect(await editorTitle("New Vendor")).toBeInTheDocument();
    expect(screen.queryByLabelText("Choose image")).not.toBeInTheDocument();
  });

  it("banners every issue that no mounted control can show", () => {
    const { result } = renderHook(() => {
      const form = useForm<FieldValues>({
        defaultValues: { name: "", externalIds: [] },
      });
      form.register("name");
      useDisplaysFieldError(form.control, "labelNutrition");
      return form;
    });

    expect(
      entityEditBannerIssues(result.current.control, [
        { message: "Product cannot be saved", source: "server" },
        { field: "name", message: "Required", source: "server" },
        {
          field: "labelNutrition",
          message: "Add a nutrient",
          source: "server",
        },
        {
          field: "externalIds.0.isPrimary",
          message: "One primary per kind",
          source: "server",
        },
      ]),
    ).toEqual([
      "Product cannot be saved",
      "externalIds.0.isPrimary: One primary per kind",
    ]);
  });
});
