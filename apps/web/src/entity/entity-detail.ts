import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { queryOptions } from "@tanstack/react-query";

import { entityDetail } from "~/integrations/tanstack-query/generated/domains/entityDetail.gen";
import type { OperationQueryKey } from "~/integrations/tanstack-query/operation-catalog";

import { correlateEntityDetail } from "./entity-read-result";
import {
  type DetailEntity,
  type EntityDetailInputByEntity,
  entityDetailInputFor,
  parseEntityDetailInput,
} from "./model/detail-contracts";
import type { PresentationRequest } from "./model/read-presentation";

/**
 * Bind `entity.detail` to one entity, so its shortcode, result, and cache key
 * all carry that entity's types. Throws for an entity the operation is not
 * registered for.
 */
export function entityDetailFor<E extends DetailEntity>(
  entity: E,
  surface: PresentationRequest["surface"] = "page",
) {
  const operation = entityDetail.detail.forEntity(entity);
  // A physical label ("p-4k7m") and its canonical shortcode address the same
  // row, so both have to resolve to a single cache entry.
  const inputFor = (shortcode: string): EntityDetailInputByEntity[E] => {
    const parsed = parseShortcode(shortcode);
    return {
      ...entityDetailInputFor(
        entity,
        parsed?.type === entity ? parsed.shortcode : shortcode,
      ),
      presentation: { version: 1, surface } satisfies PresentationRequest,
    };
  };
  const queryKeyFor = (
    input: EntityDetailInputByEntity[E],
  ): OperationQueryKey<EntityDetailInputByEntity[E]> => [
    "operation",
    operation.id,
    { entity, input },
  ];
  return {
    entity,
    queryKey: (shortcode: string) => queryKeyFor(inputFor(shortcode)),
    readFresh: async (shortcode: string) => {
      const input = inputFor(shortcode);
      const result = await operation.call(
        parseEntityDetailInput(entity, input),
      );
      return correlateEntityDetail(entity, result);
    },
    queryOptions: (
      shortcode: string,
      options?: { enabled?: boolean; staleTime?: number },
    ) => {
      const input = inputFor(shortcode);
      const policy = operation.policy(input);
      return queryOptions({
        queryKey: queryKeyFor(input),
        // Some conditional detail queries use an empty placeholder while
        // disabled. Validate when React Query actually executes, not while
        // rendering options.
        queryFn: async ({ signal }) => {
          const result = await operation.call(
            parseEntityDetailInput(entity, input),
            { signal },
          );
          return correlateEntityDetail(entity, result);
        },
        meta: policy.meta,
        ...policy.freshness,
        ...options,
      });
    },
  };
}
