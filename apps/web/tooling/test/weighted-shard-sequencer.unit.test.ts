import { describe, expect, it } from "vite-plus/test";
import {
  BaseSequencer,
  type TestSpecification,
  type Vitest,
} from "vite-plus/test/node";

import shardWeights from "./shard-weights.json" with { type: "json" };
import { WeightedShardSequencer } from "./weighted-shard-sequencer";

const root = "/repo/apps/web";
const weights = new Map(Object.entries(shardWeights));
const recorded = [...weights.keys()];
const added = Array.from(
  { length: 9 },
  (_, index) => `src/new/added-${index}.integration.test.ts`,
);

// Sequencers read only these fields.
const context = (shard?: { index: number; count: number }) =>
  ({
    config: { root, shard },
    cache: { getTestSpecificationResult: () => undefined },
  }) as unknown as Vitest;
const specs = (paths: readonly string[], project = "integration") =>
  paths.map(
    (path) =>
      ({
        moduleId: `${root}/${path}`,
        project: {
          name: project,
          config: { isolate: false, sequence: { groupOrder: 5 } },
        },
      }) as unknown as TestSpecification,
  );
const paths = (files: TestSpecification[]) =>
  files.map(({ moduleId }) => moduleId.slice(root.length + 1));
const partition = (files: TestSpecification[], count: number) =>
  Promise.all(
    Array.from({ length: count }, async (_, index) =>
      paths(
        await new WeightedShardSequencer(
          context({ index: index + 1, count }),
        ).shard(files),
      ),
    ),
  );

describe("WeightedShardSequencer", () => {
  it.each([4, 6, 8])(
    "runs every file exactly once over %i shards",
    async (count) => {
      const all = [...recorded, ...added];
      const shards = await partition(specs(all), count);
      expect(shards.flat().sort()).toEqual([...all].sort());
    },
  );

  it("assigns the same shards whatever order files arrive in", async () => {
    const all = [...recorded, ...added];
    const expected = await partition(specs(all), 6);
    const interleaved = [
      ...all.filter((_, index) => index % 2),
      ...all.filter((_, index) => index % 2 === 0),
    ];
    for (const files of [all.toReversed(), interleaved])
      expect(await partition(specs(files), 6)).toEqual(expected);
  });

  it("spreads files with no recorded weight evenly, in path order", async () => {
    expect(await partition(specs(added.toReversed()), 3)).toEqual([
      [added[0], added[3], added[6]],
      [added[1], added[4], added[7]],
      [added[2], added[5], added[8]],
    ]);
  });

  it("balances the recorded files over six shards", async () => {
    const shards = await partition(specs(recorded), 6);
    const loads = shards.map((files) =>
      files.reduce((sum, path) => sum + (weights.get(path) ?? 0), 0),
    );
    expect(Math.max(...loads) / Math.min(...loads)).toBeLessThan(1.05);
  });

  it("starts the longest files first when sharded", async () => {
    const shard = { index: 1, count: 6 };
    const sequencer = new WeightedShardSequencer(context(shard));
    const assigned = await sequencer.shard(specs(recorded));
    const durations = paths(assigned).map((path) => weights.get(path) ?? 0);
    expect(durations).toEqual(durations.toSorted((a, b) => b - a));
    expect(await sequencer.sort(assigned.toReversed())).toEqual(assigned);
  });

  it("leaves other projects and unsharded order to Vitest", async () => {
    const shard = context({ index: 2, count: 4 });
    const unit = specs(recorded, "unit");
    const vitest = await new BaseSequencer(shard).shard(unit);
    const sequencer = new WeightedShardSequencer(shard);
    expect(await sequencer.shard(unit)).toEqual(vitest);

    const integration = specs(recorded.slice(0, 20));
    expect(await sequencer.shard([...unit, ...integration])).toEqual([
      ...(await sequencer.shard(integration)),
      ...vitest,
    ]);
    // Without cached results or files on disk, Vitest keeps the given order.
    const reversed = integration.toReversed();
    expect(await new WeightedShardSequencer(context()).sort(reversed)).toEqual(
      reversed,
    );
  });
});
