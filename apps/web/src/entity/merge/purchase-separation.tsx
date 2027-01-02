import type { PurchaseSeparationPreviewInput } from "@cubby/schemas/financial-booking";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactElement, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  combineRippleTags,
  exactRippleTags,
  rippleFor,
} from "~/integrations/tanstack-query/cache-tags";
import { financialTransaction } from "~/integrations/tanstack-query/generated/domains/financialTransaction.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import {
  getAppErrorDetails,
  isUncertainOperationError,
} from "~/lib/error-utils";
import { formatCurrency } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { DialogTrigger } from "~/ui/primitives/dialog";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";

const SEPARATE = "Separate purchases";

function formatSpend(minor: bigint, signed = false) {
  const amount = formatCurrency(Number(minor) / 100, 2, { fixedCents: true });
  return signed && minor > 0n ? `+${amount}` : amount;
}

function SpendingPreview({
  beforeMinor,
  afterMinor,
}: {
  beforeMinor: string;
  afterMinor: string;
}) {
  const before = BigInt(beforeMinor);
  const after = BigInt(afterMinor);
  const change = after - before;
  return (
    <div className="rounded-well bg-well p-3">
      <div className="mb-2 text-xs font-medium text-muted-foreground">
        Affected spending
      </div>
      <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1">
        <dt>Before</dt>
        <dd className="text-right tabular-nums">{formatSpend(before, true)}</dd>
        <dt>After</dt>
        <dd className="text-right tabular-nums">{formatSpend(after, true)}</dd>
      </dl>
      <p
        className={`mt-2 border-t border-border pt-2 font-medium ${
          change > 0n ? "text-warning-ink" : ""
        }`}
      >
        {change === 0n
          ? "Spending stays the same."
          : `Spending ${change > 0n ? "increases" : "decreases"} by ${formatSpend(
              change > 0n ? change : -change,
            )}.`}
      </p>
    </div>
  );
}

function SeparationError({ title, error }: { title: string; error: unknown }) {
  const { blockers } = getAppErrorDetails(error);
  const unique = new Map(
    blockers?.map((blocker) => [
      JSON.stringify([
        blocker.code,
        blocker.description,
        Object.keys(blocker.byTargetId),
      ]),
      blocker,
    ]),
  );
  return (
    <div className="space-y-2">
      <ActionFailureNotice title={title} error={error} />
      {unique.size ? (
        <ul className="space-y-1 pl-5 text-xs text-muted-foreground">
          {Array.from(unique, ([key, blocker]) => (
            <li
              key={key}
              className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5"
            >
              {Object.keys(blocker.byTargetId).map((id) => {
                const record = parseShortcode(id);
                return record ? (
                  <EntityRefLink
                    key={id}
                    entity={record.type}
                    id={record.shortcode}
                    name={blocker.label}
                  />
                ) : null;
              })}
              {blocker.description}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** A fresh preview and explicit confirmation for either Purchase inverse. */
export function PurchaseSeparation({
  target,
  commit,
  size = "xs",
  disabled,
  onOpenChange,
  onSeparated,
}: {
  target: PurchaseSeparationPreviewInput;
  /** Return the linked refusal, or null once the separation succeeded. */
  commit: (expectedState: string) => Promise<ReactElement | null>;
  size?: "xs" | "sm";
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSeparated?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  const preview = useMutation({
    mutationFn: () =>
      financialTransaction.previewPurchaseSeparation.call(target),
    onError: () => {
      // The dialog displays the preview failure.
    },
  });
  const separation = useMutation({
    mutationFn: async (expectedState: string) => {
      const refusal = await commit(expectedState);
      if (refusal) return refusal;
      setOpen(false);
      toast.success("Purchases separated.");
      void invalidateOperationTags(
        queryClient,
        combineRippleTags(
          rippleFor(["purchase", "expense", "financialTransaction"]),
          exactRippleTags([["auditLog"]]),
        ),
      );
      if (onSeparated) onSeparated();
      else onOpenChange?.(false);
      return null;
    },
    onError: () => {
      // The dialog displays the commit failure and the appropriate retry.
    },
  });
  const uncertain =
    separation.isError && isUncertainOperationError(separation.error);

  function changeOpen(next: boolean) {
    setOpen(next);
    onOpenChange?.(next);
    // Keep the original token available if we could not confirm the outcome.
    if (uncertain) return;
    if (next) {
      preview.mutate();
    } else {
      preview.reset();
      separation.reset();
    }
  }

  function refreshPreview() {
    separation.reset();
    preview.mutate();
  }

  async function submit(expectedState: string) {
    try {
      await separation.mutateAsync(expectedState);
    } catch {
      // SILENT: Mutation state displays the error and retry action below.
    }
  }

  if (separation.isSuccess && separation.data === null) return null;
  const failed = separation.isError || Boolean(separation.data);
  const shownPreview =
    preview.isSuccess && (!failed || uncertain) ? preview.data : undefined;
  const retryState = uncertain ? separation.variables : undefined;
  const primary = retryState
    ? { label: "Retry separation", onClick: () => submit(retryState) }
    : failed || preview.isError
      ? { label: "Refresh preview", onClick: refreshPreview }
      : {
          label: SEPARATE,
          disabled: !shownPreview || !separation.isIdle,
          onClick: () => {
            if (shownPreview && separation.isIdle) {
              return submit(shownPreview.expectedState);
            }
          },
        };
  return (
    <Overlay
      open={open}
      onOpenChange={changeOpen}
      title={SEPARATE}
      description="These purchases will be restored as distinct records and kept separate in future matching."
      trigger={
        <DialogTrigger
          disabled={disabled}
          render={<Button type="button" size={size} variant="outline" />}
        >
          {SEPARATE}
        </DialogTrigger>
      }
      cancelLabel={uncertain ? "Close" : "Cancel"}
      primary={{
        ...primary,
        pending: separation.isPending,
        pendingLabel: "Separating…",
      }}
    >
      {preview.isPending ? <LoadingLine label="Checking spending…" /> : null}
      {shownPreview ? <SpendingPreview {...shownPreview} /> : null}
      {preview.isError ? (
        <SeparationError
          title="Couldn’t preview spending"
          error={preview.error}
        />
      ) : null}
      {separation.isError ? (
        <SeparationError
          title={
            uncertain
              ? "Couldn’t confirm separation"
              : "Couldn’t separate purchases"
          }
          error={separation.error}
        />
      ) : (
        separation.data
      )}
    </Overlay>
  );
}
