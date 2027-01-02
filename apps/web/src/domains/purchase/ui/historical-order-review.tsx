import type { SourceOrderReconciliationResolution } from "@cubby/schemas/purchase-import";
import { humanize } from "@cubby/schemas/values/text-case";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Picker } from "~/entity/picker/picker";
import {
  WorkActionDialogTrigger,
  type WorkActionProps,
} from "~/entity/work-queue/work-actions";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { formatCurrency } from "~/lib/number-format";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

type ExpenseId = Extract<
  SourceOrderReconciliationResolution,
  { kind: "replace_lines" }
>["expenseIds"][number];
const money = (amount: number | null) =>
  amount === null ? "Unknown" : formatCurrency(amount);

/* oxlint-disable react/no-array-index-key -- Printed line and payment positions identify occurrences within the immutable reviewed roster, including identical copies. */
function OrderReview({ id, close }: { id: string; close: () => void }) {
  const details = useQuery(
    purchaseImport.historicalReconciliation.queryOptions({ id }),
  );
  const preview = useMutation(
    purchaseImport.prepareReconciliation.mutationOptions(),
  );
  const resolve = useMutation(
    purchaseImport.reviewImportEvidence.mutationOptions(),
  );
  const [bindings, setBindings] = useState<Partial<Record<number, ExpenseId>>>(
    {},
  );
  const [selected, setSelected] = useState<ExpenseId[]>([]);
  const data = details.data;
  const recordedExpenses = data?.expenses.map((row, index) => ({
    ...row,
    label: `${index + 1}. ${row.title} · ${money(row.amount)}`,
  }));
  const pending = preview.isPending || resolve.isPending;
  const review = preview.data;
  const readError = details.error ?? preview.error;
  return (
    <Overlay
      open
      onOpenChange={(open) => !open && close()}
      title="Review order lines"
      size="lg"
      cancelLabel="Close"
    >
      {resolve.error ? (
        <ActionFailureNotice error={resolve.error} />
      ) : readError ? (
        <InlineLoadFailure
          title={details.error ? "order lines" : "replacement preview"}
          error={readError}
          onRetry={details.error ? () => void details.refetch() : undefined}
        />
      ) : null}
      {details.isPending ? <LoadingLine label="Loading order lines…" /> : null}
      {data && recordedExpenses && (
        <Stack gap="md">
          <fieldset disabled={pending} className="space-y-2">
            <legend className="text-sm font-medium text-foreground-strong">
              Recorded Expenses to replace
            </legend>
            {recordedExpenses.map((row) => (
              <Row key={row.id} align="center" gap="sm" wrap>
                <label className="inline-flex min-h-9 cursor-pointer items-center gap-2 text-sm pointer-coarse:min-h-11">
                  <Checkbox
                    checked={selected.includes(row.id)}
                    onCheckedChange={(checked) => {
                      const isChecked = Boolean(checked);
                      preview.reset();
                      setSelected(
                        isChecked
                          ? [...selected, row.id]
                          : selected.filter((itemId) => itemId !== row.id),
                      );
                      if (!isChecked)
                        setBindings(
                          Object.fromEntries(
                            Object.entries(bindings).filter(
                              ([, itemId]) => itemId !== row.id,
                            ),
                          ),
                        );
                    }}
                  />
                  <span>{row.label}</span>
                </label>
                <RecordPillHost host="prose">
                  <EntityRefLink entity="expense" id={row.id} />
                  {row.productId ? (
                    <EntityRefLink entity="product" id={row.productId} />
                  ) : null}
                </RecordPillHost>
              </Row>
            ))}
          </fieldset>
          <fieldset disabled={pending} className="space-y-3">
            <legend className="text-sm font-medium text-foreground-strong">
              Printed lines and their recorded Expense context
            </legend>
            {/* Printed positions are immutable identities within this preparation. */}
            {data.lines.map((line, index) => (
              <Stack
                key={`${data.fingerprint}-line-${index}`}
                gap="tight"
                className="text-sm"
              >
                <div className="text-foreground">
                  {line.title} · {money(line.amount)} ·{" "}
                  {humanize(line.lineKind)}
                </div>
                <Picker
                  mode="choose"
                  label={`Recorded Expense for printed line ${index + 1}`}
                  placeholder="Choose Expense"
                  value={bindings[index] ?? ""}
                  onValueChange={(value) => {
                    preview.reset();
                    setBindings({
                      ...bindings,
                      [index]: data.expenses.find((row) => row.id === value)
                        ?.id,
                    });
                  }}
                  options={recordedExpenses
                    .filter((row) => selected.includes(row.id))
                    .map((row) => ({
                      value: row.id,
                      label: row.label,
                    }))}
                />
              </Stack>
            ))}
          </fieldset>
          <Row gap="sm" wrap>
            <Button
              variant="outline"
              disabled={pending}
              onClick={() =>
                resolve.mutate(
                  {
                    id,
                    action: "dismiss",
                    reviewedFingerprint: data.fingerprint,
                  },
                  { onSuccess: close },
                )
              }
            >
              Keep recorded lines
            </Button>
            <Button
              variant="secondary"
              disabled={pending || !data.lines.every((_, i) => bindings[i])}
              onClick={() =>
                preview.mutate({
                  id,
                  resolution: {
                    kind: "replace_lines",
                    expenseIds: selected,
                    lines: data.lines.map((line, lineIndex) => {
                      const expense = data.expenses.find(
                        (row) => row.id === bindings[lineIndex],
                      );
                      return {
                        lineIndex,
                        expenseId: expense?.id ?? null,
                        productId:
                          line.lineKind === "principal"
                            ? (expense?.productId ?? null)
                            : null,
                      };
                    }),
                  },
                })
              }
            >
              Preview replacement
            </Button>
          </Row>
          {review?.resolution.kind === "replace_lines" &&
            (() => {
              const replacement = review.resolution;
              return (
                <section className="space-y-2 border-t border-border pt-4 text-sm">
                  <p className="font-medium text-foreground-strong">
                    Recorded spend {money(review.spend.before)} →{" "}
                    {money(review.spend.after)}
                  </p>
                  {review.resolution.lines.map((binding) => (
                    <p key={binding.lineIndex}>
                      <RecordPillHost host="prose">
                        {data.lines[binding.lineIndex]?.title}
                        {binding.expenseId ? (
                          <>
                            {" · "}
                            <EntityRefLink
                              entity="expense"
                              id={binding.expenseId}
                            />
                          </>
                        ) : null}
                        {" · "}
                        {binding.productId ? (
                          <EntityRefLink
                            entity="product"
                            id={binding.productId}
                          />
                        ) : (
                          "No Product"
                        )}
                      </RecordPillHost>
                    </p>
                  ))}
                  {review.classificationChanges?.map((change) => (
                    <p key={change}>{change}</p>
                  ))}
                  {review.originalAttributions.map((share) => (
                    <p
                      key={`${share.expenseId}-${share.role}-${share.partyId}`}
                    >
                      <RecordPillHost host="prose">
                        Recorded{" "}
                        <EntityRefLink entity="expense" id={share.expenseId} />{" "}
                        · {humanize(share.role)} ·{" "}
                        {share.partyId ? (
                          <EntityRefLink
                            entity="ledgerParty"
                            id={share.partyId}
                          />
                        ) : (
                          "Unattributed"
                        )}{" "}
                        · {money(share.amount)}
                      </RecordPillHost>
                    </p>
                  ))}
                  {review.payments.map((payment, index) => (
                    <p key={`${data.fingerprint}-recorded-payment-${index}`}>
                      Recorded payment · {payment.tender ?? "Unknown tender"} ·{" "}
                      {money(payment.amount)}
                    </p>
                  ))}
                  {review.proposedPayments.map((payment, index) => (
                    <p key={`${data.fingerprint}-printed-payment-${index}`}>
                      Printed payment · {payment.tender ?? "Unknown tender"} ·{" "}
                      {money(payment.amount)}
                    </p>
                  ))}
                  {review.attributions.map((share) => (
                    <p
                      key={`${share.lineIndex}-${share.role}-${share.partyId}`}
                    >
                      <RecordPillHost host="prose">
                        Line {share.lineIndex + 1} · {humanize(share.role)} ·{" "}
                        {share.partyId ? (
                          <EntityRefLink
                            entity="ledgerParty"
                            id={share.partyId}
                          />
                        ) : (
                          "Unattributed"
                        )}{" "}
                        · {money(share.amount)}
                      </RecordPillHost>
                    </p>
                  ))}
                  <p>Statement allocations {money(review.allocationTotal)}</p>
                  <Row gap="sm" wrap className="pt-1">
                    <Button
                      variant="default"
                      disabled={pending}
                      onClick={() =>
                        resolve.mutate(
                          {
                            id,
                            action: "apply",
                            reviewedReplacement: replacement,
                            reviewedFingerprint: review.reviewedFingerprint,
                          },
                          { onSuccess: close },
                        )
                      }
                    >
                      Apply reviewed replacement
                    </Button>
                  </Row>
                </section>
              );
            })()}
        </Stack>
      )}
    </Overlay>
  );
}
export function HistoricalOrderReviewAction({
  action,
  target,
}: WorkActionProps) {
  if (target.scope !== "item" || !target.row.key.startsWith("import-evidence:"))
    return null;
  const id = target.row.key.slice("import-evidence:".length);
  return (
    <WorkActionDialogTrigger action={action}>
      {(close) => <OrderReview id={id} close={close} />}
    </WorkActionDialogTrigger>
  );
}
