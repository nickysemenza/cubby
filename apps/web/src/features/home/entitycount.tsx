import { countableEntities } from "@cubby/schemas/entity-roster";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { createActionFor } from "~/entity/actions/action-items";
import { entities } from "~/entity/entities";
import { dashboard } from "~/integrations/tanstack-query/generated/domains/dashboard.gen";
import { authClient } from "~/lib/auth-client";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCompactCount } from "~/lib/number-format";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { Skeleton } from "~/ui/primitives/skeleton";

const getCountLabel = (
  pluralLabel: string,
  count: number | undefined,
): string => {
  if (count === 1) {
    if (pluralLabel === "Inventory") return "Inventory";
    if (pluralLabel.endsWith("s")) return pluralLabel.slice(0, -1);
  }
  return pluralLabel;
};

/**
 * Hairline-ruled strip of entity counts with direct list navigation and
 * inline quick-create actions for every creatable household record kind.
 */
export default function EntityCount() {
  const session = authClient.useSession();
  const isAuthenticated = useHydrated() && !!session.data?.user;

  const countsQuery = useQuery({
    ...dashboard.counts.queryOptions(),
    enabled: isAuthenticated,
  });
  const counts = countsQuery.data;

  const cards = countableEntities.map((entity) => ({
    entity,
    count: counts?.[entity],
  }));

  const isLoading = !isAuthenticated || countsQuery.isLoading;

  return (
    <div className="@container/counts overflow-hidden rounded-lg border border-border bg-card">
      <div className="grid grid-cols-2 divide-x divide-y divide-border/60 @[17rem]/counts:grid-cols-3 @[34rem]/counts:grid-cols-4 @[48rem]/counts:grid-cols-6">
        {cards.map(({ entity, count }) => {
          const def = entities[entity];
          const createAction = createActionFor(entity);
          return (
            <div
              key={entity}
              className="group relative -mr-px -mb-px flex items-start justify-between gap-1 px-2 py-1.5 transition-colors hover:bg-muted/50"
            >
              <Link
                to={def.routes.list}
                className="flex min-w-0 flex-1 flex-col gap-0.5 focus-visible:outline-none"
              >
                {isLoading ? (
                  <Skeleton className="h-5 w-10" />
                ) : countsQuery.isError ? (
                  <p className="font-mono text-base leading-none font-semibold tracking-tight text-muted-foreground">
                    —
                  </p>
                ) : (
                  <p className="font-mono text-base leading-none font-semibold tracking-tight tabular-nums">
                    {formatCompactCount(count ?? 0)}
                  </p>
                )}
                <Eyebrow className="truncate">
                  {getCountLabel(def.pluralLabel, count)}
                </Eyebrow>
              </Link>
              {createAction ? (
                <Link
                  to={createAction.to}
                  search={createAction.search}
                  aria-label={`New ${def.label}`}
                  title={`New ${def.label}`}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <PlusIcon aria-hidden className="size-3.5" />
                </Link>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
