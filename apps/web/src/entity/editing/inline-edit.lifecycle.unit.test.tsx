import { testShortcode } from "@cubby/schemas/testing";
import { flexRender } from "@tanstack/react-table";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useMemo } from "react";
import { expect, it, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { EntityRecordFields } from "~/entity/entity-detail/entity-record-fields";
import { useEntityFieldSave } from "~/entity/hooks/use-update-mutation";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { createNameColumn } from "~/entity/table/column-helpers";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import {
  operationWireValueSchema,
  type OperationWireValue,
} from "~/lib/operation-result";
import { mock } from "~/lib/test/mock-schema";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  materializeCubbyColumns,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";

installFeatures();

function inlineRequests() {
  const stale = {
    ok: false as const,
    error: {
      code: "CONFLICT",
      reason: "RECORD_EDIT_STALE",
      message: "This record changed. Reload it before saving.",
    },
  };
  const send = vi.fn(
    (_input: unknown): typeof stale | { ok: true; data: OperationWireValue } =>
      stale,
  );
  const read = vi.fn((_input: unknown): unknown => ({}));
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entity.detail")
      return { ok: true, data: operationWireValueSchema.parse(read(input)) };
    if (operation !== "entity.mutate")
      throw new Error(`Unexpected ${operation}`);
    return send(input);
  });
  return { restore, send, read };
}

it("reviews a stale Price note against the server and requires another comparison after a second race", async () => {
  const harness = createEditorBrowserTestHarness();
  const request = inlineRequests();
  const id = testShortcode("price", "inline-note");
  const original = {
    ...mock(getEntityDetailOutputSchema("price"), {
      seed: 11,
      overrides: { id },
    }),
    note: "Original shelf label",
    actions: [{ id: "edit", enabled: true, reason: null }],
    presentation: {
      version: 1 as const,
      surface: "page" as const,
      actions: ["edit"],
      sections: [],
      editor: { intents: { full: ["note"] } },
      revision: "opening-price",
    },
  };
  request.read
    .mockReturnValueOnce(original)
    .mockReturnValueOnce({
      ...original,
      note: "Saved shelf label",
      presentation: { ...original.presentation, revision: "saved-price" },
    })
    .mockReturnValueOnce({
      ...original,
      note: "Another saved shelf label",
      presentation: { ...original.presentation, revision: "another-price" },
    });
  const section = (record: typeof original) => (
    <EntityRecordFields entity="price" record={record} fields={["note"]} />
  );
  const view = render(section(original), { wrapper: harness.wrapper });
  try {
    fireEvent.click(view.container.querySelector("[data-cell-edit-trigger]")!);
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Draft shelf label" } });
    view.rerender(
      section({
        ...original,
        note: "Refreshed shelf label",
        presentation: { ...original.presentation, revision: "refreshed-price" },
      }),
    );
    expect(input).toHaveValue("Draft shelf label");
    fireEvent.click(screen.getByRole("button", { name: "Save value" }));
    await waitFor(() =>
      expect(request.send).toHaveBeenCalledExactlyOnceWith({
        entity: "price",
        action: "update",
        id,
        data: { note: "Draft shelf label" },
        expectedRevision: "opening-price",
      }),
    );
    const compare = () =>
      screen.findByRole("button", { name: "Compare with current value" });
    const apply = () =>
      screen.findByRole("button", { name: "Save reviewed draft" });
    await compare();
    expect(input).toHaveValue("Draft shelf label");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(request.send).toHaveBeenCalledTimes(1);
    fireEvent.click(await compare());
    expect(
      await screen.findByText(
        "The newer version is still loading. Try comparing again.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Save reviewed draft" }),
    ).toBeNull();
    fireEvent.click(await compare());
    expect(
      await screen.findByRole("heading", { name: "Review Note" }),
    ).toBeVisible();
    expect(
      screen.getByText("Saved shelf label", { exact: true }),
    ).toBeVisible();
    expect(
      screen.getByText("Draft shelf label", { selector: "dd" }),
    ).toBeVisible();
    expect(request.send).toHaveBeenCalledTimes(1);
    fireEvent.click(await apply());
    await waitFor(() =>
      expect(request.send).toHaveBeenNthCalledWith(2, {
        entity: "price",
        action: "update",
        id,
        data: { note: "Draft shelf label" },
        expectedRevision: "saved-price",
      }),
    );
    await compare();
    expect(input).toHaveValue("Draft shelf label");
    expect(
      screen.queryByRole("button", { name: "Save reviewed draft" }),
    ).toBeNull();
    fireEvent.click(await compare());
    expect(
      await screen.findByText("Another saved shelf label", { exact: true }),
    ).toBeVisible();
    expect(request.send).toHaveBeenCalledTimes(2);
    request.send.mockReturnValueOnce({
      ok: true,
      data: {
        entity: "price",
        action: "update",
        item: { id, note: "Draft shelf label" },
        appliedFields: ["note"],
        sideEffects: {},
      },
    });
    fireEvent.click(await apply());
    await waitFor(() =>
      expect(request.send).toHaveBeenNthCalledWith(3, {
        entity: "price",
        action: "update",
        id,
        data: { note: "Draft shelf label" },
        expectedRevision: "another-price",
      }),
    );
    await waitFor(() => expect(input).not.toBeInTheDocument());
    view.rerender(
      section({
        ...original,
        presentation: {
          ...original.presentation,
          editor: { intents: { full: [] } },
        },
      }),
    );
    expect(view.container.querySelector("[data-cell-edit-trigger]")).toBeNull();
    view.rerender(
      section({
        ...original,
        presentation: { ...original.presentation, actions: [] },
      }),
    );
    expect(view.container.querySelector("[data-cell-edit-trigger]")).toBeNull();
  } finally {
    view.unmount();
    request.restore();
    harness.dispose();
  }
});

type DeviceRow = {
  id: string;
  name: string;
  actions: { id: string; enabled: boolean; reason: string | null }[];
  inlineEdit?: { fields: string[]; revision: string };
};

function DeviceList({
  row,
  listActions = ["edit"],
}: {
  row: DeviceRow;
  listActions?: string[];
}) {
  const save = useEntityFieldSave("device");
  const columns = useMemo(
    () =>
      materializeCubbyColumns(
        createCubbyColumnCollection<DeviceRow>((add) => {
          add(
            createNameColumn(
              createCubbyColumnHelper<DeviceRow>(),
              "device",
              "name",
              {
                editable: save
                  ? { onSave: (name, source) => save(source, "name", name) }
                  : undefined,
              },
            ),
          );
        }),
      ),
    [save],
  );
  const table = useCubbyTable({ data: [row], columns, meta: { listActions } });
  const cell = table.getRowModel().rows[0]!.getVisibleCells()[0]!;
  return <>{flexRender(cell.column.columnDef.cell, cell.getContext())}</>;
}

it("pins the Device name revision and observes the negotiated list action and roster", async () => {
  const harness = createEditorBrowserTestHarness();
  const request = inlineRequests();
  const row: DeviceRow = {
    id: testShortcode("device", "inline-device"),
    name: "Original Device",
    actions: [{ id: "edit", enabled: true, reason: null }],
    inlineEdit: { fields: ["name"], revision: "opening-device" },
  };
  request.read.mockReturnValue({
    ...mock(getEntityDetailOutputSchema("device"), {
      seed: 11,
      overrides: { id: row.id },
    }),
    actions: [{ id: "edit", enabled: false, reason: "Read only" }],
    presentation: {
      version: 1,
      surface: "page",
      actions: [],
      sections: [],
      revision: "saved-device",
    },
  });
  const view = render(<DeviceList row={row} />, { wrapper: harness.wrapper });
  try {
    fireEvent.click(view.container.querySelector("[data-cell-edit-trigger]")!);
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Draft Device" } });
    view.rerender(
      <DeviceList
        row={{
          ...row,
          name: "Refreshed Device",
          inlineEdit: { fields: ["name"], revision: "refreshed-device" },
        }}
      />,
    );
    expect(input).toHaveValue("Draft Device");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(request.send).toHaveBeenCalledExactlyOnceWith({
        entity: "device",
        action: "update",
        id: row.id,
        data: { name: "Draft Device" },
        expectedRevision: "opening-device",
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Compare with current value" }),
    );
    expect(
      await screen.findByText(
        "This field is no longer available for editing. Your draft is kept.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Save reviewed draft" }),
    ).toBeNull();
    expect(request.send).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue("Draft Device");
    fireEvent.click(screen.getByRole("button", { name: "Cancel editing" }));
    const trigger = () =>
      view.container.querySelector("[data-cell-edit-trigger]");
    view.rerender(<DeviceList row={row} listActions={[]} />);
    expect(trigger()).toBeNull();
    view.rerender(<DeviceList row={{ ...row, inlineEdit: undefined }} />);
    expect(trigger()).toBeNull();
    view.rerender(
      <DeviceList
        row={{ ...row, inlineEdit: { fields: [], revision: "opening-device" } }}
      />,
    );
    expect(trigger()).toBeNull();
    view.rerender(
      <DeviceList
        row={{
          ...row,
          actions: [{ id: "edit", enabled: false, reason: "Read only" }],
        }}
      />,
    );
    expect(trigger()).toBeNull();
  } finally {
    view.unmount();
    request.restore();
    harness.dispose();
  }
});
