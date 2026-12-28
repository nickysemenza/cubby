import { nativeSchemaRegistry } from "@cubby/schemas/values/native-schema-meta";
import {
  NATIVE_DETAIL_ENTITIES,
  NATIVE_OUTPUT_ENTITIES,
} from "@cubby/schemas/compiler/native-coverage";
import { pascalCase } from "@cubby/schemas/values/text-case";
import { z } from "zod";

import type {
  CompiledEntity,
  EntityArtifacts,
} from "../entities/declarations.ts";
import type { KernelActions } from "../entities/render/index.ts";
import { loadContracts } from "../operations/collect.ts";
import { renderEntityKernelArtifacts } from "./entity-kernel.ts";
import { collectNativeContract } from "./native-contract.ts";
import { renderAppleSwiftArtifacts } from "./gen-apple.ts";
import { checkHeroActionPlans } from "./native-plan-validation.ts";
import { registerSchemaNames } from "./schema-names.ts";

export async function renderDirectNativeArtifacts(
  actions: KernelActions,
  operationIds: readonly string[],
  entities: readonly CompiledEntity[],
): Promise<EntityArtifacts[]> {
  const named = await registerSchemaNames(
    new URL("../../src/", import.meta.url),
  );
  const contracts = await loadContracts();
  const { detailEntities, getEntityDetailOutputSchema } =
    await import("../../src/entity/model/read-schemas/detail-contracts.ts");
  const records = new Map<string, z.ZodType>();
  for (const [name, schema] of named) {
    if (nativeSchemaRegistry.get(schema)?.nativeRecord) {
      records.set(name, schema);
    }
  }
  for (const entity of NATIVE_OUTPUT_ENTITIES) {
    const name = `${pascalCase(entity)}Out`;
    const schema = named.get(name);
    if (!schema) throw new Error(`Missing native output schema ${name}`);
    records.set(name, schema);
  }
  for (const entity of NATIVE_DETAIL_ENTITIES) {
    const parsed = z.enum(detailEntities).parse(entity);
    const detailSchema = getEntityDetailOutputSchema(parsed);
    if (!(detailSchema instanceof z.ZodType))
      throw new Error(`Missing ZodType detail schema for ${entity}`);
    records.set(`${pascalCase(entity)}Detail`, detailSchema);
  }
  const contract = collectNativeContract(
    contracts,
    records,
    named,
    operationIds,
  );
  const exposed = new Set((contract.catalog ?? []).map(({ id }) => id));
  if (
    operationIds.length !== exposed.size ||
    operationIds.some((id) => !exposed.has(id))
  )
    throw new Error("Operation ids and contract members disagree");
  const bodies = new Map<string, z.ZodType>();
  const httpOperations = new Set(operationIds);
  for (const { contract: declaration } of contracts) {
    for (const [member, definition] of Object.entries(declaration.ops)) {
      if (
        definition.kind !== "subscription" &&
        httpOperations.has(`${declaration.domain}.${member}`) &&
        definition.input instanceof z.ZodType
      ) {
        bodies.set(
          `${declaration.domain}.${member}`,
          definition.operationWire?.input ?? definition.input,
        );
      }
    }
  }
  checkHeroActionPlans({ bodies, generatedOperationIds: exposed, actions });
  return [
    ...renderAppleSwiftArtifacts(contract),
    ...renderEntityKernelArtifacts(actions, operationIds, entities),
  ];
}
