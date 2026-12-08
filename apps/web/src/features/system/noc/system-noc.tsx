import type {
  NocTopology,
  NocTopologyInput,
} from "@cubby/schemas/observability";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ComponentProps } from "react";

import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";

import type {
  NocCanvas as NocCanvasComponent,
  NocSelection,
} from "./noc-canvas";
import type { NocLens, NocWindow } from "./noc-model";

/** Active runs refresh the map every 30s outside quiet hours; idle maps never poll. */
const ACTIVE_POLL_MS = 30_000;

export interface NocSearch {
  window?: NocWindow;
  lens?: NocLens;
  vendor?: string;
  node?: string;
  edge?: string;
}

/** The read input for a URL state; the default window keeps the bare `{}` key the loader prefetches. */
export function nocTopologyInput(search: NocSearch): NocTopologyInput {
  return {
    ...(search.window && search.window !== "7d"
      ? { window: search.window }
      : {}),
    ...(search.vendor ? { vendorId: search.vendor } : {}),
  };
}

const CanvasPlaceholder = () => (
  <div
    aria-busy="true"
    aria-label="Loading system map"
    className="min-h-0 flex-1 bg-muted/40"
  />
);

const LazyNocCanvas = browserOnlyLazy<
  ComponentProps<typeof NocCanvasComponent>
>(
  import.meta.env.SSR
    ? null
    : () =>
        import("./noc-canvas").then((module) => ({
          default: module.NocCanvas,
        })),
  CanvasPlaceholder,
);

function activePollInterval(value: NocTopology | undefined): number | false {
  return value?.data &&
    value.data.summary.activeRuns > 0 &&
    !value.meta.quietHoursActive
    ? ACTIVE_POLL_MS
    : false;
}

/** `/system`: the live architecture map, driven by the URL's window, lens, vendor and selection. */
export function SystemNoc({
  search,
  onSearchChange,
}: {
  search: NocSearch;
  onSearchChange: (next: NocSearch) => void;
}) {
  const queryClient = useQueryClient();
  const input = nocTopologyInput(search);
  const options = observability.nocTopology.queryOptions(input);
  const read = useQuery({
    ...options,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: (query) => activePollInterval(query.state.data),
  });
  const refresh = useMutation({
    mutationFn: () =>
      observability.nocTopology.call({ ...input, forceRefresh: true }),
    onSuccess: (next) => queryClient.setQueryData(options.queryKey, next),
    onError: (error: Error) => showErrorToast(error, "Refresh didn't finish"),
  });

  if (read.isError)
    return (
      <div className="p-3">
        <ErrorDisplay
          title="system map"
          error={read.error}
          onRetry={() => void read.refetch()}
        />
      </div>
    );
  if (!read.data) return <CanvasPlaceholder />;

  const update = (patch: NocSearch) => onSearchChange({ ...search, ...patch });
  const select = (selection: NocSelection) => {
    if (selection.node === search.node && selection.edge === search.edge)
      return;
    update({ node: selection.node, edge: selection.edge });
  };

  return (
    <LazyNocCanvas
      topology={read.data}
      lens={search.lens ?? "flow"}
      onLensChange={(lens) =>
        update({ lens: lens === "flow" ? undefined : lens })
      }
      window={search.window ?? "7d"}
      onWindowChange={(window) =>
        update({ window: window === "7d" ? undefined : window })
      }
      vendor={search.vendor}
      onVendorChange={(vendor) =>
        update({ vendor, node: undefined, edge: undefined })
      }
      selection={{ node: search.node, edge: search.edge }}
      onSelectionChange={select}
      refreshing={refresh.isPending}
      onRefresh={() => refresh.mutate()}
    />
  );
}
