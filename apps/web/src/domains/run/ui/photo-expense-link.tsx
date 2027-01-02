import type { PhotoGroupProposal } from "@cubby/schemas/photo-import-run";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { photoImport } from "~/integrations/tanstack-query/generated/domains/photoImport.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";

/** Links an applied photo group's Product to an existing unlinked Expense after a reviewed reconciliation preview. */
export function ExpenseLinkReview({
  runId,
  proposal,
}: {
  runId: string;
  proposal: PhotoGroupProposal;
}) {
  const [search, setSearch] = useState("");
  const queryClient = useQueryClient();
  const lines = useQuery(
    photoImport.linkableExpenses.queryOptions({
      runId,
      groupKey: proposal.groupKey,
      search,
    }),
  );
  const preview = useMutation({
    mutationFn: (
      input: Parameters<typeof purchaseImport.prepareReconciliation.call>[0],
    ) => purchaseImport.prepareReconciliation.call(input),
    onError: (error) => showErrorToast(error),
  });
  const review = preview.data;
  const link = useMutation({
    ...purchaseImport.commitAcceptedReconciliation.mutationOptions(),
    onSuccess: () => {
      preview.reset();
      toast.success("Existing Expense linked to Product");
      void invalidateOperationTags(queryClient, ripple.runOnly);
    },
    onError: (error) => showErrorToast(error),
  });
  return (
    <section aria-label="Unlinked purchase lines">
      <Description size="2xs">
        Attach an existing Expense to this Product · cost and quantity stay
        unchanged
      </Description>
      <Input
        aria-label="Search unlinked purchase lines"
        placeholder="Search unlinked purchase lines"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        className="mt-2 max-w-md"
      />
      {lines.isPending ? (
        <StatusText tone="muted">Searching eligible lines…</StatusText>
      ) : lines.isError ? (
        <QueryError query={lines} title="linkable expenses" />
      ) : lines.data.lines.length ? (
        <div className="mt-2 divide-y divide-border border-y border-border">
          {lines.data.lines.map((line) => (
            <div
              key={line.expenseId}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
            >
              <div className="min-w-0 grow basis-48">
                <p className="font-medium">
                  <EntityRefLink
                    entity="expense"
                    data={{ id: line.expenseId, name: line.name }}
                  />
                </p>
                <p className="text-muted-foreground">
                  {line.date ? <DateDisplay start={line.date} /> : "Undated"} ·{" "}
                  {line.cost == null
                    ? "Cost unknown"
                    : formatCurrency(line.cost)}{" "}
                  ·{" "}
                  {line.productQuantity == null
                    ? "Quantity unknown"
                    : countLabel(line.productQuantity, "unit", {
                        formatted: true,
                      })}{" "}
                  · expected quantity{" "}
                  {line.expectedQuantityDelta == null
                    ? "remains uncertain"
                    : line.expectedQuantityDelta < 0
                      ? `−${formatCount(Math.abs(line.expectedQuantityDelta))}`
                      : `${line.expectedQuantityDelta > 0 ? "+" : ""}${formatCount(line.expectedQuantityDelta)}`}
                  {line.purchaseId ? (
                    <>
                      {" "}
                      ·{" "}
                      <EntityRefLink
                        entity="purchase"
                        id={line.purchaseId}
                        name={line.purchaseLabel || "Purchase"}
                        bare
                      />
                    </>
                  ) : null}
                </p>
              </div>
              {line.acceptedSourceLines.length ? (
                line.acceptedSourceLines.map((source, index) => (
                  <Button
                    key={`${source.sourceOrderId}:${source.lineIndex}`}
                    size="sm"
                    variant="outline"
                    disabled={preview.isPending || link.isPending}
                    onClick={() =>
                      preview.mutate({
                        sourceOrderId: source.sourceOrderId,
                        resolution: {
                          kind: "attach_only",
                          lines: [
                            {
                              lineIndex: source.lineIndex,
                              expenseId: line.expenseId,
                              productId: lines.data.productId,
                            },
                          ],
                        },
                      })
                    }
                  >
                    {line.acceptedSourceLines.length > 1
                      ? `Review source ${index + 1}`
                      : "Review this link"}
                  </Button>
                ))
              ) : (
                <span className="text-muted-foreground">
                  Needs an accepted order line
                </span>
              )}
            </div>
          ))}
        </div>
      ) : (
        <Description size="xs" className="mt-2">
          No eligible unlinked lines found. Search by a name or label phrase.
        </Description>
      )}
      {review && "sourceOrderId" in review ? (
        <div
          className="mt-3 space-y-2 border-t border-border pt-3"
          aria-label="Reviewed Expense association"
        >
          <p>
            Reviewed spending:{" "}
            {review.spend.before === null
              ? "unknown"
              : formatCurrency(review.spend.before)}{" "}
            →{" "}
            {review.spend.after === null
              ? "unknown"
              : formatCurrency(review.spend.after)}
            . No stock is received.
          </p>
          <ul>
            {review.originalAttributions.map((attribution) => (
              <li
                key={`${attribution.role}:${attribution.partyId ?? "unattributed"}`}
              >
                <RecordPillHost host="prose">
                  {attribution.role}:{" "}
                  {attribution.partyId ? (
                    <EntityRefLink
                      entity="ledgerParty"
                      id={attribution.partyId}
                    />
                  ) : (
                    "Unattributed"
                  )}{" "}
                  · {formatCurrency(attribution.amount)}
                </RecordPillHost>
              </li>
            ))}
          </ul>
          <p>
            {review.payments.length} payment evidence rows ·{" "}
            {review.allocations.length} statement allocations preserved.
          </p>
          <Row>
            <Button
              disabled={link.isPending}
              onClick={() =>
                link.mutate({
                  sourceOrderId: review.sourceOrderId,
                  resolution: review.resolution,
                })
              }
            >
              Confirm reviewed link
            </Button>
            <Button variant="outline" onClick={() => preview.reset()}>
              Cancel
            </Button>
          </Row>
        </div>
      ) : null}
    </section>
  );
}
