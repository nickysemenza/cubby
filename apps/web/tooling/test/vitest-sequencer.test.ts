import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";
import { ProjectSequencer } from "./vitest-sequencer.ts";

const root = import.meta.dirname;

function specs(name: string, count: number, groupOrder = 0) {
  return Array.from(
    { length: count },
    (_, index) =>
      ({
        moduleId: resolve(root, "synthetic", name, `${index}.test.ts`),
        project: { name, config: { sequence: { groupOrder } } },
      }) as TestSpecification,
  );
}

function context(index: number, count = 4, seed = 20260831) {
  return {
    config: { root, shard: { index, count }, sequence: { seed } },
  } as ConstructorParameters<typeof BaseSequencer>[0];
}

function keys(files: TestSpecification[]) {
  return files.map((file) => `${file.project.name}:${file.moduleId}`).sort();
}

describe("project-aware Vitest sharding", () => {
  it("partitions each shared project with Vitest and keeps dedicated owners", async () => {
    const sharedProjects = [
      specs("unit", 11),
      specs("mcp-contract", 7),
      specs("ui", 5),
      specs("scripts", 3),
      specs("packages", 6),
      specs("integration", 32),
    ];
    const capability = specs("capability (chromium)", 5);
    const workers = specs("workers", 6);
    const files = [...sharedProjects.flat(), ...capability, ...workers];

    for (const count of [2, 3, 4]) {
      const selected = [];
      for (let index = 1; index <= count; index++) {
        const ctx = context(index, count);
        const shard = await new ProjectSequencer(ctx).shard(files);
        const native = new BaseSequencer(ctx);
        for (const project of sharedProjects) {
          expect(keys(shard.filter((file) => project.includes(file)))).toEqual(
            keys(await native.shard(project)),
          );
        }
        expect(shard.filter((file) => capability.includes(file))).toEqual(
          index === 1 ? capability : [],
        );
        expect(shard.filter((file) => workers.includes(file))).toEqual(
          index === Math.min(3, count) ? workers : [],
        );
        const replay = await new ProjectSequencer(
          context(index, count, 13),
        ).shard([...files].reverse());
        expect(keys(replay)).toEqual(keys(shard));
        selected.push(...shard);
      }
      expect(keys(selected)).toEqual(keys(files));
    }

    expect(await new ProjectSequencer(context(1, 1)).shard(files)).toBe(files);
  });

  it("preserves seeded file ordering across different input orders", async () => {
    const integration = specs("integration", 4, 4);
    const unit = specs("unit", 12);
    const files = [...integration, ...unit];
    const first = new ProjectSequencer(context(1));
    const ordered = await first.sort(files);
    expect(await first.sort([...files].reverse())).toEqual(ordered);
    expect(keys(ordered)).toEqual(keys(files));
    expect(ordered.slice(-integration.length)).toEqual(integration);
    const reseeded = await new ProjectSequencer(context(1, 4, 13)).sort(files);
    expect(reseeded.slice(0, unit.length)).not.toEqual(
      ordered.slice(0, unit.length),
    );
    expect(reseeded.slice(-integration.length)).toEqual(integration);
  });
});
