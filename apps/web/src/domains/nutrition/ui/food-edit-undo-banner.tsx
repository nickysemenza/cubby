import type { DiaryHistorySubject } from "@cubby/schemas/diary";
import type {
  FoodEditUndoConflict,
  FoodEditUndoRecalculation,
  FoodEditUndoStatusOut,
  UndoFoodEditOut,
} from "@cubby/schemas/food-edit-undo";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { exactRippleTags } from "~/integrations/tanstack-query/cache-tags";
import { foodEditUndo } from "~/integrations/tanstack-query/generated/domains/foodEditUndo.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatTimestamp } from "~/lib/date-format";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

type RefusalState = {
  readonly reason: string;
  readonly conflicts: readonly FoodEditUndoConflict[];
};

function FoodEditUndoConflicts({
  refusal,
}: {
  readonly refusal: RefusalState;
}) {
  return (
    <output
      data-testid="food-edit-undo-refusal"
      className="flex min-w-0 flex-col gap-1 rounded-md border border-warning bg-warning-surface p-2.5 text-xs text-warning-ink"
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <WarningIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <span className="min-w-0 leading-snug font-medium break-words">
          {refusal.reason}
        </span>
      </div>
      {refusal.conflicts.length > 0 && (
        <ul className="flex min-w-0 flex-col gap-1 pl-5">
          {refusal.conflicts.map((conflict, index) => {
            const parsed = conflict.id ? parseShortcode(conflict.id) : null;
            const linkRef =
              conflict.entity &&
              conflict.id &&
              parsed &&
              parsed.type === conflict.entity
                ? { entity: conflict.entity, id: conflict.id }
                : null;
            return (
              <li
                key={`${conflict.kind}:${conflict.blockingReceiptId ?? conflict.id ?? index}`}
                className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5"
              >
                {linkRef ? (
                  <EntityRefLink
                    entity={linkRef.entity}
                    id={linkRef.id}
                    name={conflict.label ?? undefined}
                  />
                ) : null}
                <span className="text-muted-foreground">{conflict.detail}</span>
                {conflict.changedAt ? (
                  <span className="text-muted-foreground">
                    · {formatTimestamp(conflict.changedAt)}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </output>
  );
}

function PendingRecalculationNotice({
  recalculation,
  isPending,
  retryError,
  onRetry,
}: {
  readonly recalculation: FoodEditUndoRecalculation;
  readonly isPending: boolean;
  readonly retryError?: unknown;
  readonly onRetry: () => void;
}) {
  return (
    <Stack gap="xs" className="min-w-0">
      <output
        data-testid="food-edit-undo-pending"
        className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-warning bg-warning-surface p-2.5 text-xs text-warning-ink"
      >
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium">
            {recalculation.message ?? "Edit undone · Nutrition update pending"}
          </p>
          {recalculation.error ? (
            <p className="text-muted-foreground">{recalculation.error}</p>
          ) : null}
        </div>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={isPending}
          onClick={onRetry}
        >
          {isPending ? "Retrying…" : "Retry nutrition update"}
        </Button>
      </output>
      {retryError ? (
        <InlineLoadFailure error={retryError} onRetry={onRetry} />
      ) : null}
    </Stack>
  );
}

type SubjectKeyInput =
  | { readonly kind: "product"; readonly productId: string }
  | { readonly kind: "ingredient"; readonly ingredientId: string }
  | { readonly kind: "recipe"; readonly recipeId: string };

function subjectCacheKey(subject: SubjectKeyInput): string {
  switch (subject.kind) {
    case "product":
      return `product:${subject.productId}`;
    case "ingredient":
      return `ingredient:${subject.ingredientId}`;
    case "recipe":
      return `recipe:${subject.recipeId}`;
  }
}

type UndoSessionState = {
  subjectKey: string;
  receiptId: string;
  outcome: UndoFoodEditOut;
  recalcOverride: FoodEditUndoRecalculation | null;
};

type UndoRetryState = {
  subjectKey: string;
  receiptId: string | null;
  recalculation: FoodEditUndoRecalculation;
};

function resolveFoodEditUndoState(args: {
  subjectKey: string;
  data: FoodEditUndoStatusOut | undefined;
  sessionState: UndoSessionState | null;
  retryState: UndoRetryState | null;
}) {
  const { subjectKey, data, sessionState, retryState } = args;
  const latestReceiptId =
    data && data.status !== "none" ? data.receiptId : null;
  const activeSession =
    sessionState &&
    sessionState.subjectKey === subjectKey &&
    (latestReceiptId === null || latestReceiptId === sessionState.receiptId) &&
    !(sessionState.outcome.status === "refused" && data?.status === "undoable")
      ? sessionState
      : null;
  const activeRetryRecalc =
    retryState &&
    retryState.subjectKey === subjectKey &&
    (latestReceiptId === null || retryState.receiptId === latestReceiptId)
      ? retryState.recalculation
      : null;
  const sessionOutcome = activeSession?.outcome ?? null;
  const dataRecalc =
    data && (data.status === "undoable" || data.status === "already_undone")
      ? data.recalculation
      : null;
  const sessionRecalc =
    sessionOutcome?.status === "undone" ? sessionOutcome.recalculation : null;
  const activeRecalc =
    activeRetryRecalc ??
    activeSession?.recalcOverride ??
    sessionRecalc ??
    dataRecalc;
  return { sessionOutcome, activeRecalc };
}

function useFoodEditUndoMutations(
  queryClient: ReturnType<typeof useQueryClient>,
  sessionStateRef: React.RefObject<UndoSessionState | null>,
  setSessionState: React.Dispatch<
    React.SetStateAction<UndoSessionState | null>
  >,
  setRetryState: React.Dispatch<React.SetStateAction<UndoRetryState | null>>,
) {
  const refreshFoodData = async () => {
    await invalidateOperationTags(
      queryClient,
      exactRippleTags([
        ["foodEditUndo"],
        ["product"],
        ["ingredient"],
        ["recipe"],
        ["meal"],
        ["diary"],
      ]),
    );
  };

  const undoMutation = useMutation({
    ...foodEditUndo.undoFoodEdit.mutationOptions(),
    onSuccess: async (result, variables) => {
      const mutatedSubjectKey = subjectCacheKey(variables.subject);
      setSessionState({
        subjectKey: mutatedSubjectKey,
        receiptId: result.receiptId,
        outcome: result,
        recalcOverride:
          result.status === "undone" ? result.recalculation : null,
      });
      setRetryState((prev) =>
        prev?.subjectKey === mutatedSubjectKey ? null : prev,
      );
      await refreshFoodData();
    },
  });

  const retryMutation = useMutation({
    ...foodEditUndo.retryFoodEditRecalculation.mutationOptions(),
    onSuccess: async (result, variables) => {
      const mutatedSubjectKey = subjectCacheKey(variables.subject);
      const cachedLatest = queryClient.getQueryData<FoodEditUndoStatusOut>(
        foodEditUndo.latestFoodEdit.queryOptions({
          subject: variables.subject,
        }).queryKey,
      );
      const currentReceiptId =
        cachedLatest && cachedLatest.status !== "none"
          ? cachedLatest.receiptId
          : sessionStateRef.current?.subjectKey === mutatedSubjectKey
            ? sessionStateRef.current.receiptId
            : null;
      setRetryState({
        subjectKey: mutatedSubjectKey,
        receiptId: currentReceiptId,
        recalculation: result.recalculation,
      });
      await refreshFoodData();
    },
  });

  return { undoMutation, retryMutation };
}

function FoodEditUndoReadyCard({
  summary,
  undoPending,
  undoError,
  onUndo,
  activeRecalc,
  retryPending,
  retryError,
  onRetryRecalc,
}: {
  summary: string;
  undoPending: boolean;
  undoError: Error | undefined;
  onUndo: () => void;
  activeRecalc: FoodEditUndoRecalculation | null;
  retryPending: boolean;
  retryError: Error | undefined;
  onRetryRecalc: () => void;
}) {
  return (
    <Stack gap="xs" className="min-w-0">
      <div
        data-testid="food-edit-undo-ready"
        className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2"
      >
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-medium">Last edit · {summary}</p>
          <Description size="xs">
            Restores the prior values against current logged portions.
          </Description>
        </div>
        <Row gap="xs">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={undoPending}
            onClick={onUndo}
          >
            {undoPending ? "Undoing…" : "Undo"}
          </Button>
        </Row>
      </div>
      {undoError ? (
        <InlineLoadFailure error={undoError} onRetry={onUndo} />
      ) : null}
      {activeRecalc?.status === "pending" ? (
        <PendingRecalculationNotice
          recalculation={activeRecalc}
          isPending={retryPending}
          retryError={retryError}
          onRetry={onRetryRecalc}
        />
      ) : null}
    </Stack>
  );
}

export function FoodEditUndoBanner({
  subject,
}: {
  readonly subject: DiaryHistorySubject;
}) {
  const queryClient = useQueryClient();
  const subjectKey = subjectCacheKey(subject);
  const [sessionState, setSessionState] = useState<UndoSessionState | null>(
    null,
  );
  const [retryState, setRetryState] = useState<UndoRetryState | null>(null);
  const sessionStateRef = useRef(sessionState);
  sessionStateRef.current = sessionState;

  const latest = useQuery(
    foodEditUndo.latestFoodEdit.queryOptions({ subject }),
  );
  const { undoMutation, retryMutation } = useFoodEditUndoMutations(
    queryClient,
    sessionStateRef,
    setSessionState,
    setRetryState,
  );

  if (latest.isError) {
    return (
      <InlineLoadFailure
        error={latest.error}
        onRetry={() => void latest.refetch()}
      />
    );
  }

  const data = latest.data;
  const { sessionOutcome, activeRecalc } = resolveFoodEditUndoState({
    subjectKey,
    data,
    sessionState,
    retryState,
  });

  const undoForCurrentSubject =
    undoMutation.variables != null &&
    subjectCacheKey(undoMutation.variables.subject) === subjectKey;
  const retryForCurrentSubject =
    retryMutation.variables != null &&
    subjectCacheKey(retryMutation.variables.subject) === subjectKey;
  const retryPending = retryMutation.isPending && retryForCurrentSubject;
  const retryError =
    retryMutation.isError && retryForCurrentSubject
      ? retryMutation.error
      : undefined;

  if (sessionOutcome?.status === "refused") {
    return (
      <FoodEditUndoConflicts
        refusal={{
          reason: sessionOutcome.reason,
          conflicts: sessionOutcome.conflicts,
        }}
      />
    );
  }

  if (sessionOutcome?.status === "undone") {
    if (activeRecalc?.status === "pending") {
      return (
        <PendingRecalculationNotice
          recalculation={activeRecalc}
          isPending={retryPending}
          retryError={retryError}
          onRetry={() => retryMutation.mutate({ subject })}
        />
      );
    }
    return (
      <output
        data-testid="food-edit-undo-done"
        className="block rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground"
      >
        Edit undone · {sessionOutcome.summary}
      </output>
    );
  }

  if (!data || data.status === "none") return null;

  if (data.status === "already_undone") {
    return activeRecalc?.status === "pending" ? (
      <PendingRecalculationNotice
        recalculation={activeRecalc}
        isPending={retryPending}
        retryError={retryError}
        onRetry={() => retryMutation.mutate({ subject })}
      />
    ) : null;
  }

  if (data.status === "blocked") {
    return (
      <FoodEditUndoConflicts
        refusal={{ reason: data.reason, conflicts: data.conflicts }}
      />
    );
  }

  return (
    <FoodEditUndoReadyCard
      summary={data.summary}
      undoPending={undoMutation.isPending && undoForCurrentSubject}
      undoError={
        undoMutation.isError && undoForCurrentSubject
          ? undoMutation.error
          : undefined
      }
      onUndo={() => undoMutation.mutate({ subject, receiptId: data.receiptId })}
      activeRecalc={activeRecalc}
      retryPending={retryPending}
      retryError={retryError}
      onRetryRecalc={() => retryMutation.mutate({ subject })}
    />
  );
}
