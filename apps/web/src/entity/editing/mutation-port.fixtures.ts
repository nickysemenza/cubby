import type { EntityMutationTransport } from "~/entity/entity-mutation-command";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";

import { createEntityMutationPort } from "./use-entity-commands";

export function createTestEntityMutationPort(
  transport: Parameters<typeof entityMutation.mutate.withTransport>[0],
) {
  const mutation = entityMutation.mutate.withTransport(transport);
  const entityTransport: EntityMutationTransport = {
    execute: (command) => mutation.forEntity(command.entity).call(command),
  };
  return createEntityMutationPort(entityTransport);
}
