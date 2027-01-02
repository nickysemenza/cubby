import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vite-plus/test";

import { entityListFor } from "~/entity/entity-list";
import { type EntityMutationTransport } from "~/entity/entity-mutation-command";
import {
  entityBrowserMutationResultSchema,
  type EntityBrowserMutationInput,
} from "~/server/entity-kernel/contracts";

import {
  bulkUpdateMutationOptionsFactory,
  entityMutationOptionsFactory,
} from "./entity-contracts";

function inMemoryMutationTransport(
  result: ReturnType<typeof entityBrowserMutationResultSchema.parse>,
) {
  const commands: EntityBrowserMutationInput[] = [];
  const transport: EntityMutationTransport = {
    execute: async (command) => {
      commands.push(command);
      return result;
    },
  };
  return { commands, transport };
}

describe("kernel browser transport", () => {
  it("maps generated list contracts onto normalized operation cache keys", () => {
    const params = {
      filters: {},
      sort: [{ orderBy: "name", direction: "asc" as const }],
      pagination: { pageIndex: 0, pageSize: 10 },
    };

    const options = entityListFor("product").queryOptions(params);

    expect(options.queryKey).toEqual([
      "operation",
      "entity.list",
      {
        entity: "product",
        input: { entity: "product", ...params, includeCount: true },
      },
    ]);
    expect(options.queryFn).toEqual(expect.any(Function));
  });

  it("executes a generated delete command through an explicit in-memory transport", async () => {
    const adapter = inMemoryMutationTransport(
      entityBrowserMutationResultSchema.parse({
        action: "delete",
        entity: "product",
        deletedReferences: [
          { entity: "product", id: "PRD-4K7M" },
          { entity: "image", id: "IMG-2F9Q" },
          { entity: "image", id: "IMG-8J3W" },
        ],
        affectedEdges: [],
        sideEffects: {},
      }),
    );
    const options = entityMutationOptionsFactory(
      "product",
      "delete",
      adapter.transport,
    )();
    const observer = new MutationObserver(new QueryClient(), options);

    await expect(observer.mutate({ ids: ["PRD-4K7M"] })).resolves.toEqual({
      deleted: 1,
      sideEffects: {},
      receipt: {
        action: "delete",
        entity: "product",
        deletedReferences: [
          { entity: "product", id: "PRD-4K7M" },
          { entity: "image", id: "IMG-2F9Q" },
          { entity: "image", id: "IMG-8J3W" },
        ],
        affectedEdges: [],
        sideEffects: {},
      },
    });
    expect(adapter.commands).toEqual([
      {
        action: "delete",
        entity: "product",
        ids: ["PRD-4K7M"],
      },
    ]);
  });

  it("rejects duplicate exact delete references at the transport boundary", () => {
    expect(
      entityBrowserMutationResultSchema.safeParse({
        action: "delete",
        entity: "task",
        deletedReferences: [
          { entity: "task", id: "TSK-4K7M" },
          { entity: "task", id: "TSK-4K7M" },
        ],
        affectedEdges: [],
        sideEffects: {},
      }).success,
    ).toBe(false);
  });

  it("keeps the explicit Image update result in the strict mutation union", () => {
    expect(
      entityBrowserMutationResultSchema.safeParse({
        action: "update",
        entity: "image",
        item: { id: "IMG-4K7M", name: "Synthetic image" },
        appliedFields: ["name"],
        sideEffects: {},
      }).success,
    ).toBe(true);
  });

  it("executes bulkUpdate consistently across both mutation option factories", async () => {
    const bulkResult = entityBrowserMutationResultSchema.parse({
      action: "bulkUpdate",
      entity: "product",
      updatedReferences: [
        { entity: "product", id: "PRD-4K7M" },
        { entity: "product", id: "PRD-2F9Q" },
      ],
      skipped: [],
      sideEffects: {},
    });
    const direct = inMemoryMutationTransport(bulkResult);
    const factory = inMemoryMutationTransport(bulkResult);
    const directObserver = new MutationObserver(
      new QueryClient(),
      bulkUpdateMutationOptionsFactory("product", direct.transport)(),
    );
    const factoryObserver = new MutationObserver(
      new QueryClient(),
      entityMutationOptionsFactory(
        "product",
        "bulkUpdate",
        factory.transport,
      )(),
    );

    const payload = {
      ids: ["PRD-4K7M", "PRD-2F9Q"],
      data: { notes: "Synthetic note" },
    };
    const [directOut, factoryOut] = await Promise.all([
      directObserver.mutate(payload),
      factoryObserver.mutate(payload),
    ]);

    expect(directOut).toEqual({
      updated: 2,
      sideEffects: {},
      receipt: bulkResult,
    });
    expect(factoryOut).toEqual(directOut);
    expect(direct.commands).toEqual(factory.commands);
  });
});
