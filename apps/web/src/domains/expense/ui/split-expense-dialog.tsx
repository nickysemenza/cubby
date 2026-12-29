import {
  type ExpenseLineBasis,
  expenseLineKindSchema,
  isPurchaseAdjustmentExpense,
} from "@cubby/schemas/expense-line-kind";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  parseShortcodeFor,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { costTypeSchema, tradeSchema } from "@cubby/schemas/project";
import {
  type SplitPartDraft,
  purchaseSplitCheckInput,
  type purchaseSplitCheckOut,
  splitAttributionPolicy,
} from "@cubby/schemas/purchase";
import {
  formatSourceMoney,
  sourceMajorToMinor,
  sourceMinorToMajor,
} from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useDebouncedValue } from "@tanstack/react-pacer";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import type { z } from "zod";

import { fieldEnumOptions } from "~/entity/display/enum-field-display";
import { entityDetailLink } from "~/entity/entities";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { useEntityMetadata } from "~/entity/metadata";
import { Picker } from "~/entity/picker/picker";
import { useEntityListSource } from "~/entity/picker/with-search-hook";
import { useTradeOptions } from "~/entity/presentation/trade-options";
import { DraftFieldSuggestion } from "~/entity/suggestions/field-suggestion-apply";
import { purchase } from "~/integrations/tanstack-query/generated/domains/purchase.gen";
import { formatCurrency } from "~/lib/number-format";
import {
  COMMON_FOREIGN_CURRENCY_OPTIONS,
  ForeignAmountInput,
} from "~/ui/forms/foreign-amount-field";
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
import { RemoveButton } from "~/ui/forms/remove-button";
import { AddIcon } from "~/ui/icons/add.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { Input } from "~/ui/primitives/input";
import { NoneValue } from "~/ui/primitives/none-value";
import { StatusText } from "~/ui/primitives/status-text";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/** A part being drafted, with the key React tracks it by. */
type PartDraft = SplitPartDraft & { key: string };

const LINE_BASIS_OPTIONS = [
  { value: "allocation", label: "Allocated shares" },
  { value: "item_line", label: "Receipt lines" },
] as const;
const ATTRIBUTION_OPTIONS = [
  { value: "inherit", label: "Parts inherit the household attribution" },
  { value: "clear", label: "Clear the household attribution" },
] as const;

/**
 * A part's project picker, extracted so `useEntityListSource` (a hook) is
 * called once per part's own component instance rather than inside the
 * parts' `.map()`.
 */
function PartProjectPicker({
  projectId,
  onChange,
}: {
  projectId: string;
  onChange: (projectId: string) => void;
}) {
  const { dialog, items, onSearchChange, isLoading, onOpenChange, ...paging } =
    useEntityListSource("project");
  const selectedId = projectId ? parseShortcodeFor("project", projectId) : null;
  const selected = selectedId
    ? (items.find((item) => item.id === selectedId) ?? {
        id: selectedId,
        shortcode: selectedId,
        name: selectedId,
      })
    : null;
  return (
    <>
      {dialog}
      <Picker
        entity="project"
        label="project"
        items={items}
        value={selected}
        setValue={(item) => onChange(item?.id ?? "")}
        {...paging}
        onSearchChange={onSearchChange}
        isLoading={isLoading}
        onOpenChange={onOpenChange}
        placeholder="No project"
        clearable
      />
    </>
  );
}

/**
 * A part's product picker for itemized splits, mirroring `PartProjectPicker` so
 * `useEntityListSource("product")` stays scoped to each part instance.
 */
function PartProductPicker({
  productId,
  onChange,
}: {
  productId: string;
  onChange: (productId: string) => void;
}) {
  const { dialog, items, onSearchChange, isLoading, onOpenChange, ...paging } =
    useEntityListSource("product");
  const selectedId = productId ? parseShortcodeFor("product", productId) : null;
  const selected = selectedId
    ? (items.find((item) => item.id === selectedId) ?? {
        id: selectedId,
        shortcode: selectedId,
        name: selectedId,
      })
    : null;
  return (
    <>
      {dialog}
      <Picker
        entity="product"
        label="product"
        items={items}
        value={selected}
        setValue={(item) => onChange(item?.id ?? "")}
        {...paging}
        onSearchChange={onSearchChange}
        isLoading={isLoading}
        onOpenChange={onOpenChange}
        placeholder="No product"
        clearable
      />
    </>
  );
}

/** One part being edited; every change goes up as a patch to the draft. */
/** Typed source-currency text (`563.5`) as minor units; null while blank or mid-edit. */
const sourceDraftMinor = (text: string | undefined, currency: string) => {
  const trimmed = text?.trim().replaceAll(",", "") ?? "";
  if (trimmed === "" || !Number.isFinite(Number(trimmed))) return null;
  try {
    return sourceMajorToMinor(Number(trimmed), currency);
  } catch {
    return null;
  }
};

function SplitPartCard({
  part,
  index,
  sourceCurrency,
  usdPreview,
  remainingUsd,
  canRemove,
  offersProduct,
  canPickProduct,
  productLabel,
  vendor,
  onChange,
  onKeepProduct,
  onDraftErrorChange,
  onRemove,
}: {
  part: SplitPartDraft;
  index: number;
  /** The currency parts are typed in; null for an ordinary USD split. */
  sourceCurrency: string | null;
  /** The server's pro-rated USD for this part; null until the parts check out. */
  usdPreview: number | null;
  /** Positive remaining USD to balance the split; null when already balanced or foreign. */
  remainingUsd: number | null;
  canRemove: boolean;
  offersProduct: boolean;
  /** True when the split writes `item_line` rows and each principal part may link its own Product. */
  canPickProduct: boolean;
  productLabel: string;
  vendor: string | null;
  onChange: (patch: Partial<SplitPartDraft>) => void;
  onKeepProduct: (keep: boolean) => void;
  onDraftErrorChange: (message: string | null) => void;
  onRemove: () => void;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("expense");
  const tradeOptions = useTradeOptions();
  const lineKindOptions = useMemo(
    () => fieldEnumOptions(queryClient, "expense", "lineKind"),
    [queryClient],
  );
  const costTypeOptions = useMemo(
    () => fieldEnumOptions(queryClient, "expense", "costType"),
    [queryClient],
  );
  const isAdjustment =
    part.lineKind !== undefined &&
    isPurchaseAdjustmentExpense({ lineKind: part.lineKind });
  const showProductPicker =
    canPickProduct && !isAdjustment && !part.keepProduct;
  const selectedProductId = part.productId ?? "";
  return (
    <Stack gap="xs" className="min-w-0 border-t border-border pt-3">
      <Row align="center" justify="between" gap="sm">
        <Eyebrow>Part {index + 1}</Eyebrow>
        <Row align="center" gap="xs">
          {sourceCurrency === null &&
          remainingUsd !== null &&
          part.cost.trim() === "" ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onChange({ cost: numberDraft(remainingUsd) })}
            >
              Use {formatCurrency(remainingUsd)}
            </Button>
          ) : null}
          <RemoveButton
            size="icon-sm"
            disabled={!canRemove}
            onClick={onRemove}
            aria-label={`Remove part ${index + 1}`}
          />
        </Row>
      </Row>
      <Row align="center" gap="sm">
        <Input
          value={part.name}
          onChange={(event) => onChange({ name: event.target.value })}
          placeholder="What this part is"
          className="flex-1"
          aria-label={`Part ${index + 1} name`}
        />
        {sourceCurrency === null ? (
          <NumberInput
            value={draftNumber(part.cost)}
            onValueChange={(value) => onChange({ cost: numberDraft(value) })}
            step={0.01}
            format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
            placeholder="0.00"
            className="w-28 shrink-0 text-right font-mono tabular-nums"
            aria-label={`Part ${index + 1} cost`}
          />
        ) : (
          <Stack gap="tight" className="w-36 shrink-0">
            <ForeignAmountInput
              key={sourceCurrency}
              currency={sourceCurrency}
              aria-label={`Part ${index + 1} cost`}
              onDraftErrorChange={onDraftErrorChange}
              minorValue={sourceDraftMinor(part.sourceCost, sourceCurrency)}
              onMinorChange={(minor) =>
                onChange({
                  sourceCost:
                    minor === null
                      ? ""
                      : String(sourceMinorToMajor(minor, sourceCurrency)),
                })
              }
              ariaDescribedBy={`split-part-${index}-usd`}
            />
            <span
              id={`split-part-${index}-usd`}
              className="text-right font-mono text-xs text-muted-foreground tabular-nums"
            >
              {usdPreview === null ? (
                <NoneValue />
              ) : (
                `≈ ${formatCurrency(usdPreview)} USD`
              )}
            </span>
          </Stack>
        )}
      </Row>
      <div className="grid min-w-0 gap-2 @2xl:grid-cols-2">
        <Picker
          mode="choose"
          options={lineKindOptions}
          value={part.lineKind ?? null}
          onValueChange={(next) => {
            const parsed = expenseLineKindSchema.nullable().safeParse(next);
            if (parsed.success) {
              const nextKind = parsed.data ?? undefined;
              const clearingProduct =
                nextKind !== undefined &&
                isPurchaseAdjustmentExpense({ lineKind: nextKind });
              onChange({
                lineKind: nextKind,
                ...(clearingProduct
                  ? { keepProduct: false, productId: "", productQuantity: "" }
                  : {}),
              });
            }
          }}
          className="w-full"
          label={`Part ${index + 1} receipt role`}
          placeholder="Decide from receipt evidence"
          clearable
          compact
        />
        <Picker
          mode="choose"
          options={costTypeOptions}
          value={part.costType}
          onValueChange={(next) => {
            // Required enum — a cleared picker is a no-op.
            const parsed = costTypeSchema.safeParse(next);
            if (parsed.success) {
              onChange({ costType: parsed.data });
            }
          }}
          className="w-full"
          label={`Part ${index + 1} cost type`}
          compact
        />
        <Picker
          mode="choose"
          options={tradeOptions}
          value={part.trade}
          onValueChange={(next) => {
            const parsed = tradeSchema.nullable().safeParse(next);
            if (parsed.success) {
              onChange({ trade: parsed.data });
            }
          }}
          className="w-full"
          label={`Part ${index + 1} trade`}
          placeholder="Inherited trade"
          clearable
          compact
        />
        <div className="min-w-0">
          <PartProjectPicker
            projectId={part.projectId}
            onChange={(projectId) => onChange({ projectId })}
          />
        </div>
      </div>
      <Row align="center" gap="sm" wrap>
        {offersProduct && !isAdjustment && selectedProductId === "" && (
          <Row align="center" gap="xs">
            <Row
              as="label"
              align="center"
              gap="xs"
              className="text-xs"
              title={`Give this part the ${productLabel} link`}
            >
              <Checkbox
                checked={part.keepProduct}
                onCheckedChange={(checked) => onKeepProduct(checked)}
                aria-label={`Give part ${index + 1} the ${productLabel} link`}
              />
              Product
            </Row>
            {part.keepProduct ? (
              <NumberInput
                value={draftNumber(part.productQuantity)}
                onValueChange={(value) =>
                  onChange({
                    productQuantity: numberDraft(value),
                  })
                }
                step="any"
                placeholder="Qty unknown"
                className="w-28"
                aria-label={`Part ${index + 1} product quantity`}
              />
            ) : null}
          </Row>
        )}
        {showProductPicker ? (
          <Row align="center" gap="xs" className="min-w-0 flex-1">
            <div className="min-w-0 flex-1">
              <PartProductPicker
                productId={selectedProductId}
                onChange={(productId) =>
                  onChange({
                    productId,
                    ...(productId !== "" ? { keepProduct: false } : {}),
                    ...(productId !== selectedProductId
                      ? { productQuantity: "" }
                      : {}),
                  })
                }
              />
            </div>
            {selectedProductId !== "" ? (
              <NumberInput
                value={draftNumber(part.productQuantity)}
                onValueChange={(value) =>
                  onChange({
                    productQuantity: numberDraft(value),
                  })
                }
                step="any"
                placeholder="Qty"
                className="w-24 shrink-0"
                aria-label={`Part ${index + 1} product quantity`}
              />
            ) : null}
          </Row>
        ) : null}
      </Row>
      <DraftFieldSuggestion
        source={{
          basisMode: "provided",
          entity: "expense",
          targets: ["trade"],
          basis: {
            name: part.name || null,
            projectId: part.projectId || null,
            vendor,
          },
        }}
        currentValue={part.trade}
        onApply={(suggestion) => {
          const parsed = tradeSchema.safeParse(suggestion.value);
          if (parsed.success) {
            onChange({ trade: parsed.data });
          }
        }}
      />
    </Stack>
  );
}

const bare = (
  part: PartDraft,
  sourceCurrency: string | null,
): SplitPartDraft => ({
  ...(part.lineKind !== undefined ? { lineKind: part.lineKind } : {}),
  name: part.name,
  cost: part.cost,
  ...(sourceCurrency !== null ? { sourceCost: part.sourceCost ?? "" } : {}),
  costType: part.costType,
  trade: part.trade,
  projectId: part.projectId,
  keepProduct: part.keepProduct,
  ...(part.productId ? { productId: part.productId } : {}),
  productQuantity: part.productQuantity,
});

/**
 * The draft: the server's starting parts, what is typed over them, and the server's live answer
 * about what is typed (`purchase.checkSplit`). Nothing here knows what makes parts valid.
 */
function useSplitDraft(expense: ExpenseOut, open: boolean) {
  const keyCounter = useRef(0);
  const nextKey = () => `part-${keyCounter.current++}`;

  const start = useQuery({
    ...purchase.splitStart.queryOptions({ expenseId: expense.id }),
    enabled: open,
    // A starting point, not live data: refetching mid-edit must not reseed the form.
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [edited, setEdited] = useState<PartDraft[] | null>(null);
  const seeded = useMemo<PartDraft[] | null>(
    () =>
      start.data
        ? start.data.parts.map((part) => ({ ...part, key: nextKey() }))
        : null,
    [start.data],
  );
  const parts = edited ?? seeded ?? [];
  const [attributionPolicy, setAttributionPolicy] = useState<
    "inherit" | "clear" | undefined
  >(undefined);
  const [chosenLineBasis, setChosenLineBasis] = useState<
    ExpenseLineBasis | undefined
  >(undefined);
  // Undefined until the person picks: the server's starting currency stands.
  const [chosenCurrency, setChosenCurrency] = useState<
    string | null | undefined
  >(undefined);
  const startCurrency = start.data?.sourceCurrency ?? null;
  const sourceCurrency =
    chosenCurrency === undefined ? startCurrency : chosenCurrency;
  const unitemized = start.data?.unitemized ?? false;
  const effectiveLineBasis: ExpenseLineBasis = unitemized
    ? (chosenLineBasis ?? "allocation")
    : "item_line";

  const edit = (update: (previous: PartDraft[]) => PartDraft[]) =>
    setEdited(update(parts));
  const maxParts = start.data?.maxParts ?? 0;

  // A plain USD split sends exactly what it always did; choosing USD on a
  // foreign Purchase must say so, or the server inherits its currency.
  const checkInput = () => ({
    expenseId: expense.id,
    attributionPolicy,
    ...(unitemized && chosenLineBasis !== undefined
      ? { lineBasis: chosenLineBasis }
      : {}),
    ...(sourceCurrency !== null || startCurrency !== null
      ? { sourceCurrency }
      : {}),
    parts: parts.map((part) => bare(part, sourceCurrency)),
  });
  // One primitive key for the whole draft, so an idle dialog never re-renders on a fresh array.
  const draftKey = JSON.stringify(checkInput());
  const [settledKey] = useDebouncedValue(draftKey, { wait: 250 });
  const settled = useMemo(
    () => purchaseSplitCheckInput.parse(JSON.parse(settledKey)),
    [settledKey],
  );
  const check = useQuery({
    ...purchase.checkSplit.queryOptions(settled),
    enabled: open && parts.length > 0,
    placeholderData: keepPreviousData,
  });

  const isCheckCurrent =
    draftKey === settledKey &&
    check.isSuccess &&
    !check.isPlaceholderData &&
    !check.isFetching;

  return {
    start,
    check,
    isCheckCurrent,
    draftKey,
    parts,
    maxParts,
    attributionPolicy,
    setAttributionPolicy,
    unitemized,
    lineBasis: effectiveLineBasis,
    setLineBasis: (next: ExpenseLineBasis) => {
      setChosenLineBasis(next);
      if (next === "allocation") {
        edit((previous) =>
          previous.map((part) => ({
            ...part,
            productId: "",
            productQuantity: "",
          })),
        );
      }
    },
    startCurrency,
    sourceCurrency,
    setSourceCurrency: setChosenCurrency,
    checkInput,
    updatePart: (key: string, patch: Partial<SplitPartDraft>) =>
      edit((previous) =>
        previous.map((part) =>
          part.key === key ? { ...part, ...patch } : part,
        ),
      ),
    // At most one part inherits the product link, so setting it clears the others.
    setProductPart: (key: string, keep: boolean) =>
      edit((previous) =>
        previous.map((part) => {
          if (part.key !== key) {
            return keep && part.keepProduct
              ? { ...part, keepProduct: false, productQuantity: "" }
              : part;
          }
          return {
            ...part,
            keepProduct: keep,
            ...(keep ? { productId: "" } : { productQuantity: "" }),
          };
        }),
      ),
    addPart: (overrides?: Partial<SplitPartDraft>) =>
      edit((previous) => {
        // A new part starts like the server's empty second part: the original's type, trade and
        // project, no name, no cost, no product.
        const template = start.data?.parts[1];
        return !template || previous.length >= maxParts
          ? previous
          : [...previous, { ...template, ...overrides, key: nextKey() }];
      }),
    removePart: (key: string) =>
      edit((previous) =>
        previous.length <= 2
          ? previous
          : previous.filter((part) => part.key !== key),
      ),
    reset: () => {
      setEdited(null);
      setAttributionPolicy(undefined);
      setChosenLineBasis(undefined);
      setChosenCurrency(undefined);
    },
  };
}

/** The totals alongside the parts, as the server worded them. */
function SplitTotals({
  result,
  originalCost,
  originalSourceCostMinor,
  originalSourceCurrency,
  unitemized,
  lineBasis,
  partCount,
}: {
  result: z.output<typeof purchaseSplitCheckOut> | undefined;
  originalCost: number | null | undefined;
  originalSourceCostMinor: number | null | undefined;
  originalSourceCurrency: string | null;
  unitemized: boolean;
  lineBasis: ExpenseLineBasis;
  partCount: number;
}) {
  const currency = result?.sourceCurrency ?? null;
  const sourceTotal =
    currency !== null && result?.sourcePartsTotalMinor != null
      ? formatSourceMoney(result.sourcePartsTotalMinor, currency)
      : null;
  const resolvedBasis = result?.lineBasis ?? lineBasis;
  return (
    <Stack gap="tight" className="border-t border-[var(--border)] pt-2">
      <Row align="center" justify="between" gap="sm">
        <span className="text-sm text-muted-foreground">Parts total</span>
        <span className="font-mono text-sm tabular-nums">
          {sourceTotal ??
            (result ? formatCurrency(result.partsTotal) : <NoneValue />)}
        </span>
      </Row>
      <Row align="center" justify="between" gap="sm">
        <span className="text-sm text-muted-foreground">Original cost</span>
        <span className="font-mono text-sm tabular-nums">
          {originalSourceCurrency !== null && originalSourceCostMinor != null
            ? `${formatSourceMoney(originalSourceCostMinor, originalSourceCurrency)} · `
            : null}
          {originalCost != null ? formatCurrency(originalCost) : <NoneValue />}
        </span>
      </Row>
      {result ? (
        result.delta !== null && result.delta !== 0 ? (
          <StatusText tone="warning" className="text-xs">
            {result.note}
          </StatusText>
        ) : (
          <Description size="xs">{result.note}</Description>
        )
      ) : null}
      {unitemized ? (
        <div className="pt-1">
          <Badge
            variant={resolvedBasis === "item_line" ? "positive" : "warning"}
            radius="full"
          >
            {resolvedBasis === "item_line"
              ? `Result: ${countLabel(partCount, "itemized receipt line")}`
              : `Result: ${countLabel(partCount, "allocated share")}`}
          </Badge>
        </div>
      ) : null}
    </Stack>
  );
}

/**
 * Split one expense into real rows — the replacement for the
 * `(combo, saw portion)` naming convention that encoded splits in 12 row names.
 *
 * Everything this dialog says or decides is the server's: the starting parts and the wording
 * (`purchase.splitStart`), and whether the typed parts can be saved — a name each, whole cents
 * that add up to the original exactly, one product part, an attribution choice
 * (`purchase.checkSplit`). The save sends the body that check returns, and the write validates
 * again. Each part keeps its OWN trade and cost type, which is the point: a combo kit is one
 * Purchase whose saw half is `tools` and whose blade half is `materials`.
 */
type SplitExpenseDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  expense: ExpenseOut;
  /**
   * The Purchase the parts get filed under, as its public id. Required, not
   * derived: the caller gates the whole action on the expense having one (the server leaves the
   * verb unavailable with its reason). Also the post-split redirect target.
   */
  purchaseShortcode: PurchaseShortcode;
};

export function SplitExpenseDialog(props: SplitExpenseDialogProps) {
  return <ExpenseSplitReview key={props.expense.id} {...props} />;
}

function ExpenseSplitReview({
  open,
  onOpenChange,
  expense,
  purchaseShortcode,
}: SplitExpenseDialogProps) {
  const effectiveExpenseVendor = fieldValueOf(expense.fields.vendor);

  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const draft = useSplitDraft(expense, open);
  const { start, check, parts, sourceCurrency } = draft;
  const [saving, setSaving] = useState(false);
  const [amountErrors, setAmountErrors] = useState<Record<string, string>>({});
  const saveRevision = useRef(0);
  const hasAmountError = parts.some(
    (part) => amountErrors[part.key] !== undefined,
  );
  // Invalidate an outstanding check if the dialog was closed, replaced, or edited.
  useEffect(() => {
    return () => {
      saveRevision.current += 1;
    };
  }, [draft.draftKey, open]);

  const updateAmountError = (key: string, message: string | null) => {
    if (message !== null) saveRevision.current += 1;
    setAmountErrors((current) => {
      if (message !== null) return { ...current, [key]: message };
      if (current[key] === undefined) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const reset = () => {
    draft.reset();
    setAmountErrors({});
  };
  const splitMutation = useActionMutation({
    mutationFn: purchase.split.mutationOptions,
    success: (items) => `Split into ${countLabel(items.length, "expense")}`,
    onSuccess: () => {
      onOpenChange(false);
      reset();
      // This expense no longer exists — staying here would render a deleted row.
      // The Purchase is where every part now lives.
      void navigate(entityDetailLink("purchase", purchaseShortcode));
    },
  });

  const result =
    draft.isCheckCurrent && !hasAmountError ? check.data : undefined;
  const blocked = result ? result.split === null : true;
  const productLabel = start.data?.productName ?? "the linked product";
  const remainingUsd =
    sourceCurrency === null &&
    result &&
    result.delta !== null &&
    result.delta < 0
      ? Math.abs(result.delta)
      : null;
  const hasTaxPart = parts.some((part) => part.lineKind === "tax");

  return (
    <Overlay
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
      size="xl"
      title={start.data?.title ?? `Split "${expense.name}"`}
      description={start.data?.description ?? "Loading…"}
      error={start.isError ? String(start.error) : undefined}
      primary={{
        label: `Split into ${parts.length}`,
        pendingLabel: "Splitting...",
        pending: splitMutation.isPending,
        disabled: blocked || start.data === undefined,
        onClick: async () => {
          if (!result?.split || hasAmountError) return;
          const revision = saveRevision.current;
          setSaving(true);
          try {
            const latest = await queryClient.fetchQuery({
              ...purchase.checkSplit.queryOptions(draft.checkInput()),
              staleTime: 0,
            });
            if (saveRevision.current !== revision) return;
            if (!latest.split)
              throw new Error(latest.reason ?? "These parts cannot be saved.");
            await splitMutation.mutateAsync(latest.split);
          } finally {
            setSaving(false);
          }
        },
      }}
    >
      {check.isError && !hasAmountError && !check.isFetching ? (
        <QueryError query={check} title="split check" />
      ) : null}
      <div className="@container" inert={saving}>
        <div className="grid min-w-0 gap-5 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,1.65fr)]">
          <div className="min-w-0 space-y-3 self-start @2xl:sticky @2xl:top-0">
            <Picker
              mode="search"
              options={COMMON_FOREIGN_CURRENCY_OPTIONS}
              value={sourceCurrency}
              onValueChange={(next) => {
                const currency = next || null;
                if (currency !== sourceCurrency) {
                  setAmountErrors({});
                  draft.setSourceCurrency(currency);
                }
              }}
              label="Currency the parts are entered in"
              placeholder="USD (default)"
              clearable
              compact
            />

            {draft.unitemized ? (
              <Stack gap="tight">
                <Eyebrow>How these parts were determined</Eyebrow>
                <Picker
                  mode="segmented"
                  compact
                  label="Itemization basis for split parts"
                  value={draft.lineBasis}
                  onValueChange={(next) => {
                    if (next === "allocation" || next === "item_line") {
                      draft.setLineBasis(next);
                    }
                  }}
                  options={LINE_BASIS_OPTIONS.map((option) => ({ ...option }))}
                />
                <Description size="xs">
                  {draft.lineBasis === "item_line"
                    ? "Counts as itemized receipt lines on this Purchase (unlocks product linking and preserves undo)."
                    : "Keeps parts as estimated shares of a lump sum."}
                </Description>
              </Stack>
            ) : null}

            <div aria-live="polite" aria-atomic="true">
              <SplitTotals
                result={result}
                originalCost={start.data?.originalCost}
                originalSourceCostMinor={start.data?.originalSourceCostMinor}
                originalSourceCurrency={draft.startCurrency}
                unitemized={draft.unitemized}
                lineBasis={draft.lineBasis}
                partCount={parts.length}
              />
            </div>
          </div>
          <div className="min-w-0 space-y-4">
            <Stack gap="md">
              {parts.map((part, index) => (
                <SplitPartCard
                  key={part.key}
                  part={part}
                  index={index}
                  sourceCurrency={sourceCurrency}
                  usdPreview={
                    sourceCurrency !== null &&
                    result?.sourceCurrency === sourceCurrency
                      ? (result.split?.parts[index]?.cost ?? null)
                      : null
                  }
                  remainingUsd={remainingUsd}
                  canRemove={parts.length > 2}
                  offersProduct={start.data?.productNote != null}
                  canPickProduct={draft.lineBasis === "item_line"}
                  productLabel={productLabel}
                  vendor={effectiveExpenseVendor}
                  onChange={(patch) => draft.updatePart(part.key, patch)}
                  onKeepProduct={(keep) => draft.setProductPart(part.key, keep)}
                  onDraftErrorChange={(message) =>
                    updateAmountError(part.key, message)
                  }
                  onRemove={() => {
                    updateAmountError(part.key, null);
                    draft.removePart(part.key);
                  }}
                />
              ))}
            </Stack>

            <Row align="center" justify="between" gap="sm" wrap>
              <Stack gap="tight">
                <Row align="center" gap="xs" wrap>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => draft.addPart()}
                    disabled={parts.length >= draft.maxParts}
                  >
                    <AddIcon />
                    Add part
                  </Button>
                  {remainingUsd !== null &&
                  draft.lineBasis === "item_line" &&
                  !hasTaxPart &&
                  parts.length < draft.maxParts ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        draft.addPart({
                          name: "Sales tax",
                          cost: numberDraft(remainingUsd),
                          lineKind: "tax",
                        })
                      }
                    >
                      <AddIcon />
                      Add tax ({formatCurrency(remainingUsd)})
                    </Button>
                  ) : null}
                </Row>
                {draft.maxParts > 0 && parts.length >= draft.maxParts ? (
                  <Description size="2xs">
                    A split can contain at most {draft.maxParts} parts.
                  </Description>
                ) : null}
              </Stack>
              {start.data?.productNote ? (
                <Description size="2xs">{start.data.productNote}</Description>
              ) : null}
            </Row>

            {result?.needsAttributionPolicy ? (
              <Picker
                mode="choose"
                options={ATTRIBUTION_OPTIONS.map((option) => ({ ...option }))}
                value={draft.attributionPolicy ?? null}
                onValueChange={(next) => {
                  const parsed = splitAttributionPolicy.safeParse(next);
                  draft.setAttributionPolicy(
                    parsed.success ? parsed.data : undefined,
                  );
                }}
                label="Household attribution"
                placeholder="Choose household attribution"
                compact
              />
            ) : null}

            <div aria-live="polite">
              {result?.reason ? (
                <Description size="xs">{result.reason}</Description>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </Overlay>
  );
}

type ExpenseOut = DetailRecordOf<"expense">;
