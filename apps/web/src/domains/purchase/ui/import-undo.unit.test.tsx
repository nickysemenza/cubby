import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { it, expect, vi } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ImportUndo } from "./import-undo";

const { remove, navigate } = vi.hoisted(() => ({
  remove: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("~/entity/entities", () => ({
  entityDetailLink: (entity: string, id: string) => ({ entity, id }),
}));
vi.mock("~/integrations/tanstack-query/generated/domains/run.gen", () => ({
  run: {
    importUndoPreview: {
      queryOptions: () => ({
        queryKey: ["preview"],
        queryFn: () => ({
          operationId: "op",
          runId: "RUN-AAAA",
          lineCount: 2,
          totalMinor: "1234",
        }),
      }),
    },
    undoPrepared: { mutationOptions: () => ({ mutationFn: remove }) },
  },
}));

it("shows the exact impact and only removes the original booking on confirmation", async () => {
  const harness = createBrowserTestHarness();
  const client = new QueryClient();
  try {
    const view = render(
      <QueryClientProvider client={client}>
        <ImportUndo id="PUR-AAAA" />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByText("Undo receipt import"));
    expect(screen.getByText(/2 expenses.*12.34/)).toBeTruthy();
    fireEvent.click(screen.getByText("Keep purchase"));
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Undo receipt import"));
    fireEvent.click(screen.getByText("Remove purchase"));
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({ entity: "run", id: "RUN-AAAA" }),
    );
    expect(remove.mock.calls[0]?.[0]).toEqual({
      purchaseId: "PUR-AAAA",
      operationId: "op",
      runId: "RUN-AAAA",
    });
    view.unmount();
  } finally {
    client.clear();
    harness.dispose();
  }
});
