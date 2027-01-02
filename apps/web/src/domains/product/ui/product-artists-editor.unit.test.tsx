import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { ensureEntityWebPlugin } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";

import { ProductArtistsDialog } from "./product-artists-editor";

installFeatures();
await ensureEntityWebPlugin("product");

const PRODUCT_ID = parseShortcodeFor("product", "PRD-2345");
const ARTIST_A = {
  id: parseShortcodeFor("artist", "ART-2345"),
  name: "Synthetic Band A",
};
const ARTIST_B = {
  id: parseShortcodeFor("artist", "ART-3456"),
  name: "Synthetic Band B",
};
const ARTIST_C = {
  id: parseShortcodeFor("artist", "ART-4567"),
  name: "Synthetic Band C",
};

let harness: ReturnType<typeof createEditorBrowserTestHarness>;
let restore: () => void;
const setProductArtists = vi.fn(
  async (_input: unknown): Promise<OperationWireValue> => ({
    artistIds: [ARTIST_A.id],
    auditEntryKey: "audit-key-1",
  }),
);

beforeEach(() => {
  harness = createEditorBrowserTestHarness();
  setProductArtists.mockReset().mockResolvedValue({
    artistIds: [ARTIST_A.id],
    auditEntryKey: "audit-key-1",
  });
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "outing.setProductArtists") {
      return { ok: true, data: await setProductArtists(input) };
    }
    if (operation === "entity.list") {
      return { ok: true, data: { items: [], total: 0, nextCursor: null } };
    }
    throw new Error(`${operation} is not available in this test`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  restore();
  harness.dispose();
});

describe("ProductArtistsDialog", () => {
  it("preserves unsaved edits when initialArtists updates while the dialog is open", () => {
    const { rerender } = render(
      <ProductArtistsDialog
        open
        onOpenChange={() => undefined}
        productId={PRODUCT_ID}
        productName="Synthetic Vinyl"
        initialArtists={[ARTIST_A, ARTIST_B]}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText(ARTIST_A.name)).toBeVisible();
    expect(screen.getByText(ARTIST_B.name)).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: `Remove ${ARTIST_B.name}` }),
    );
    expect(screen.queryByText(ARTIST_B.name)).toBeNull();
    expect(screen.getByText(ARTIST_A.name)).toBeVisible();

    // Background refetch updates initialArtists while the dialog remains open.
    rerender(
      <ProductArtistsDialog
        open
        onOpenChange={() => undefined}
        productId={PRODUCT_ID}
        productName="Synthetic Vinyl"
        initialArtists={[ARTIST_A, ARTIST_B, ARTIST_C]}
      />,
    );

    // Unsaved draft edits stay intact instead of resetting to the refreshed list.
    expect(screen.queryByText(ARTIST_B.name)).toBeNull();
    expect(screen.queryByText(ARTIST_C.name)).toBeNull();
    expect(screen.getByText(ARTIST_A.name)).toBeVisible();
  });

  it("restores pre-save artist IDs on Undo even if initialArtists refreshes before onSuccess", async () => {
    const pendingSave = Promise.withResolvers<OperationWireValue>();
    setProductArtists
      .mockReturnValueOnce(pendingSave.promise)
      .mockResolvedValueOnce({
        artistIds: [ARTIST_A.id, ARTIST_B.id],
        auditEntryKey: null,
      });
    const toastSuccess = vi.spyOn(toast, "success");

    const { rerender } = render(
      <ProductArtistsDialog
        open
        onOpenChange={() => undefined}
        productId={PRODUCT_ID}
        productName="Synthetic Vinyl"
        initialArtists={[ARTIST_A, ARTIST_B]}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(
      screen.getByRole("button", { name: `Remove ${ARTIST_B.name}` }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(setProductArtists).toHaveBeenCalledTimes(1));

    // Simulate a parent refetch delivering the post-save list before onSuccess fires.
    rerender(
      <ProductArtistsDialog
        open
        onOpenChange={() => undefined}
        productId={PRODUCT_ID}
        productName="Synthetic Vinyl"
        initialArtists={[ARTIST_A]}
      />,
    );

    await act(async () => {
      pendingSave.resolve({
        artistIds: [ARTIST_A.id],
        auditEntryKey: "audit-key-1",
      });
    });

    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    const toastOptions = toastSuccess.mock.calls[0]?.[1] as
      | { action?: { onClick?: () => void } }
      | undefined;
    expect(toastOptions?.action?.onClick).toBeTypeOf("function");

    await act(async () => {
      toastOptions?.action?.onClick?.();
    });

    await waitFor(() => expect(setProductArtists).toHaveBeenCalledTimes(2));
    expect(setProductArtists.mock.calls[1]?.[0]).toEqual({
      productId: PRODUCT_ID,
      artistIds: [ARTIST_A.id, ARTIST_B.id],
      undoEntryKey: "audit-key-1",
    });
  });

  it("reseeds an untouched open dialog when a refetch adds an artist and keeps Save disabled", async () => {
    const { rerender } = render(
      <ProductArtistsDialog
        open
        onOpenChange={() => undefined}
        productId={PRODUCT_ID}
        productName="Synthetic Vinyl"
        initialArtists={[ARTIST_A]}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText(ARTIST_A.name)).toBeTruthy();
    expect(screen.queryByText(ARTIST_B.name)).toBeNull();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled,
    ).toBe(true);

    // Refetch brings in an artist linked elsewhere while the dialog is untouched.
    rerender(
      <ProductArtistsDialog
        open
        onOpenChange={() => undefined}
        productId={PRODUCT_ID}
        productName="Synthetic Vinyl"
        initialArtists={[ARTIST_A, ARTIST_B]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(ARTIST_B.name)).toBeTruthy();
    });
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled,
    ).toBe(true);
  });
});
