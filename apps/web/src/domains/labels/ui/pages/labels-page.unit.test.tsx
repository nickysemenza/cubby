import { productWorkflowSchemas } from "@cubby/schemas/product-workflow";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import QRCode from "qrcode";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { operationWireValueSchema } from "~/lib/operation-result";
import { urlStringParam } from "~/lib/search-params";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { mock } from "~/lib/test/mock-schema";

import { LabelsPage } from "./labels-page";

const productByShortcodeSchema =
  productWorkflowSchemas.getByShortcodes.output.element;
const sampleProduct = mock(productByShortcodeSchema, {
  overrides: {
    id: testShortcode("product", "PRD-AAA2"),
    name: "Sample item",
    fields: {
      categoryFeature: fieldValueFixture(
        productByShortcodeSchema.shape.fields.shape.categoryFeature,
        undefined,
      ),
    },
  },
});

const searchParamsSchema = z.object({
  codes: urlStringParam,
  format: z.enum(["pls134", "pls763", "ptouch"]).optional().catch(undefined),
  skip: z.coerce.number().int().min(0).optional().catch(undefined),
  copies: z.coerce.number().int().min(1).optional().catch(undefined),
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function renderLabelsPage(initialUrl: string) {
  const harness = createBrowserTestHarness();
  const restore = overrideOperationDispatch(async (operation) => {
    if (operation === "product.getByShortcodes") {
      return {
        ok: true,
        data: operationWireValueSchema.parse([sampleProduct]),
      };
    }
    if (operation === "location.getByShortcodes") {
      return { ok: true, data: [] };
    }
    throw new Error(`Unexpected operation: ${operation}`);
  });
  const root = createRootRoute();
  const signedIn = createRoute({
    getParentRoute: () => root,
    id: "_authenticated",
  });
  const labels = createRoute({
    getParentRoute: () => signedIn,
    path: "labels",
    validateSearch: searchParamsSchema,
    component: LabelsPage,
  });
  const router = createRouter({
    routeTree: root.addChildren([signedIn.addChildren([labels])]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
    scrollRestoration: () => false,
  });
  await router.load();
  const view = render(
    <QueryClientProvider client={harness.queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return {
    dispose: () => {
      view.unmount();
      router.history.destroy();
      restore();
      harness.dispose();
    },
  };
}

it("keeps native print safe after a QR failure and enables printing after retry", async ({
  onTestFinished,
}) => {
  const qr: { toDataURL: (text: string) => Promise<string> } = QRCode;
  const toDataUrl = vi.spyOn(qr, "toDataURL");
  toDataUrl.mockRejectedValueOnce(new Error("Synthetic QR failure"));
  toDataUrl.mockResolvedValueOnce("data:image/png;base64,c3ludGhldGlj");

  const page = await renderLabelsPage(
    "/labels?codes=PRD-AAA2&format=pls134&skip=28&copies=21",
  );
  onTestFinished(page.dispose);

  expect(await screen.findByLabelText("Skip")).toHaveValue("11");
  expect(screen.getByLabelText("Copies")).toHaveValue("20");
  expect(screen.getByRole("button", { name: "Print" })).toBeDisabled();
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Synthetic QR failure");
  expect(document.body.querySelector(".label-sheet")).toHaveTextContent(
    "retry before printing",
  );
  fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Print" })).toBeEnabled(),
  );
  expect(document.body.querySelector(".label-sheet img")).not.toBeNull();

  fireEvent.click(screen.getAllByRole("button", { name: /Sample item/u })[0]!);
  expect(screen.getByRole("button", { name: "Print" })).toBeDisabled();
  expect(document.body.querySelector(".label-sheet")).toHaveTextContent(
    "no visible labels",
  );
});

it("previews the same copied labels that the P-Touch CSV exports", async ({
  onTestFinished,
}) => {
  const qr: { toDataURL: (text: string) => Promise<string> } = QRCode;
  const toDataUrl = vi.spyOn(qr, "toDataURL");
  const page = await renderLabelsPage(
    "/labels?codes=PRD-AAA2,PRD-AAA9&format=ptouch&skip=28&copies=2",
  );
  onTestFinished(page.dispose);

  expect(
    await screen.findByText(
      "1 selected code wasn't found and won't be exported.",
    ),
  ).toBeVisible();
  expect(screen.getAllByRole("row")).toHaveLength(3);
  expect(screen.getByRole("button", { name: "Download CSV" })).toBeEnabled();
  expect(toDataUrl).not.toHaveBeenCalled();
});
