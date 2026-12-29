import { inventoryShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
/**
 * BulkDiscardInventoryDialog — write off units from a selection of shelf rows.
 *
 * The inventory-side counterpart to `ProductDiscardDialog`, and deliberately
 * the simpler of the two. That one starts from a product, so it has to fetch
 * every shelf the product sits on and make the operator pick one; a selection
 * of inventory rows has already answered that per row, which is why bulk
 * discard is only offered where the rows ARE entries.
 *
 * Two things it must do that a confirmation dialog does not:
 *
 *  - **List the lines it will write, before writing them.** There is no undo in
 *    this repo, and a discard mints a permanent $0 ledger line per row. So
 *    every row states what it holds and what it becomes, through the shell's
 *    `effect` projection — including the rows that empty, which are removed
 *    from the shelf rather than reduced.
 *  - **Refuse more than the row holds.** `discardFromInventoryEntries` refuses
 *    it server-side (see the guard there for why bulk diverges from the
 *    permissive single-row path); this marks the row `blocked` so the refusal
 *    is visible before the request rather than as an error toast after it.
 *
 * Date and reason are shared because they describe the event; quantity is per
 * row because each row holds a different amount.
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation } from "@tanstack/react-query";
import { type FC, useEffect, useRef, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import type { InventoryDialogItem } from "~/domains/inventory/ui/dialog-item";
import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { householdLocalDate } from "~/lib/household-date";
import { wasm } from "~/lib/wasm";
import { QuantityInput } from "~/ui/forms/quantity-input";
import { BulkActionDialog } from "~/ui/surfaces/bulk-action-dialog";
import { Stack } from "~/ui/surfaces/stack";

import { DiscardLineFields } from "./discard-line-fields";

const formSchema = z.object({
  date: z.string().nullable(),
  reason: z.string(),
  quantities: z.record(inventoryShortcode, z.number().nullable()),
});

type DiscardValues = z.infer<typeof formSchema>;

interface BulkDiscardInventoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: InventoryDialogItem[];
  operation?: typeof inventory.bulkDiscard;
  /** Called after a successful discard — the caller clears its row selection. */
  onSuccess?: () => void;
}

/**
 * Keyed by entry rather than a `useFieldArray`: the shell owns the row list and
 * hands `renderItem` an item, not an index, so a lookup is what the projection
 * and the input both need.
 */
const defaultQuantities = (items: InventoryDialogItem[]) =>
  Object.fromEntries(
    // The whole row, not 1: a selection of shelf rows reads as "these are
    // gone". The single-product dialog prefills 1 for the opposite reason —
    // there the operator named a product, not a quantity.
    items.map((item) => [item.id, item.amount.value] as const),
  );

// Through `format_quantity`, the same way `QuantityInput` renders the field
// beside it: half a coil reads "1/2" in the input, and a projection that said
// "0.5" for the remainder would be the one place on the row that disagreed.
const amountLabel = (value: number, unit: string) =>
  `${wasm.format_quantity(value)} ${unit}`;

export const BulkDiscardInventoryDialog: FC<
  BulkDiscardInventoryDialogProps
> = ({
  open,
  onOpenChange,
  items,
  onSuccess,
  operation = inventory.bulkDiscard,
}) => {
  const [error, setError] = useState<string | null>(null);
  const [draftErrors, setDraftErrors] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const currentDraftErrors = useRef(draftErrors);
  const setDraftError = (id: string, message: string | null) => {
    const current = currentDraftErrors.current;
    if (current.has(id) === Boolean(message)) return;
    const next = new Set(current);
    if (message) next.add(id);
    else next.delete(id);
    currentDraftErrors.current = next;
    setDraftErrors(next);
  };
  const form = useForm<DiscardValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      date: householdLocalDate(),
      reason: "",
      quantities: defaultQuantities(items),
    },
  });

  // Reseed when the caller opens on a different selection. Keyed on the id list
  // rather than the array identity: the rows are resolved from live list data,
  // so an unrelated invalidation hands back a new array for the same selection
  // and would otherwise wipe in-progress quantity edits.
  //
  // The day is reseeded only on the closed-to-open edge: the list page can stay
  // mounted across household midnight, and a date edited while the dialog is
  // open must survive a selection change.
  const selectionKey = items.map((item) => item.id).join(",");
  const wasOpen = useRef(false);
  useEffect(() => {
    const opening = open && !wasOpen.current;
    wasOpen.current = open;
    if (!open) return;
    setError(null);
    const remaining = new Set(
      opening
        ? []
        : items
            .map(({ id }) => id)
            .filter((id) => currentDraftErrors.current.has(id)),
    );
    if (remaining.size !== currentDraftErrors.current.size) {
      currentDraftErrors.current = remaining;
      setDraftErrors(remaining);
    }
    form.reset({
      date: opening ? householdLocalDate() : form.getValues("date"),
      reason: opening ? "" : form.getValues("reason"),
      quantities: defaultQuantities(items),
    });
    // oxlint-disable-next-line react/exhaustive-deps -- keyed on selectionKey, not the array identity
  }, [selectionKey, open, form]);

  const quantities = useWatch({ control: form.control, name: "quantities" });

  const discard = useMutation(
    operation.mutationOptions({
      onError: (err) => setError(getErrorMessage(err)),
    }),
  );

  const close = (next: boolean) => {
    if (!next) setError(null);
    onOpenChange(next);
  };

  const handleSubmit = async () => {
    const hasDraftError = () =>
      items.some(({ id }) => currentDraftErrors.current.has(id));
    if (hasDraftError()) return;
    setError(null);
    if (!(await form.trigger()) || hasDraftError()) return;
    const values = form.getValues();
    const lines = items.flatMap((item) => {
      const quantity = values.quantities[item.id] ?? null;
      return quantity !== null && quantity > 0
        ? [{ inventoryEntryId: item.id, quantity }]
        : [];
    });
    if (lines.length === 0) {
      setError("Enter how much to discard on at least one row.");
      return;
    }
    let result: Awaited<ReturnType<typeof discard.mutateAsync>>;
    try {
      result = await discard.mutateAsync({
        items: lines,
        date: values.date,
        reason: values.reason.trim() || null,
      });
    } catch {
      // SILENT: the mutation's `onError` (above) already put the raw refusal
      // message into `error`, rendered on the dialog; this catch only stops
      // the rethrow so the dialog stays open for retry.
      return;
    }
    const removed = result.items.filter((line) => line.removed).length;
    toast.success(
      `Discarded from ${result.items.length} ${result.items.length === 1 ? "entry" : "entries"}${
        removed > 0
          ? ` — ${removed} shelf ${removed === 1 ? "entry" : "entries"} removed`
          : ""
      }`,
    );
    onSuccess?.();
    close(false);
  };

  return (
    <BulkActionDialog
      open={open}
      onOpenChange={close}
      items={items}
      action="Discard"
      outcome="remove"
      actionLabel="Discard"
      pendingLabel="Discarding..."
      itemNoun="Entry"
      description={`Writes one $0 ledger line per row — no vendor, no order — and takes the units off ${items.length === 1 ? "that shelf" : "each shelf"}.`}
      variant="destructive"
      renderItem={(item) => (
        <span className="flex min-w-0 items-center gap-2">
          <Controller
            control={form.control}
            name={`quantities.${item.id}`}
            render={({ field }) => (
              <QuantityInput
                className="h-7 w-16 shrink-0"
                aria-label={`Units of ${item.product.name} to discard from ${item.location.name}`}
                value={field.value ?? null}
                onChange={field.onChange}
                onDraftErrorChange={(message) =>
                  setDraftError(item.id, message)
                }
              />
            )}
          />
          <span className="min-w-0 wrap-anywhere">
            {item.product.name}
            <span className="text-muted-foreground">
              {" "}
              · {item.location.name}
            </span>
          </span>
        </span>
      )}
      effect={(item) => {
        const held = item.amount.value;
        const unit = item.amount.unit;
        const quantity = quantities[item.id] ?? null;
        if (draftErrors.has(item.id)) {
          return {
            from: amountLabel(held, unit),
            to: amountLabel(held, unit),
            blocked: "Correct the quantity",
          };
        }
        if (quantity === null || quantity <= 0) {
          return {
            from: amountLabel(held, unit),
            to: amountLabel(held, unit),
            unchanged: true,
          };
        }
        if (quantity > held) {
          return {
            from: amountLabel(held, unit),
            to: amountLabel(held, unit),
            blocked: `only ${amountLabel(held, unit)} here`,
          };
        }
        const remaining = held - quantity;
        return {
          from: amountLabel(held, unit),
          // An emptied entry is soft-deleted rather than left at zero, and the
          // operator cannot tell that from "0 each".
          to: remaining > 0 ? amountLabel(remaining, unit) : "entry removed",
        };
      }}
      unchangedLabel="left alone"
      onSubmit={handleSubmit}
      isPending={discard.isPending}
      error={error}
    >
      <Stack gap="sm">
        <DiscardLineFields form={form} />
      </Stack>
    </BulkActionDialog>
  );
};
