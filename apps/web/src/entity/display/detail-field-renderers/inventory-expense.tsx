import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  expenseShortcode,
  inventoryShortcode,
  ledgerPartyShortcode,
  productShortcode,
} from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { expenseCaptureRequest } from "~/entity/editing/editor-requests";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { entityListFor } from "~/entity/entity-list";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCurrency } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { ExpenseIcon } from "~/ui/icons/expense.gen";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Overlay } from "~/ui/surfaces/overlay";
import { Stack } from "~/ui/surfaces/stack";

export function InventoryExpenseActions({
  record,
}: {
  record: DetailRecordOf<"inventory">;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const inventoryEntryId = inventoryShortcode.parse(record.id);
  const productId = productShortcode.parse(record.product.id);
  const context = useQuery(
    expense.inventoryOwnershipContext.queryOptions({ inventoryEntryId }),
  );
  const expenses = useQuery(
    entityListFor("expense").queryOptions({
      filters: { productId },
      pagination: { pageIndex: 0, pageSize: 100 },
    }),
  );
  const confirm = useActionMutation({
    mutationFn: expense.confirmInventoryBeneficiary.mutationOptions,
    success: "Expense beneficiary saved",
  });
  const expenseItems = expenses.data?.items;
  const expenseOptions = useMemo<PickerOption[]>(
    () =>
      (expenseItems ?? []).map((item) => ({
        value: item.id,
        label: item.name,
        detail: [
          item.date,
          item.cost == null ? null : formatCurrency(item.cost),
        ]
          .filter(Boolean)
          .join(" · "),
      })),
    [expenseItems],
  );
  const owner = context.data?.effectiveOwnership.effectiveOwner;
  return (
    <div className="space-y-2 border-t pt-3">
      <p className="text-sm">
        Record a purchase or sale with the existing expense form. Use a negative
        cost for sale proceeds; inventory removal remains a separate action.
      </p>
      {owner ? (
        <p className="text-xs text-muted-foreground">
          Suggested beneficiary: {owner.name}. This does not assign a funder.
        </p>
      ) : null}
      <DetailAction>
        <InventoryRecordExpenseAction record={record} />
      </DetailAction>
      {owner && expenses.data?.items.length ? (
        <div className="flex flex-wrap items-center gap-2">
          <Picker
            className="w-72"
            label="Existing expense to attribute"
            placeholder="Choose existing expense"
            options={expenseOptions}
            value={selected}
            onValueChange={setSelected}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!selected || confirm.isPending}
            onClick={() => {
              if (!context.data) return;
              confirm.mutate({
                inventoryEntryId,
                expenseId: expenseShortcode.parse(selected),
                evidenceFingerprint:
                  context.data.effectiveOwnership.evidenceFingerprint,
              });
            }}
          >
            Confirm {owner.name} as beneficiary
          </Button>
        </div>
      ) : null}
      {context.error ? (
        <ErrorDisplay
          error={context.error}
          title="ownership evidence"
          onRetry={() => void context.refetch()}
        />
      ) : null}
    </div>
  );
}

export function InventoryRecordExpenseAction({
  record,
}: {
  record: DetailRecordOf<"inventory">;
}) {
  const [open, setOpen] = useState(false);
  const [proceedWithoutContext, setProceedWithoutContext] = useState(false);
  const inventoryEntryId = inventoryShortcode.parse(record.id);
  const productId = productShortcode.parse(record.product.id);
  const context = useQuery({
    ...expense.inventoryOwnershipContext.queryOptions({ inventoryEntryId }),
    enabled: open,
  });
  const fallbackBeneficiaries = useMemo(() => {
    const owner = fieldValueOf(record.fields.ownerLedgerPartyId);
    const parsed = ledgerPartyShortcode.safeParse(owner);
    return parsed.success ? [{ partyId: parsed.data, weight: 1 }] : [];
  }, [record.fields.ownerLedgerPartyId]);
  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) setProceedWithoutContext(false);
  };
  const readyForEditor =
    open && (context.data !== undefined || proceedWithoutContext);
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <ExpenseIcon />
        Record expense
      </Button>
      {open && !readyForEditor ? (
        <Overlay
          finalFocus={false}
          open={open}
          onOpenChange={handleOpenChange}
          title="Record expense"
        >
          {context.isError ? (
            <Stack gap="sm">
              <ErrorDisplay
                error={context.error}
                title="ownership evidence"
                onRetry={() => void context.refetch()}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="self-start"
                onClick={() => setProceedWithoutContext(true)}
              >
                Continue anyway
              </Button>
            </Stack>
          ) : (
            <output className="text-sm text-muted-foreground">
              Loading ownership details…
            </output>
          )}
        </Overlay>
      ) : null}
      <EntityEditDialog
        open={readyForEditor}
        onOpenChange={handleOpenChange}
        request={expenseCaptureRequest({
          productId,
          beneficiaries:
            context.data?.suggestedBeneficiaries ?? fallbackBeneficiaries,
        })}
      />
    </>
  );
}
