import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import {
  generatedHeader,
  removeExtraArtifacts,
} from "../../generator/artifacts";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { force: true, recursive: true, maxRetries: 5 })),
  );
});

it("removes only header-carrying files that no artifact claims", async () => {
  const root = await mkdtemp(join(tmpdir(), "cubby-entities-"));
  temporaryRoots.push(root);
  const artifacts = [
    {
      relativePath: "generated/entity-literal-alpha.gen.ts",
      source: `${generatedHeader}export const alpha = 1;\n`,
    },
  ];
  await mkdir(join(root, "generated"));
  await writeFile(
    join(root, "generated/entity-literal-alpha.gen.ts"),
    artifacts[0]!.source,
  );
  await writeFile(
    join(root, "generated/entity-retired-name.gen.ts"),
    `${generatedHeader}export const retired = 1;\n`,
  );
  // A file with no generator header is not ours to delete.
  await writeFile(join(root, "generated/notes.gen.ts"), "// just a note\n");
  expect(await removeExtraArtifacts(root, artifacts)).toEqual([
    "generated/entity-retired-name.gen.ts",
  ]);
  expect((await readdir(join(root, "generated"))).sort()).toEqual([
    "entity-literal-alpha.gen.ts",
    "notes.gen.ts",
  ]);
});
