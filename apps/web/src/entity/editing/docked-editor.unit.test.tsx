import { expenseFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/expense";
import { vendorFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/vendor";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { entityDetailFor } from "~/entity/entity-detail";
import type { EntityMutationTransport } from "~/entity/entity-mutation-command";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { OperationError } from "~/lib/operation-error";
import { mock } from "~/lib/test/mock-schema";
import { entityBrowserMutationResultSchema } from "~/server/entity-kernel/contracts";
import { SidePanel } from "~/ui/surfaces/side-panel";

import {
  loadDialogFieldSuggestionProvider,
  loadEntityEditorImages,
} from "./dialog-lazy-loaders";
import {
  DockedEditorHostProvider,
  useCreateDockedEditorHost,
} from "./docked-editor-guard";
import { EntityEditDialog } from "./entity-edit-dialog";
import type { EntityMutationPort } from "./types";
import { createEntityMutationPort } from "./use-entity-commands";

const expenseOut = expenseFieldEnvelopeSchemas.output;
const vendorOut = vendorFieldEnvelopeSchemas.output;

installFeatures();

beforeAll(async () => {
  await Promise.all([
    import("./entity-edit-dialog-content"),
    loadEntityEditorImages(),
    loadDialogFieldSuggestionProvider(),
  ]);
});

const vendorRecord = mock(vendorOut, {
  seed: 19,
  overrides: {
    id: "VEN-4K7M",
    name: "Example supplier",
    notes: "Original note",
    orderEmailSenders: [],
  },
});

const expenseRecord = mock(expenseOut, {
  seed: 23,
  overrides: {
    id: "EXP-4K7M",
    name: "Hardware order",
    cost: 42.5,
    date: "2026-08-20",
    notes: "Shelf brackets",
    sourceClaims: [],
  },
});

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

function createPort(
  entity: "vendor" | "expense",
  item: { id: string; name: string },
  beforeWrite: () => Promise<void> = async () => undefined,
) {
  const transport = vi.fn(async () => {
    await beforeWrite();
    return entityBrowserMutationResultSchema.parse({
      action: "update",
      entity,
      item,
      appliedFields: ["name"],
      sideEffects: {},
    });
  });
  const mutation = entityMutation.mutate.withTransport(transport);
  const entityTransport: EntityMutationTransport = {
    execute: async (command) =>
      await mutation.forEntity(command.entity).call(command),
  };
  return { mutationPort: createEntityMutationPort(entityTransport), transport };
}

function DockedVendorHarness({
  mutationPort,
  onInspectorClose = vi.fn(),
  showCommandPalette = false,
  insideSheetDialog = false,
}: {
  mutationPort: EntityMutationPort;
  onInspectorClose?: () => void;
  showCommandPalette?: boolean;
  insideSheetDialog?: boolean;
}) {
  const [editing, setEditing] = useState(true);
  const { host, guardAction } = useCreateDockedEditorHost();
  const panel = (
    <SidePanel
      label="Vendor inspector"
      title="Example supplier"
      code={vendorRecord.id}
      onClose={() => guardAction(onInspectorClose)}
      headerRow={
        <button
          type="button"
          disabled={editing}
          onClick={() => setEditing(true)}
        >
          Edit record
        </button>
      }
    >
      {editing ? (
        <EntityEditDialog
          open
          presentation="docked"
          onOpenChange={setEditing}
          mutationPort={mutationPort}
          request={{
            entity: "vendor",
            operation: "update",
            intent: "full",
            record: vendorRecord,
          }}
        />
      ) : (
        <p>Read mode</p>
      )}
    </SidePanel>
  );
  return (
    <DockedEditorHostProvider value={host}>
      <div>
        {insideSheetDialog ? (
          <dialog open aria-label="Inspector sheet">
            {panel}
          </dialog>
        ) : (
          panel
        )}
        {showCommandPalette ? (
          <dialog open aria-modal="true" aria-label="Command palette">
            <input aria-label="Search commands" />
          </dialog>
        ) : null}
      </div>
    </DockedEditorHostProvider>
  );
}

describe("docked responsive record editor", { timeout: 15_000 }, () => {
  it("opens without a modal dialog and requires explicit review for multi-field edits", async () => {
    const { mutationPort, transport } = createPort("vendor", {
      id: vendorRecord.id,
      name: vendorRecord.name,
    });
    const onInspectorClose = vi.fn();
    await act(async () => {
      render(
        <DockedVendorHarness
          mutationPort={mutationPort}
          onInspectorClose={onInspectorClose}
        />,
        { wrapper: harness.wrapper },
      );
    });

    const name = await screen.findByRole(
      "textbox",
      { name: "Name" },
      { timeout: 10_000 },
    );
    const notes = screen.getByRole("textbox", { name: "Notes" });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Multi-field changes surface explicit review before saving.
    fireEvent.change(name, { target: { value: "Renamed supplier" } });
    fireEvent.change(notes, { target: { value: "Updated note" } });
    expect(
      await screen.findByText("Review 2 changes before saving"),
    ).toBeVisible();
    expect(screen.getByText(/Fields: Name, Notes/)).toBeVisible();

    // Pressing Escape guards dirty edits without closing the inspector.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(await screen.findByText("Discard unsaved edits?")).toBeVisible();
    expect(onInspectorClose).not.toHaveBeenCalled();

    // Keeping edits retains every entered field value.
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() =>
      expect(screen.queryByText("Discard unsaved edits?")).toBeNull(),
    );
    expect(name).toHaveValue("Renamed supplier");
    expect(notes).toHaveValue("Updated note");

    // Explicit save commits and returns to read mode.
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Read mode")).toBeVisible();
  });

  it("flags consequential single-field edits for explicit review before saving", async () => {
    const { mutationPort, transport } = createPort("expense", {
      id: expenseRecord.id,
      name: expenseRecord.name,
    });
    await act(async () => {
      render(
        <EntityEditDialog
          open
          presentation="docked"
          onOpenChange={vi.fn()}
          mutationPort={mutationPort}
          request={{
            entity: "expense",
            operation: "update",
            intent: "full",
            record: expenseRecord,
          }}
        />,
        { wrapper: harness.wrapper },
      );
    });

    const cost = await screen.findByLabelText(
      "Cost",
      { exact: true },
      { timeout: 10_000 },
    );
    fireEvent.change(cost, { target: { value: "58.25" } });

    expect(
      await screen.findByText("Review consequential change before saving"),
    ).toBeVisible();
    expect(screen.getByText(/Changes recorded spending totals/)).toBeVisible();
    expect(transport).not.toHaveBeenCalled();
  });

  it("preserves failed drafts and recovers focus on both field and server errors", async () => {
    const beforeWrite = vi
      .fn()
      .mockRejectedValueOnce(new Error("Upstream timeout"))
      .mockRejectedValueOnce(
        new OperationError({
          code: "BAD_REQUEST",
          reason: "INVALID_INPUT",
          message: "Review these fields",
          validationIssues: [
            {
              code: "custom",
              path: ["data", "name"],
              message: "Name is already taken",
            },
          ],
        }),
      );
    const { mutationPort, transport } = createPort(
      "vendor",
      { id: vendorRecord.id, name: vendorRecord.name },
      beforeWrite,
    );
    await act(async () => {
      render(<DockedVendorHarness mutationPort={mutationPort} />, {
        wrapper: harness.wrapper,
      });
    });

    const name = await screen.findByRole(
      "textbox",
      { name: "Name" },
      { timeout: 10_000 },
    );
    fireEvent.change(name, { target: { value: "Retained supplier" } });

    // Server/network failure keeps the draft and recovers focus inside the editor.
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const bannerText = await screen.findByText("Upstream timeout");
    expect(bannerText).toBeVisible();
    expect(name).toHaveValue("Retained supplier");
    await waitFor(
      () => {
        expect(
          screen.getByRole("button", { name: "Save changes" }),
        ).toBeEnabled();
        const editor = document.querySelector("[data-docked-editor]");
        expect(editor?.contains(document.activeElement)).toBe(true);
      },
      { timeout: 5_000 },
    );

    // Field validation error keeps the draft and focuses the refused field.
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Name is already taken")).toBeVisible();
    expect(name).toHaveValue("Retained supplier");
    await waitFor(() => expect(name).toHaveFocus(), { timeout: 5_000 });

    // Retry succeeds after correction.
    fireEvent.change(name, { target: { value: "Fixed supplier" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(transport).toHaveBeenCalledTimes(3));
    expect(await screen.findByText("Read mode")).toBeVisible();
  });

  it("yields Escape to dialogs opened above the docked editor while still handling Escape inside a hosting sheet", async () => {
    const { mutationPort } = createPort("vendor", {
      id: vendorRecord.id,
      name: vendorRecord.name,
    });
    const { rerender } = await act(async () =>
      render(
        <DockedVendorHarness
          mutationPort={mutationPort}
          showCommandPalette
          insideSheetDialog
        />,
        { wrapper: harness.wrapper },
      ),
    );

    const name = await screen.findByRole(
      "textbox",
      { name: "Name" },
      { timeout: 10_000 },
    );
    // Clean docked edit: Escape must yield to the sibling command palette dialog.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.getByRole("textbox", { name: "Name" })).toBeVisible();

    // Dirty docked edit: Escape must still yield to a [role="dialog"] portal (e.g. ⌘K).
    fireEvent.change(name, { target: { value: "Unsaved supplier" } });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByText("Discard unsaved edits?")).toBeNull();
    expect(name).toHaveValue("Unsaved supplier");

    // Once the overlay above closes, verify a sibling [role="dialog"] portal also blocks Escape.
    rerender(
      <DockedVendorHarness
        mutationPort={mutationPort}
        showCommandPalette={false}
        insideSheetDialog
      />,
    );
    const portalDialog = document.createElement("div");
    portalDialog.setAttribute("role", "dialog");
    portalDialog.setAttribute("aria-modal", "true");
    document.body.append(portalDialog);
    try {
      fireEvent.keyDown(portalDialog, { key: "Escape" });
      expect(screen.queryByText("Discard unsaved edits?")).toBeNull();
    } finally {
      portalDialog.remove();
    }

    // With no dialog above the hosting sheet, Escape reaches the docked editor.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(await screen.findByText("Discard unsaved edits?")).toBeVisible();
  });

  it("guards inspector close when a docked edit is dirty and proceeds only after discard", async () => {
    const { mutationPort } = createPort("vendor", {
      id: vendorRecord.id,
      name: vendorRecord.name,
    });
    const onInspectorClose = vi.fn();
    await act(async () => {
      render(
        <DockedVendorHarness
          mutationPort={mutationPort}
          onInspectorClose={onInspectorClose}
        />,
        { wrapper: harness.wrapper },
      );
    });

    const name = await screen.findByRole(
      "textbox",
      { name: "Name" },
      { timeout: 10_000 },
    );
    fireEvent.change(name, { target: { value: "Dirty draft" } });

    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
    expect(await screen.findByText("Discard unsaved edits?")).toBeVisible();
    expect(onInspectorClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() =>
      expect(screen.queryByText("Discard unsaved edits?")).toBeNull(),
    );
    expect(name).toHaveValue("Dirty draft");
    expect(onInspectorClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
    expect(await screen.findByText("Discard unsaved edits?")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
    await waitFor(() => expect(onInspectorClose).toHaveBeenCalledTimes(1));
  });

  it("offers Cancel while a docked editor baseline is loading or errors", async () => {
    const onOpenChange = vi.fn();
    const baseline = Promise.withResolvers<never>();
    const restoreDispatch = overrideOperationDispatch((operation) => {
      if (operation === "entity.detail") return baseline.promise;
      throw new Error(`Unexpected operation ${operation}`);
    });
    // Ensure no cached detail baseline exists so EntityEditDialogBaseline fetches.
    harness.queryClient.removeQueries({
      queryKey: entityDetailFor("vendor").queryOptions(vendorRecord.id)
        .queryKey,
    });
    try {
      await act(async () => {
        render(
          <EntityEditDialog
            open
            presentation="docked"
            onOpenChange={onOpenChange}
            request={{
              entity: "vendor",
              operation: "update",
              intent: "full",
              record: vendorRecord,
            }}
          />,
          { wrapper: harness.wrapper },
        );
      });

      expect(await screen.findByText("Loading current values…")).toBeVisible();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
      await act(async () => baseline.reject(new Error("Baseline read failed")));
      expect(await screen.findByText("Baseline read failed")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      restoreDispatch();
    }
  });

  it("guards same-path search param changes and truly discards and closes on confirmation", async () => {
    const unsubscribeHistory = harness.router.history.subscribe(() => {
      void harness.router.load();
    });
    const { mutationPort } = createPort("vendor", {
      id: vendorRecord.id,
      name: vendorRecord.name,
    });
    try {
      await act(async () => {
        render(<DockedVendorHarness mutationPort={mutationPort} />, {
          wrapper: harness.wrapper,
        });
      });

      const name = await screen.findByRole(
        "textbox",
        { name: "Name" },
        { timeout: 10_000 },
      );
      fireEvent.change(name, { target: { value: "Unsaved sort draft" } });

      // Same-path search param changes (sort/filter/view or ?record= switches)
      // remain guarded so record-switching params never silently drop drafts.
      void harness.router.navigate({
        to: "/",
        search: { sort: "-name" } as never,
      });
      expect(await screen.findByText("Discard unsaved edits?")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      await waitFor(() =>
        expect(screen.queryByText("Discard unsaved edits?")).toBeNull(),
      );
      expect(harness.router.history.location.search).toBe("");
      expect(harness.router.state.location.search).toEqual({});
      expect(name).toHaveValue("Unsaved sort draft");

      // Confirming discard on a same-path URL change must let navigation finish,
      // reset the dirty draft, and close the docked editor instead of leaving it open.
      const confirmedNav = harness.router.navigate({
        to: "/",
        search: { record: "VEN-OTHER" } as never,
      });
      expect(await screen.findByText("Discard unsaved edits?")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
      await act(async () => {
        await confirmedNav;
      });

      await waitFor(() =>
        expect(harness.router.state.location.search).toEqual({
          record: "VEN-OTHER",
        }),
      );
      expect(harness.router.history.location.search).toBe("?record=VEN-OTHER");
      expect(await screen.findByText("Read mode")).toBeVisible();

      // Reopening the editor after discarding starts clean with the saved baseline.
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Edit record" }));
      });
      const reopenedName = await screen.findByRole("textbox", { name: "Name" });
      expect(reopenedName).toHaveValue("Example supplier");
    } finally {
      unsubscribeHistory();
    }
  });
});
