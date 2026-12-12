import {
  type DefaultError,
  type FetchInfiniteQueryOptions,
  type FetchQueryOptions,
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
  type QueryKey,
} from "@tanstack/react-query";
import { SkulletProvider } from "skullet/react";
import { z } from "zod";

import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { showErrorToast } from "~/ui/primitives/error-details";

import {
  EMPTY_INVALIDATION_TAG_SET,
  type InvalidationTagSet,
} from "./cache-tags";
import { claimLocalWrite } from "./mutation-origin";
import {
  invalidateOperationTags,
  resolveInvalidationTags,
} from "./operation-cache";
import { cancelQueriesByTags } from "./operation-cache";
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

const productionMutationSuccessRuntime: RootMutationSuccessRuntime = {
  registeredInvalidations: async (operation, variables) => {
    if (!operation) return EMPTY_INVALIDATION_TAG_SET;
    const { operationInvalidationTags } = await loadOperationCatalog();
    return (
      operationInvalidationTags(operation, variables) ??
      EMPTY_INVALIDATION_TAG_SET
    );
  },
  afterSuccess: async ({ queryClient, result, invalidations }) => {
    // Retire reads begun before the receipt before publishing confirmed values.
    await cancelQueriesByTags(queryClient, invalidations);
    try {
      const { mutationReceipt, reconcileMutationReceipt } =
        await loadReceiptReconciliation();
      await reconcileMutationReceipt(queryClient, mutationReceipt(result));
    } catch {
      // SILENT: A chunk-load failure must not turn a committed save into a failed
      // mutation; fall back to invalidating affected reads below.
    }
    void invalidateOperationTags(queryClient, invalidations, {
      removeInactive: true,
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
        // `meta.invalidates` wins whenever it says anything. The registered
        // policy is keyed on the operation id and reads the OPERATION's input,
        // but a mutation can be hung on a descriptor whose `variables` are the
        // call site's own shape — `entityMutationOptionsFactory` passes
        // `{ id, data }` to an `entity.mutate` policy that expects a command
        // envelope. The descriptor-owned tag list on `meta` is the one that
        // knows the entity in that case. Behaviour-preserving for every
        // pre-existing descriptor: a static `invalidates:` already puts the
        // policy's exact output on `meta`, and a dynamic one leaves it empty.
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
        } finally {
          finish?.(completedInvalidations ?? EMPTY_INVALIDATION_TAG_SET);
        }
      },
    }),
  });
  if (!import.meta.env.SSR) installOperationRecorder(queryClient);
  return { queryClient };
}

const EMPTY_REFS = [] as const;
const SKULLET_THEME = {
  animation: "none",
  light: {
    base: "var(--brand-inset)",
    highlight: "var(--brand-inset)",
  },
} as const;

export function Provider({
  children,
  queryClient,
}: {
  children: React.ReactNode;
  queryClient: QueryClient;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <SkulletProvider mode="light" theme={SKULLET_THEME}>
        <EntityDisplayImagesProvider refs={EMPTY_REFS} collectMountedRefs>
          {children}
        </EntityDisplayImagesProvider>
      </SkulletProvider>
    </QueryClientProvider>
  );
}
