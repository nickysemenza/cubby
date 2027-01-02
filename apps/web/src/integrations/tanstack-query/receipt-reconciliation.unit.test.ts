import { testShortcode } from "@cubby/schemas/testing";
import { CancelledError } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vite-plus/test";

import { createEditorTestQueryClient } from "#web/tests/editor-metadata.fixtures.ts";
import { entityDetailFor } from "~/entity/entity-detail";

import { settleReceiptProjection } from "./receipt-reconciliation";

describe("settleReceiptProjection", () => {
  it("stops immediately on CancelledError when the detail query was evicted from cache", async () => {
    const client = createEditorTestQueryClient();
    const id = testShortcode("expense", "evicted-settle");
    const fetchSpy = vi
      .spyOn(client, "fetchQuery")
      .mockImplementation(async (options) => {
        client.removeQueries({ queryKey: options.queryKey });
        throw new CancelledError();
      });

    await settleReceiptProjection(client, {
      action: "update",
      entity: "expense",
      appliedFields: ["vendorId"],
      item: { id },
      sideEffects: {},
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it("caps retries on repeated CancelledError instead of looping forever", async () => {
    const client = createEditorTestQueryClient();
    const id = testShortcode("expense", "bounded-settle");
    const detailOptions = entityDetailFor("expense").queryOptions(id);
    client.setQueryData<unknown>(detailOptions.queryKey, { id });

    const fetchSpy = vi
      .spyOn(client, "fetchQuery")
      .mockRejectedValue(new CancelledError());

    await settleReceiptProjection(client, {
      action: "update",
      entity: "expense",
      appliedFields: ["vendorId"],
      item: { id },
      sideEffects: {},
    });

    expect(fetchSpy).toHaveBeenCalledTimes(4);
    client.clear();
  });
});
