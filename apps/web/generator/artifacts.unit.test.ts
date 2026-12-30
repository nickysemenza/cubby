import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "vite-plus/test";
import {
  generatedHeader,
  removeExtraArtifacts,
  tsModule,
  writeArtifacts,
} from "./artifacts.ts";

test.each([
  [
    "apps/web/src/current/generated/current.gen.ts",
    "apps/web/src/retired/generated/old.gen.ts",
    "apps/web/src/retired/generated/manual.gen.ts",
  ],
  [
    "apps/apple/CubbyKit/Sources/CubbyAPI/Models/current.gen.swift",
    "apps/apple/CubbyKit/Sources/CubbyAPI/Client.gen.swift",
    "apps/apple/CubbyKit/Sources/CubbyAPI/manual.gen.swift",
  ],
  [
    "apps/web/src/lib/generated/current.gen.ts",
    "apps/web/src/lib/generated/route-page-impls/old.gen.tsx",
    "apps/web/src/lib/generated/route-page-impls/manual.gen.tsx",
  ],
])(
  "cache restoration prunes retired directories for %s without deleting handwritten files",
  async (current, retired, handwritten) => {
    const root = await mkdtemp(join(tmpdir(), "cubby-artifact-pruning-"));
    try {
      await mkdir(join(root, dirname(current)), {
        recursive: true,
      });
      await mkdir(join(root, dirname(retired)), {
        recursive: true,
      });
      await writeFile(
        join(root, current),
        generatedHeader + "export const current = true;\n",
      );
      await writeFile(
        join(root, retired),
        generatedHeader + "export const retired = true;\n",
      );
      await writeFile(
        join(root, handwritten),
        "export const handwritten = true;\n",
      );

      assert.deepEqual(
        await removeExtraArtifacts(root, [{ relativePath: current }]),
        [retired],
      );
      await assert.rejects(readFile(join(root, retired)), { code: "ENOENT" });
      assert.match(
        await readFile(join(root, current), "utf8"),
        /export const current/u,
      );
      assert.match(
        await readFile(join(root, handwritten), "utf8"),
        /export const handwritten/u,
      );
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);

test("a reader holding a generated route sees the complete previous version during replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "cubby-route-"));
  const relativePath = "route.tsx";
  try {
    await writeFile(join(root, relativePath), "previous");
    await using reader = await open(join(root, relativePath), "r");
    const next = [{ relativePath, source: "next" }];
    await writeArtifacts(root, next);
    assert.equal(await reader.readFile("utf8"), "previous");
    assert.equal(await readFile(join(root, relativePath), "utf8"), "next");
    assert.deepEqual(await writeArtifacts(root, next), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("publishing repairs missing and edited files and leaves the rest untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "cubby-artifact-repair-"));
  const artifacts = ["missing", "edited", "current"].map((name) => ({
    relativePath: `generated/${name}.gen.ts`,
    source: `${generatedHeader}export const name = "${name}";\n`,
  }));
  try {
    await writeArtifacts(root, artifacts);
    await rm(join(root, "generated/missing.gen.ts"));
    await writeFile(join(root, "generated/edited.gen.ts"), "edited by hand");

    assert.deepEqual(await writeArtifacts(root, artifacts), [
      "generated/missing.gen.ts",
      "generated/edited.gen.ts",
    ]);
    for (const { relativePath, source } of artifacts)
      assert.equal(await readFile(join(root, relativePath), "utf8"), source);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("root pruning preserves the claimed generated file", async () => {
  const root = await mkdtemp(join(tmpdir(), "cubby-artifact-root-"));
  try {
    const source = generatedHeader + "export const current = true;\n";
    await writeArtifacts(root, [
      { relativePath: "current.gen.ts", source },
      { relativePath: "retired.gen.ts", source },
    ]);
    assert.deepEqual(
      await removeExtraArtifacts(root, [{ relativePath: "./current.gen.ts" }]),
      ["retired.gen.ts"],
    );
    assert.equal(await readFile(join(root, "current.gen.ts"), "utf8"), source);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a data module preserves an own __proto__ key", async () => {
  const value = { ["__proto__"]: { synthetic: true } };
  const source = tsModule({ consts: [{ name: "fixture", value }] });
  const { fixture } = await import(
    `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`
  );
  assert.deepEqual(fixture, value);
  assert.equal(Object.getPrototypeOf(fixture), Object.prototype);
});
