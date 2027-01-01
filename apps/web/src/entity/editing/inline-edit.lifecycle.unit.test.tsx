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
import { mock } from "~/lib/test/mock-schema";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  materializeCubbyColumns,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";

installFeatures();

function inlineRequests() {
  const send = vi.fn((_input: unknown) => ({
    ok: false as const,
    error: {
      code: "CONFLICT",
      reason: "RECORD_EDIT_STALE",
      message: "This record changed. Reload it before saving.",
    },
  }));
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation !== "entity.mutate")
      throw new Error(`Unexpected ${operation}`);
    return send(input);
  });
  return { restore, send };
}

it("keeps an open Price note and submits its original revision after a record refresh", async () => {
  const harness = createEditorBrowserTestHarness();
  const request = inlineRequests();
  const id = testShortcode("price", "inline-note");
  const original = {
    ...mock(getEntityDetailOutputSchema("price"), {
      seed: 11,
      overrides: { id },
    }),
    note: "Original shelf label",
    presentation: {
      version: 1 as const,
      surface: "page" as const,
      actions: ["edit"],
      sections: [],
      editor: { intents: { full: ["note"] } },
      revision: "opening-price",
    },
  };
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
    await screen.findAllByText("This record changed. Reload it before saving.");
    expect(input).toHaveValue("Draft shelf label");
    fireEvent.click(screen.getByRole("button", { name: "Cancel editing" }));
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
    await screen.findAllByText("This record changed. Reload it before saving.");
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
