import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  FinancialBookingCorrectionInput,
  FinancialBookingCorrectionPreview,
} from "@cubby/schemas/financial-booking";
import type { ShortcodeFor } from "@cubby/schemas/identifiers";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { SpendingCategoryLabel } from "~/entity/presentation/spending-category-label";
import { financialTransaction } from "~/integrations/tanstack-query/generated/domains/financialTransaction.gen";
import { formatCurrency } from "~/lib/number-format";
import type { ComboboxItem } from "~/ui/combobox/combobox-types";
import { Picker } from "~/ui/combobox/picker";
import type { PickerOption } from "~/ui/combobox/picker-option";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";

const CONVERT_TO_TRANSFER_OPTION: PickerOption = {
  value: "convert_to_transfer",
  label: "Convert booked spending to transfer evidence",
};
const OUTFLOW_CORRECTION_OPTIONS: readonly PickerOption[] = [
  CONVERT_TO_TRANSFER_OPTION,
];
const CREDIT_CORRECTION_OPTIONS: readonly PickerOption[] = [
  {
    value: "attach_reimbursement",
    label: "Attach reimbursement to original purchase",
  },
  CONVERT_TO_TRANSFER_OPTION,
];

export function FinancialBookingCorrectionReview({
  transaction,
}: {
  transaction: FinancialTransactionOut;
}) {
  const effectiveTransactionCoverage = fieldValueOf(
    transaction.fields.coverage,
  );

  const [kind, setKind] = useState<
    "attach_reimbursement" | "convert_to_transfer"
  >(transaction.amount < 0 ? "attach_reimbursement" : "convert_to_transfer");
  const [purchase, setPurchase] = useState<ComboboxItem<
    ShortcodeFor<"purchase">
  > | null>(null);
  const [transfer, setTransfer] = useState<ComboboxItem<
    ShortcodeFor<"ledgerTransfer">
  > | null>(null);
  const [review, setReview] =
    useState<FinancialBookingCorrectionPreview | null>(null);
  const preview = useMutation({
    mutationFn: (input: FinancialBookingCorrectionInput) =>
      financialTransaction.previewBookingCorrection.call(input),
  });
  const commit = useMutation(
    financialTransaction.commitBookingCorrection.mutationOptions(),
  );
  if (
    effectiveTransactionCoverage?.booking !== "recorded" ||
    transaction.ledgerTransferId
  )
    return null;
  const busy = preview.isPending || commit.isPending;
  return (
    <Stack gap="sm">
      <Picker
        mode="choose"
        label="Booking correction"
        options={
          transaction.amount < 0
            ? CREDIT_CORRECTION_OPTIONS
            : OUTFLOW_CORRECTION_OPTIONS
        }
        value={kind}
        onValueChange={(next) => {
          setKind(
            next === "attach_reimbursement"
              ? "attach_reimbursement"
              : "convert_to_transfer",
          );
          setReview(null);
        }}
        disabled={busy}
      />
      {kind === "attach_reimbursement" ? (
        <EntityReferencePicker
          entity="purchase"
          label="Original purchase"
          value={purchase}
          setValue={(item) => {
            setPurchase(item);
            setReview(null);
          }}
          placeholder="Choose original purchase"
          disabled={busy}
        />
      ) : (
        <EntityReferencePicker
          entity="ledgerTransfer"
          label="Transfer"
          value={transfer}
          setValue={(item) => {
            setTransfer(item);
            setReview(null);
          }}
          placeholder="Choose recorded transfer"
          disabled={busy}
        />
      )}
      {preview.error || commit.error ? (
        <ErrorDisplay
          error={preview.error ?? commit.error}
          live={commit.error ? "alert" : "status"}
        />
      ) : null}
      {review ? (
        <Stack gap="tight">
          <p className="text-sm">
            {review.action.kind === "convert_to_transfer"
              ? "Retire these booked Expenses and attach their bank evidence to"
              : "Move these reimbursement Expenses and their bank evidence to"}{" "}
            {review.targetName}.
          </p>
          {review.action.kind === "attach_reimbursement" ? (
            <p className="text-xs text-muted-foreground">
              <span className="inline-flex flex-wrap items-center gap-1 align-middle">
                Inherit category:{" "}
                <SpendingCategoryLabel
                  id={review.categoryId}
                  name={review.categoryName}
                  emoji={review.categoryEmoji}
                />
              </span>{" "}
              · Purchase project default: {review.projectName ?? "None"} ·
              Purchase trade default: {review.trade ?? "None"}. Existing Expense
              project and trade overrides stay recorded.
            </p>
          ) : null}
          {review.lines.map((line) => (
            <p key={line.expenseId} className="text-sm">
              {line.title} · {formatCurrency(line.amount)}
              {line.notes ? ` · ${line.notes}` : ""}
            </p>
          ))}
          <Row gap="sm">
            <Button
              disabled={busy}
              onClick={() =>
                commit.mutate(review, { onSuccess: () => setReview(null) })
              }
            >
              {commit.isPending ? "Applying…" : "Apply reviewed correction"}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setReview(null)}
            >
              Back
            </Button>
          </Row>
        </Stack>
      ) : (
        <Button
          variant="outline"
          disabled={
            busy || (kind === "attach_reimbursement" ? !purchase : !transfer)
          }
          onClick={() => {
            const action =
              kind === "attach_reimbursement" && purchase
                ? {
                    kind: "attach_reimbursement" as const,
                    purchaseId: purchase.id,
                  }
                : kind === "convert_to_transfer" && transfer
                  ? {
                      kind: "convert_to_transfer" as const,
                      transferId: transfer.id,
                    }
                  : null;
            if (action)
              preview.mutate(
                { transactionId: transaction.id, action },
                { onSuccess: setReview },
              );
          }}
        >
          {preview.isPending ? "Preparing…" : "Review booking correction"}
        </Button>
      )}
    </Stack>
  );
}

type FinancialTransactionOut = DetailRecordOf<"financialTransaction">;
