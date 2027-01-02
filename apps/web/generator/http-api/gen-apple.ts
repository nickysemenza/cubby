import { generatedHeader, type EntityArtifacts } from "../artifacts.ts";
import { renderNativeCommands } from "./native-commands.ts";
import type { NativeContract } from "./native-ir.ts";
import { renderNativeOperations } from "./native-operations.ts";
import {
  SWIFT_MODEL_BUCKETS,
  type SwiftModelBucket,
  renderSwiftModels,
} from "./swift-models.ts";

/** Pure JSON IR -> Swift emitter; loads no Zod, Drizzle, or web app modules. */
export function renderAppleSwiftArtifacts(
  contract: NativeContract,
): EntityArtifacts[] {
  const allModels = renderSwiftModels(contract);
  const roots = new Set<string>();
  const addRef = (key: string | undefined) => {
    if (!key) return;
    const swiftType = allModels.types.get(`native://${key}`);
    if (!swiftType) return;
    for (const token of swiftType.match(/[A-Z][A-Za-z0-9_]*/gu) ?? [])
      roots.add(token);
  };
  for (const operation of contract.operations) {
    addRef(operation.body);
    addRef(operation.output);
  }
  for (const record of contract.records) addRef(record);
  const models = allModels.prune(roots);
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
