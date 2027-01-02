import type { NoPaymentFoundScope } from "@cubby/schemas/no-payment-found";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { purchase } from "~/integrations/tanstack-query/generated/domains/purchase.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { QueryError } from "~/ui/primitives/error-display";

export function SpendingPaymentSummary({
  scope,
  visible,
}: {
  scope: NoPaymentFoundScope;
  visible: boolean;
}) {
  const query = useQuery(purchase.noPaymentFound.queryOptions(scope));
  if (!visible) return null;
  if (query.isError)
    return <QueryError query={query} title="payment summary" />;
  if (!query.data) return null;
  const { count, totalCents } = query.data;

  return (
    <p className="my-0 text-sm text-muted-foreground">
      {count === 0 ? (
        "All orders matched to a payment"
      ) : (
        <Link
          to="/purchases/no-payment-found"
          search={scope}
          className="inline-flex min-h-11 items-center rounded-sm text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring md:min-h-7"
        >
          {formatCurrency(totalCents / 100, 2, { fixedCents: true })} from{" "}
          {formatCount(count)} {count === 1 ? "order" : "orders"} with no
          payment found
        </Link>
      )}
    </p>
  );
}
