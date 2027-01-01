import { vendorDetailOut } from "@cubby/schemas/entities/vendor";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { entityDetailFor } from "~/entity/entity-detail";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { setMutationAttemptActorScope } from "~/integrations/tanstack-query/mutation-attempt";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

import { EntityEditDialog } from "./entity-edit-dialog";
import {
  hostedDraftKey,
  readHostedDraft,
  saveHostedDraft,
} from "./hosted-draft";

installFeatures();

const fields = ["name", "notes"];
const baseline = mock(vendorDetailOut, {
  seed: 19,
  overrides: {
    id: "VEN-4K7M",
    name: "Opening supplier",
    notes: "Opening notes",
  },
});
function record(revision: string | undefined, roster = fields) {
  return {
    ...baseline,
    actions: [],
    presentation: {
      version: 1 as const,
      surface: "inspector" as const,
      actions: ["edit"],
      sections: [],
      editor: { intents: { full: roster } },
      revision,
    },
  };
}
const opening = record("opening");
const fresh = {
  ...record("fresh"),
  name: "Current supplier",
  notes: "Current notes",
};
const later = {
  ...record("later"),
  name: "Newer supplier",
  notes: "Newer notes",
};
const stale = {
  ok: false as const,
  error: {
    code: "CONFLICT",
    reason: "RECORD_EDIT_STALE",
    message:
      "Vendor changed or is no longer available. Reload it before saving.",
  },
};
const mutationResult = {
  ok: true as const,
  data: {
    action: "update",
    entity: "vendor",
    item: { id: baseline.id, name: "Draft supplier" },
    appliedFields: ["name"],
    sideEffects: {},
  },
};

function vendorRecord(record: typeof opening) {
  return {
    entity: "vendor",
    operation: "update",
    intent: "full",
    record,
  } as const;
}

function Editor({ record = opening }: { record?: typeof opening }) {
  const [open, setOpen] = useState(true);
  return (
    <EntityEditDialog
      open={open}
      onOpenChange={setOpen}
      baselineSurface="inspector"
      request={vendorRecord(record)}
    />
  );
}

let harness: ReturnType<typeof createEditorBrowserTestHarness>;
let restoreDispatch: (() => void) | undefined;
beforeEach(() => {
  harness = createEditorBrowserTestHarness();
});
afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
  harness.dispose();
  setMutationAttemptActorScope(null);
  document.documentElement.removeAttribute("data-hosted-records");
  localStorage.clear();
});

function enableHostedDrafts(
  request: Parameters<typeof hostedDraftKey>[0] = vendorRecord(opening),
) {
  document.documentElement.setAttribute("data-hosted-records", "");
  setMutationAttemptActorScope("synthetic-editor");
  const key = hostedDraftKey(request);
  if (key === null) throw new Error("Missing hosted draft key");
  return key;
}

function storeDraft(revision?: string) {
  const key = enableHostedDrafts();
  saveHostedDraft(
    key,
    { name: "Draft supplier", notes: "Draft notes" },
    { name: baseline.name, notes: baseline.notes },
    undefined,
    revision,
  );
  return key;
}

async function mount(record = opening) {
  return await act(async () =>
    render(<Editor record={record} />, { wrapper: harness.wrapper }),
  );
}
const save = () => screen.getByRole("button", { name: "Save changes" });
const load = () => screen.findByRole("button", { name: "Load current values" });
const comparison = () => screen.findByRole("table");
const apply = () =>
  screen.getByRole("button", { name: "Apply reviewed draft" });

it("retries a fresh read, requires explicit review, and refuses a second race", async () => {
  const key = enableHostedDrafts();
  harness.queryClient.setQueryData(
    entityDetailFor("vendor", "inspector").queryKey(opening.id),
    opening,
  );
  const reads = vi
    .fn()
    .mockRejectedValueOnce(new Error("Read temporarily unavailable"))
    .mockResolvedValueOnce({ ok: true, data: fresh })
    .mockResolvedValueOnce({ ok: true, data: fresh })
    .mockResolvedValueOnce({ ok: true, data: later });
  const writes = vi
    .fn()
    .mockResolvedValueOnce(stale)
    .mockResolvedValueOnce(stale)
    .mockResolvedValueOnce(mutationResult);
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entity.detail") return await reads(input);
    if (operation === "entity.mutate") return await writes(input);
    throw new Error(`Unexpected operation: ${operation}`);
  });
  await mount();
  const name = await screen.findByRole("textbox", { name: "Name" });
  fireEvent.change(name, { target: { value: "Draft supplier" } });
  fireEvent.click(save());
  fireEvent.click(await load());
  await screen.findByText("Read temporarily unavailable");
  expect(save()).toBeDisabled();
  expect(name).toHaveValue("Draft supplier");
  expect(readHostedDraft(key, {})?.revision).toBe("opening");
  expect(writes).toHaveBeenCalledExactlyOnceWith({
    action: "update",
    entity: "vendor",
    id: opening.id,
    data: { name: "Draft supplier" },
    expectedRevision: "opening",
  });

  fireEvent.click(await load());
  let table = await comparison();
  expect(within(table).getByText("Current supplier")).toBeVisible();
  expect(within(table).getByText("Draft supplier")).toBeVisible();
  expect(within(table).queryByText("Current notes")).toBeNull();
  expect(save()).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Keep draft" }));
  expect(screen.queryByRole("table")).toBeNull();
  expect(save()).toBeDisabled();
  expect(writes).toHaveBeenCalledTimes(1);
  expect(readHostedDraft(key, {})?.revision).toBe("opening");

  fireEvent.click(await load());
  await comparison();
  fireEvent.click(apply());
  expect(await screen.findByRole("textbox", { name: "Notes" })).toHaveValue(
    "Current notes",
  );
  expect(name).toHaveValue("Draft supplier");
  expect(writes).toHaveBeenCalledTimes(1);
  expect(readHostedDraft(key, {})?.revision).toBe("fresh");
  fireEvent.click(save());
  fireEvent.click(await load());
  table = await comparison();
  expect(within(table).getByText("Newer supplier")).toBeVisible();
  expect(within(table).getByText("Draft supplier")).toBeVisible();
  expect(writes).toHaveBeenNthCalledWith(2, {
    action: "update",
    entity: "vendor",
    id: opening.id,
    data: { name: "Draft supplier" },
    expectedRevision: "fresh",
  });
  fireEvent.click(apply());
  fireEvent.click(save());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes).toHaveBeenNthCalledWith(3, {
    action: "update",
    entity: "vendor",
    id: opening.id,
    data: { name: "Draft supplier" },
    expectedRevision: "later",
  });
  expect(reads).toHaveBeenCalledTimes(4);
  expect(localStorage.getItem(key)).toBeNull();
  expect(reads).toHaveBeenLastCalledWith({
    entity: "vendor",
    shortcode: opening.id,
    presentation: { version: 1, surface: "inspector" },
  });
});

it("holds an unversioned draft until it can be compared with a versioned read", async () => {
  const key = storeDraft();
  const stored = localStorage.getItem(key);
  const reads = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, data: record(undefined) })
    .mockResolvedValueOnce({ ok: true, data: fresh });
  const writes = vi.fn().mockResolvedValue(mutationResult);
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entity.detail") return await reads(input);
    if (operation === "entity.mutate") return await writes(input);
    throw new Error(`Unexpected operation: ${operation}`);
  });
  await mount(fresh);
  expect(save()).toBeDisabled();
  expect(localStorage.getItem(key)).toBe(stored);
  fireEvent.click(await load());
  await screen.findByText(/server couldn’t provide a version to review/);
  expect(save()).toBeDisabled();
  expect(localStorage.getItem(key)).toBe(stored);
  expect(writes).not.toHaveBeenCalled();

  fireEvent.click(await load());
  const table = await comparison();
  expect(within(table).getByText("Current notes")).toBeVisible();
  expect(within(table).getByText("Draft notes")).toBeVisible();
  expect(localStorage.getItem(key)).toBe(stored);
  fireEvent.click(apply());
  expect(
    readHostedDraft(key, { name: fresh.name, notes: fresh.notes }),
  ).toMatchObject({
    revision: "fresh",
    values: { name: "Draft supplier", notes: "Draft notes" },
  });
  expect(writes).not.toHaveBeenCalled();
  fireEvent.click(save());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes).toHaveBeenCalledExactlyOnceWith({
    action: "update",
    entity: "vendor",
    id: opening.id,
    data: { name: "Draft supplier", notes: "Draft notes" },
    expectedRevision: "fresh",
  });
  expect(localStorage.getItem(key)).toBeNull();
});

it.each([
  {
    kind: "unsupported",
    roster: ["name", "futureField"],
    error: /cannot edit these fields: futureField/,
  },
  {
    kind: "narrowed",
    roster: ["name"],
    error: /can’t review these fields: Notes/,
  },
])(
  "keeps all hosted keys through a $kind opening and fresh roster",
  async ({ roster, error }) => {
    const key = storeDraft("opening");
    const stored = localStorage.getItem(key);
    const incompatible = record("opening", roster);
    const writes = vi.fn();
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "entity.detail")
        return { ok: true, data: incompatible };
      if (operation === "entity.mutate") return await writes(input);
      throw new Error(`Unexpected operation: ${operation}`);
    });
    const mounted = await mount(incompatible);
    expect(save()).toBeDisabled();
    expect(localStorage.getItem(key)).toBe(stored);
    fireEvent.click(await load());
    await waitFor(() =>
      expect(
        within(screen.getByRole("region", { name: "Review draft" })).getByText(
          error,
        ),
      ).toBeVisible(),
    );
    expect(
      screen.queryByRole("button", { name: "Apply reviewed draft" }),
    ).toBeNull();
    expect(localStorage.getItem(key)).toBe(stored);
    expect(writes).not.toHaveBeenCalled();

    mounted.unmount();
    await mount();
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue(
      "Draft supplier",
    );
    expect(await screen.findByRole("textbox", { name: "Notes" })).toHaveValue(
      "Draft notes",
    );
  },
);

it("preserves a narrowed unversioned Product draft and restores it on a compatible editor", async () => {
  const product = {
    ...mock(getEntityDetailOutputSchema("product"), {
      seed: 27,
      overrides: { name: "Opening product", notes: "Opening note" },
    }),
    presentation: {
      version: 1 as const,
      surface: "page" as const,
      actions: ["edit"],
      sections: [],
      editor: { intents: { full: ["name", "notes"] } },
    },
  };
  const request = {
    entity: "product",
    operation: "update",
    intent: "full",
    record: product,
  } as const;
  const key = enableHostedDrafts(request);
  saveHostedDraft(key, { notes: "Draft note" }, { notes: product.notes });
  const saved = localStorage.getItem(key);
  const write = vi.fn().mockResolvedValue({
    ok: true,
    data: {
      action: "update",
      entity: "product",
      item: { id: product.id, name: product.name },
      appliedFields: ["notes"],
      sideEffects: {},
    },
  });
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entity.mutate") return await write(input);
    throw new Error(`Unexpected operation: ${operation}`);
  });
  const queryKey = entityDetailFor("product").queryKey(product.id);
  async function mountProduct(record: typeof product) {
    harness.queryClient.setQueryData(queryKey, record);
    return await act(async () =>
      render(
        <EntityEditDialog
          open
          onOpenChange={() => undefined}
          request={{ ...request, record }}
        />,
        { wrapper: harness.wrapper },
      ),
    );
  }

  const narrowed = await mountProduct({
    ...product,
    presentation: {
      ...product.presentation,
      editor: { intents: { full: ["name"] } },
    },
  });
  expect(save()).toBeDisabled();
  expect(localStorage.getItem(key)).toBe(saved);
  narrowed.unmount();

  const current = { ...product, notes: "Current product note" };
  await mountProduct(current);
  const notes = await screen.findByRole("textbox", { name: "Notes" });
  expect(notes).toHaveValue("Draft note");
  expect(screen.queryByRole("region", { name: "Review draft" })).toBeNull();
  fireEvent.change(notes, { target: { value: "Edited draft note" } });
  expect(readHostedDraft(key, { notes: current.notes })).toMatchObject({
    revision: undefined,
    values: { notes: "Edited draft note" },
    outdated: new Map([["notes", { json: product.notes }]]),
  });
  fireEvent.click(save());
  await waitFor(() =>
    expect(write).toHaveBeenCalledExactlyOnceWith({
      action: "update",
      entity: "product",
      id: product.id,
      data: { notes: "Edited draft note" },
    }),
  );
  await waitFor(() => expect(localStorage.getItem(key)).toBeNull());
});

const scopedPrice = {
  ...mock(getEntityDetailOutputSchema("price"), {
    seed: 15,
    overrides: {
      id: testShortcode("price", "scoped-draft"),
      note: "Opening price note",
      estimated: false,
    },
  }),
  actions: [],
  presentation: {
    version: 1 as const,
    surface: "page" as const,
    actions: ["edit"],
    sections: [],
    editor: { intents: { full: ["note", "estimated"] } },
    revision: "opening-price",
  },
};

function ScopedPriceEditor({ anchored }: { anchored: boolean }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" ref={buttonRef} onClick={() => setOpen(true)}>
        Edit price note
      </button>
      <EntityEditDialog
        open={open}
        onOpenChange={setOpen}
        anchor={anchored ? buttonRef.current : undefined}
        request={{
          entity: "price",
          operation: "update",
          intent: "full",
          fieldScope: "note",
          record: scopedPrice,
        }}
      />
    </>
  );
}

it.each([true, false])(
  "reviews a stale scoped Price edit with anchored=%s",
  async (anchored) => {
    const freshPrice = {
      ...scopedPrice,
      note: "Current price note",
      estimated: true,
      presentation: { ...scopedPrice.presentation, revision: "fresh-price" },
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          ...freshPrice,
          presentation: {
            ...freshPrice.presentation,
            editor: { intents: { full: ["estimated"] } },
          },
        },
      })
      .mockResolvedValueOnce({ ok: true, data: freshPrice });
    const write = vi
      .fn()
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          action: "update",
          entity: "price",
          item: { id: scopedPrice.id, note: "Draft price note" },
          appliedFields: ["note"],
          sideEffects: {},
        },
      });
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "entity.detail") return await read(input);
      if (operation === "entity.mutate") return await write(input);
      throw new Error(`Unexpected operation: ${operation}`);
    });
    await act(async () => {
      render(<ScopedPriceEditor anchored={anchored} />, {
        wrapper: harness.wrapper,
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Edit price note" }));
    const note = await screen.findByRole("textbox", { name: "Note" });
    fireEvent.change(note, { target: { value: "Draft price note" } });
    fireEvent.click(save());
    fireEvent.click(await load());
    await screen.findByText(/does not expose note/);
    expect(note).toHaveValue("Draft price note");
    expect(write).toHaveBeenCalledExactlyOnceWith({
      action: "update",
      entity: "price",
      id: scopedPrice.id,
      data: { note: "Draft price note" },
      expectedRevision: "opening-price",
    });

    fireEvent.click(await load());
    const table = await comparison();
    expect(within(table).getByText("Current price note")).toBeVisible();
    expect(within(table).getByText("Draft price note")).toBeVisible();
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    const blockedSave = screen.queryByRole("button", { name: "Save changes" });
    expect(blockedSave?.hasAttribute("disabled") ?? null).toBe(
      anchored ? null : true,
    );
    fireEvent.click(apply());
    expect(note).toHaveValue("Draft price note");
    expect(write).toHaveBeenCalledTimes(1);
    fireEvent.click(save());
    expect(
      await screen.findByRole("button", { name: "Edit price note" }),
    ).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "Note" })).toBeNull(),
    );
    expect(write).toHaveBeenNthCalledWith(2, {
      action: "update",
      entity: "price",
      id: scopedPrice.id,
      data: { note: "Draft price note" },
      expectedRevision: "fresh-price",
    });
    expect(read).toHaveBeenCalledTimes(2);
  },
);
