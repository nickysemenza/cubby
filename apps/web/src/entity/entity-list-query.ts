import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { entityList } from "~/integrations/tanstack-query/generated/domains/entityList.gen";
import type { OperationCallOptions } from "~/integrations/tanstack-query/operation-call";
import {
  infiniteOperationQueryKey,
  type OperationQueryKey,
} from "~/integrations/tanstack-query/operation-catalog";

import { correlateEntityList } from "./entity-read-result";
import {
  type EntityListInputByEntity,
  type EntityListParamsByEntity,
  type EntityListResultByEntity,
  type EntitySelectedListResultByEntity,
  entityListInputFor,
  type ListEntity,
  parseEntityListInput,
} from "./model/list-contracts";
import type { PresentationRequest } from "./model/read-presentation";

export const listPagePresentation = {
  version: 1,
  surface: "page",
} as const satisfies PresentationRequest;

export type EntityListParams<E extends ListEntity> =
  EntityListParamsByEntity[E];

/**
 * Bind `entity.list` to one entity, so its filters, rows, and cache key all
 * carry that entity's types. Throws for an entity the operation is not
 * registered for.
 */
export function entityListFor<E extends ListEntity>(
  entity: E,
  /** Test seam: a `withTransport` twin of the production list operation. */
  listOperation: typeof entityList.list = entityList.list,
  presentation?: PresentationRequest,
) {
  const operation = listOperation.forEntity(entity);
  const wireInputFor = (input: EntityListParams<E>) =>
    entityListInputFor(entity, {
      ...input,
      includeCount: input.includeCount ?? true,
      ...(presentation === undefined ? {} : { presentation }),
    });
  const queryKeyFor = (
    input: EntityListInputByEntity[E],
  ): OperationQueryKey<EntityListInputByEntity[E]> => [
    "operation",
    operation.id,
    { entity, input },
  ];
  const withExplicitTotals = (
    input: EntityListInputByEntity[E],
  ): EntityListInputByEntity[E] =>
    entityListInputFor(entity, {
      ...input,
      includeTotals: input.includeTotals ?? false,
    });
  const call = async (
    input: EntityListInputByEntity[E],
    options?: OperationCallOptions,
  ): Promise<EntityListResultByEntity[E]> => {
    if (input.fields !== undefined)
      throw new Error(
        "Selected list fields require the selected list query plan",
      );
    // Always transmit an explicit boolean so `entity.list` distinguishes current
    // web reads from legacy Apple builds that omit `includeTotals`.
    const result = await operation.call(withExplicitTotals(input), options);
    if ("selectedFields" in result)
      throw new Error("A complete list returned a selected projection");
    return correlateEntityList(entity, result);
  };
  const selectedCall = async (
    input: EntityListInputByEntity[E],
    options?: OperationCallOptions,
  ): Promise<EntitySelectedListResultByEntity[ListEntity]> => {
    const result = await operation.call(withExplicitTotals(input), options);
    if (!("selectedFields" in result))
      throw new Error("A selected list returned no projection witness");
    if (
      result.selectedFields.length !== input.fields?.length ||
      result.selectedFields.some(
        (field, index) => field !== input.fields?.[index],
      )
    )
      throw new Error(
        "A selected list returned different fields than requested",
      );
    return result;
  };
  const keyInputFor = (wireInput: EntityListInputByEntity[E]) => {
    try {
      return parseEntityListInput(entity, wireInput);
    } catch {
      // Conditional queries may carry incomplete filters while disabled. Their
      // query function remains authoritative for validation if they execute.
      return wireInput;
    }
  };
  const firstPageOf = (input: EntityListParams<E>) => ({
    ...input,
    pagination: { ...input.pagination, pageIndex: 0 },
  });
  return {
    entity,
    queryKey: (input: EntityListParams<E>) =>
      queryKeyFor(keyInputFor(wireInputFor(input))),
    queryOptions: (input: EntityListParams<E>) => {
      const wireInput = wireInputFor(input);
      const keyInput = keyInputFor(wireInput);
      const policy = operation.policy(keyInput);
      return queryOptions({
        queryKey: queryKeyFor(keyInput),
        queryFn: async ({ signal, client, queryKey }) =>
          call(parseEntityListInput(entity, wireInput), {
            signal,
            ...(client.getQueryState(queryKey)?.isInvalidated
              ? { skipEarlyRead: true }
              : {}),
          }),
        meta: policy.meta,
        ...policy.freshness,
      });
    },
    /**
     * The table pager consumes a finite plan, not raw React Query options.
     * Keep that adapter beside the descriptor so table callers cannot erase a
     * row type while reaching through `queryFn` themselves.
     */
    listQueryPlan: (input: EntityListParams<E>) => {
      const wireInput = wireInputFor(input);
      const keyInput = keyInputFor(wireInput);
      const policy = operation.policy(keyInput);
      return {
        queryKey: queryKeyFor(keyInput),
        meta: policy.meta,
        execute: (signal: AbortSignal, skipEarlyRead?: boolean) =>
          call(parseEntityListInput(entity, wireInput), {
            signal,
            ...(skipEarlyRead ? { skipEarlyRead: true } : {}),
          }),
      };
    },
    selectedListQueryPlan: (input: EntityListParams<E>) => {
      if (input.fields === undefined)
        throw new Error("A selected list query requires fields");
      const parsed = parseEntityListInput(entity, wireInputFor(input));
      const policy = operation.policy(parsed);
      return {
        queryKey: queryKeyFor(parsed),
        meta: policy.meta,
        execute: (signal: AbortSignal, skipEarlyRead?: boolean) =>
          selectedCall(parsed, {
            signal,
            ...(skipEarlyRead ? { skipEarlyRead: true } : {}),
          }),
      };
    },
    browserInfiniteQueryOptions: (
      input: EntityListParams<E>,
      initialRead?: Pick<OperationCallOptions, "batch" | "speculative">,
    ) => {
      const firstPage = firstPageOf(input);
      const parsed = parseEntityListInput(entity, wireInputFor(firstPage));
      const policy = operation.policy(parsed);
      return infiniteQueryOptions({
        queryKey: infiniteOperationQueryKey(queryKeyFor(parsed)),
        queryFn: async ({
          pageParam,
          signal,
          client,
          queryKey,
        }): Promise<
          | EntityListResultByEntity[E]
          | EntitySelectedListResultByEntity[ListEntity]
        > =>
          (input.fields === undefined ? call : selectedCall)(
            parseEntityListInput(entity, {
              ...parsed,
              includeTotals: pageParam === 0 ? parsed.includeTotals : false,
              pagination: { ...firstPage.pagination, pageIndex: pageParam },
            }),
            {
              ...(pageParam === 0 ? initialRead : undefined),
              signal,
              ...(client.getQueryState(queryKey)?.isInvalidated
                ? { skipEarlyRead: true }
                : {}),
            },
          ),
        initialPageParam: 0,
        getNextPageParam: (lastPage) =>
          lastPage.meta.hasNextPage ? lastPage.meta.pageIndex + 1 : undefined,
        meta: policy.meta,
        ...policy.freshness,
      });
    },
    /** Query options shared by SSR loaders and the mounted infinite table. */
    infiniteQueryOptions: (input: EntityListParams<E>) => {
      const firstPage = firstPageOf(input);
      const parsed = parseEntityListInput(entity, wireInputFor(firstPage));
      const policy = operation.policy(parsed);
      return infiniteQueryOptions({
        queryKey: infiniteOperationQueryKey(queryKeyFor(parsed)),
        queryFn: async ({ pageParam, signal, client, queryKey }) =>
          call(
            parseEntityListInput(entity, {
              ...parsed,
              includeTotals: pageParam === 0 ? parsed.includeTotals : false,
              pagination: { ...firstPage.pagination, pageIndex: pageParam },
            }),
            {
              signal,
              ...(client.getQueryState(queryKey)?.isInvalidated
                ? { skipEarlyRead: true }
                : {}),
            },
          ),
        initialPageParam: 0,
        getNextPageParam: (lastPage) => {
          const { pageIndex, hasNextPage } = lastPage.meta;
          return hasNextPage ? pageIndex + 1 : undefined;
        },
        meta: policy.meta,
        ...policy.freshness,
      });
    },
  };
}
