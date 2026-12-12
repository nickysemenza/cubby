import type { DetailRendererId } from "@cubby/schemas/entity-manifest";
import type { QueryClient } from "@tanstack/react-query";

import type {
  DetailRecordOf,
  GenericDetailEntity,
} from "~/entity/entity-detail/detail-record";
import { entityMetadata } from "~/entity/metadata";
import {
  getEntityWebPlugin,
  loadedEntityWebPlugins,
} from "~/entity/plugin-registry";
import type { PresentationCoverage } from "~/entity/presentation-coverage";

import type { DetailFieldRenderer } from "../entity-display";
import { isSharedDetailRenderer, sharedDetailRenderer } from "./shared";

export type EntityDetailFieldRenderers<E extends GenericDetailEntity> =
  Readonly<Record<DetailRendererId<E>, DetailFieldRenderer<DetailRecordOf<E>>>>;

type ErasedDetailCoverage = Readonly<
  Record<string, PresentationCoverage<DetailFieldRenderer<never>>>
>;

/**
 * Snapshot of all loaded entity plugins' detail field renderers.
 * Used by manifest exhaustiveness tests after `ensureAllEntityWebPlugins()`.
 */
export const detailRendererCoverage = (): Readonly<
  Record<string, ErasedDetailCoverage | undefined>
> =>
  Object.fromEntries(
    [...loadedEntityWebPlugins().entries()].flatMap(([entity, plugin]) =>
      plugin.detailFieldRenderers
        ? [[entity, plugin.detailFieldRenderers] as const]
        : [],
    ),
  );

/**
 * The renderers for one entity, read from its loaded `EntityWebPlugin`.
 * The shared `state` and `progress` rows come from the runtime, for a declared
 * id or the field `presentation.state`/`progress` names.
 */
export const detailFieldRenderersFor = (
  queryClient: QueryClient,
  entity: GenericDetailEntity,
): Readonly<Record<string, DetailFieldRenderer<never>>> | undefined => {
  const coverage = getEntityWebPlugin(entity)?.detailFieldRenderers;
  const entries = entityMetadata(queryClient, entity).fields.fields.flatMap(
    (field) => {
      const shared = sharedDetailRenderer(queryClient, entity, field);
      if (shared) return [[field.key, shared] as const];
      const renderer = field.display.renderer?.detail;
      if (
        renderer === null ||
        renderer === undefined ||
        isSharedDetailRenderer(renderer)
      )
        return [];
      const disposition = coverage?.[renderer];
      if (disposition === undefined) {
        throw new Error(`No web detail renderer coverage for ${renderer}`);
      }
      if (disposition.kind !== "implemented") {
        throw new Error(`Web detail renderer ${renderer} is not implemented`);
      }
      return [[field.key, disposition.implementation] as const];
    },
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};
