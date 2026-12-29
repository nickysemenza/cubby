import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import * as errorDetails from "~/ui/primitives/error-details";

import { useActionMutation } from "./use-action-mutation";
import { useBulkStream } from "./use-bulk-stream";

it("reports a success presentation failure without rejecting the saved write", async () => {
  const queryClient = new QueryClient();
  const followUp = vi.fn();
  const failure = new Error("Could not format receipt");
  const errorToast = vi
    .spyOn(errorDetails, "showErrorToast")
    .mockImplementation(() => {});
  onTestFinished(() => {
    errorToast.mockRestore();
  });
  const { result } = renderHook(
    () =>
      useActionMutation({
        mutationFn: () => ({ mutationFn: async () => "saved" }),
        success: () => {
          throw failure;
        },
        onSuccess: followUp,
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    },
  );

  await act(async () => {
    await expect(result.current.mutateAsync()).resolves.toBe("saved");
  });
  expect(errorToast).toHaveBeenCalledTimes(1);
  expect(errorToast).toHaveBeenCalledWith(
    failure,
    "Saved, but follow-up work failed",
  );
  expect(followUp).toHaveBeenCalledWith("saved");
});

it("stops publishing a cancelled bulk stream even if it still yields results", async () => {
  const { result } = renderHook(() => useBulkStream<string, string>());
  const controller = new AbortController();
  const onProgress = vi.fn();
  const onItem = vi.fn();
  const onDone = vi.fn();
  const successToast = vi.fn(() => "Finished");
  const { promise, resolve } = Promise.withResolvers<void>();
  let settled: Promise<void> = Promise.resolve();
  try {
    act(() => {
      settled = result.current.start(
        async () =>
          (async function* () {
            yield {
              type: "progress",
              done: 1,
              total: 2,
              item: "first",
            } as const;
            await promise;
            yield {
              type: "progress",
              done: 2,
              total: 2,
              item: "late",
            } as const;
            yield { type: "done", result: "late" } as const;
          })(),
        { signal: controller.signal, onProgress, onItem, onDone, successToast },
      );
    });
    await waitFor(() => expect(onItem).toHaveBeenCalledWith("first"));
    act(() => controller.abort());
    expect(result.current.running).toBe(false);
  } finally {
    await act(async () => {
      resolve();
      await settled;
    });
  }
  expect(onProgress).toHaveBeenCalledTimes(1);
  expect(onItem).toHaveBeenCalledTimes(1);
  expect(onDone).not.toHaveBeenCalled();
  expect(successToast).not.toHaveBeenCalled();
});
