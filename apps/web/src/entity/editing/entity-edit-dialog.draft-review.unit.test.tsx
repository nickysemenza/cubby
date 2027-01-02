import { vendorFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/vendor";
import { imageOut } from "@cubby/schemas/image";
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
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { ensureEntityWebPlugin } from "~/entity/plugin-registry";
import { setMutationAttemptActorScope } from "~/integrations/tanstack-query/mutation-attempt";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

import { EntityEditDialog } from "./entity-edit-dialog";
import {
  hostedDraftKey,
  readHostedDraft,
  saveHostedDraft,
} from "./hosted-draft";

const vendorDetailOut = vendorFieldEnvelopeSchemas.detail;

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
  vi.unstubAllGlobals();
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

const attachedPhotos = ["IMG-AAAA", "IMG-BBBB", "IMG-CCCC"].map(
  (id, index) => ({
    ...mock(imageOut, {
      seed: index,
      overrides: {
        id,
        filename: `existing-${index}.jpg`,
        key: `existing-${index}.jpg`,
        contentType: "image/jpeg",
      },
    }),
    url: `https://storage.example.test/existing-${index}.jpg`,
    capturedByName: "Test member",
    purpose: null,
  }),
);
const productGalleryRecord = getEntityDetailOutputSchema("product");

type ProductAttachments = DetailRecordOf<"product">["labelImages"];

function productGalleryRequest(
  revision?: string,
  images: ProductAttachments = attachedPhotos,
  labelImages: ProductAttachments = [],
) {
  return {
    entity: "product",
    operation: "update",
    intent: "full",
    record: {
      ...mock(productGalleryRecord, {
        seed: 27,
        overrides: {
          name: "Opening product",
          notes: "Opening note",
          labelImages,
          fields: {
            images: fieldValueFixture(
              productGalleryRecord.shape.fields.shape.images,
              images,
            ),
          },
        },
      }),
      actions: [],
      presentation: {
        version: 1,
        surface: "page",
        actions: ["edit"],
        sections: [],
        editor: {
          intents: {
            full: [
              "name",
              "notes",
              "pendingImageIds",
              "pendingImagePurposes",
              "removeImageIds",
              "imageOrder",
            ],
          },
        },
        revision,
      },
    },
  } as const;
}

async function mountProductGallery(
  request: ReturnType<typeof productGalleryRequest>,
) {
  await ensureEntityWebPlugin("product");
  harness.queryClient.setQueryData(
    entityDetailFor("product", "page").queryKey(request.record.id),
    request.record,
  );
  return await act(async () =>
    render(<EntityEditDialog open onOpenChange={vi.fn()} request={request} />, {
      wrapper: harness.wrapper,
    }),
  );
}

it("edits existing Product manuals and label photos through their own controls", async () => {
  const [front, side, label] = attachedPhotos;
  if (!front || !side || !label) throw new Error("Missing fixture photos");
  const pdf = (id: string, filename: string) => ({
    ...front,
    id: testShortcode("image", id),
    key: filename,
    filename,
    contentType: "application/pdf",
  });
  const setup = pdf("IMG-DDDD", "Setup.pdf");
  const shared = pdf("IMG-EEEE", "Specifications.pdf");
  const instructions = {
    ...pdf("IMG-FFFF", "Label instructions.pdf"),
    purpose: "label" as const,
  };
  const request = productGalleryRequest(
    "opening",
    [front, setup, side, shared],
    [{ ...label, purpose: "label" }, instructions, shared],
  );
  const write = vi.fn().mockResolvedValue(stale);
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entity.mutate") return await write(input);
    throw new Error(`Unexpected operation: ${operation}`);
  });
  await mountProductGallery(request);

  expect(
    (await screen.findAllByText(/\.pdf$/)).map((node) => node.textContent),
  ).toEqual([setup.filename, shared.filename, instructions.filename]);
  expect(
    screen
      .getAllByRole("button", { name: /^View / })
      .map((button) => button.ariaLabel),
  ).toEqual(attachedPhotos.map((photo) => `View ${photo.filename}`));
  const removeDocument = (filename: string) => {
    const row = screen.getByText(filename).parentElement;
    if (!row) throw new Error("Missing manual row");
    fireEvent.click(
      within(row).getByRole("button", { name: "Remove document" }),
    );
  };
  removeDocument(setup.filename);
  fireEvent.click(
    screen.getByRole("button", { name: `Remove ${side.filename}` }),
  );
  removeDocument(instructions.filename);
  expect(screen.queryByText(setup.filename)).toBeNull();
  expect(screen.queryByText(instructions.filename)).toBeNull();
  expect(screen.getByText(shared.filename)).toBeVisible();
  fireEvent.click(screen.getByTitle("Make cover"));
  fireEvent.click(save());
  await waitFor(() =>
    expect(write).toHaveBeenCalledExactlyOnceWith({
      action: "update",
      entity: "product",
      id: request.record.id,
      data: {
        imageOrder: [label.id, front.id, shared.id],
        removeImageIds: [side.id, setup.id, instructions.id],
      },
      expectedRevision: "opening",
    }),
  );
});

const savedMedia = {
  pendingImageIds: ["IMG-5678"],
  pendingImagePurposes: { "IMG-5678": "label" },
  removeImageIds: ["IMG-7654"],
  imageOrder: ["IMG-8765", "IMG-6543"],
};
const manual = {
  imageId: testShortcode("image", "IMG-9Q2X"),
  key: "manual.pdf",
  url: "https://storage.example.test/manual.pdf",
  uploadUrl: "https://storage.example.test/upload",
};

async function uploadManual() {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null)));
  fireEvent.change(await screen.findByLabelText("Choose file"), {
    target: {
      files: [new File(["test PDF"], manual.key, { type: "application/pdf" })],
    },
  });
  expect(await screen.findByText(manual.key)).toBeVisible();
}

it.each([undefined, "opening"])(
  "requires explicit removal of saved media with revision %s and preserves Notes",
  async (revision) => {
    const request = productGalleryRequest(revision);
    const key = enableHostedDrafts(request);
    saveHostedDraft(
      key,
      { notes: "Draft note", ...savedMedia },
      { notes: request.record.notes },
      undefined,
      revision,
    );
    const write = vi.fn().mockResolvedValue(stale);
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "entity.mutate") return await write(input);
      if (operation === "image.uploadDocument")
        return { ok: true, data: manual };
      throw new Error(`Unexpected operation: ${operation}`);
    });
    const first = await mountProductGallery(request);
    const notes = await screen.findByRole("textbox", { name: "Notes" });
    expect(notes).toHaveValue("Draft note");
    fireEvent.change(notes, { target: { value: "Edited draft note" } });
    expect(save()).toBeDisabled();
    const form = notes.closest("form");
    if (!form) throw new Error("Missing editor form");
    fireEvent.submit(form);
    expect(write).not.toHaveBeenCalled();
    expect(readHostedDraft(key, {})?.values).toEqual({
      notes: "Edited draft note",
      ...savedMedia,
    });
    first.unmount();

    await mountProductGallery(request);
    expect(await screen.findByRole("textbox", { name: "Notes" })).toHaveValue(
      "Edited draft note",
    );
    await uploadManual();
    fireEvent.click(
      screen.getByRole("button", { name: "Discard saved media changes" }),
    );
    await screen.findByRole("button", { name: "Choose image" });
    expect(screen.getByText(manual.key)).toBeVisible();
    expect(readHostedDraft(key, {})?.values).toEqual({
      notes: "Edited draft note",
      pendingImageIds: [manual.imageId],
    });
    fireEvent.click(save());
    await waitFor(() =>
      expect(write).toHaveBeenCalledExactlyOnceWith({
        action: "update",
        entity: "product",
        id: request.record.id,
        data: { notes: "Edited draft note", pendingImageIds: [manual.imageId] },
        ...(revision ? { expectedRevision: revision } : {}),
      }),
    );
  },
);

it("reviews a stale saved draft after discarding its media group", async () => {
  const request = productGalleryRequest("opening");
  const key = enableHostedDrafts(request);
  saveHostedDraft(
    key,
    { notes: "Draft note", ...savedMedia },
    { notes: request.record.notes },
    undefined,
    "older",
  );
  const current = productGalleryRequest("current").record;
  const write = vi.fn().mockResolvedValue(stale);
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entity.detail") return { ok: true, data: current };
    if (operation === "entity.mutate") return await write(input);
    throw new Error(`Unexpected operation: ${operation}`);
  });
  await mountProductGallery(request);
  expect(save()).toBeDisabled();
  fireEvent.click(
    screen.getByRole("button", { name: "Discard saved media changes" }),
  );
  expect(readHostedDraft(key, {})?.values).toEqual({ notes: "Draft note" });
  fireEvent.click(await load());
  const table = await comparison();
  expect(within(table).getAllByRole("row")).toHaveLength(2);
  expect(within(table).getByText("Draft note")).toBeVisible();
  fireEvent.click(apply());
  fireEvent.click(save());
  await waitFor(() =>
    expect(write).toHaveBeenCalledExactlyOnceWith({
      action: "update",
      entity: "product",
      id: current.id,
      data: { notes: "Draft note" },
      expectedRevision: "current",
    }),
  );
});

it("resets stale live photo changes and retains the visible manual through two rebases", async () => {
  const request = productGalleryRequest("opening");
  const key = enableHostedDrafts(request);
  const photo = {
    imageId: testShortcode("image", "IMG-4K7M"),
    key: "photo.jpg",
    filename: "photo.jpg",
    url: "https://storage.example.test/photo.jpg",
  };
  const read = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      data: productGalleryRequest("second", attachedPhotos.slice(0, 2)).record,
    })
    .mockResolvedValueOnce({
      ok: true,
      data: productGalleryRequest("third", attachedPhotos.slice(0, 2)).record,
    });
  const write = vi.fn().mockResolvedValue(stale);
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "image.importFromUrl") return { ok: true, data: photo };
    if (operation === "image.uploadDocument") return { ok: true, data: manual };
    if (operation === "entity.detail") return await read(input);
    if (operation === "entity.mutate") return await write(input);
    throw new Error(`Unexpected operation: ${operation}`);
  });
  await mountProductGallery(request);
  await uploadManual();
  fireEvent.change(screen.getByRole("textbox", { name: "Notes" }), {
    target: { value: "Draft note" },
  });
  fireEvent.change(await screen.findByRole("textbox", { name: "Photo URL" }), {
    target: { value: photo.url },
  });
  fireEvent.click(screen.getByRole("button", { name: "Import" }));
  const photoRemoval = { name: "Remove photo.jpg" };
  expect(await screen.findByRole("button", photoRemoval)).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Remove existing-0.jpg" }),
  );
  fireEvent.click(screen.getByTitle("Make cover"));
  fireEvent.click(save());
  const discard = await screen.findByRole("button", {
    name: "Discard photo changes",
  });
  expect(save()).toBeDisabled();
  expect(screen.getByRole("button", photoRemoval)).toBeVisible();
  expect(write).toHaveBeenCalledExactlyOnceWith({
    action: "update",
    entity: "product",
    id: request.record.id,
    data: {
      notes: "Draft note",
      pendingImageIds: [manual.imageId, photo.imageId],
      pendingImagePurposes: { [photo.imageId]: "item" },
      removeImageIds: ["IMG-AAAA"],
      imageOrder: ["IMG-CCCC", "IMG-BBBB"],
    },
    expectedRevision: "opening",
  });
  fireEvent.click(discard);
  expect(screen.queryByRole("button", photoRemoval)).toBeNull();

  const retained = { notes: "Draft note", pendingImageIds: [manual.imageId] };
  for (const [index, revision] of ["second", "third"].entries()) {
    fireEvent.click(await load());
    await comparison();
    fireEvent.click(apply());
    expect(screen.getByText(manual.key)).toBeVisible();
    expect(
      await screen.findByRole("button", { name: "Remove existing-0.jpg" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Remove existing-2.jpg" }),
    ).toBeNull();
    expect(readHostedDraft(key, {})?.values).toEqual(retained);
    fireEvent.click(save());
    await waitFor(() =>
      expect(write).toHaveBeenNthCalledWith(index + 2, {
        action: "update",
        entity: "product",
        id: request.record.id,
        data: retained,
        expectedRevision: revision,
      }),
    );
  }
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
