import { readDefinitions } from "~/entity/generated/entity-read-data.gen";
import { listEntities } from "~/entity/generated/entity-read-keys.gen";
import { defineEntityReadContracts } from "~/entity/model/read-schemas/define";

export type ListEntity = (typeof listEntities)[number];
type ContractsByEntity = {
  [E in ListEntity]: ReturnType<
    typeof defineEntityReadContracts<(typeof readDefinitions)[E]>
  >;
};
// SAFETY: the generated tuple and definition table share the declaration roster;
// each key is paired with the factory instantiated on precisely that definition.
const contracts = Object.fromEntries(
  listEntities.map((entity) => [
    entity,
    defineEntityReadContracts(readDefinitions[entity]),
  ]),
) as ContractsByEntity;

export function getEntityListOutputSchema<E extends ListEntity>(
  entity: E,
): ContractsByEntity[E]["listOutput"] {
  return contracts[entity].listOutput;
}

export function getEntityListItemSchema<E extends ListEntity>(
  entity: E,
): ContractsByEntity[E]["listItem"] {
  return contracts[entity].listItem;
}
