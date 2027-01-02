import { locationFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/location";
import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { locationPickerItemOut } from "@cubby/schemas/location";
import { productPickerItemOut } from "@cubby/schemas/product";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { operationWireValueSchema } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { mock } from "~/lib/test/mock-schema";

import { AddLabelsPopover } from "./add-labels-popover";
import { LabelSheet } from "./label-sheet";
import { SHEET_LAYOUTS } from "./sheet-layouts";

const locationDetailOut = locationFieldEnvelopeSchemas.detail;

const locationTypeSchema =
  entityFieldEnvelopeSchemas.location.detail.shape.fields.shape.type;
const missingType = fieldValueFixture(locationTypeSchema, undefined);
const roomType = fieldValueFixture(locationTypeSchema, "room");

const locationPickerItem = mock(locationPickerItemOut, {
  overrides: {
    id: testShortcode("location", "LOC-AAA2"),
    name: "Sample shelf",
    ancestors: [],
    coverImage: null,
  },
});
const productPickerItem = mock(productPickerItemOut, {
  overrides: {
    id: testShortcode("product", "PRD-AAA2"),
    name: "Sample product",
    category: null,
    coverImageUrl: null,
  },
});
const location = mock(locationDetailOut, {
  overrides: {
    id: testShortcode("location", "LOC-AAA2"),
    fields: { type: missingType },
    children: [
      mock(locationDetailOut, {
        overrides: {
          id: testShortcode("location", "LOC-AAA3"),
          fields: { type: missingType },
        },
      }),
      mock(locationDetailOut, {
        overrides: {
          id: testShortcode("location", "LOC-AAA4"),
          fields: { type: missingType },
        },
      }),
      mock(locationDetailOut, {
        overrides: {
          id: testShortcode("location", "LOC-AAA5"),
          fields: { type: roomType },
        },
      }),
    ],
  },
});

afterEach(() => {
  vi.restoreAllMocks();
});

function installLabelDispatch(readLocation: () => Promise<typeof location>) {
  return overrideOperationDispatch(async (operation) => {
    if (operation === "location.search") {
      return {
        ok: true,
        data: operationWireValueSchema.parse({
          data: [locationPickerItem],
          count: 1,
        }),
      };
    }
    if (operation === "product.search") {
      return {
        ok: true,
        data: operationWireValueSchema.parse({
          items: [productPickerItem],
          meta: { pageIndex: 0, pageSize: 50, hasNextPage: false },
        }),
      };
    }
    if (operation === "entity.detail") {
      return {
        ok: true,
        data: operationWireValueSchema.parse({
          ...(await readLocation()),
          actions: [],
        }),
      };
    }
    throw new Error(`Unexpected operation: ${operation}`);
  });
}

it("retries the failed child read and reports only the newly added eligible label", async ({
  onTestFinished,
}) => {
  const harness = createBrowserTestHarness();
  const readLocation = vi
    .fn<() => Promise<typeof location>>()
    .mockRejectedValueOnce(new Error("Synthetic location read failed"))
    .mockResolvedValue(location);
  const restore = installLabelDispatch(readLocation);
  onTestFinished(() => {
    restore();
    harness.dispose();
  });
  const success = vi.spyOn(toast, "success");
  const change = vi.fn();
  render(
    <AddLabelsPopover codes=" LOC-AAA3, LOC-AAA3 " onCodesChange={change} />,
    { wrapper: harness.wrapper },
  );
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(await screen.findByRole("option", { name: /Sample shelf/u }));
  fireEvent.click(screen.getByRole("button", { name: "Add children" }));
  expect(
    await screen.findByText("Synthetic location read failed"),
  ).toBeVisible();
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(change).toHaveBeenCalledWith("LOC-AAA3,LOC-AAA4"));
  expect(success).toHaveBeenCalledWith(
    "Added 1 label from Sample shelf (skipped 1 without QR support)",
  );
});

it("retries a failed single-location read without adding its children", async ({
  onTestFinished,
}) => {
  const harness = createBrowserTestHarness();
  const readLocation = vi
    .fn<() => Promise<typeof location>>()
    .mockRejectedValueOnce(new Error("Synthetic shelf lookup failed"))
    .mockResolvedValue(location);
  const restore = installLabelDispatch(readLocation);
  onTestFinished(() => {
    restore();
    harness.dispose();
  });
  const change = vi.fn();
  render(<AddLabelsPopover codes="LOC-AAA3" onCodesChange={change} />, {
    wrapper: harness.wrapper,
  });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(await screen.findByRole("option", { name: /Sample shelf/u }));
  fireEvent.click(screen.getByRole("button", { name: "Add Sample shelf" }));
  expect(
    await screen.findByText("Synthetic shelf lookup failed"),
  ).toBeVisible();
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(change).toHaveBeenCalledExactlyOnceWith("LOC-AAA3,LOC-AAA2"),
  );
});

it("keeps existing single location and product labels unchanged", async ({
  onTestFinished,
}) => {
  const harness = createBrowserTestHarness();
  const readLocation = vi
    .fn<() => Promise<typeof location>>()
    .mockResolvedValue(location);
  const restore = installLabelDispatch(readLocation);
  onTestFinished(() => {
    restore();
    harness.dispose();
  });
  const info = vi.spyOn(toast, "info");
  const change = vi.fn();
  render(
    <AddLabelsPopover codes="LOC-AAA2,PRD-AAA2" onCodesChange={change} />,
    { wrapper: harness.wrapper },
  );
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(await screen.findByRole("option", { name: /Sample shelf/u }));
  fireEvent.click(screen.getByRole("button", { name: "Add Sample shelf" }));
  await waitFor(() =>
    expect(info).toHaveBeenCalledWith("Sample shelf is already selected."),
  );
  fireEvent.click(screen.getByRole("button", { name: /Show .* options/u }));
  fireEvent.click(
    await screen.findByRole("option", { name: /Sample product/u }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Add Sample product" }));
  expect(info).toHaveBeenCalledWith("Sample product is already selected.");
  expect(change).not.toHaveBeenCalled();
});

it("names the sheet action as hiding all copies and invokes it with the shortcode", () => {
  const toggle = vi.fn();
  const item = {
    shortcode: "PRD-AAA2",
    name: "Sample product",
    entityKind: "product",
  } as const;
  render(
    <LabelSheet
      items={[item, { ...item, copyKey: "second" }]}
      layout={SHEET_LAYOUTS.pls134}
      onToggle={toggle}
    />,
  );
  const cells = screen.getAllByRole("button", {
    name: "Hide all copies of Sample product",
  });
  expect(cells).toHaveLength(2);
  expect(cells[0]?.tagName).toBe("BUTTON");
  expect(cells[0]).not.toHaveAttribute("aria-pressed");
  fireEvent.click(cells[0]!);
  expect(toggle).toHaveBeenCalledWith(item.shortcode);
});
