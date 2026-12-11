#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  generatedHeader,
  removeExtraArtifactsInScope,
  writeArtifacts,
  type EntityArtifacts,
} from "../artifacts.ts";
import { renderNativeCommands } from "./native-commands.ts";
import {
  APPLE_ARTIFACT_MANIFEST,
  NATIVE_CONTRACT_PATH,
  type NativeContract,
} from "./native-ir.ts";
import { renderNativeOperations } from "./native-operations.ts";
import {
  SWIFT_MODEL_BUCKETS,
  type SwiftModelBucket,
  renderSwiftModels,
} from "./swift-models.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");

/** Pure JSON IR -> Swift emitter; loads no Zod, Drizzle, or web app modules. */
export function renderAppleSwiftArtifacts(
  contract: NativeContract,
): EntityArtifacts[] {
  const models = renderSwiftModels(contract);
  const identifiableByBucket = new Map<SwiftModelBucket, Set<string>>(
    SWIFT_MODEL_BUCKETS.map((bucket) => [bucket, new Set()]),
  );
  for (const [ref, name] of models.types) {
    if (!ref.startsWith("native://output/") || ref.includes("#")) continue;
    const schema = contract.models[ref.slice("native://".length)];
    // Deduplicated aliases share one conformance with their canonical model.
    if (schema?.properties?.id && models.names.includes(name)) {
      const target = models.canonical(name);
      identifiableByBucket
        .get(models.bucketOf(target))!
        .add(`extension ${target}: Identifiable {}`);
    }
  }
  return [
    ...models.artifacts,
    ...renderNativeOperations(contract, models),
    renderNativeCommands(contract),
    ...SWIFT_MODEL_BUCKETS.map((bucket) => ({
      relativePath: `apps/apple/CubbyKit/Sources/CubbyAPI/Models/${bucket}/native-identifiable.gen.swift`,
      source: `${generatedHeader}// swift-format-ignore-file\n${[...identifiableByBucket.get(bucket)!].sort().join("\n")}\n`,
    })),
  ];
}

const main = async () => {
  const contract: NativeContract = JSON.parse(
    await readFile(resolve(ROOT, NATIVE_CONTRACT_PATH), "utf8"),
  );
  const artifacts = renderAppleSwiftArtifacts(contract);
  const changed = await writeArtifacts(ROOT, artifacts);
  const removed = await removeExtraArtifactsInScope(
    ROOT,
    artifacts.filter((artifact) =>
      artifact.relativePath.startsWith(
        "apps/apple/CubbyKit/Sources/CubbyAPI/Models/",
      ),
    ),
    ["apps/apple/CubbyKit/Sources/CubbyAPI/Models/**/*.gen.swift"],
  );
  const manifestPath = resolve(ROOT, APPLE_ARTIFACT_MANIFEST);
  const manifestSource = `${JSON.stringify(
    artifacts.map(({ relativePath }) => relativePath).sort(),
    null,
    2,
  )}\n`;
  let prevManifest: string | undefined;
  try {
    prevManifest = await readFile(manifestPath, "utf8");
  } catch {
    // Missing manifest is expected on first run.
  }
  if (prevManifest !== manifestSource) {
    await writeFile(manifestPath, manifestSource);
  }
  console.log(
    changed.length === 0 && removed.length === 0
      ? "Generated Apple Swift artifacts are unchanged."
      : [
          `Generated ${changed.length} changed Apple Swift artifacts.`,
          ...removed.map((path) => `Removed ${path}`),
        ].join("\n"),
  );
};

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  void main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
