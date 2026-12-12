import type { Entity } from "./entity-core";
import type {
  GeneratedChainRungKeyMap,
  GeneratedDerivedPredicateKindMap,
  GeneratedDerivedValueKeyMap,
  GeneratedHierarchyEntity,
  GeneratedListScopeTargetMap,
  GeneratedRepositoryRowSetKeyMap,
} from "./generated/entity-literal-types.gen";

export type GeneratedDerivedValueKey<E extends Entity> =
  GeneratedDerivedValueKeyMap[E];
export type GeneratedRepositoryRowSetKey<E extends Entity> =
  GeneratedRepositoryRowSetKeyMap[E];
export type GeneratedListScopeKey<E extends Entity> =
  keyof GeneratedListScopeTargetMap[E] & string;
export type GeneratedListScopeTarget<
  E extends Entity,
  K extends GeneratedListScopeKey<E>,
> = GeneratedListScopeTargetMap[E][K] & Entity;
export type GeneratedDerivedPredicateKey<E extends Entity> =
  keyof GeneratedDerivedPredicateKindMap[E] & string;
export type GeneratedDerivedPredicateKind<
  E extends Entity,
  K extends string,
> = K extends keyof GeneratedDerivedPredicateKindMap[E]
  ? GeneratedDerivedPredicateKindMap[E][K]
  : never;
export type { GeneratedHierarchyEntity };
export type GeneratedChainField<E extends Entity> =
  keyof GeneratedChainRungKeyMap[E] & string;
export type GeneratedChainRungKey<
  E extends Entity,
  F extends GeneratedChainField<E>,
> = GeneratedChainRungKeyMap[E][F] & string;
