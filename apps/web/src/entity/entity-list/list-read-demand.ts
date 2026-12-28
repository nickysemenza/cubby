import type { Entity } from "@cubby/schemas/entity";
import type { QueryClient } from "@tanstack/react-query";

import { entityMetadata } from "~/entity/metadata";

import {
  DEFAULT_LIST_COLUMN_VISIBILITY,
  declaredListReadProjectionFromMetadata,
  listReadNeedsCount,
  listReadVisibility,
} from "./list-read-demand-core";

export {
  DEFAULT_LIST_COLUMN_VISIBILITY,
  listReadNeedsCount,
  listReadVisibility,
};

export type ListReadProjection = {
  (
    queryClient: QueryClient,
    entity: Entity,
    visibility?: Readonly<Record<string, boolean>>,
  ): string[];
  /** A client tree needs the matching flat roster, including during preload. */
  nesting?: "flat";
  /** Opt-in server-side group folding for the web Products list table. */
  foldGroups?: true;
};

/** Shared by the eager loader and mounted roster; visibility never changes membership. */
export const declaredListReadProjection: ListReadProjection = (
  queryClient,
  entity,
  visibility = DEFAULT_LIST_COLUMN_VISIBILITY,
) =>
  declaredListReadProjectionFromMetadata(
    entityMetadata(queryClient, entity),
    entity,
    visibility,
  );

/** Specialist row consumers share the same projection in loaders and mounted lists. */
export function specialistListReadProjection({
  always = [],
  nesting,
  foldGroups,
  whenShown = {},
  whenRevealed = {},
}: {
  always?: readonly string[];
  nesting?: "flat";
  foldGroups?: true;
  /** Composed columns shown by default; declared columns use display.readFields. */
  whenShown?: Readonly<Record<string, readonly string[]>>;
  whenRevealed?: Readonly<Record<string, readonly string[]>>;
}): ListReadProjection {
  const projection: ListReadProjection = (
    queryClient,
    entity,
    visibility = DEFAULT_LIST_COLUMN_VISIBILITY,
  ) => {
    const fields = declaredListReadProjection(queryClient, entity, visibility);
    return [
      ...new Set([
        ...fields,
        ...always,
        ...Object.entries(whenShown).flatMap(([column, keys]) =>
          visibility[column] === false ? [] : keys,
        ),
        ...Object.entries(whenRevealed).flatMap(([column, keys]) =>
          visibility[column] === true ? keys : [],
        ),
      ]),
    ].sort();
  };
  projection.nesting = nesting;
  projection.foldGroups = foldGroups;
  return projection;
}
