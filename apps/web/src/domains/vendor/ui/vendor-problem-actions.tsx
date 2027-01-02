import { ProblemItem } from "@cubby/schemas/problems";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { MergeVendorsInput } from "@cubby/schemas/vendor";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ProblemItemsAction } from "~/domains/work-queue/ui/problem-items-action";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { useMergeUndo } from "~/entity/merge/merge-undo";
import type { WorkActionProps } from "~/entity/work-queue/work-actions";
import { vendor } from "~/integrations/tanstack-query/generated/domains/vendor.gen";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Stack } from "~/ui/surfaces/stack";

/** `1 purchase` / `4 purchases` — a vendor's weight in the merge decision. */
const purchases = (n: number) => countLabel(n, "purchase");

const ORDER_CHOICES = [
  { value: "same", label: "Same order" },
  { value: "distinct", label: "Separate orders" },
] as const;
const BLOCKED_FOLD = "These Purchases cannot be folded safely.";

export function DuplicateVendorMergeFix({
  variant,
  close,
}: {
  variant: ProblemItem<"duplicateVendors">;
  close: () => void;
}) {
  const [reviewing, setReviewing] = useState(false);
  const confirmSame = useActionMutation({
    mutationFn: vendor.confirmSame.mutationOptions,
    onSuccess: () => setReviewing(true),
  });
  const mergeIds = [
    variant.sampleId,
    ...(variant.additional ?? []).map(({ sampleId }) => sampleId),
  ];
  const keepSeparate = useActionMutation({
    mutationFn: vendor.keepSeparate.mutationOptions,
    success: "Vendors kept separate",
    onSuccess: close,
  });
  return (
    <Stack gap="sm">
      <p className="text-xs text-muted-foreground">
        Are these the same Vendor? A merge keeps {variant.canonical} and moves
        the other Vendors’ purchases and images there.
      </p>
      <ul className="text-xs">
        <li>
          {variant.canonical} · {purchases(variant.canonicalCount)}
        </li>
        <li>
          {variant.value} · {purchases(variant.count)}
        </li>
        {variant.additional?.map(({ sampleId, value, count }) => (
          <li key={sampleId}>
            {value} · {purchases(count)}
          </li>
        ))}
      </ul>
      <Button
        variant="outline"
        size="sm"
        disabled={keepSeparate.isPending || confirmSame.isPending}
        onClick={() =>
          keepSeparate.mutate({
            vendors: [variant.canonicalSampleId, ...mergeIds],
          })
        }
      >
        {keepSeparate.isPending ? "Saving…" : "Keep separate"}
      </Button>
      {reviewing ? (
        <VendorMergeReview
          input={{ keepId: variant.canonicalSampleId, mergeIds }}
          close={close}
        />
      ) : (
        <Button
          size="sm"
          disabled={keepSeparate.isPending || confirmSame.isPending}
          onClick={() =>
            confirmSame.mutate({
              vendors: [variant.canonicalSampleId, ...mergeIds],
            })
          }
        >
          Same Vendor · Review merge
        </Button>
      )}
    </Stack>
  );
}

export function VendorMergeReview({
  input,
  close,
}: {
  input: MergeVendorsInput;
  close: () => void;
}) {
  const [orderChoices, setOrderChoices] = useState<
    NonNullable<MergeVendorsInput["orderChoices"]>
  >([]);
  const preview = useQuery(vendor.previewMerge.queryOptions(input));
  const choices = preview.data?.orderChoices ?? [];
  const blockedFolds = new Set(preview.data?.blockedFolds ?? []);
  const selected = choices.flatMap((row) =>
    orderChoices.filter(
      (choice) =>
        choice.survivor === row.survivor &&
        choice.absorbed === row.absorbed &&
        !(choice.choice === "same" && blockedFolds.has(row.absorbed)),
    ),
  );
  const mergeUndo = useMergeUndo();
  const merge = useActionMutation({
    mutationFn: vendor.merge.mutationOptions,
    onSuccess: ({ vendor: merged, mergeSummary }) => {
      const moved =
        mergeSummary.purchasesRepointed + mergeSummary.purchasesFolded;
      const message =
        moved === 0
          ? `Merged into ${merged.name}`
          : `Merged into ${merged.name} — ${purchases(moved)} moved`;
      void mergeUndo.notifyMergeSuccess({
        entity: "vendor",
        survivorId: merged.id,
        message,
      });
      close();
    },
  });

  return (
    <Stack gap="sm">
      {preview.isPending && <LoadingLine label="Checking shared order IDs…" />}
      {preview.isError && (
        <InlineLoadFailure
          title="shared order check"
          error={preview.error}
          onRetry={() => void preview.refetch()}
        />
      )}
      {choices.map(({ survivor, absorbed, orderId }) => {
        const choice = selected.find((item) => item.absorbed === absorbed);
        const blocked = blockedFolds.has(absorbed);
        return (
          <fieldset key={absorbed} className="space-y-1">
            <legend className="text-xs font-medium">
              <RecordPillHost host="prose">
                Order {orderId} ·{" "}
                <EntityRefLink entity="purchase" id={survivor} /> and{" "}
                <EntityRefLink entity="purchase" id={absorbed} />
              </RecordPillHost>
            </legend>
            <Picker
              mode="segmented"
              label={`Order ${orderId}`}
              options={ORDER_CHOICES.map((option) =>
                option.value === "same" && blocked
                  ? { ...option, disabledReason: BLOCKED_FOLD }
                  : option,
              )}
              value={choice?.choice ?? null}
              onValueChange={(value) => {
                const next = ORDER_CHOICES.find(
                  (option) => option.value === value,
                );
                if (!next || (next.value === "same" && blocked)) return;
                setOrderChoices((previous) => [
                  ...previous.filter((item) => item.absorbed !== absorbed),
                  { survivor, absorbed, choice: next.value },
                ]);
              }}
            />
            {blocked && (
              <p className="text-xs text-muted-foreground">{BLOCKED_FOLD}</p>
            )}
          </fieldset>
        );
      })}
      <Button
        size="sm"
        onClick={() => merge.mutate({ ...input, orderChoices: selected })}
        disabled={
          merge.isPending ||
          !preview.isSuccess ||
          selected.length !== choices.length
        }
      >
        {merge.isPending ? "Merging…" : "Merge Vendors"}
      </Button>
    </Stack>
  );
}

/** `duplicateVendors:merge`: each duplicate spelling's merge. */
export function DuplicateVendorMergeAction(props: WorkActionProps<"item">) {
  return (
    <ProblemItemsAction {...props} problemKey="duplicateVendors">
      {(variant, close) => (
        <DuplicateVendorMergeFix variant={variant} close={close} />
      )}
    </ProblemItemsAction>
  );
}
