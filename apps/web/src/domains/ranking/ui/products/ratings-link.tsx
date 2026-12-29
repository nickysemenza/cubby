import type {
  ProductCategoryShortcode,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import { Link } from "@tanstack/react-router";

import type { DetailHeaderAction } from "~/entity/entity-detail/detail-slots";
import { RankingsIcon } from "~/ui/icons/rankings.gen";
import { Button } from "~/ui/primitives/button";

import { productRankings } from "./product-experience-queries";

/** From a Product or its category to what the household thinks of it. */
export function RatingsLink({
  categoryId,
  productId,
}: {
  categoryId: ProductCategoryShortcode;
  productId?: ProductShortcode;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      nativeButton={false}
      render={
        <Link
          to="/rankings"
          search={productRankings({ categoryId }, { product: productId })}
        />
      }
    >
      <RankingsIcon aria-hidden />
      Ratings
    </Button>
  );
}

export const CategoryRatingsAction: DetailHeaderAction<"productCategory"> = ({
  record,
}) => (record.groupOnly ? null : <RatingsLink categoryId={record.id} />);
