import type { DecisionStep } from "@cubby/schemas/decision-step";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
/**
 * ReceiveExpenseDialog — put the thing an expense bought onto a shelf.
 *
 * Receiving is always explicit: buying something never moves inventory on its
 * own (the mirror of the no-auto-decrement tenet). Existing stock determines
 * which reviewed action is offered; an occupied inventory slot cannot accept
 * a blind second create.
 * The operator chooses move, add, or create here; the shared receiving command
 * rechecks the choice against current stock and resolves delivery atomically.
 *
 * When the selected Product already has stock, show it first and default to
 * "Nothing new arrived". Units are added after the member chooses "Additional
 * units arrived" and enters a quantity.
 */
import {
  locationShortcode,
  type ExpenseShortcode,
  type ProductShortcode,
} from "@cubby/schemas/identifiers";
import {
  positiveAmount,
  type InventoryReceiveExpenseInput,
  type InventoryReceivingContextOut,
} from "@cubby/schemas/inventory";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useId, useState, type FC } from "react";
import { FormProvider, useForm, useWatch } from "react-hook-form";

import { AmountFieldGroup } from "~/domains/inventory/ui/amount-field-group";
import { PickerField } from "~/entity/forms/picker-field";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { referenceEntitySearch } from "~/entity/picker/reference-entity-search";
import { FieldSuggestionProvider } from "~/entity/suggestions/field-suggestion-provider";
import { inventory as inventoryOperations } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { DecisionSteps } from "~/ui/domain/decision-steps";
import { NumberInput } from "~/ui/forms/number-input";
import { FieldRecordValue } from "~/ui/machinery/record-value";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

// A null quantity is "not entered yet": an already-counted Product starts
// blank so units can never be added without typing a number.
type ReceiveValues = {
  // The picker's shortcode, "" until one is chosen; read through
  // `locationShortcode` before any receive.
  location: string;
  addQuantity: number | null;
  createAmount: { value: number | null; unit: string };
};

const LocationSearch = referenceEntitySearch("location");

interface ReceiveExpenseDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  productId: ProductShortcode;
  productName: string;
  expenseName: string;
  expenseId: ExpenseShortcode;
}

interface ReceiveBodyProps {
  productId: ProductShortcode;
  expenseId: ExpenseShortcode;
  productName: string;
  context: InventoryReceivingContextOut;
  onDone: () => void;
  stockReady: boolean;
}

export const ReceiveExpenseDialog: FC<ReceiveExpenseDialogProps> = ({
  open,
  onOpenChange,
  productId,
  productName,
  expenseName,
  expenseId,
}) => (
  <Overlay
    open={open}
    onOpenChange={onOpenChange}
    title="Receive into Inventory"
    description={`Put what "${expenseName}" bought onto a shelf.`}
  >
    {open ? (
      <ReceiveContext
        key={productId}
        productId={productId}
        expenseId={expenseId}
        productName={productName}
        onDone={() => onOpenChange(false)}
      />
    ) : null}
  </Overlay>
);

function ReceiveContext({
  productId,
  expenseId,
  productName,
  onDone,
}: Omit<ReceiveBodyProps, "context" | "stockReady">) {
  const query = useQuery({
    ...inventoryOperations.receivingContext.queryOptions({ productId }),
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
  });
  const { data: context, error, refetch } = query;
  const stockReady =
    query.isSuccess &&
    query.isFetchedAfterMount &&
    query.fetchStatus === "idle";
  const [readyOnce, setReadyOnce] = useState(false);
  if (stockReady && !readyOnce) setReadyOnce(true);

  return (
    <>
      {error ? (
        <InlineLoadFailure
          error={error}
          title="receiving context"
          onRetry={() => {
            void refetch();
          }}
        />
      ) : null}
      {context && readyOnce ? (
        <div hidden={!stockReady}>
          <ReceiveBody
            productId={productId}
            expenseId={expenseId}
            productName={productName}
            context={context}
            stockReady={stockReady}
            onDone={onDone}
          />
        </div>
      ) : null}
      {!stockReady && !error ? <LoadingLine label="Loading product…" /> : null}
    </>
  );
}

const ReceiveBody: FC<ReceiveBodyProps> = ({
  productId,
  expenseId,
  productName,
  context,
  onDone,
  stockReady,
}) => {
  // Every receiving default (counted?, prefill, unit, move/add/create) is the
  // server's; this dialog only renders it.
  const { alreadyCounted, defaultQuantity, defaultUnit } = context;
  const addQuantityId = useId();
  const [unitsConfirmed, setUnitsConfirmed] = useState(!alreadyCounted);

  const form = useForm<ReceiveValues>({
    defaultValues: {
      location: "",
      addQuantity: defaultQuantity,
      createAmount: { value: defaultQuantity, unit: defaultUnit },
    },
  });
  const locationId = locationShortcode.safeParse(
    useWatch({ control: form.control, name: "location" }),
  ).data;
  const addQuantity = useWatch({ control: form.control, name: "addQuantity" });

  const receive = useActionMutation({
    mutationFn: inventoryOperations.receiveExpense.mutationOptions,
    success: "Received into Inventory",
    onSuccess: async () => {
      onDone();
    },
  });
  const receiveAction = (action: InventoryReceiveExpenseInput["action"]) => {
    if (!locationId || !stockReady || receive.isPending) return;
    receive.mutate({
      expenseId,
      expectedProductId: productId,
      locationId,
      action,
    });
  };

  const plan =
    context.locationPlans.find((entry) => entry.locationId === locationId)
      ?.plan ?? context.suggestedPlan;
  const entryHere =
    plan.kind === "add"
      ? context.stock.find((entry) => entry.id === plan.entryId)
      : undefined;

  const entryHereAmount = entryHere
    ? fieldValueOf(entryHere.fields.amount)
    : null;

  const countedNotice = alreadyCounted ? (
    <Stack gap="sm">
      {context.stock.length > 0 ? (
        <Description>
          Existing {productName} stock:{" "}
          {context.stock.map((entry, index) => {
            const amount = fieldValueOf(entry.fields.amount);
            return (
              <Fragment key={entry.id}>
                {index > 0 ? ", " : null}
                <FieldRecordValue record={entry} field="amount">
                  {amount ? `${amount.value} ${amount.unit}` : null}
                </FieldRecordValue>
                {` at ${entry.locationName}`}
              </Fragment>
            );
          })}
          . Importing this purchase did not change it.
        </Description>
      ) : null}
      {!unitsConfirmed ? (
        <Row gap="sm" wrap>
          <Button onClick={onDone}>Nothing new arrived</Button>
          <Button variant="outline" onClick={() => setUnitsConfirmed(true)}>
            Additional units arrived
          </Button>
        </Row>
      ) : (
        <Description>
          Enter how many additional units arrived. Nothing is added until you
          do.
        </Description>
      )}
    </Stack>
  ) : null;

  const body = () => {
    if (!unitsConfirmed) return null;

    // A unique item already on a shelf: offer the move, never a second entry.
    if (context.suggestedPlan.kind === "move") {
      const move = context.suggestedPlan;
      const soleEntry = context.stock.find(
        (entry) => entry.id === move.entryId,
      );
      return (
        <Stack gap="md">
          <Description>
            {productName} is already stocked at {soleEntry?.locationName}. It's
            a one-of-a-kind item, so receiving it again moves it rather than
            adding a second entry.
          </Description>
          <PickerField
            store="id"
            form={form}
            name="location"
            label="Move to"
            entity="location"
            SearchProvider={LocationSearch}
            clearable
            suggestField="locationId"
          />
          <Row justify="end">
            <Button
              disabled={
                receive.isPending ||
                !locationId ||
                locationId === move.fromLocationId
              }
              onClick={() => {
                if (!locationId) return;
                receiveAction({ kind: "move", entryId: move.entryId });
              }}
            >
              Move here
            </Button>
          </Row>
        </Stack>
      );
    }

    return (
      <Stack gap="md">
        <PickerField
          store="id"
          form={form}
          name="location"
          label="Location"
          entity="location"
          SearchProvider={LocationSearch}
          clearable
          suggestField="locationId"
        />
        {!locationId ? (
          <Description>Pick where this one goes.</Description>
        ) : entryHere ? (
          // Already stocked right here — the unique index forbids a second row,
          // so top up the existing one instead.
          <Stack gap="sm">
            <Description>
              Already stocked here:{" "}
              <FieldRecordValue record={entryHere} field="amount">
                {entryHereAmount
                  ? `${entryHereAmount.value} ${entryHereAmount.unit}`
                  : null}
              </FieldRecordValue>
              . Receiving adds to that count.
            </Description>
            <Row gap="sm" align="center" wrap>
              <Label htmlFor={`${addQuantityId}-input`} className="text-sm">
                Quantity to add
              </Label>
              <NumberInput
                id={`${addQuantityId}-input`}
                step="any"
                min={0}
                className="w-24"
                value={addQuantity ?? null}
                onValueChange={(next) => form.setValue("addQuantity", next)}
              />
              {entryHereAmount && (
                <span className="text-sm text-muted-foreground">
                  {entryHereAmount.unit}
                </span>
              )}
              <Button
                disabled={
                  receive.isPending ||
                  entryHereAmount === null ||
                  !((addQuantity ?? 0) > 0)
                }
                onClick={() => {
                  const add = form.getValues("addQuantity");
                  if (!add || !(add > 0) || entryHereAmount === null) return;
                  receiveAction({
                    kind: "add",
                    entryId: entryHere.id,
                    amount: { value: add, unit: entryHereAmount.unit },
                  });
                }}
              >
                Add to count
              </Button>
            </Row>
            {addQuantity != null && addQuantity <= 0 && (
              <Description>Enter a quantity greater than zero.</Description>
            )}
          </Stack>
        ) : (
          <Stack gap="sm">
            <Description>
              {productName} is not stocked at this location.
            </Description>
            <AmountFieldGroup
              form={form}
              valuePath="createAmount.value"
              unitPath="createAmount.unit"
              step="any"
            />
            <Row justify="end">
              <Button
                disabled={receive.isPending}
                onClick={() => {
                  form.clearErrors("createAmount");
                  const parsed = positiveAmount.safeParse(
                    form.getValues("createAmount"),
                  );
                  if (!parsed.success) {
                    for (const issue of parsed.error.issues) {
                      const field = issue.path[0] === "unit" ? "unit" : "value";
                      form.setError(`createAmount.${field}`, {
                        message: issue.message,
                      });
                    }
                    return;
                  }
                  receiveAction({ kind: "create", amount: parsed.data });
                }}
              >
                Add to inventory
              </Button>
            </Row>
          </Stack>
        )}
      </Stack>
    );
  };

  return (
    <FormProvider {...form}>
      <FieldSuggestionProvider
        entity="inventory"
        mode="create"
        staticBasis={{ productId }}
        fieldKeys={["locationId"]}
        paths={{ locationId: "location" }}
      >
        <DecisionSteps
          aria-label="Receiving decisions"
          steps={[
            ...(alreadyCounted
              ? [
                  {
                    key: "arrival",
                    label: "New units?",
                    status: unitsConfirmed ? "not_needed" : "needs_input",
                    summary: unitsConfirmed ? "Additional units arrived" : null,
                    action: null,
                    blockedReason: null,
                  } satisfies DecisionStep,
                ]
              : []),
            {
              key: "receive",
              label: "Where and how many?",
              status: unitsConfirmed ? "needs_input" : "blocked",
              summary: null,
              action: plan.kind === "create" ? "create" : "change",
              blockedReason: unitsConfirmed
                ? null
                : "Confirm additional units first",
            },
          ]}
          renderBody={(step) =>
            step.key === "arrival" ? (
              unitsConfirmed ? null : (
                countedNotice
              )
            ) : (
              <Stack gap="md">
                {unitsConfirmed ? countedNotice : null}
                {body()}
              </Stack>
            )
          }
        />
      </FieldSuggestionProvider>
    </FormProvider>
  );
};
