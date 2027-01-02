import type { Amount } from "@cubby/schemas/codec";
/**
 * ProductBulkAddToInventoryDialog — stock one product or a whole selection at
 * one location.
 *
 * The products are fixed (the caller selected them), so the only shared
 * question is where they go; quantities stay per row because units genuinely
 * differ per product and each one's valuation resolves through its own
 * unit-mapping graph.
 *
 * - **The AI location suggester needs exactly one product.**
 *   `FieldSuggestionProvider` for `inventory.locationId` reads one product's
 *   history as its basis; a mixed selection has no single basis, and picking
 *   one row to stand for the rest would be a guess wearing a suggestion's
 *   clothes.
 * - **The merge is shown before it happens.** `(productId, locationId,
 *   placement)` is a partial unique index, so an item whose slot is already
 *   occupied sums into that row rather than creating a second one. Silently
 *   summing is how a re-run doubles a shelf, so every already-stocked row says
 *   what it will become.
 */
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  locationShortcode,
  type ProductShortcode,
  productShortcode,
  shortcode,
} from "@cubby/schemas/identifiers";
import { positiveAmount } from "@cubby/schemas/inventory";
import { MAX_PAGE_SIZE } from "@cubby/schemas/pagination";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQueries, useQuery } from "@tanstack/react-query";
import { type FC, useEffect } from "react";
import {
  FormProvider,
  useFieldArray,
  useForm,
  useWatch,
} from "react-hook-form";
import { z } from "zod";

import {
  AmountFieldGroup,
  DEFAULT_AMOUNT_UNIT,
} from "~/domains/inventory/ui/amount-field-group";
import { entityListFor } from "~/entity/entity-list";
import { PickerField } from "~/entity/forms/picker-field";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { referenceEntitySearch } from "~/entity/picker/reference-entity-search";
import { FieldSuggestionProvider } from "~/entity/suggestions/field-suggestion-provider";
import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { savedWithBackgroundWork } from "~/lib/recompute-summary";
import { requiredLocationCode } from "~/ui/forms/form-fields";
import { RemoveButton } from "~/ui/forms/remove-button";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const formSchema = z.object({
  location: requiredLocationCode,
  items: z
    .array(
      z.object({
        productId: productShortcode,
        label: z.string(),
        amount: positiveAmount,
      }),
    )
    .min(1, "Keep at least one product"),
});

const LocationSearch = referenceEntitySearch("location");

export interface BulkAddProduct {
  id: ProductShortcode;
  name: string;
  /**
   * Optional because a caller that reached this from a shortcode has a name
   * and nothing else. It only disambiguates the label, so its absence costs a
   * suffix rather than blocking the add.
   */
  brandName?: string | null;
  /**
   * The quantity to prefill, when the caller can say better than one unit —
   * the shelf triage proposes what the ledger says is outstanding.
   */
  defaultAmount?: Amount;
}

interface ProductBulkAddToInventoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  products: readonly BulkAddProduct[];
  /** Called after a successful add — the caller clears its row selection. */
  onComplete?: () => void | Promise<void>;
}

const rowsFor = (products: readonly BulkAddProduct[]) =>
  products.map((product) => ({
    productId: product.id,
    label: product.brandName
      ? `${product.name} (${product.brandName})`
      : product.name,
    amount: product.defaultAmount ?? {
      value: 1,
      unit: DEFAULT_AMOUNT_UNIT,
    },
  }));

export const ProductBulkAddToInventoryDialog: FC<
  ProductBulkAddToInventoryDialogProps
> = ({ open, onOpenChange, products, onComplete }) => {
  const sole = products.length === 1 ? products[0] : undefined;
  const form = useForm<
    z.input<typeof formSchema>,
    unknown,
    z.output<typeof formSchema>
  >({
    resolver: zodResolver(formSchema),
    defaultValues: { location: "", items: rowsFor(products) },
  });
  const { fields, remove } = useFieldArray({
    control: form.control,
    name: "items",
  });

  // Reseed when the caller opens the dialog on a different selection. Keyed on
  // the id list rather than the array identity: the products are resolved from
  // live list data, so an unrelated invalidation hands back a new array for
  // the same selection and would otherwise wipe in-progress quantity edits.
  const selectionKey = products.map((product) => product.id).join(",");
  useEffect(() => {
    if (!open) return;
    form.reset({
      location: form.getValues("location"),
      items: rowsFor(products),
    });
    // oxlint-disable-next-line react/exhaustive-deps -- keyed on selectionKey, not the array identity
  }, [selectionKey, open, form]);

  const locationId =
    locationShortcode.safeParse(
      useWatch({ control: form.control, name: "location" }),
    ).data ?? null;

  // Only a single product needs its valuation/default-amount preview. Bulk selections read
  // exact stock slots through the shared list, completing pages before disclosing merges.
  const singlePreview = useQuery({
    ...productOperations.addToInventoryPreview.queryOptions({
      productId: sole?.id ?? shortcode("PRD-2222"),
      locationId,
    }),
    enabled: open && sole !== undefined,
  });
  const preview = singlePreview.data;
  const stockEnabled =
    open && sole === undefined && locationId !== null && fields.length > 0;
  const stockPage = (pageIndex: number) =>
    entityListFor("inventory").queryOptions({
      filters: {
        productIdFilter: fields.map((field) => field.productId),
        locationIdFilter: locationId ? [locationId] : [],
        includeSubLocations: false,
        placementFilter: ["stock"],
      },
      pagination: { pageIndex, pageSize: MAX_PAGE_SIZE },
    });
  const firstStockPage = useQuery({ ...stockPage(0), enabled: stockEnabled });
  const remainingStockPages = useQueries({
    queries: Array.from(
      {
        length: Math.max(
          0,
          Math.ceil(
            (firstStockPage.data?.meta.totalCount ?? 0) / MAX_PAGE_SIZE,
          ) - 1,
        ),
      },
      (_, index) => ({ ...stockPage(index + 1), enabled: stockEnabled }),
    ),
    combine: (results) =>
      results.map(
        ({ data, isPending, isFetching, isError, error, refetch }) => ({
          data,
          isPending,
          isFetching,
          isError,
          error,
          refetch,
        }),
      ),
  });
  const stockPages = [firstStockPage, ...remainingStockPages];
  const stock = {
    data: stockPages.flatMap((page) => page.data?.items ?? []),
    isPending: stockPages.some((page) => page.isPending),
    isFetching: stockPages.some((page) => page.isFetching),
    isError: stockPages.some((page) => page.isError),
    error: stockPages.find((page) => page.error)?.error,
    refetch: () => Promise.all(stockPages.map((page) => page.refetch())),
  };
  const stockPreview = sole ? singlePreview : stock;
  const checkingStock = stockPreview.isPending || stockPreview.isFetching;
  const stockPreviewBlocked =
    checkingStock ||
    stockPreview.isError ||
    (sole !== undefined && singlePreview.isPlaceholderData);
  const onHandByProductId = new Map<string, string>(
    stock.data.map((entry) => {
      const effectiveEntryAmount = fieldValueOf(entry.fields.amount);
      return [
        entry.product.id,
        effectiveEntryAmount
          ? tryFormatAmount(effectiveEntryAmount)
          : "Unknown",
      ];
    }),
  );
  const overAccounted = preview?.kitWarning ?? null;
  const amountDirty =
    form.formState.dirtyFields.items?.[0]?.amount !== undefined;
  const serverDefaultAmount = preview?.defaultAmount;
  useEffect(() => {
    if (
      sole &&
      sole.defaultAmount === undefined &&
      serverDefaultAmount &&
      !amountDirty
    ) {
      form.setValue("items.0.amount", serverDefaultAmount);
    }
  }, [sole, serverDefaultAmount, amountDirty, form]);

  const addMutation = useActionMutation({
    mutationFn: inventory.bulkAdd.mutationOptions,
    success: (data) =>
      savedWithBackgroundWork(
        data.sideEffects,
        data.mergedCount === 0
          ? `Stocked ${countLabel(data.createdCount, "product")}`
          : `Stocked ${countLabel(data.items.length, "product")} — ${data.mergedCount} merged into stock already there`,
      ),
    onSuccess: async () => {
      await onComplete?.();
      handleOpenChange(false);
    },
  });

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) form.reset({ location: "", items: rowsFor(products) });
    onOpenChange(nextOpen);
  };

  const onSubmit = form.handleSubmit(async (values) => {
    if (values.location !== locationId || stockPreviewBlocked) return;
    await addMutation.mutateAsync({
      locationId: values.location,
      items: values.items.map((item) => ({
        productId: item.productId,
        amount: item.amount,
      })),
    });
  });

  return (
    <Overlay
      open={open}
      onOpenChange={handleOpenChange}
      size="lg"
      title="Add to inventory"
      description={`Stock ${countLabel(fields.length, "product")} at one location.`}
      primary={{
        label: `Add ${countLabel(fields.length, "product")} to inventory`,
        pendingLabel: `Adding ${countLabel(fields.length, "product")}…`,
        pending: addMutation.isPending,
        disabled:
          fields.length === 0 || (locationId !== null && stockPreviewBlocked),
        onClick: onSubmit,
      }}
    >
      {/* Long product names must not push editable amounts past the viewport. */}
      <Stack gap="md" className="min-w-0">
        {locationId && checkingStock && !stockPreview.isError && (
          <LoadingLine align="center" label="Checking existing stock…" />
        )}
        {locationId && stockPreview.isError && (
          <QueryError query={stockPreview} title="Stock preview" />
        )}

        {overAccounted && (
          <Alert variant="destructive">
            <WarningIcon />
            <AlertTitle>Already accounted for</AlertTitle>
            <AlertDescription>
              Its parts hold {overAccounted.accounted} of the{" "}
              {overAccounted.expected} you bought. Adding one here counts a unit
              you don't own — unless you have another still assembled or sealed.
            </AlertDescription>
          </Alert>
        )}
        {sole ? (
          <FormProvider {...form}>
            <FieldSuggestionProvider
              entity="inventory"
              mode="create"
              staticBasis={{ productId: sole.id }}
              fieldKeys={["locationId"]}
              paths={{ locationId: "location" }}
            >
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
            </FieldSuggestionProvider>
          </FormProvider>
        ) : (
          <PickerField
            store="id"
            form={form}
            name="location"
            label="Location"
            entity="location"
            SearchProvider={LocationSearch}
            clearable
          />
        )}

        {locationId === null ? (
          <Description>Pick a location to stock these products.</Description>
        ) : (
          <Stack gap="sm" className="min-w-0">
            {fields.map((field, index) => {
              const onHand = sole
                ? preview?.existingAtLocationLabel
                : onHandByProductId.get(field.productId);
              return (
                <Row
                  key={field.id}
                  gap="sm"
                  // Stacks on narrow: side by side, the name compresses to
                  // "Akro-Mils 3…" — which cannot tell two bin sizes apart —
                  // and the remove control runs off the sheet.
                  className="min-w-0 flex-col items-stretch rounded-sheet border border-border p-2 sm:flex-row sm:items-end"
                >
                  <Stack gap="tight" className="min-w-0 flex-1">
                    {/* The full name stays reachable on hover — a truncated
                        "Akro-Mils 30210 Hang & Stack Storage Bin, Clear, 5-3/8
                        in L…" is not enough to tell two bin sizes apart. */}
                    <span className="truncate text-sm" title={field.label}>
                      {field.label}
                    </span>
                    {onHand && (
                      <Description size="xs">
                        already {onHand} here — adds to that row
                      </Description>
                    )}
                  </Stack>
                  <div className="w-full sm:w-44 sm:shrink-0">
                    <AmountFieldGroup
                      compact
                      form={form}
                      valuePath={`items.${index}.amount.value`}
                      unitPath={`items.${index}.amount.unit`}
                    />
                  </div>
                  <RemoveButton
                    type="button"
                    size="icon"
                    aria-label={`Remove ${field.label}`}
                    onClick={() => remove(index)}
                    className="self-end sm:mb-1 sm:shrink-0"
                  />
                </Row>
              );
            })}
          </Stack>
        )}
      </Stack>
    </Overlay>
  );
};
