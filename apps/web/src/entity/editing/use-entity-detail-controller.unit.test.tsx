import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import { testShortcode } from "@cubby/schemas/testing";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import type { EntityMutationTransport } from "~/entity/entity-mutation-command";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { UNCERTAIN_SAVE_MESSAGE } from "~/lib/error-utils";
import { OperationError } from "~/lib/operation-error";
import { mock } from "~/lib/test/mock-schema";
import { entityBrowserMutationResultSchema } from "~/server/entity-kernel/contracts";

import { createEntityMutationPort } from "./use-entity-commands";
import { useEntityDetailController } from "./use-entity-detail-controller";

const productTopLevelOut = productFieldEnvelopeSchemas.output;

describe("useEntityDetailController uncertain-ack recovery", () => {
  it("keeps editing open with uncertain-save guidance on RUN_OPERATION_OUTCOME_UNCERTAIN and NETWORK_ERROR", async () => {
    const harness = createBrowserTestHarness();
    const BrowserWrapper = harness.wrapper;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <BrowserWrapper>{children}</BrowserWrapper>
    );
    const id = testShortcode("product", "PRD-7K9M");
    const item = mock(productTopLevelOut, {
      seed: 17,
      overrides: { id, name: "Detail Product", externalIds: [] },
    });

    let mode: "uncertain-receipt" | "network" | "succeed" = "uncertain-receipt";
    const mutation = entityMutation.mutate.withTransport(async () => {
      if (mode === "uncertain-receipt") {
        throw new OperationError({
          code: "CONFLICT",
          reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
          message: "Read back the first operation before retrying.",
        });
      }
      if (mode === "network") {
        throw new OperationError({
          code: "NETWORK_ERROR",
          message: "Failed to fetch",
        });
      }
      return entityBrowserMutationResultSchema.parse({
        action: "update",
        entity: "product",
        item: { id: item.id, name: "Edited Detail Product" },
        appliedFields: ["name"],
        sideEffects: {},
      });
    });
    const transport: EntityMutationTransport = {
      execute: async (command) =>
        await mutation.forEntity(command.entity).call(command),
    };
    const mutationPort = createEntityMutationPort(transport);

    const onSuccess = vi.fn();
    const { result, unmount } = renderHook(
      () =>
        useEntityDetailController({
          entity: "product",
          entityId: id,
          onSuccess,
          mutationPort,
        }),
      { wrapper },
    );

    act(() => {
      result.current.submit({ data: { name: "Edited Detail Product" } });
    });
    await waitFor(() => {
      expect(result.current.error).toBe(UNCERTAIN_SAVE_MESSAGE);
    });
    expect(onSuccess).not.toHaveBeenCalled();

    mode = "network";
    act(() => {
      result.current.submit({ data: { name: "Edited Detail Product" } });
    });
    await waitFor(() => {
      expect(result.current.error).toBe(UNCERTAIN_SAVE_MESSAGE);
    });
    expect(onSuccess).not.toHaveBeenCalled();

    mode = "succeed";
    act(() => {
      result.current.submit({ data: { name: "Edited Detail Product" } });
    });
    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
    expect(result.current.error).toBeUndefined();

    unmount();
    harness.dispose();
  });
});
