import { statSync } from "node:fs";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

type VitestShard = {
  readonly index: number;
  readonly count: number;
};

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

function groupByProject(files: TestSpecification[]) {
  const groups = new Map<string, TestSpecification[]>();
  for (const file of files) {
    const name = file.project.name;
    const group = groups.get(name);
    if (group) group.push(file);
    else groups.set(name, [file]);
  }
  return groups;
}

// Keep runtime-specific projects whole. Shard each other project independently
// so the set of browser and workerd projects on this runner cannot affect it.
export class ProjectSequencer extends BaseSequencer {
  override async shard(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard || shard.count <= 1) return files;
    const { index, count } = shard;

    const selected: TestSpecification[] = [];
    for (const [projectName, specs] of groupByProject(files)) {
      const owner = projectShardOwner(projectName, count);
      if (owner !== null) {
        if (owner === index) selected.push(...specs);
        continue;
      }
      selected.push(...(await super.shard(specs)));
    }
    return selected;
  }

  override async sort(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const seed = this.ctx.config.sequence.seed;
    const groups = [...groupByProject(files)].sort(
      ([nameA, a], [nameB, b]) =>
        a[0]!.project.config.sequence.groupOrder -
          b[0]!.project.config.sequence.groupOrder ||
        compareStrings(nameA, nameB),
    );

    const ordered: TestSpecification[] = [];
    for (const [projectName, specs] of groups) {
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
