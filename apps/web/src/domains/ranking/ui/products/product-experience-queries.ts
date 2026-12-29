import type {
  ProductCategoryShortcode,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { z } from "zod";

import type { RankingsSearch } from "~/domains/ranking/ui/rankings-search";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";

import { type ProductScope, sentenceCase } from "./product-rating-format";

const PAGE = 30;

/** Newest-first history for a category or for one rank's Products. */
export const experiencePages = (input: {
  categoryId?: ProductCategoryShortcode;
  productId?: ProductShortcode;
}) =>
  ranking.experiences.infiniteQueryOptions(
    { ...input, limit: PAGE },
    {
      pageParamSchema: z.number().int(),
      initialPageParam: 0,
      page: (page, cursor) => ({ ...page, cursor }),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
    },
  );

/** `/rankings` search for one ranking, remembering the subcategory it was opened from. */
export const productRankings = (
  scope: Pick<ProductScope, "categoryId"> &
    Partial<Pick<ProductScope, "defaultCategoryId">>,
  search: Pick<RankingsSearch, "pane" | "product" | "create"> = {},
) => ({
  scope: "products" as const,
  category: scope.defaultCategoryId ?? scope.categoryId,
  ...search,
});

/** Whether the signed-in member can compare this Product with another they've tried. */
export function useCanCompare(scope: ProductScope, targetId: string): boolean {
  const match = useQuery(
    ranking.nextMatch.queryOptions({
      scope: "products",
      categoryId: scope.categoryId,
      focusTargetIds: [targetId],
    }),
  ).data?.match;
  return match?.targetA.id === targetId || match?.targetB.id === targetId;
}

/** Takes an experience off the list and offers it straight back. */
export function useRemoveExperience(
  { profile }: ProductScope,
  onRemoved?: () => void,
) {
  const noun = sentenceCase(profile.labels.experience);
  const restore = useMutation({
    ...ranking.updateExperience.mutationOptions(),
    onSuccess: () => {
      toast.success(`${noun} restored`);
    },
  });
  return useMutation({
    ...ranking.updateExperience.mutationOptions(),
    onSuccess: ({ id }) => {
      toast.success(`${noun} removed`, {
        action: {
          label: "Undo",
          onClick: () => restore.mutate({ experienceId: id, removed: false }),
        },
      });
      onRemoved?.();
    },
  });
}
