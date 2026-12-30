import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EntityKernelContext } from "~/server/entity-kernel/adapter";

describe("preloadEntityRuntime (cold cache)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("warms binding and operations before a transaction so executeEntity performs zero first-time loads inside it", async () => {
    vi.resetModules();

    const { repositoryLoaders } =
      await import("~/server/generated/entity-loaders.gen");
    const productLoadSpy = vi.spyOn(repositoryLoaders.product, "load");
    const inventoryLoadSpy = vi.spyOn(repositoryLoaders.inventory, "load");

    const plugins = await import("~/server/entity-kernel/plugins");
    const { executeEntity } = await import("~/server/entity-kernel/execute");

    expect(productLoadSpy).not.toHaveBeenCalled();

    // Warm entity runtime BEFORE entering the transaction boundary.
    await plugins.preloadEntityRuntime("product");

    expect(productLoadSpy).toHaveBeenCalledTimes(1);

    const bindingPromiseBeforeTx = plugins.loadEntityBinding("product");
    const opsPromiseBeforeTx = plugins.loadEntityOperations("product");
    const warmedOps = await opsPromiseBeforeTx;
    const getSpy = vi.spyOn(warmedOps, "get").mockResolvedValue({
      action: "get",
      entity: "product",
      item: null,
    });

    // Inside a simulated outer transaction, calling executeEntity and loaders
    // must hit the warmed caches with zero additional module loads.
    const runInsideTransaction = async <T>(work: () => Promise<T>) => work();
    const result = await runInsideTransaction(async () => {
      expect(plugins.loadEntityBinding("product")).toBe(bindingPromiseBeforeTx);
      expect(plugins.loadEntityOperations("product")).toBe(opsPromiseBeforeTx);
      return executeEntity({} as EntityKernelContext, {
        action: "get",
        entity: "product",
        id: "PRD-0001",
        missing: "null",
      });
    });

    expect(result).toEqual({ action: "get", entity: "product", item: null });
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(productLoadSpy).toHaveBeenCalledTimes(1);

    // Array preloading warms uncached kernel entities, skips already-warmed
    // entities, and safely ignores non-kernel entities such as `usda-food`.
    expect(inventoryLoadSpy).not.toHaveBeenCalled();
    await plugins.preloadEntityRuntime(["product", "inventory", "usda-food"]);
    expect(productLoadSpy).toHaveBeenCalledTimes(1);
    expect(inventoryLoadSpy).toHaveBeenCalledTimes(1);

    // Optional relations preloading warms and memoizes relation bindings.
    await plugins.preloadEntityRuntime([], { relations: true });
    expect(plugins.loadEntityRelationBindings()).toBe(
      plugins.loadEntityRelationBindings(),
    );
  });
});
