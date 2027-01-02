import type { CookbookShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useMemo } from "react";

import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import type {
  GraphData,
  GraphFilters,
} from "~/ui/data-ink/dependency-graph-model";
import { DependencyGraphViewer } from "~/ui/data-ink/dependency-graph-viewer";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Stack } from "~/ui/surfaces/stack";

import { EntityGraphControls } from "./entity-graph-controls";

export function RecipeDependencyGraph({
  cookbookId,
  filters,
  onChange,
  search,
  onSearch,
}: {
  cookbookId?: CookbookShortcode;
  filters: GraphFilters;
  onChange: (patch: Partial<GraphFilters>) => void;
  search: string;
  onSearch: (value: string) => void;
}) {
  const router = useRouter();
  const { data, isLoading, isError, error, refetch } = useQuery(
    recipe.getDependencyGraph.queryOptions({ cookbookId }),
  );
  const graph = useMemo<GraphData>(
    () => ({
      nodes:
        data?.nodes.map((node) => ({
          id: node.id,
          kind: "recipe" as const,
          name: node.name,
          metadata: node.cookbookName ? [node.cookbookName] : [],
          parentId: node.cookbookId,
          external: node.external,
          href: router.buildLocation({
            to: "/recipes/$shortcode",
            params: { shortcode: node.id },
          }).href,
        })) ?? [],
      edges:
        data?.edges.map((edge) => ({
          ...edge,
          kind: "dependency",
          label: "uses",
        })) ?? [],
    }),
    [data, router],
  );
  if (isLoading) return <LoadingLine label="Loading recipe graph…" />;
  if (isError)
    return (
      <InlineLoadFailure
        error={error}
        title="recipe relationships"
        onRetry={() => void refetch()}
      />
    );
  return (
    <Stack gap="md">
      <EntityGraphControls
        search={search}
        onSearch={onSearch}
        data={graph}
        filters={filters}
        onChange={onChange}
        recipes
      />
      <DependencyGraphViewer data={graph} filters={filters} />
    </Stack>
  );
}
