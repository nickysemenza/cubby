import { afterEach, expect, it, vi } from "vite-plus/test";

import { seedEditorTestMetadata } from "#web/tests/editor-metadata.fixtures.ts";

import { entityRipple } from "./cache-tags";
import { getContext } from "./query-context";

const receipt = {
  action: "update",
  entity: "task",
  item: { id: "TSK-AAAA", status: "done" },
  appliedFields: ["status"],
  sideEffects: {},
};

afterEach(() => vi.restoreAllMocks());

it("diagnoses a failed receipt patch and still invalidates reads after an accepted mutation", async () => {
  const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
  const { queryClient: client } = getContext();
  seedEditorTestMetadata(client);
  const key = ["synthetic-task-page"];
  const items: unknown[] = [];
  items.push(items);
  client.setQueryDefaults(key, { meta: { cacheTags: [["task"]] } });
  client.setQueryData(key, { items });
  try {
    const mutation = client.getMutationCache().build(client, {
      mutationFn: async () => receipt,
      meta: { invalidates: entityRipple("task") },
    });
    await expect(mutation.execute(undefined)).resolves.toBe(receipt);
    expect(diagnostic).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(RangeError),
    );
    expect(client.getQueryState(key)).toBeUndefined();
  } finally {
    client.clear();
  }
});

it("keeps a committed mutation successful if its registered invalidations cannot load", async () => {
  const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = new Error("Could not load the operation catalog");
  const { queryClient: client } = getContext({
    registeredInvalidations: async () => {
      throw failure;
    },
    afterSuccess: vi.fn(),
  });
  try {
    const mutation = client.getMutationCache().build(client, {
      mutationFn: async () => receipt,
      meta: { operation: "entity.mutate" },
    });
    await expect(mutation.execute(undefined)).resolves.toBe(receipt);
    expect(mutation.state.status).toBe("success");
    expect(diagnostic).toHaveBeenCalledWith(expect.any(String), failure);
  } finally {
    client.clear();
  }
});
