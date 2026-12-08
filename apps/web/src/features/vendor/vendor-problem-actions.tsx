import { ProblemItem } from "@cubby/schemas/problems";
import type { MergeVendorsInput } from "@cubby/schemas/vendor";
import { countLabel } from "@cubby/shared/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import type { WorkActionProps } from "~/entity/work-queue/work-actions";
import { ProblemItemsAction } from "~/features/work-queue/problem-items-action";
import { vendor } from "~/integrations/tanstack-query/generated/domains/vendor.gen";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Button } from "~/ui/primitives/button";
import { Stack } from "~/ui/surfaces/stack";

/** `1 purchase` / `4 purchases` — a vendor's weight in the merge decision. */
const purchases = (n: number) => countLabel(n, "purchase");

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
  const selected = choices.flatMap((row) =>
    orderChoices.filter(
      (choice) =>
        choice.survivor === row.survivor && choice.absorbed === row.absorbed,
    ),
  );
  const merge = useActionMutation({
    mutationFn: vendor.merge.mutationOptions,
    // Now that the merge reports what it moved, say so: "Merged into Amazon"
    // gave no way to tell a no-op merge from one that repointed 40 purchases.
    success: ({ vendor, mergeSummary }) => {
      const moved =
        mergeSummary.purchasesRepointed + mergeSummary.purchasesFolded;
      return moved === 0
        ? `Merged into ${vendor.name}`
        : `Merged into ${vendor.name} — ${moved} purchase(s) moved`;
    },
    onSuccess: close,
  });

  return (
    <Stack gap="sm">
      {preview.isPending && (
        <output className="text-xs">Checking shared order IDs…</output>
      )}
      {preview.isError && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => void preview.refetch()}
        >
          Retry order check
        </Button>
      )}
      {choices.map(({ survivor, absorbed, orderId }) => {
        const choice = selected.find((item) => item.absorbed === absorbed);
        const blocked = preview.data?.blockedFolds.includes(absorbed);
        return (
          <fieldset key={absorbed} className="space-y-1">
            <legend className="text-xs font-medium">
              <RecordPillHost host="prose">
                Order {orderId} ·{" "}
                <EntityRefLink entity="purchase" id={survivor} /> and{" "}
                <EntityRefLink entity="purchase" id={absorbed} />
              </RecordPillHost>
            </legend>
            <div className="flex flex-wrap gap-1">
              {(["same", "distinct"] as const).map((value) => (
                <Button
                  key={value}
                  size="sm"
                  variant={choice?.choice === value ? "default" : "outline"}
                  aria-pressed={choice?.choice === value}
                  disabled={value === "same" && blocked}
                  onClick={() =>
                    setOrderChoices((previous) => [
                      ...previous.filter((item) => item.absorbed !== absorbed),
                      { survivor, absorbed, choice: value },
                    ])
                  }
                >
                  {value === "same" ? "Same order" : "Separate orders"}
                </Button>
              ))}
            </div>
            {blocked && (
              <p className="text-xs text-muted-foreground">
                These Purchases cannot be folded safely.
              </p>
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
