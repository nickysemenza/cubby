import { statSync } from "node:fs";
import type { TestSpecification } from "vitest/node";
import { BaseSequencer } from "vitest/node";

export type VitestShard = {
  readonly index: number;
  readonly count: number;
};

const FILE_BASE_WEIGHT_BYTES = 8_000;

/**
 * Projects with heavy per-shard runtime startup (real Chromium for `capability`,
 * `workerd` for `workers`) run on one dedicated shard so the other shards skip
 * booting those runtimes entirely.
 */
export function projectShardOwner(
  projectName: string | undefined,
  shardCount: number,
): number | null {
  if (shardCount <= 1 || !projectName) return null;
  if (projectName === "capability" || projectName.startsWith("capability "))
    return 1;
  if (projectName === "workers") return Math.min(3, shardCount);
  return null;
}

/** Parse Vitest's `--shard=index/count` or `--shard index/count` CLI flag. */
export function parseVitestShard(
  argv: readonly string[] = process.argv,
): VitestShard | null {
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg?.startsWith("--shard=")) {
      raw = arg.slice("--shard=".length);
      break;
    }
    if (arg === "--shard" && argv[i + 1]) {
      raw = argv[i + 1];
      break;
    }
  }
  if (!raw) return null;
  const match = /^(\d+)\/(\d+)$/u.exec(raw.trim());
  if (!match) return null;
  const index = Number.parseInt(match[1]!, 10);
  const count = Number.parseInt(match[2]!, 10);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    index < 1 ||
    index > count
  ) {
    return null;
  }
  return { index, count };
}

function fileSizeBytes(moduleId: string): number {
  try {
    return statSync(moduleId).size;
  } catch {
    return 0;
  }
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic xorshift32 shuffle matching a numeric seed across runs. */
function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const result = [...items];
  let state = seed >>> 0 || 1;
  for (let i = result.length - 1; i > 0; i--) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const j = (state >>> 0) % (i + 1);
    const tmp = result[i]!;
    result[i] = result[j]!;
    result[j] = tmp;
  }
  return result;
}

/**
 * Initial integration weight offsets per shard to balance fixed per-shard work:
 * shard 1 runs `capability` (Chromium), shard 2 runs `db-check`, shard 3 runs
 * `workers` (`workerd`).
 */
function initialIntegrationWeights(count: number): number[] {
  const weights = Array.from({ length: count }, () => 0);
  if (count >= 4) {
    weights[0] = 100_000;
    weights[1] = 40_000;
    weights[2] = 20_000;
  }
  return weights;
}

/**
 * Duration-balanced sharding and straggler-free ordering for Vitest CI shards.
 *
 * - Single-owner projects (`capability`, `workers`) stay on one shard.
 * - Every other project is partitioned per-project via Longest-Processing-Time-First
 *   bin-packing weighted by `FILE_BASE_WEIGHT_BYTES + fileSize`.
 * - Within `integration`, larger files start first so multi-worker forks never
 *   finish with a single long straggler tail; all other projects keep seeded
 *   shuffling to expose shared-graph order dependencies.
 */
export class BalancedShardSequencer extends BaseSequencer {
  override async shard(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard || shard.count <= 1) return files;
    const { index, count } = shard;

    const byProject = new Map<string, TestSpecification[]>();
    for (const spec of files) {
      const name = spec.project.name;
      const list = byProject.get(name);
      if (list) list.push(spec);
      else byProject.set(name, [spec]);
    }

    const selected: TestSpecification[] = [];
    for (const [projectName, specs] of byProject) {
      const owner = projectShardOwner(projectName, count);
      if (owner !== null) {
        if (owner === index) selected.push(...specs);
        continue;
      }

      const weighted = specs
        .map((spec) => ({
          spec,
          weight: FILE_BASE_WEIGHT_BYTES + fileSizeBytes(spec.moduleId),
        }))
        .sort(
          (a, b) =>
            b.weight - a.weight ||
            compareStrings(a.spec.moduleId, b.spec.moduleId),
        );

      const binWeights =
        projectName === "integration"
          ? initialIntegrationWeights(count)
          : Array.from({ length: count }, () => 0);

      for (const entry of weighted) {
        let bestBin = 0;
        for (let b = 1; b < count; b++) {
          if (binWeights[b]! < binWeights[bestBin]!) bestBin = b;
        }
        binWeights[bestBin] = binWeights[bestBin]! + entry.weight;
        if (bestBin + 1 === index) selected.push(entry.spec);
      }
    }
    return selected;
  }

  override async sort(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const seed = this.ctx.config.sequence.seed;
    const groups = new Map<string, TestSpecification[]>();
    for (const spec of files) {
      const key = `${spec.project.config.sequence.groupOrder}\0${spec.project.name}`;
      const list = groups.get(key);
      if (list) list.push(spec);
      else groups.set(key, [spec]);
    }

    const orderedKeys = [...groups.keys()].sort((a, b) => {
      const [orderA, nameA] = a.split("\0");
      const [orderB, nameB] = b.split("\0");
      const diff = Number(orderA) - Number(orderB);
      return diff !== 0 ? diff : compareStrings(nameA!, nameB!);
    });

    const ordered: TestSpecification[] = [];
    for (const key of orderedKeys) {
      const specs = groups.get(key)!;
      const projectName = specs[0]?.project.name;
      if (projectName === "integration") {
        const largestFirst = [...specs].sort(
          (a, b) =>
            fileSizeBytes(b.moduleId) - fileSizeBytes(a.moduleId) ||
            compareStrings(a.moduleId, b.moduleId),
        );
        ordered.push(...largestFirst);
      } else {
        const canonical = [...specs].sort((a, b) =>
          compareStrings(a.moduleId, b.moduleId),
        );
        ordered.push(...seededShuffle(canonical, seed));
      }
    }
    return ordered;
  }
}
