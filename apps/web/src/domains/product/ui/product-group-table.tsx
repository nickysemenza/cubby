import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  ProductShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  differingGroupFactKeys,
  formatGroupMemberDiff,
  PRODUCT_GROUP_FACT_LABELS,
  productGroupTitle,
  type ProductGroupOut,
} from "@cubby/schemas/product-group";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { cn } from "cn";
import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";

import {
  ComparisonFact,
  ComparisonStock,
  LastPaidCell,
  UnitPriceCell,
} from "~/domains/product/ui/product-comparison-cells";
import {
  comparisonFactLabels,
  comparisonFacts,
  comparisonPricePositions,
} from "~/domains/product/ui/product-comparison-model";
import { ProductPurchasedCell } from "~/domains/product/ui/product-purchased";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityIcon } from "~/entity/entities";
import type {
  CustomSectionPlace,
  DetailSlotComponent,
} from "~/entity/entity-detail/detail-slots";
import { useReportSectionLoad } from "~/entity/entity-detail/detail-slots";
import { entityListFor } from "~/entity/entity-list";
import {
  pagination,
  pickerQueryState,
} from "~/entity/picker/entity-search-hooks";
import { Picker } from "~/entity/picker/picker";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Image } from "~/ui/domain/image";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { AddIcon } from "~/ui/icons/add.gen";
import { RemoveIcon } from "~/ui/icons/remove.gen";
import { Button } from "~/ui/primitives/button";
import { DropdownMenuItem } from "~/ui/primitives/dropdown-menu";
import { showErrorToast } from "~/ui/primitives/error-details";
import { NoneValue } from "~/ui/primitives/none-value";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { LazyMoreMenu } from "~/ui/surfaces/more-menu-trigger";
import { Overlay } from "~/ui/surfaces/overlay";

import {
  removeMemberCorrection,
  type ProductGroupMember,
} from "./product-group-model";

const EMPTY_MEMBERS: readonly ProductGroupMember[] = [];
const EMPTY_DIFFERING_FACTS: ProductGroupOut["differingFacts"] = [];

function MemberName({
  member,
  isCurrent,
  wrap = false,
}: {
  member: ProductGroupMember;
  isCurrent: boolean;
  wrap?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 items-center",
        wrap ? "flex-wrap gap-1.5" : "gap-2",
      )}
    >
      {isCurrent ? (
        <>
          <span
            className={cn(
              "min-w-0 font-medium text-foreground",
              wrap ? "text-sm/snug break-words" : "truncate text-sm",
            )}
          >
            {member.name}
          </span>
          <span className="shrink-0 rounded-chip border border-border bg-background px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
            Current
          </span>
        </>
      ) : (
        <EntityRefLink
          entity="product"
          id={member.id}
          name={member.name}
          bare
          className={
            wrap ? "text-sm/snug break-words" : "min-w-0 truncate text-sm"
          }
        />
      )}
    </div>
  );
}

function MemberActionsMenu({
  member,
  disabled,
  onRemove,
}: {
  member: ProductGroupMember;
  disabled: boolean;
  onRemove: (member: ProductGroupMember) => void;
}) {
  return (
    <LazyMoreMenu
      aria-label={`Actions for ${member.name}`}
      size="icon-sm"
      disabled={disabled}
      stopPropagation
      items={() => (
        <DropdownMenuItem onClick={() => onRemove(member)}>
          <RemoveIcon aria-hidden />
          Not the same item
        </DropdownMenuItem>
      )}
    />
  );
}

function MemberThumbnail({
  member,
  factSummary,
}: {
  member: ProductGroupMember;
  factSummary?: string;
}) {
  if (!member.imageUrl) {
    return (
      <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-chip bg-well text-muted-foreground outline-1 -outline-offset-1 outline-(--thumbnail-ring-color)">
        <EntityIcon entity="product" className="size-4" aria-hidden />
      </span>
    );
  }
  return (
    <Image
      src={member.imageUrl}
      alt={member.name}
      size={32}
      displayWidth={32}
      fit="contain"
      preview
      previewMeta={{
        title: member.name,
        subtitle: factSummary,
      }}
      className="rounded-chip border-0 bg-logo-plate outline-1 -outline-offset-1 outline-(--thumbnail-ring-color)"
    />
  );
}

export function SameBrandProductPicker({
  productId,
  brandId,
  existingIds,
  open,
  disabled,
  onPick,
}: {
  productId: ProductShortcode;
  brandId: VendorShortcode;
  existingIds?: ReadonlySet<string>;
  open: boolean;
  disabled: boolean;
  onPick: (pickedId: ProductShortcode) => void;
}) {
  const [searchQuery, setSearchQuery] = useState("");
  const trimmedQuery = searchQuery.trim();

  const candidates = useInfiniteQuery({
    ...entityListFor("product").infiniteQueryOptions({
      filters: {
        brandId: [brandId],
        ...(trimmedQuery ? { searchQuery: trimmedQuery } : {}),
      },
      pagination,
    }),
    enabled: open,
  });

  const items = useMemo<ComboboxItem<ProductShortcode>[]>(() => {
    const seen = new Set<string>();
    const out: ComboboxItem<ProductShortcode>[] = [];
    for (const page of candidates.data?.pages ?? []) {
      for (const row of page.items) {
        if (
          row.id === productId ||
          existingIds?.has(row.id) ||
          seen.has(row.id)
        )
          continue;
        seen.add(row.id);
        out.push({ id: row.id, name: row.name });
      }
    }
    return out;
  }, [candidates.data, existingIds, productId]);

  const queryState = pickerQueryState(candidates);

  return (
    <Picker
      entity="product"
      label="Same-brand product"
      placeholder="Search same-brand products…"
      disabled={disabled}
      items={items}
      value={null}
      setValue={(next) => {
        if (!next) return;
        setSearchQuery("");
        onPick(next.id);
      }}
      onSearchChange={setSearchQuery}
      {...queryState}
    />
  );
}

function AddSizePopover({
  productId,
  brandId,
  existingIds,
  disabled,
  onPick,
}: {
  productId: ProductShortcode;
  brandId: VendorShortcode;
  existingIds: ReadonlySet<string>;
  disabled: boolean;
  onPick: (pickedId: ProductShortcode) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
          />
        }
      >
        <AddIcon className="size-3.5" aria-hidden />
        Add a size
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 max-w-[calc(100vw-2rem)]">
        <PopoverHeader>
          <PopoverTitle>Add a size from the same brand</PopoverTitle>
        </PopoverHeader>
        <SameBrandProductPicker
          productId={productId}
          brandId={brandId}
          existingIds={existingIds}
          open={open}
          disabled={disabled}
          onPick={(pickedId) => {
            setOpen(false);
            onPick(pickedId);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

export function ProductGroupSection({
  productId,
  brandId,
  place,
}: {
  productId: ProductShortcode;
  brandId: VendorShortcode | null;
  place: CustomSectionPlace;
}) {
  const queryClient = useQueryClient();
  const groupQuery = useQuery(
    productOperations.group.queryOptions({ id: productId }),
  );
  const groupData =
    groupQuery.data && "members" in groupQuery.data
      ? groupQuery.data
      : undefined;
  const members = groupData?.members ?? EMPTY_MEMBERS;
  const isEmpty = members.length < 2;
  useReportSectionLoad(
    place,
    groupQuery.isPending
      ? { state: "pending" }
      : groupQuery.isError
        ? {
            state: "error",
            error: groupQuery.error,
            retry: () => {
              void groupQuery.refetch();
            },
          }
        : isEmpty
          ? { state: "empty", count: 0 }
          : { state: "ready", count: members.length },
  );

  const differingFacts = groupData?.differingFacts ?? EMPTY_DIFFERING_FACTS;
  const factKeys = useMemo(
    () => differingFacts.map((fact) => fact.key),
    [differingFacts],
  );
  const title = groupData?.title ?? "Sizes";
  const comparison = useMemo(() => {
    const facts = new Map(
      members.map((member) => [member.id, comparisonFacts(member.facts)]),
    );
    return {
      facts,
      labels: comparisonFactLabels(facts.values()),
      positions: comparisonPricePositions(members),
    };
  }, [members]);
  const showUnitPrice = useMemo(
    () => members.some(({ unitPrice }) => unitPrice !== null),
    [members],
  );
  const existingIds = useMemo(
    () => new Set(members.map((member) => member.id)),
    [members],
  );

  const correctMutation = useMutation({
    ...productOperations.correctGroup.mutationOptions(),
    onSuccess: (updated, variables) => {
      const key = productOperations.group.queryKey({ id: productId });
      if (variables.id === productId) {
        queryClient.setQueryData(key, updated);
      } else if (
        variables.correction.kind === "with" &&
        variables.correction.productId === productId
      ) {
        queryClient.setQueryData(key, {
          ...updated,
          productId,
        });
      } else if (variables.correction.kind === "not_with") {
        queryClient.setQueryData<ProductGroupOut>(key, (current) => {
          if (!current) return current;
          const remaining = current.members.filter(
            (member) => member.id !== variables.id,
          );
          const nextMembers = remaining.length < 2 ? [] : remaining;
          const nextKeys = differingGroupFactKeys(
            nextMembers.map(({ facts }) => facts),
          );
          return {
            productId: current.productId,
            title: productGroupTitle(nextKeys),
            differingFacts: nextKeys.map((factKey) => ({
              key: factKey,
              label: PRODUCT_GROUP_FACT_LABELS[factKey],
            })),
            members: nextMembers,
          };
        });
      }
      void invalidateOperationTags(queryClient, ripple.product);
    },
    onError: (error) => showErrorToast(error),
  });

  const [pendingDissolve, setPendingDissolve] =
    useState<ProductGroupMember | null>(null);

  const commitRemoveMember = useCallback(
    (member: ProductGroupMember) => {
      const input = removeMemberCorrection(productId, member.id, members);
      if (!input) return;
      const peerId =
        member.id === productId
          ? members.find((candidate) => candidate.id !== member.id)?.id
          : productId;
      correctMutation.mutate(input, {
        onSuccess: () => {
          setPendingDissolve(null);
          toast.success(`Removed ${member.name} from this group`, {
            action: peerId
              ? {
                  label: "Undo",
                  onClick: () => {
                    correctMutation.mutate(
                      {
                        id: member.id,
                        correction: { kind: "with", productId: peerId },
                      },
                      {
                        onSuccess: () => {
                          toast.success(`Restored ${member.name} to group`);
                        },
                      },
                    );
                  },
                }
              : undefined,
          });
        },
      });
    },
    [correctMutation, members, productId],
  );

  const handleRemoveMember = useCallback(
    (member: ProductGroupMember) => {
      if (members.length <= 2) {
        setPendingDissolve(member);
        return;
      }
      commitRemoveMember(member);
    },
    [commitRemoveMember, members.length],
  );

  const handleAddMember = useCallback(
    (pickedId: ProductShortcode) => {
      correctMutation.mutate(
        {
          id: pickedId,
          correction: { kind: "with", productId },
        },
        {
          onSuccess: () => {
            toast.success("Added to group");
          },
        },
      );
    },
    [correctMutation, productId],
  );

  const columns = useMemo<StaticTableColumn<ProductGroupMember>[]>(() => {
    const cols: StaticTableColumn<ProductGroupMember>[] = [
      {
        id: "photo",
        header: <span className="sr-only">Photo</span>,
        width: "48px",
        headClassName: "px-2.5",
        cellClassName: "w-11 px-2.5 py-2",
        cell: (member) => (
          <MemberThumbnail
            member={member}
            factSummary={
              formatGroupMemberDiff(member.facts, factKeys) ?? undefined
            }
          />
        ),
      },
      {
        id: "product",
        header: "Product",
        headClassName: "min-w-44",
        cellClassName: "py-2",
        cell: (member) => (
          <MemberName member={member} isCurrent={member.id === productId} />
        ),
      },
      ...comparison.labels.map(
        (label): StaticTableColumn<ProductGroupMember> => ({
          id: `fact-${label}`,
          header: label,
          numeric: label === "Per pack",
          headClassName: "whitespace-nowrap",
          cellClassName: "py-2 text-sm whitespace-nowrap text-foreground",
          cell: (member) => {
            const value = comparison.facts.get(member.id)?.get(label);
            return value ? (
              <ComparisonFact
                label={label}
                value={value}
                color={member.color}
              />
            ) : (
              <NoneValue />
            );
          },
        }),
      ),
      {
        id: "onHand",
        header: "On hand",
        numeric: true,
        headClassName: "whitespace-nowrap",
        cellClassName: "py-2 text-sm whitespace-nowrap",
        cell: (member) => <ComparisonStock product={member} />,
      },
      {
        id: "purchased",
        header: "Purchased",
        align: "right",
        cellClassName: "py-2",
        cell: (member) => <ProductPurchasedCell purchased={member.purchased} />,
      },
      {
        id: "lastPaid",
        header: "Last paid",
        align: "right",
        headClassName: "whitespace-nowrap",
        cellClassName: "py-2",
        cell: (member) => (
          <LastPaidCell
            price={member.lastPaid?.price ?? null}
            date={member.lastPaid?.date}
            position={comparison.positions.lastPaid.get(member.id)}
          />
        ),
      },
    ];
    if (showUnitPrice) {
      cols.push({
        id: "unitPrice",
        header: "Unit price",
        align: "right",
        headClassName: "whitespace-nowrap",
        cellClassName: "py-2",
        cell: (member) => (
          <UnitPriceCell
            label={member.unitPrice?.label}
            position={comparison.positions.unitPrice.get(member.id)}
          />
        ),
      });
    }
    cols.push({
      id: "actions",
      header: <span className="sr-only">Actions</span>,
      width: "44px",
      align: "right",
      headClassName: "px-2",
      cellClassName: "w-10 px-2 py-2",
      cell: (member) => (
        <MemberActionsMenu
          member={member}
          disabled={correctMutation.isPending}
          onRemove={handleRemoveMember}
        />
      ),
    });
    return cols;
  }, [
    comparison,
    correctMutation.isPending,
    factKeys,
    handleRemoveMember,
    productId,
    showUnitPrice,
  ]);

  if (isEmpty) return null;

  const headingId = place.anchor("group-heading");

  return (
    <section
      aria-labelledby={headingId}
      data-slot="product-group-table"
      className="space-y-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h2
            id={headingId}
            className="text-sm font-semibold text-foreground-strong"
          >
            {title}
          </h2>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {formatCount(members.length)}
          </span>
        </div>
        {brandId ? (
          <AddSizePopover
            productId={productId}
            brandId={brandId}
            existingIds={existingIds}
            disabled={correctMutation.isPending}
            onPick={handleAddMember}
          />
        ) : null}
      </div>

      {/* Desktop & tablet table */}
      <div className="hidden overflow-x-auto rounded-md border border-border bg-card sm:block">
        <StaticTable
          aria-labelledby={headingId}
          layout="content"
          rows={members}
          columns={columns}
          rowKey={(member) => member.id}
          rowClassName={(member) =>
            cn(
              "border-b border-hairline-soft last:border-b-0",
              member.id === productId && "bg-[var(--row-selected)]",
            )
          }
        />
      </div>

      {/* Narrow mobile layout (390 px) */}
      <ul
        aria-labelledby={headingId}
        className="divide-y divide-hairline-soft overflow-hidden rounded-md border border-border bg-card sm:hidden"
      >
        {members.map((member) => {
          const isCurrent = member.id === productId;
          const summary =
            formatGroupMemberDiff(member.facts, factKeys) ?? undefined;
          const facts = comparison.facts.get(member.id);
          return (
            <li
              key={member.id}
              aria-current={isCurrent ? "true" : undefined}
              data-current-member={isCurrent ? "true" : undefined}
              className={cn(
                "flex items-start gap-2.5 px-3 py-2.5",
                isCurrent && "bg-[var(--row-selected)]",
              )}
            >
              <MemberThumbnail member={member} factSummary={summary} />
              <div className="min-w-0 flex-1 space-y-1">
                <MemberName member={member} isCurrent={isCurrent} wrap />
                {facts?.size ? (
                  <div className="flex flex-wrap gap-1.5 text-xs text-foreground">
                    {comparison.labels.map((label) => {
                      const value = facts.get(label);
                      return value ? (
                        <span
                          key={label}
                          className="inline-flex items-center gap-1 rounded-chip bg-muted px-1.5 py-0.5 text-2xs font-medium"
                        >
                          {label}:{" "}
                          <ComparisonFact
                            label={label}
                            value={value}
                            color={member.color}
                            size="sm"
                          />
                        </span>
                      ) : null;
                    })}
                  </div>
                ) : null}
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                  <span>
                    On hand:{" "}
                    <span className="font-mono text-foreground">
                      <ComparisonStock product={member} />
                    </span>
                  </span>
                  <span>
                    Purchased:{" "}
                    <ProductPurchasedCell purchased={member.purchased} />
                  </span>
                  {member.lastPaid ? (
                    <LastPaidCell
                      price={member.lastPaid.price}
                      date={member.lastPaid.date}
                      position={comparison.positions.lastPaid.get(member.id)}
                    />
                  ) : null}
                  {member.unitPrice ? (
                    <UnitPriceCell
                      label={member.unitPrice.label}
                      position={comparison.positions.unitPrice.get(member.id)}
                    />
                  ) : null}
                </div>
              </div>
              <MemberActionsMenu
                member={member}
                disabled={correctMutation.isPending}
                onRemove={handleRemoveMember}
              />
            </li>
          );
        })}
      </ul>
      <ConfirmDialog
        open={pendingDissolve !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDissolve(null);
        }}
        irreversible={false}
        title="Dissolve this product group?"
        description={
          pendingDissolve
            ? `Removing ${pendingDissolve.name} leaves only one product, which dissolves this group. You can group them again at any time.`
            : ""
        }
        action="Remove from group"
        pendingAction="Removing…"
        pending={correctMutation.isPending}
        onConfirm={() => {
          if (pendingDissolve) commitRemoveMember(pendingDissolve);
        }}
      />
    </section>
  );
}

export function SameItemAsDialog({
  open,
  onOpenChange,
  productId,
  productName,
  brandId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  productId: ProductShortcode;
  productName: string;
  brandId: VendorShortcode;
}) {
  const queryClient = useQueryClient();
  const groupMutation = useMutation({
    ...productOperations.correctGroup.mutationOptions(),
    onSuccess: (updated) => {
      queryClient.setQueryData(
        productOperations.group.queryKey({ id: productId }),
        updated,
      );
      void invalidateOperationTags(queryClient, ripple.product);
      toast.success("Grouped products");
      onOpenChange(false);
    },
    onError: (error) => showErrorToast(error),
  });

  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      title="Same item as…"
      description={`Pick another product of the same brand to group with ${productName}.`}
      size="sm"
      pending={groupMutation.isPending}
    >
      <SameBrandProductPicker
        productId={productId}
        brandId={brandId}
        open={open}
        disabled={groupMutation.isPending}
        onPick={(pickedId) =>
          groupMutation.mutate({
            id: productId,
            correction: { kind: "with", productId: pickedId },
          })
        }
      />
    </Overlay>
  );
}

export const ProductGroupSlot: DetailSlotComponent<"product"> = ({
  record: product,
  place,
}) => (
  <ProductGroupSection
    productId={product.id}
    brandId={fieldValueOf(product.fields.brandId)}
    place={place}
  />
);
