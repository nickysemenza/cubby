import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { imageUpload } from "~/integrations/tanstack-query/generated/domains/imageUpload.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { PendingDocumentUpload } from "./pending-document-upload";
import { PendingImageUpload } from "./pending-image-upload";

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
  vi.stubGlobal("fetch", vi.fn());
  class TestURL extends URL {}
  Object.assign(TestURL, {
    createObjectURL: vi.fn(() => "blob:example"),
    revokeObjectURL: vi.fn(),
  });
  vi.stubGlobal("URL", TestURL);
});

afterEach(() => {
  harness.dispose();
  vi.unstubAllGlobals();
});

it("publishes unresolved image status and aborts an unmounted upload", async () => {
  const response = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockReturnValue(response.promise);
  const onImagesChange = vi.fn();
  const onPendingChange = vi.fn();
  const uploadImage = imageUpload.uploadImage.withTransport(async () => ({
    imageId: testShortcode("image", "IMG-4K7M"),
    key: "photo.jpg",
    url: "https://storage.example.test/photo.jpg",
    uploadUrl: "https://storage.example.test/upload",
  }));
  const view = render(
    <PendingImageUpload
      entityKind="PRODUCT"
      operations={{ uploadImage, importFromUrl: imageUpload.importFromUrl }}
      onImagesChange={onImagesChange}
      onPendingChange={onPendingChange}
    />,
    { wrapper: harness.wrapper },
  );
  fireEvent.change(screen.getByLabelText("Choose image"), {
    target: {
      files: [new File(["example"], "photo.jpg", { type: "image/jpeg" })],
    },
  });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(onPendingChange).toHaveBeenLastCalledWith(true);
  const signal = vi.mocked(fetch).mock.calls[0]?.[1]?.signal;
  view.unmount();
  expect(signal?.aborted).toBe(true);
  await act(async () => response.resolve(new Response(null, { status: 200 })));
  expect(onImagesChange).not.toHaveBeenCalled();
});

it("keeps both existing photo removals when the parent remaps its props", () => {
  const image = (id: string) => ({
    id,
    filename: `${id}.jpg`,
    key: id,
    url: `https://storage.example.test/${id}.jpg`,
  });
  const onExistingImagesRemove = vi.fn();
  const editor = () => (
    <PendingImageUpload
      entityKind="RECIPE"
      existingImages={[image("first"), image("second")]}
      onExistingImagesRemove={onExistingImagesRemove}
    />
  );
  const view = render(editor(), { wrapper: harness.wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Remove first.jpg" }));
  view.rerender(editor());
  expect(screen.queryByRole("button", { name: "Remove first.jpg" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Remove second.jpg" }));
  expect(onExistingImagesRemove).toHaveBeenLastCalledWith(["first", "second"]);
});

it("appends a document to the latest draft after another document was removed", async () => {
  const response = Promise.withResolvers<Response>();
  vi.mocked(fetch)
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockReturnValueOnce(response.promise);
  const upload = vi.fn(async () => {
    const second = upload.mock.calls.length === 2;
    const filename = second ? "second.pdf" : "first.pdf";
    return {
      imageId: testShortcode("image", second ? "IMG-9Q2X" : "IMG-4K7M"),
      key: filename,
      url: `https://storage.example.test/${filename}`,
      uploadUrl: "https://storage.example.test/upload",
    };
  });
  const restore = overrideOperationDispatch(async (operation) => {
    if (operation !== "image.uploadDocument") throw new Error(operation);
    return { ok: true, data: await upload() };
  });
  try {
    const onDocumentsChange = vi.fn();
    const onPendingChange = vi.fn();
    render(
      <PendingDocumentUpload
        entityKind="PRODUCT"
        onDocumentsChange={onDocumentsChange}
        onPendingChange={onPendingChange}
      />,
      { wrapper: harness.wrapper },
    );
    const choose = (name: string) =>
      fireEvent.change(screen.getByLabelText("Choose file"), {
        target: {
          files: [new File(["document"], name, { type: "application/pdf" })],
        },
      });
    choose("first.pdf");
    expect(await screen.findByText("first.pdf")).toBeVisible();
    choose("second.pdf");
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(onPendingChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove first.pdf" }));
    await act(async () =>
      response.resolve(new Response(null, { status: 200 })),
    );
    expect(onDocumentsChange).toHaveBeenLastCalledWith([
      expect.objectContaining({ filename: "second.pdf" }),
    ]);
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
  } finally {
    restore();
  }
});
