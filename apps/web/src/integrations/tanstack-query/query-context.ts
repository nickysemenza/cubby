import {
  type DefaultError,
  type FetchInfiniteQueryOptions,
  type FetchQueryOptions,
  MutationCache,
  QueryCache,
  QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { z } from "zod";

import { showErrorToast } from "~/ui/primitives/error-toast";

import {
  EMPTY_INVALIDATION_TAG_SET,
  type InvalidationTagSet,
} from "./cache-tags";
import { claimLocalWrite } from "./mutation-origin";
import {
  cancelQueriesByTags,
  invalidateOperationTags,
  resolveInvalidationTags,
} from "./operation-cache";
import { installOperationRecorder } from "./operation-recorder";
import {
  shouldToastMutationError,
  shouldToastQueryError,
} from "./query-error-policy";
import { QUERY_CLIENT_DEFAULT_OPTIONS } from "./query-policy";

// React Query fires these cache error callbacks from inside its notify cycle,
// which can land during React's render/commit phase (e.g. a background query
// rejecting while a route is still mounting). Calling sonner's toast() there
// updates the <Toaster> store mid-mount and triggers React's "Can't perform a
// state update on a component that hasn't mounted yet" warning. Deferring to a
// macrotask guarantees the toast fires after the current commit.
function deferToastError<Failure>(error: Failure) {
  setTimeout(() => showErrorToast(error), 0);
}

const writeTargets = z.object({
  id: z.string().optional(),
  ids: z.array(z.string()).optional(),
});

export interface RootMutationSuccessRuntime {
  registeredInvalidations<Variables>(
    operation: string | undefined,
    variables: Variables,
  ): InvalidationTagSet | Promise<InvalidationTagSet>;
  afterSuccess<Result>(options: {
    queryClient: QueryClient;
    result: Result;
    invalidations: InvalidationTagSet;
  }): void | Promise<void>;
}

let operationCatalogPromise: Promise<
  typeof import("./operation-catalog")
> | null = null;
let receiptReconciliationPromise: Promise<
  typeof import("./receipt-reconciliation")
> | null = null;

function loadOperationCatalog() {
  if (!operationCatalogPromise) {
    operationCatalogPromise = import("./operation-catalog").catch((error) => {
      operationCatalogPromise = null;
      throw error;
    });
  }
  return operationCatalogPromise;
}

function loadReceiptReconciliation() {
  if (!receiptReconciliationPromise) {
    receiptReconciliationPromise = import("./receipt-reconciliation").catch(
      (error) => {
        receiptReconciliationPromise = null;
        throw error;
      },
    );
  }
  return receiptReconciliationPromise;
}

/** The tags an operation declares when its mutation meta cannot name them. */
export const registeredInvalidations: RootMutationSuccessRuntime["registeredInvalidations"] =
  async (operation, variables) => {
    if (!operation) return EMPTY_INVALIDATION_TAG_SET;
    const { operationInvalidationTags } = await loadOperationCatalog();
    return (
      operationInvalidationTags(operation, variables) ??
      EMPTY_INVALIDATION_TAG_SET
    );
  };

const productionMutationSuccessRuntime: RootMutationSuccessRuntime = {
  registeredInvalidations,
  afterSuccess: async ({ queryClient, result, invalidations }) => {
    try {
      // Retire reads begun before the receipt before publishing confirmed values.
      await cancelQueriesByTags(queryClient, invalidations);
      const { mutationReceipt, reconcileMutationReceipt } =
        await loadReceiptReconciliation();
      await reconcileMutationReceipt(queryClient, mutationReceipt(result));
    } catch (error) {
      // SILENT: The write committed. Invalidate affected reads below.
      console.error(
        "Could not reconcile the saved mutation with cached data",
        error,
      );
    }
    void invalidateOperationTags(queryClient, invalidations, {
      removeInactive: true,
    }).catch((error: unknown) => {
      // SILENT: Background refresh cannot change the committed write outcome.
      console.error("Could not refresh reads after the saved mutation", error);
    });
  },
};

/**
 * Prefetches (`prefetchQuery` / `prefetchInfiniteQuery`) warm the cache ahead
 * of navigation with no mounted observer. Marking them speculative by default
 * keeps hover-preload failures from toasting on an unrelated page while still
 * surfacing errors once a route mounts and subscribes.
 */
class CubbyQueryClient extends QueryClient {
  override prefetchQuery<
    TQueryFnData = unknown,
    TError = DefaultError,
    TData = TQueryFnData,
    TQueryKey extends QueryKey = QueryKey,
  >(
    options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  ): Promise<void> {
    return super.prefetchQuery({
      ...options,
      meta: { speculative: true, ...options.meta },
    });
  }

  override prefetchInfiniteQuery<
    TQueryFnData,
    TError = DefaultError,
    TData = TQueryFnData,
    TQueryKey extends QueryKey = QueryKey,
    TPageParam = unknown,
  >(
    options: FetchInfiniteQueryOptions<
      TQueryFnData,
      TError,
      TData,
      TQueryKey,
      TPageParam
    >,
  ): Promise<void> {
    return super.prefetchInfiniteQuery({
      ...options,
      meta: { speculative: true, ...options.meta },
    });
  }
}

export function getContext(
  mutationSuccessRuntime: RootMutationSuccessRuntime = productionMutationSuccessRuntime,
) {
  const queryClient: QueryClient = new CubbyQueryClient({
    // Start already transports Dates, collections and shared references. A
    // second codec here copies every query before Start serializes it again.
    defaultOptions: QUERY_CLIENT_DEFAULT_OPTIONS,
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (!shouldToastQueryError(error, query)) return;
        deferToastError(error);
      },
    }),
    mutationCache: new MutationCache({
      onMutate: (variables, current) => {
        // Node exposes a global `navigator` without `onLine`; check the type
        // so SSR and unit tests don't treat `undefined` as offline.
        if (
          typeof navigator !== "undefined" &&
          typeof navigator.onLine === "boolean" &&
          !navigator.onLine
        )
          throw new Error(
            "Cannot save while offline. Reconnect and submit again.",
          );
        if (current.options.meta?.operation !== "entity.mutate") return;
        const targets = writeTargets.safeParse(variables);
        if (!targets.success) return;
        const ids = new Set(
          targets.data.ids ?? (targets.data.id ? [targets.data.id] : []),
        );
        if (!ids.size) return;
        const conflict = queryClient
          .getMutationCache()
          .getAll()
          .some((other) => {
            if (
              other.mutationId >= current.mutationId ||
              other.state.status !== "pending" ||
              other.options.meta?.operation !== "entity.mutate" ||
              other.options.meta.entity !== current.options.meta?.entity
            )
              return false;
            const parsed = writeTargets.safeParse(other.state.variables);
            return (
              parsed.success &&
              (
                parsed.data.ids ?? (parsed.data.id ? [parsed.data.id] : [])
              ).some((id) => ids.has(id))
            );
          });
        if (conflict)
          throw new Error(
            "This record is already saving. Wait for that save to finish.",
          );
      },
      onError: (error, _variables, _onMutateResult, mutation) => {
        if (!shouldToastMutationError(mutation)) return;
        deferToastError(error);
      },
      onSuccess: async (data, variables, _onMutateResult, mutation) => {
        const finish = claimLocalWrite(data);
        let completedInvalidations: InvalidationTagSet | null = null;
        try {
          const declared = resolveInvalidationTags(mutation.meta?.invalidates);
          const invalidations =
            declared.length > 0
              ? declared
              : await mutationSuccessRuntime.registeredInvalidations(
                  mutation.meta?.operation,
                  variables,
                );
          if (invalidations.length === 0) return;
          await mutationSuccessRuntime.afterSuccess({
            queryClient,
            result: data,
            invalidations,
          });
          completedInvalidations = invalidations;
        } catch (error) {
          // SILENT: The mutation has committed. Let the change notification refresh reads.
          console.error(
            "Could not update cached reads after the saved mutation",
            error,
          );
        } finally {
          finish?.(completedInvalidations ?? EMPTY_INVALIDATION_TAG_SET);
        }
      },
    }),
  });
  if (!import.meta.env.SSR) installOperationRecorder(queryClient);
  return { queryClient };
}
