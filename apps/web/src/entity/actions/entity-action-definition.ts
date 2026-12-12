import type { Entity } from "@cubby/schemas/entity";
import { use } from "react";

import type { ActionSurface } from "./action-items";
import type { ActionVerbId } from "./action-verbs";
import type {
  EntityActionHandles,
  EntityActionResolutionContext,
} from "./entity-actions";

export type EntityActionSurface =
  | "row"
  | "selection"
  | "inspector"
  | "detail"
  | ActionSurface;

export type EntityActionArity = "single" | "multi" | "both";
export type EntityActionGroup =
  | "primary"
  | "organize"
  | "lifecycle"
  | "destructive";
export type EntityActionPlacement = "primary" | "secondary" | "overflow";

const entityActionDefinitionBrand: unique symbol = Symbol(
  "EntityActionDefinition",
);

/**
 * The registry's deliberately erased shape. `use` receives `never` because a
 * heterogeneous list cannot safely expose one entity parameter; the catalog
 * builder preserves that correlation until the checked dispatcher below.
 */
export interface EntityActionDefinition {
  readonly [entityActionDefinitionBrand]: true;
  id?: string;
  verb: ActionVerbId;
  entities: readonly Entity[];
  arity: EntityActionArity;
  minSelection?: number;
  maxSelection?: number;
  surfaces?: readonly EntityActionSurface[];
  group?: EntityActionGroup;
  priority?: number;
  placement?: Partial<Record<EntityActionSurface, EntityActionPlacement>>;
  availability?: (
    context: EntityActionResolutionContext,
  ) => ReturnType<NonNullable<EntityActionHandles["availability"]>>;
  preserveSelection?: boolean;
  /**
   * Row fields a row action reads beyond the visible columns; every list of
   * the entity requests them, so an embedded table's row menu still has them.
   */
  readFields?: readonly string[];
  /** Start loading the implementation alongside other actions for this entity. */
  preload?: () => Promise<unknown>;
  use: (entity: never) => EntityActionHandles;
}

type EntityActionDefinitionInput<
  TEntities extends readonly Entity[],
  TUse extends (...args: never[]) => EntityActionHandles,
> = Omit<
  EntityActionDefinition,
  "entities" | "use" | typeof entityActionDefinitionBrand
> & {
  entities: TEntities;
  use: TUse;
};

type TypedEntityActionDefinition<
  TEntities extends readonly Entity[],
  TUse extends (...args: never[]) => EntityActionHandles,
> = EntityActionDefinitionInput<TEntities, TUse> & {
  readonly [entityActionDefinitionBrand]: true;
};

/**
 * Preserve the literal entity roster through action construction. This makes a
 * tracker hook accept only its declared entities while keeping one honest
 * heterogeneous registry at the rendering boundary.
 */
export function defineEntityAction<
  const TEntities extends readonly Entity[],
  TUse extends () => EntityActionHandles,
>(
  definition: EntityActionDefinitionInput<TEntities, TUse>,
): TypedEntityActionDefinition<TEntities, TUse>;
export function defineEntityAction<
  const TEntities extends readonly Entity[],
  TUse extends (entity: TEntities[number]) => EntityActionHandles,
>(
  definition: EntityActionDefinitionInput<TEntities, TUse>,
): TypedEntityActionDefinition<TEntities, TUse>;
export function defineEntityAction(
  definition: Omit<
    EntityActionDefinition,
    "use" | typeof entityActionDefinitionBrand
  > & {
    use: (...args: never[]) => EntityActionHandles;
  },
): EntityActionDefinition {
  return { ...definition, [entityActionDefinitionBrand]: true };
}

/**
 * Code-split an entity action module while keeping `React.use` unconditional.
 *
 * React 19's `replaySuspendedUnitOfWork` replays a suspended mount under the
 * rerender dispatcher until `use()` runs again and switches it back to mount
 * for hooks after the suspension point. Skipping `use()` once a side-channel
 * module variable is set leaves the dispatcher in rerender mode, throwing
 * "Update hook called on initial render" on the first hook inside the loaded
 * action. Instrumenting the cached promise with React's `status`/`value`
 * fields keeps `use()` synchronous once `preload()` has settled while calling
 * `use()` unconditionally on every render.
 */
export function lazyEntityActionModule<M>(load: () => Promise<M>) {
  let pending: Promise<M> | undefined;
  const preload = (): Promise<M> => {
    if (!pending) {
      const promise: Promise<M> = load().then(
        (loaded) => {
          void Object.assign(promise, { status: "fulfilled", value: loaded });
          return loaded;
        },
        (error: unknown) => {
          void Object.assign(promise, { status: "rejected", reason: error });
          throw error;
        },
      );
      void Object.assign(promise, { status: "pending" });
      pending = promise;
    }
    return pending;
  };
  return (hook: (module: M) => () => EntityActionHandles) => ({
    preload,
    use: () => hook(use(preload()))(),
  });
}
