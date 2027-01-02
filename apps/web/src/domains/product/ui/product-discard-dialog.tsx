import type { DecisionStep } from "@cubby/schemas/decision-step";
import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  InventoryShortcode,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
/**
 * ProductDiscardDialog — record that units were thrown away or written off.
 *
 * The exact mirror of ReceiveExpenseDialog, and it branches on entry count for
 * the same reason: what the operator has to decide depends entirely on how many
 * shelves the product sits on, and that decision belongs somewhere visible
 * rather than inside a server-side guess.
 *
 * The inventory checkbox is the one thing worth reading twice. Inventory never
 * auto-decrements is a binding tenet, and clearing the shelf here does not
 * breach it: nothing happens as a side effect of recording money. This is an
 * explicit instruction, on a dialog naming the entry and the count, that the
 * operator can decline. Doing it in the same transaction as the ledger row is
 * the point — otherwise expected and actual diverge in the gap between two
 * writes, which is precisely the drift the Variance column exists to catch.
 */
import { countLabel } from "@cubby/schemas/values/pluralize";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import { type FC, useEffect, useId, useMemo } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";

import { DiscardLineFields } from "~/domains/inventory/ui/discard-line-fields";
import { discardNeedsShelfChoice } from "~/domains/product/discard-shelf-choice";
import { PickerField } from "~/entity/forms/picker-field";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { householdLocalDate } from "~/lib/household-date";
import { DecisionSteps } from "~/ui/domain/decision-steps";
import { NullableNumericField } from "~/ui/forms/form-utils";
import { Alert } from "~/ui/primitives/alert";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

type ProductListItem = EntityFieldEnvelopeRead<"product", "list">;

const formSchema = z.object({
  quantity: z.number().positive(),
  date: z.string().nullable(),
  reason: z.string(),
  adjustInventory: z.boolean(),
  /** "" means unpicked — the server never guesses which shelf. */
  inventoryEntryId: z.string(),
});

type DiscardValues = z.infer<typeof formSchema>;

/**
 * Structural on purpose, so one dialog serves both the detail page and the
 * products list — `productWithFoodOut.inventoryEntry` and
 * `productListItemOut.inventoryEntry` both satisfy it.
 */
interface ProductDiscardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  product: Pick<ProductListItem, "id" | "name" | "inventoryEntry">;
  /**
   * Pre-select the shelf being discarded from, for callers that opened this
   * from a specific inventory row. Seeds the form's defaults, so a caller that
   * reuses one mounted dialog across rows must key the element by the same id
   * (`key={entryId}`) to remount it for the next row.
   *
   * This does not weaken "the server never guesses which shelf" — the value
   * comes from a row the operator clicked, and they can still change it.
   */
  defaultInventoryEntryId?: InventoryShortcode;
  /**
   * Units to prefill, for a caller that knows how many the ledger says are
   * outstanding (the shelf triage discards what it cannot find, not one unit).
   * Seeds the form like `defaultInventoryEntryId`, and a shelf entry still caps
   * it, so a part-used shelf never proposes binning more than it holds.
   */
  defaultQuantity?: number;
  /** Called once the discard is recorded — not on cancel. */
  onComplete?: () => void | Promise<void>;
}

/**
 * The server's advisory answer for the current inputs: the warning (this
 * removes the shelf row rather than reducing it, removes more than it holds, or
 * leaves a row claiming stock that was just written off) and the default
 * quantity. Warnings, not blocks: see `describeDiscard`. Whether a shelf choice
 * is owed is computed locally from the shelves and enforced by the server, so a
 * slow or failed preview never blocks the discard, and a previous answer is
 * never shown as the current one.
 */
function useDiscardPreview(input: {
  open: boolean;
  productId: ProductShortcode;
  quantity: number | null;
  adjustInventory: boolean;
  inventoryEntryId: string;
  requestedQuantity?: number;
}) {
  const parsedQuantity = z.number().positive().safeParse(input.quantity);
  const { data: preview } = useQuery({
    ...productOperations.discardPreview.queryOptions({
      productId: input.productId,
      quantity: parsedQuantity.success ? parsedQuantity.data : null,
      adjustInventory: input.adjustInventory,
      requestedQuantity: input.requestedQuantity ?? null,
      inventoryEntryId: input.inventoryEntryId
        ? parseShortcodeFor("inventory", input.inventoryEntryId)
        : null,
    }),
    enabled: input.open,
  });
  return {
    selectedEntry: preview?.selectedShelf ?? null,
    warning: preview?.warning ?? null,
    defaultQuantity: preview?.defaultQuantity ?? null,
  };
}

function discardActionLabel(
  quantity: number,
  measured: boolean,
  quantityUnit: string | null,
) {
  if (quantity <= 0) return "Discard product";
  return measured
    ? `Discard ${quantity} ${quantityUnit}`
    : `Discard ${countLabel(quantity, "unit", { formatted: true })}`;
}

export const ProductDiscardDialog: FC<ProductDiscardDialogProps> = ({
  open,
  onOpenChange,
  product,
  defaultInventoryEntryId,
  defaultQuantity,
  onComplete,
}) => {
  const adjustInventoryId = useId();
  const entries = product.inventoryEntry;
  const soleEntry = entries.length === 1 ? entries[0] : undefined;

  const form = useForm<DiscardValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      // The server caps the caller's requested default at the selected shelf
      // (see the effect below); this is only the first paint.
      quantity: defaultQuantity ?? 1,
      date: householdLocalDate(),
      reason: "",
      adjustInventory: entries.length > 0,
      inventoryEntryId: defaultInventoryEntryId ?? soleEntry?.id ?? "",
    },
  });

  const close = (nextOpen: boolean) => {
    if (!nextOpen) form.reset();
    onOpenChange(nextOpen);
  };

  const entryOptions = useMemo(
    () =>
      entries.map((entry) => {
        const amount = fieldValueOf(entry.fields.amount);
        return {
          value: entry.id,
          unit: amount?.unit ?? null,
          label: amount
            ? `${entry.location.name} — ${amount.value} ${amount.unit}`
            : entry.location.name,
        };
      }),
    [entries],
  );

  const [adjustInventory, inventoryEntryId, quantity] = useWatch({
    control: form.control,
    name: ["adjustInventory", "inventoryEntryId", "quantity"],
  });
  const {
    selectedEntry,
    warning,
    defaultQuantity: serverDefaultQuantity,
  } = useDiscardPreview({
    open,
    productId: product.id,
    quantity,
    adjustInventory,
    inventoryEntryId,
    requestedQuantity: defaultQuantity,
  });

  const units = entryOptions.map(({ unit }) => unit);
  const mixedUnits = discardNeedsShelfChoice(units, false);
  const needsEntryChoice =
    !inventoryEntryId && discardNeedsShelfChoice(units, adjustInventory);
  const quantityUnit =
    entryOptions.find(({ value }) => value === inventoryEntryId)?.unit ??
    (mixedUnits ? null : (units[0] ?? null));
  const measured = quantityUnit !== null && quantityUnit !== "each";
  const discard = useActionMutation({
    mutationFn: productOperations.discard.mutationOptions,
    success: (result) =>
      `Discarded ${Math.abs(result.storedQuantity)} ${measured ? `${quantityUnit} of` : "×"} ${product.name}${
        result.inventory?.removed ? " — shelf entry removed" : ""
      }`,
    onSuccess: async () => {
      await onComplete?.();
      close(false);
    },
  });

  const quantityDirty = form.formState.dirtyFields.quantity === true;
  useEffect(() => {
    if (serverDefaultQuantity !== null && !quantityDirty) {
      form.setValue("quantity", serverDefaultQuantity);
    }
  }, [serverDefaultQuantity, quantityDirty, form]);

  const submit = form.handleSubmit(async (values) => {
    await discard.mutateAsync({
      productId: product.id,
      quantity: values.quantity,
      date: values.date,
      reason: values.reason.trim() || null,
      adjustInventory: values.adjustInventory,
      inventoryEntryId: values.inventoryEntryId
        ? parseShortcodeFor("inventory", values.inventoryEntryId)
        : null,
    });
  });

  const discardLabel = discardActionLabel(quantity, measured, quantityUnit);

  return (
    <Overlay
      open={open}
      onOpenChange={close}
      title="Discard"
      description={`Record that units of "${product.name}" were thrown away, broken, or given away. Logs a $0 expense with a negative quantity — no vendor, no order.`}
      primary={{
        label: discardLabel,
        variant: "destructive",
        pending: discard.isPending,
        disabled: needsEntryChoice,
        onClick: submit,
      }}
    >
      <Stack gap="md">
        <DecisionSteps
          aria-label="Discard decisions"
          steps={
            [
              {
                key: "discard",
                label: "What left?",
                status: quantity > 0 ? "done" : "needs_input",
                summary:
                  quantity > 0
                    ? measured
                      ? `${quantity} ${quantityUnit}`
                      : countLabel(quantity, "unit")
                    : null,
                action: "remove",
                blockedReason: null,
              },
              {
                key: "inventory",
                label: "Adjust the shelf?",
                status:
                  entries.length === 0
                    ? "not_needed"
                    : needsEntryChoice
                      ? "needs_input"
                      : "done",
                summary:
                  entries.length === 0
                    ? "No stocked units"
                    : adjustInventory
                      ? (entryOptions.find(
                          (entry) => entry.value === inventoryEntryId,
                        )?.label ?? "Choose a shelf")
                      : "Leave the count unchanged",
                action: adjustInventory && entries.length > 0 ? "change" : null,
                blockedReason: null,
              },
            ] satisfies DecisionStep[]
          }
          renderBody={(step) =>
            step.key === "discard" ? (
              <Stack gap="md">
                <NullableNumericField
                  form={form}
                  name="quantity"
                  label={
                    measured
                      ? `Amount discarded (${quantityUnit})`
                      : "Units discarded"
                  }
                  placeholder="1"
                  fraction
                />
                <DiscardLineFields form={form} />
              </Stack>
            ) : entries.length === 0 ? (
              <Description>
                Not stocked anywhere, so there is nothing to take off a shelf —
                this just records the exit in the ledger.
              </Description>
            ) : (
              <Stack gap="sm">
                <Controller
                  control={form.control}
                  name="adjustInventory"
                  render={({ field }) => (
                    <Row gap="sm" align="center">
                      <Checkbox
                        id={adjustInventoryId}
                        checked={field.value}
                        onCheckedChange={(checked) => field.onChange(checked)}
                      />
                      <label htmlFor={adjustInventoryId} className="text-sm">
                        Also take these units off the shelf
                      </label>
                    </Row>
                  )}
                />
                {adjustInventory && selectedEntry ? (
                  <Description>
                    Removing from {selectedEntry.location.name}, which currently
                    holds {selectedEntry.amount.value}{" "}
                    {selectedEntry.amount.unit}.
                  </Description>
                ) : null}
                {entries.length > 1 && (adjustInventory || mixedUnits) ? (
                  <PickerField
                    store="option"
                    form={form}
                    name="inventoryEntryId"
                    label={adjustInventory ? "Take from" : "Use unit from"}
                    options={entryOptions}
                    placeholder="Pick a shelf…"
                  />
                ) : null}
              </Stack>
            )
          }
        />
        {warning ? (
          <Alert
            variant={warning.tone === "destructive" ? "destructive" : "warning"}
          >
            {warning.message}
          </Alert>
        ) : null}
      </Stack>
    </Overlay>
  );
};
