import type { ParseableSchema } from "@cubby/schemas/parseable-schema";

import { OPERATIONS } from "~/lib/generated/operation-registry.gen";
import type { OperationRegistry } from "~/lib/operation-registry-types";

import type { MutationDescriptor } from "./operation-catalog";
import { workflowCommandMetadata } from "./workflow-commands";

type DomainModule = Record<
  string,
  Record<string, { definition: { kind: string } }>
>;
const domains = import.meta.glob<DomainModule>("./generated/domains/*.gen.ts");
const registry: OperationRegistry = OPERATIONS;

export async function workflowCommandOptions(operation: string) {
  const command = workflowCommandMetadata(operation);
  const domain = registry[operation]?.clientDomain;
  const loader = domains[`./generated/domains/${domain}.gen.ts`];
  if (!loader || !domain)
    throw new Error(`Undeclared user command: ${operation}`);
  const module = await loader();
  const descriptor =
    module[domain]?.[operation.slice(operation.lastIndexOf(".") + 1)];
  if (!descriptor || descriptor.definition.kind !== "mutation")
    throw new Error(`Undeclared user command: ${operation}`);
  // SAFETY: each domain exports defineOperationDomain descriptors; the registry
  // admits only mutation members explicitly declaring command metadata.
  const mutation = descriptor as MutationDescriptor<
    ParseableSchema,
    ParseableSchema
  >;
  return {
    ...mutation.mutationOptions(),
    command,
  };
}
