import { relative, sep } from "node:path";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

// CI seconds per integration file, keyed by path from the config root. A stale
// or missing entry only costs balance; every file still runs exactly once.
import shardWeights from "./shard-weights.json" with { type: "json" };

const weights = new Map(Object.entries(shardWeights));
const sortedWeights = [...weights.values()].sort((a, b) => a - b);
/** Median recorded weight, for files added since the last measurement. */
const fallbackWeight = sortedWeights[Math.floor(sortedWeights.length / 2)] ?? 1;

const isIntegration = (spec: TestSpecification) =>
  spec.project.name === "integration";

/**
 * Splits integration files across shards by measured duration, where Vitest
 * splits by file count, and starts each shard's longest files first. Other
 * projects and unsharded runs keep Vitest's own behavior.
 */
export class WeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { shard } = this.ctx.config;
    if (!shard) return super.shard(files);

    const shards = Array.from({ length: shard.count }, () => ({
      load: 0,
      specs: [] as TestSpecification[],
    }));
    for (const { spec, weight } of this.longestFirst(files)) {
      // `reduce` keeps the lowest shard index on a tie.
      const lightest = shards.reduce((a, b) => (b.load < a.load ? b : a));
      lightest.load += weight;
      lightest.specs.push(spec);
    }
    return [
      ...(shards[shard.index - 1]?.specs ?? []),
      ...(await super.shard(files.filter((spec) => !isIntegration(spec)))),
    ];
  }

  override async sort(files: TestSpecification[]) {
    if (!this.ctx.config.shard) return super.sort(files);
    // The pool runs projects by `groupOrder`, so only order within one matters.
    return [
      ...this.longestFirst(files).map(({ spec }) => spec),
      ...(await super.sort(files.filter((spec) => !isIntegration(spec)))),
    ];
  }

  /** Integration files by weight, then path, whatever order they arrived in. */
  private longestFirst(files: TestSpecification[]) {
    return files
      .filter(isIntegration)
      .map((spec) => {
        const path = relative(this.ctx.config.root, spec.moduleId)
          .split(sep)
          .join("/");
        return { spec, path, weight: weights.get(path) ?? fallbackWeight };
      })
      .sort((a, b) => b.weight - a.weight || (a.path < b.path ? -1 : 1));
  }
}
