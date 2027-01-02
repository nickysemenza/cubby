import {
  financialTransactionShortcode,
  purchaseShortcode,
  shortcode,
} from "@cubby/schemas/identifiers";
import {
  settlementAllocationDraft,
  type PurchaseSettlementSuggestOut,
  type SettlementAllocationDraft,
} from "@cubby/schemas/purchase";
import { useDebouncedValue } from "@tanstack/react-pacer";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { z } from "zod";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { financialTransaction as financeOperations } from "~/integrations/tanstack-query/generated/domains/financialTransaction.gen";
import { purchase as purchaseOperations } from "~/integrations/tanstack-query/generated/domains/purchase.gen";
import { formatCurrency } from "~/lib/number-format";
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";

import {
  SettlementCandidateList,
  type SettlementCandidate,
} from "./settlement-candidate-list";

type AllocationRow = SettlementAllocationDraft & { key: string };

/** A well-formed placeholder for the disabled check; never sent. */
const IDLE_TRANSACTION = shortcode("FTX-2222");

const settledDraft = z.object({
  transactionId: financialTransactionShortcode,
  allocations: z.array(settlementAllocationDraft),
});

const MAX_ALLOCATION_ROWS = 50;

const REFUSED = "These allocations cannot be saved.";

const withKeys = (
  rows: readonly SettlementAllocationDraft[],
): AllocationRow[] => rows.map((row) => ({ ...row, key: crypto.randomUUID() }));
const bare = ({
  purchaseId,
  amount,
}: AllocationRow): SettlementAllocationDraft => ({
  purchaseId,
  amount,
});

/**
 * Review unallocated charges and refunds near an order, and allocate one across Purchases. Which
 * entries are candidates, how they are worded, the rows an allocation starts from and whether the
 * typed rows can be saved are all the server's (`purchase.settlementCandidates`,
 * `purchase.checkSettlementAllocation`); the save is the transaction's own allocation update,
 * which validates again. Nothing is selected or saved on a suggestion's account.
 */
export function MatchStatementDialog({
  purchaseId,
  open,
  onOpenChange,
}: {
  purchaseId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  // Each review visit owns its chosen transaction and editable allocation rows.
  // Reopening must not reuse either the prior draft or a pre-save candidate.
  return open ? (
    <MatchStatementReview purchaseId={purchaseId} onOpenChange={onOpenChange} />
  ) : null;
}

function MatchStatementReview({
  purchaseId,
  onOpenChange,
}: {
  purchaseId: string;
  onOpenChange: (open: boolean) => void;
}) {
  const [selected, setSelected] = useState<FinancialTransactionOut | null>(
    null,
  );
  const [rows, setRows] = useState<AllocationRow[]>([]);
  const queryClient = useQueryClient();
  const candidatesQuery = useQuery({
    ...purchaseOperations.settlementCandidates.queryOptions({ purchaseId }),
    staleTime: 0,
    refetchOnMount: "always",
  });
  const review =
    candidatesQuery.fetchStatus === "idle" && candidatesQuery.isSuccess
      ? candidatesQuery.data
      : undefined;
  const update = useMutation(
    financeOperations.allocateSettlement.mutationOptions(),
  );
  // Advisory only: the result reorders and badges bounded candidates, and never
  // selects or allocates on the person's behalf.
  const suggest = useMutation(
    purchaseOperations.suggestSettlementMatch.mutationOptions(),
  );
  const suggestion: PurchaseSettlementSuggestOut | null = suggest.isError
    ? {
        status: "unavailable",
        error: String(suggest.error),
        note: `Suggestion unavailable: ${String(suggest.error)}`,
      }
    : (suggest.data ?? null);

  // Debounce one primitive key pairing the chosen entry with its rows, so the two change
  // together and an idle dialog never re-renders on a fresh array.
  const draftKey = JSON.stringify({
    transactionId: selected?.id ?? IDLE_TRANSACTION,
    allocations: rows.length <= MAX_ALLOCATION_ROWS ? rows.map(bare) : [],
  });
  const [settledKey] = useDebouncedValue(draftKey, { wait: 250 });
  const settled = useMemo(
    () => settledDraft.parse(JSON.parse(settledKey)),
    [settledKey],
  );
  const [saving, setSaving] = useState(false);
  // `queryOptions` parses its input, so it needs a well-formed code even while no entry is
  // chosen; the query waits until the debounced draft is the chosen entry's.
  const check = useQuery({
    ...purchaseOperations.checkSettlementAllocation.queryOptions(settled),
    enabled:
      selected !== null &&
      rows.length <= MAX_ALLOCATION_ROWS &&
      settled.transactionId === selected.id,
    placeholderData: keepPreviousData,
  });

  const currentCheck =
    draftKey === settledKey && check.isSuccess && !check.isPlaceholderData
      ? check.data
      : undefined;
  const choose = (candidate: SettlementCandidate) => {
    setSelected(candidate.transaction);
    setRows(withKeys(candidate.proposedAllocations));
  };
  const edit = (index: number, patch: Partial<SettlementAllocationDraft>) =>
    setRows((current) =>
      current.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row,
      ),
    );
  const saveAllocation = async () => {
    if (
      !selected ||
      !currentCheck?.allocations ||
      rows.length > MAX_ALLOCATION_ROWS
    )
      return;
    setSaving(true);
    try {
      const latest = await queryClient.fetchQuery({
        ...purchaseOperations.checkSettlementAllocation.queryOptions({
          transactionId: selected.id,
          allocations: rows.map(bare),
        }),
        staleTime: 0,
      });
      if (!latest.allocations) throw new Error(latest.reason ?? REFUSED);
      await update.mutateAsync({
        transactionId: selected.id,
        priorAllocations: selected.allocations,
        allocations: latest.allocations,
      });
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Overlay
      open
      onOpenChange={onOpenChange}
      size="xl"
      title="Match statement activity"
      description="Review unallocated charges and refunds near this order. Allocate the full statement amount across Purchases before saving."
      onCancel={() => onOpenChange(false)}
      error={currentCheck?.reason}
      primary={{
        label: "Save allocation",
        pending: update.isPending,
        disabled:
          !currentCheck?.allocations || rows.length > MAX_ALLOCATION_ROWS,
        onClick: saveAllocation,
      }}
    >
      {candidatesQuery.isPending || candidatesQuery.fetchStatus !== "idle" ? (
        <LoadingLine
          label={
            candidatesQuery.fetchStatus === "paused"
              ? "Waiting for a connection to check statement activity…"
              : "Checking statement activity…"
          }
        />
      ) : null}
      {candidatesQuery.isError ? (
        <QueryError query={candidatesQuery} title="statement activity" />
      ) : null}
      {review?.message ? <Description>{review.message}</Description> : null}
      <div className="@container" inert={saving}>
        <div
          className={
            selected ? "grid min-w-0 gap-5 @2xl:grid-cols-2" : "min-w-0"
          }
        >
          {review ? (
            <div className="min-w-0">
              <SettlementCandidateList
                candidates={review.candidates}
                suggestHint={review.suggestHint}
                selectedId={selected?.id ?? null}
                suggestion={suggestion}
                suggesting={suggest.isPending}
                onSuggest={() => suggest.mutate({ purchaseId })}
                onSelect={choose}
              />
            </div>
          ) : null}
          {selected ? (
            <div className="min-w-0 space-y-2 border-t border-border pt-3 @2xl:border-t-0 @2xl:pt-0">
              <div className="text-sm font-medium">
                Allocate {formatCurrency(selected.amount)}
              </div>
              {check.isError && draftKey === settledKey ? (
                <QueryError query={check} title="allocation check" />
              ) : null}
              {rows.length > MAX_ALLOCATION_ROWS ? (
                <Description>
                  Remove rows to use at most {MAX_ALLOCATION_ROWS} allocations.
                </Description>
              ) : null}
              {rows.map((row, index) => {
                const parsedPurchase = purchaseShortcode.safeParse(
                  row.purchaseId.trim(),
                );
                const purchaseValue = parsedPurchase.success
                  ? { id: parsedPurchase.data, name: parsedPurchase.data }
                  : null;
                return (
                  <div
                    key={row.key}
                    className="grid grid-cols-[minmax(0,1fr)_minmax(0,8rem)_auto] items-end gap-2"
                  >
                    <div className="space-y-1">
                      <Label
                        htmlFor={`purchase-${row.key}`}
                        className="text-xs text-muted-foreground"
                      >
                        Purchase {index + 1}
                      </Label>
                      <EntityReferencePicker
                        entity="purchase"
                        inputId={`purchase-${row.key}`}
                        label={`Purchase ${index + 1}`}
                        placeholder="Search or enter code…"
                        clearable
                        value={purchaseValue}
                        setValue={(item) =>
                          edit(index, { purchaseId: item?.id ?? "" })
                        }
                      />
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor={`amount-${row.key}`}
                        className="text-xs text-muted-foreground"
                      >
                        Amount {index + 1}
                      </Label>
                      <NumberInput
                        id={`amount-${row.key}`}
                        step={0.01}
                        format={{
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        }}
                        value={draftNumber(row.amount)}
                        onValueChange={(value) =>
                          edit(index, { amount: numberDraft(value) })
                        }
                      />
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={`Remove allocation ${index + 1}`}
                      onClick={() =>
                        setRows((current) =>
                          current.filter(({ key }) => key !== row.key),
                        )
                      }
                    >
                      Remove
                    </Button>
                  </div>
                );
              })}
              <Button
                size="sm"
                variant="outline"
                disabled={rows.length >= MAX_ALLOCATION_ROWS}
                onClick={() => {
                  const [row] = withKeys([{ purchaseId: "", amount: "" }]);
                  if (row)
                    setRows((current) =>
                      current.length >= MAX_ALLOCATION_ROWS
                        ? current
                        : [...current, row],
                    );
                }}
              >
                Add Purchase
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </Overlay>
  );
}

/** The verb button and its review dialog. */
export function MatchStatementButton({
  purchaseId,
  label = "Match statement activity",
  disabledReason,
}: {
  purchaseId: string;
  label?: string;
  disabledReason?: string | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={disabledReason != null}
        title={disabledReason ?? undefined}
        onClick={() => setOpen(true)}
      >
        {label}
      </Button>
      <MatchStatementDialog
        purchaseId={purchaseId}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

type FinancialTransactionOut = DetailRecordOf<"financialTransaction">;
