import { calendarItemKey, type CalendarItem } from "@cubby/schemas/calendar";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { CircleDashedIcon } from "@phosphor-icons/react/dist/csr/CircleDashed";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { addDays } from "date-fns";
import { useId, useMemo, useState } from "react";

import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityPreviewContent } from "~/entity/components/entity-preview-content";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityQualityFact } from "~/entity/display/data-quality-value";
import { fieldEnumOptions } from "~/entity/display/enum-field-display";
import { fieldClearing } from "~/entity/editing/field-clearing";
import type { EntityMutationPort } from "~/entity/editing/types";
import {
  entityEditBannerIssues,
  useEntityEditSession,
} from "~/entity/editing/use-entity-edit-session";
import { entityDetailLink } from "~/entity/entities";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { InheritedMarker } from "~/entity/fields/field-resolution";
import { PickerField } from "~/entity/forms/picker-field";
import { CategoryLabelById } from "~/entity/presentation/category-label";
import { SpendingCategoryLabel } from "~/entity/presentation/spending-category-label";
import { isHoverPreviewEntity } from "~/entity/preview/preview-entities";
import { FieldSuggestionProvider } from "~/entity/suggestions/field-suggestion-provider";
import { formatDateSpan } from "~/lib/date-span";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCurrency } from "~/lib/number-format";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";
import { CopyableShortcode } from "~/ui/data-ink/copyable-shortcode";
import { Facts, FactsDensityProvider } from "~/ui/domain/facts";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { DateRangeField } from "~/ui/forms/date-span-field";
import {
  FormWrapper,
  NullableNumericField,
  PlainDateField,
  UnifiedTextField,
} from "~/ui/forms/form-utils";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  type PopoverHandle,
  PopoverHeader,
  PopoverTitle,
} from "~/ui/primitives/popover";
import { Overlay } from "~/ui/surfaces/overlay";
import { Stack } from "~/ui/surfaces/stack";

import { DuplicateMealButton } from "../meal/copy-meals";
import {
  dedupedProductLabel,
  formatLineQuantity,
  partitionReceiptLines,
} from "../purchase/purchase-receipt-lines";
import {
  CalendarItemAmount,
  CalendarItemPresentation,
  itemMetadata,
} from "./calendar-item-row";
import { calendarItemEditDescriptor } from "./calendar-kind-registry";

interface CalendarItemInspectorProps {
  handle: PopoverHandle<CalendarItem>;
}

export interface CalendarItemInspectorOperations {
  readonly mutationPort?: EntityMutationPort;
}

function CalendarItemInspector({ handle }: CalendarItemInspectorProps) {
  const [open, setOpen] = useState(false);
  return (
    <Popover handle={handle} onOpenChange={setOpen}>
      {({ payload }) => {
        const item = payload;
        return item ? (
          <CalendarInspectorOverlay
            key={calendarItemKey(item)}
            item={item}
            handle={handle}
            open={open}
          />
        ) : null;
      }}
    </Popover>
  );
}

function CalendarInspectorOverlay({
  item,
  handle,
  open,
}: CalendarItemInspectorProps & { item: CalendarItem; open: boolean }) {
  const isMobile = useIsMobile();
  const seededImage = fieldValueOf(item.source.fields.displayImages)?.[0];
  const displayImage = useEntityDisplayImage(
    { entityKind: item.kind, entityId: item.id },
    seededImage ?? undefined,
  );
  const content = (
    <CalendarInspectorBody
      item={item}
      onCancel={() => handle.close()}
      onSaved={() => handle.close()}
    />
  );

  if (isMobile) {
    return (
      <CalendarInspectorBody
        item={item}
        onCancel={() => handle.close()}
        onSaved={() => handle.close()}
        overlay={{
          open,
          onOpenChange: (next) => {
            if (!next) handle.close();
          },
        }}
      />
    );
  }

  return (
    <PopoverContent
      align="start"
      sideOffset={6}
      className="flex max-h-[80dvh] w-96 flex-col gap-0 overflow-hidden p-0"
      aria-label={`${item.interaction === "read-only" ? "View" : "Edit"} ${item.title}`}
    >
      <PopoverHeader className="shrink-0 border-b px-4 pt-3 pb-2.5">
        <div className="flex min-w-0 items-start gap-2.5">
          <EntityIdentityMark
            entity={item.kind}
            id={item.id}
            name={item.title}
            displayImage={displayImage}
            pixels={28}
            className="mt-0.5"
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-baseline gap-2">
              <PopoverTitle className="min-w-0 flex-1">
                {item.title}
              </PopoverTitle>
              <CalendarItemAmount
                item={item}
                className="text-base font-semibold"
              />
            </div>
            {item.kind === "meal" ? (
              <EntityQualityFact
                entity="meal"
                id={item.id}
                envelope={item.source.fields.dataQuality}
              />
            ) : null}
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <CopyableShortcode code={item.id} />
              <span aria-hidden>·</span>
              <span>{inspectorSubtitle(item)}</span>
            </div>
          </div>
        </div>
      </PopoverHeader>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">{content}</div>
    </PopoverContent>
  );
}

function inspectorSubtitle(item: CalendarItem): string {
  if (item.kind !== "purchase") return itemMetadata(item);
  const { principal } = partitionReceiptLines(item.lines);
  const countLabel =
    principal.length > 0
      ? `${principal.length} ${principal.length === 1 ? "item" : "items"}`
      : item.basis === "settlement"
        ? "Card only"
        : item.lines.length > 0
          ? `${item.lines.length} ${item.lines.length === 1 ? "line" : "lines"}`
          : null;
  return [
    formatDateSpan(item.startDate, null),
    item.occurrence === "refund" ? "Refund" : null,
    countLabel,
  ]
    .filter(Boolean)
    .join(" · ");
}

function CalendarInspectorBody({
  item,
  onCancel,
  onSaved,
  operations,
  overlay,
}: {
  item: CalendarItem;
  onCancel: () => void;
  onSaved?: () => void;
  operations?: CalendarItemInspectorOperations;
  overlay?: { open: boolean; onOpenChange: (open: boolean) => void };
}) {
  const edit = calendarItemEditDescriptor(item);
  if (edit.mode === "read-only") {
    const content = <ReadOnlyCalendarItem item={item} reason={edit.reason} />;
    return overlay ? (
      <Overlay
        {...overlay}
        title={item.title}
        description={inspectorSubtitle(item)}
      >
        {content}
      </Overlay>
    ) : (
      content
    );
  }
  return (
    <EditableCalendarItem
      item={item}
      edit={edit}
      onCancel={onCancel}
      onSaved={onSaved}
      operations={operations}
      overlay={overlay}
    />
  );
}

function EditableCalendarItem({
  item,
  edit,
  onCancel,
  onSaved,
  operations,
  overlay,
}: {
  item: CalendarItem;
  edit: Extract<
    ReturnType<typeof calendarItemEditDescriptor>,
    { mode: "editable" }
  >;
  onCancel: () => void;
  onSaved?: () => void;
  operations?: CalendarItemInspectorOperations;
  overlay?: { open: boolean; onOpenChange: (open: boolean) => void };
}) {
  const queryClient = useQueryClient();
  const session = useEntityEditSession(
    {
      entity: edit.entity,
      operation: "update",
      intent: edit.intent,
      surface: "calendar",
      record: edit.record,
    },
    operations,
  );
  // The edit session admits this item's entity before enum compilation.
  const options = useMemo(() => {
    switch (item.kind) {
      case "meal":
        return {
          kind: item.kind,
          mealType: fieldEnumOptions(queryClient, "meal", "mealType"),
          mealKind: fieldEnumOptions(queryClient, "meal", "mealKind"),
        };
      case "task":
        return {
          kind: item.kind,
          status: fieldEnumOptions(queryClient, "task", "status"),
        };
      default:
        return { kind: item.kind };
    }
  }, [queryClient, item.kind]);
  const formId = useId();
  const [submitting, setSubmitting] = useState(false);
  const busy = submitting || session.isPending;
  const error = entityEditBannerIssues(session.form.control, session.issues);

  const content = (
    <FormWrapper
      form={session.form}
      id={formId}
      hideActions={overlay != null}
      footerMode={overlay ? "dialog" : "inline"}
      onSubmittingChange={setSubmitting}
      onSubmit={async () => {
        await session.submit().then(async (result) => {
          if (!result.ok) return;
          await onSaved?.();
        });
      }}
      error={error}
      isPending={busy}
      onCancel={onCancel}
      submitButtonText="Save"
    >
      <UnifiedTextField
        form={session.form}
        name="name"
        label="Name"
        placeholder={item.kind === "meal" ? "Meal name (optional)" : "Name"}
        nullable={item.kind === "meal"}
      />
      {item.kind === "task" ? (
        <DateRangeField
          form={session.form}
          name="due"
          label="Due"
          semantics="deadline"
          clearable
        />
      ) : (
        <PlainDateField
          form={session.form}
          name="date"
          label="Date"
          {...fieldClearing(
            edit.entity,
            "date",
            item.kind === "expense",
            session.form.watch("cost"),
          )}
        />
      )}
      {options.kind === "meal" && (
        <FieldSuggestionProvider
          entity="meal"
          mode="edit"
          fieldKeys={["mealType", "mealKind"]}
        >
          <PickerField
            store="option"
            form={session.form}
            name="mealType"
            label="Meal type"
            options={options.mealType}
            nullable
            suggestField="mealType"
          />
          <PickerField
            store="option"
            form={session.form}
            name="mealKind"
            label="Kind"
            options={options.mealKind}
            suggestField="mealKind"
          />
        </FieldSuggestionProvider>
      )}
      {options.kind === "task" && (
        <>
          <PickerField
            store="option"
            form={session.form}
            name="status"
            label="Status"
            options={options.status}
          />
        </>
      )}
      {item.kind === "expense" && (
        <NullableNumericField
          form={session.form}
          name="cost"
          label="Planned cost"
          placeholder="0.00"
          prefix="$"
          step="0.01"
        />
      )}
      {item.kind === "meal" && <MealTotalsPendingNotice item={item} />}
      {item.kind === "meal" && (
        <DuplicateMealButton mealId={item.id} onDuplicated={onSaved} />
      )}
      <OpenFullRecord item={item} />
    </FormWrapper>
  );
  return overlay ? (
    <Overlay
      {...overlay}
      title={item.title}
      description={itemMetadata(item)}
      bodyMode="form"
      pending={busy}
      primary={{ label: "Save", pendingLabel: "Saving…", form: formId }}
      onCancel={onCancel}
    >
      {content}
    </Overlay>
  ) : (
    content
  );
}

function MealTotalsPendingNotice({ item }: { item: CalendarItem }) {
  if (
    item.kind !== "meal" ||
    (item.mealTotals.cost.status !== "pending" &&
      item.mealTotals.kcal.status !== "pending")
  )
    return null;
  return (
    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <CircleDashedIcon className="size-3.5 shrink-0" aria-hidden />
      <span>Calculating cost and nutrition totals…</span>
    </p>
  );
}

function PersonChip({
  party,
  inherited,
}: {
  party: { id: string; name: string; inherited: boolean };
  inherited?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-1">
      <EntityIdentityMark
        entity="ledgerParty"
        id={party.id}
        name={party.name}
        displayImage={null}
        size="compact"
      />
      <span>{party.name}</span>
      {(inherited ?? party.inherited) && <InheritedMarker />}
    </span>
  );
}

function ReadOnlyCalendarItem({
  item,
  reason,
}: {
  item: CalendarItem;
  reason: string;
}) {
  const isPurchase = item.kind === "purchase";
  const facts = [
    ...(!isPurchase
      ? [
          {
            label: spansOneDay(item) ? "Date" : "Dates",
            value: formatDateSpan(
              item.startDate,
              spansOneDay(item) ? null : lastDay(item),
            ),
          },
          {
            label: "Amount",
            value:
              item.kind === "expense" && item.cost != null
                ? formatCurrency(item.cost)
                : undefined,
            className: "font-mono tabular-nums",
          },
        ]
      : []),
    ...spendingFacts(item),
  ].filter((fact) => fact.value !== undefined);

  return (
    <Stack gap="sm">
      {/* Spending facts below restate the card, so only other sources show it. */}
      {item.kind !== "expense" && item.kind !== "purchase" && (
        <div className="border-y py-2">
          <CalendarItemPresentation item={item} variant="card" />
        </div>
      )}
      {item.kind === "meal" && <MealTotalsPendingNotice item={item} />}
      {facts.length > 0 && (
        <FactsDensityProvider density="compact">
          <Facts layout="list" facts={facts} />
        </FactsDensityProvider>
      )}
      {(item.kind === "expense" || item.kind === "purchase") && (
        <ProductCategoryBreakdown item={item} />
      )}
      {item.kind === "purchase" && <PurchaseBreakdown item={item} />}
      {item.kind === "purchase" && item.evidenceNote && (
        <p className="text-xs text-warning-ink">{item.evidenceNote}</p>
      )}
      {isHoverPreviewEntity(item.kind) ? (
        <EntityPreviewContent
          key={`${item.kind}:${item.id}`}
          entity={item.kind}
          id={item.id}
          density="rich"
          showOpenAction={false}
          showIdentityHeader={false}
          excludeRelationTargets={
            item.kind === "purchase" ? ["expense"] : undefined
          }
        />
      ) : null}
      <p className="text-xs text-muted-foreground">{reason}</p>
      <div className="sticky -bottom-3 -mx-4 -mb-3 border-t bg-sheet/95 px-4 py-2.5 backdrop-blur-xs">
        <OpenFullRecord item={item} />
      </div>
    </Stack>
  );
}

type SpendingItem = Extract<CalendarItem, { kind: "expense" | "purchase" }>;

const lastDay = (item: CalendarItem) =>
  formatPlainDate(addDays(parsePlainDate(item.endDateExclusive), -1));
const spansOneDay = (item: CalendarItem) => lastDay(item) === item.startDate;

const PURCHASE_BASIS_LABELS = {
  stated_total: "Receipt total",
  expense_lines: "Sum of spending lines",
  settlement: "Card settlement",
  unknown: "Unknown",
} satisfies Record<
  Extract<CalendarItem, { kind: "purchase" }>["basis"],
  string
>;

/** Category, Project, purchaser and beneficiary facts; inherited attribution keeps its marker here. */
function spendingFacts(item: CalendarItem) {
  if (item.kind !== "expense" && item.kind !== "purchase") return [];
  const context = item.spendingContext;
  const categories = context?.spendingCategories ?? [];
  const parties = context?.parties ?? [];
  const beneficiarySource = context?.beneficiarySources[0];
  const purchaser = item.kind === "purchase" ? item.purchaser : null;
  const sameSinglePerson =
    purchaser !== null &&
    parties.length === 1 &&
    parties[0]?.id === purchaser.id;
  const showBasis =
    item.kind === "purchase" &&
    (item.basis === "settlement" ||
      item.basis === "unknown" ||
      item.cost !== item.ledgerAmount ||
      Boolean(item.evidenceNote));
  const whyBeneficiary = beneficiarySource ? (
    <WhyValue
      entity="expense"
      id={beneficiarySource.id}
      field="effectiveBeneficiaries"
      label={`${item.title} beneficiaries`}
    />
  ) : null;

  return [
    ...(showBasis
      ? [
          {
            label: "Amount basis",
            value: PURCHASE_BASIS_LABELS[item.basis],
          },
        ]
      : []),
    {
      label:
        categories.length > 1 ? "Spending categories" : "Spending category",
      value: categories.length ? (
        <span className="flex min-w-0 flex-col items-start gap-1">
          {categories.map((category) => (
            <span
              key={category.id}
              className="flex max-w-full min-w-0 items-center gap-1.5"
            >
              <SpendingCategoryLabel
                id={category.id}
                name={category.name}
                emoji={category.emoji}
              />
              {categories.length > 1 && category.amount !== null && (
                <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                  {formatCurrency(category.amount)}
                </span>
              )}
            </span>
          ))}
        </span>
      ) : undefined,
    },
    {
      label: "Project",
      value: context?.projectNames.length
        ? context.projectNames.join(", ")
        : undefined,
    },
    ...(sameSinglePerson && purchaser
      ? [
          {
            label: "Bought by & for",
            value: (
              <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
                <PersonChip
                  party={purchaser}
                  inherited={
                    purchaser.inherited || Boolean(parties[0]?.inherited)
                  }
                />
                {whyBeneficiary}
              </span>
            ),
          },
        ]
      : [
          ...(purchaser
            ? [
                {
                  label: "Bought by",
                  value: <PersonChip party={purchaser} />,
                },
              ]
            : []),
          {
            label: "For",
            value: parties.length ? (
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                {parties.map((party) => (
                  <PersonChip key={party.id} party={party} />
                ))}
                {whyBeneficiary}
              </span>
            ) : undefined,
          },
        ]),
  ];
}

/** Lines grouped by their Product's category when a purchase spans multiple categories. */
function ProductCategoryBreakdown({ item }: { item: SpendingItem }) {
  const categories = item.spendingContext?.productCategories ?? [];
  if (categories.length < 2) return null;
  return (
    <Stack gap="xs">
      <span className="text-xs font-medium text-muted-foreground">
        By item category
      </span>
      <RecordList aria-label="Spending by item category">
        {categories.map((category) => (
          <RecordRow
            key={category.id}
            clip={false}
            primary={
              <CategoryLabelById id={category.id} name={category.name} />
            }
            secondary={`${category.lineCount} ${category.lineCount === 1 ? "line" : "lines"}`}
            trailing={
              category.amount === null ? (
                "Unknown amount"
              ) : (
                <span className="font-mono tabular-nums">
                  {formatCurrency(category.amount)}
                </span>
              )
            }
          />
        ))}
      </RecordList>
    </Stack>
  );
}

function PurchaseLineMark({
  line,
  purchaseImage,
}: {
  line: Extract<CalendarItem, { kind: "purchase" }>["lines"][number];
  purchaseImage: ImageUrlSummary | null;
}) {
  const expenseImage = useEntityDisplayImage({
    entityKind: "expense",
    entityId: line.id,
  });
  if (line.productId) {
    return (
      <Link
        {...entityDetailLink("product", line.productId)}
        className="shrink-0 rounded focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
        title={line.productName ?? line.name}
      >
        <EntityIdentityMark
          entity="product"
          id={line.productId}
          name={line.productName ?? line.name}
          displayImage={line.productImage ?? expenseImage ?? purchaseImage}
          size="row"
        />
      </Link>
    );
  }
  return (
    <EntityIdentityMark
      entity="expense"
      id={line.id}
      name={line.name}
      displayImage={expenseImage ?? purchaseImage}
      size="row"
    />
  );
}

function PurchaseBreakdown({
  item,
}: {
  item: Extract<CalendarItem, { kind: "purchase" }>;
}) {
  const { principal, adjustments } = partitionReceiptLines(item.lines);
  const seededPurchaseImage = fieldValueOf(
    item.source.fields.displayImages,
  )?.[0];
  const purchaseImage = useEntityDisplayImage(
    { entityKind: "purchase", entityId: item.id },
    seededPurchaseImage ?? undefined,
  );
  return (
    <Stack gap="xs">
      {item.cost !== item.ledgerAmount && (
        <FactsDensityProvider density="compact">
          <Facts
            layout="list"
            facts={[
              {
                label: "Recorded spend",
                value: formatCurrency(item.ledgerAmount),
                className: "font-mono tabular-nums",
              },
            ]}
          />
        </FactsDensityProvider>
      )}
      {principal.length > 0 ? (
        <RecordList aria-label="Purchase items">
          {principal.map((line) => {
            const qty = formatLineQuantity(line.productQuantity);
            const productSubtitle = dedupedProductLabel(
              line.name,
              line.productName,
            );
            return (
              <RecordRow
                key={line.id}
                clip={false}
                leading={
                  <PurchaseLineMark line={line} purchaseImage={purchaseImage} />
                }
                primary={
                  <span className="inline-flex min-w-0 flex-wrap items-baseline gap-1.5">
                    <EntityRefLink
                      entity="expense"
                      id={line.id}
                      name={line.name}
                      bare
                    />
                    {qty && (
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {qty}
                      </span>
                    )}
                  </span>
                }
                secondary={
                  productSubtitle ? (
                    line.productId ? (
                      <EntityRefLink
                        entity="product"
                        id={line.productId}
                        name={productSubtitle}
                        bare
                      />
                    ) : (
                      productSubtitle
                    )
                  ) : undefined
                }
                trailing={
                  line.cost === null ? (
                    "Unknown amount"
                  ) : (
                    <span className="font-mono tabular-nums">
                      {formatCurrency(line.cost)}
                    </span>
                  )
                }
              />
            );
          })}
        </RecordList>
      ) : adjustments.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No spending lines recorded.
        </p>
      ) : null}
      {adjustments.length > 0 && (
        <div
          aria-label="Purchase adjustments"
          className="flex flex-col gap-1 border-t border-border/70 pt-1.5 text-xs text-muted-foreground"
        >
          {adjustments.map((line) => (
            <div
              key={line.id}
              className="flex min-w-0 items-baseline justify-between gap-2"
            >
              <EntityRefLink
                entity="expense"
                id={line.id}
                name={line.name}
                bare
                className="min-w-0 truncate"
              />
              <span
                className={
                  line.cost != null && line.cost < 0
                    ? "shrink-0 font-mono text-positive tabular-nums"
                    : "shrink-0 font-mono tabular-nums"
                }
              >
                {line.cost === null
                  ? "Unknown"
                  : line.cost < 0
                    ? `−${formatCurrency(Math.abs(line.cost))}`
                    : formatCurrency(line.cost)}
              </span>
            </div>
          ))}
        </div>
      )}
    </Stack>
  );
}

function OpenFullRecord({ item }: { item: CalendarItem }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      render={<Link {...entityDetailLink(item.kind, item.id)} />}
      nativeButton={false}
    >
      Open full record
      <ArrowSquareOutIcon className="size-3.5" />
    </Button>
  );
}

export { CalendarInspectorBody, CalendarItemInspector, EditableCalendarItem };
