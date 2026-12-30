import type {
  RankingNextMatchOut,
  RankingOutcome,
  RankingTargetSummaryOut,
  rankingNextMatchInput,
} from "@cubby/schemas/ranking";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useRef, useState } from "react";
import { toast } from "sonner";
import type { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { formatPlainDate } from "~/lib/date-format";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import { MediaCover } from "~/ui/domain/media-cover";
import { UndoIcon } from "~/ui/icons/undo.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { CompareNotes } from "./products/compare-notes";
import { RANKING_BROWSE, targetImage } from "./ranking-format";

type Match = NonNullable<RankingNextMatchOut["match"]>;
type Score = Match["aScore"];

/** Session skips stay out of the next pick; the server caps the list at 100. */
const MAX_EXCLUDED_PAIRS = 100;

const HOTKEY_OUTCOME: Record<string, RankingOutcome> = {
  "1": "a",
  "2": "b",
  d: "draw",
  s: "skip",
};

function MatchCard({
  side,
  hotkey,
  target,
  score,
  isRecheck,
}: {
  side: "A" | "B";
  hotkey: string;
  target: RankingTargetSummaryOut;
  score: Score;
  isRecheck: boolean;
}) {
  const product = target.entityKind === "product";
  const image = targetImage(target);
  const detail = [
    target.subtitle,
    target.date ? formatPlainDate(target.date) : null,
    target.placeName,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <article
      aria-label={`Option ${side}: ${target.label}`}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-sheet border border-hairline-soft bg-sheet p-4 shadow-sheet",
        product && "max-md:p-3",
      )}
    >
      <Row align="center" justify="between" gap="sm">
        <Row align="center" gap="xs">
          <span className="text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
            Option {side}
          </span>
          <Kbd className="max-md:hidden">{hotkey}</Kbd>
        </Row>
        <Row align="center" gap="xs" wrap>
          {isRecheck ? (
            <Badge variant="info" size="sm">
              Recheck
            </Badge>
          ) : null}
          {score === null ? null : score.rank !== null ? (
            <Badge variant="secondary" size="sm">
              #{formatCount(score.rank)}
            </Badge>
          ) : (
            <Badge variant="outline" size="sm">
              Unranked
            </Badge>
          )}
        </Row>
      </Row>
      {product ? (
        <MediaCover images={image ? [image] : []} size={96} fit="cover" />
      ) : null}
      <p
        className={cn(
          "text-lg/6 font-semibold text-balance text-foreground-strong",
          product && "wrap-anywhere max-md:text-base/5",
        )}
      >
        {target.label}
      </p>
      {detail ? (
        <p className="text-sm/4.5 text-muted-foreground">{detail}</p>
      ) : null}
      {score ? (
        <Row align="center" justify="between" gap="sm" wrap className="mt-auto">
          {target.entityRef ? (
            <EntityRefLink
              entity={target.entityKind}
              id={target.entityRef}
              name={
                target.entityName ??
                (target.entityKind === "recipe" ? target.label : undefined)
              }
            />
          ) : (
            <span />
          )}
          <span className="text-2xs text-muted-foreground tabular-nums">
            {formatCount(score.comparisons)}{" "}
            {score.comparisons === 1 ? "comparison" : "comparisons"}
          </span>
        </Row>
      ) : null}
    </article>
  );
}

function ArenaSkeleton({ columns }: { columns: string }) {
  return (
    <div className={cn("grid gap-3", columns)}>
      <Skeleton className="h-40" />
      <Skeleton className="h-40" />
    </div>
  );
}

/**
 * The signed-in member's comparison arena: the next pair side by side, judged
 * with 1 / 2 / D / S and undone with Z, or the tap bar below the cards. Products
 * are judged blind. With `focusTargetIds` it stops after one judgement and
 * offers to keep going.
 */
export function RankingArena({
  input,
  focusTargetIds,
  onContinue,
  emptyAction,
  completedAction,
}: {
  input: Omit<
    z.input<typeof rankingNextMatchInput>,
    "excludePairKeys" | "focusTargetIds"
  >;
  focusTargetIds?: string[];
  /** The member chose to keep comparing after the focused match. */
  onContinue?: () => void;
  emptyAction?: ReactNode;
  completedAction?: ReactNode;
}) {
  const ownerRef = useRef<HTMLElement>(null);
  const [skipped, setSkipped] = useState<
    { pairKey: string; comparisonId: string }[]
  >([]);
  // A matchup keeps one idempotency key until it is judged, so a retry after a
  // failure replays rather than double-counts.
  const [attempt, setAttempt] = useState<{
    pairKey: string;
    key: string;
  } | null>(null);
  // The read a judgement was recorded against; its pair stays locked until a
  // fresher read replaces it.
  const [judgedAt, setJudgedAt] = useState<number | null>(null);

  const [focused, setFocused] = useState(Boolean(focusTargetIds?.length));
  /** The focused match's comparison, until the member continues or undoes it. */
  const [savedId, setSavedId] = useState<string | null>(null);

  const query = useQuery({
    ...ranking.nextMatch.queryOptions({
      ...input,
      excludePairKeys: skipped.map((entry) => entry.pairKey),
      ...(focused ? { focusTargetIds } : {}),
    }),
    placeholderData: keepPreviousData,
  });
  const record = useMutation(ranking.recordComparison.mutationOptions());
  const undo = useMutation(ranking.undoComparison.mutationOptions());

  const match = query.data?.match ?? null;
  const busy = record.isPending || undo.isPending;
  const stale = judgedAt !== null && judgedAt === query.dataUpdatedAt;
  const canJudge =
    query.isSuccess &&
    match !== null &&
    !busy &&
    !stale &&
    !query.isPlaceholderData;

  const judge = (outcome: RankingOutcome) => {
    if (!match || !canJudge) return;
    const key =
      attempt?.pairKey === match.pairKey ? attempt.key : crypto.randomUUID();
    if (attempt?.pairKey !== match.pairKey)
      setAttempt({ pairKey: match.pairKey, key });
    const readAt = query.dataUpdatedAt;
    record.mutate(
      {
        scope: input.scope,
        categoryId: input.categoryId,
        targetAId: match.targetA.id,
        targetBId: match.targetB.id,
        outcome,
        isRecheck: match.isRecheck,
        idempotencyKey: key,
      },
      {
        onSuccess: (comparison) => {
          setAttempt(null);
          setJudgedAt(readAt);
          const sameOrder =
            comparison.targetAId === match.targetA.id &&
            comparison.targetBId === match.targetB.id;
          const storedOutcome = sameOrder
            ? comparison.outcome
            : comparison.outcome === "a"
              ? "b"
              : comparison.outcome === "b"
                ? "a"
                : comparison.outcome;
          if (storedOutcome !== outcome)
            toast.info("Your earlier choice was saved. Use Undo to change it.");
          if (storedOutcome === "skip")
            setSkipped((current) =>
              [
                ...current,
                {
                  pairKey: match.pairKey,
                  comparisonId: comparison.id,
                },
              ].slice(-MAX_EXCLUDED_PAIRS),
            );
          else if (focused) setSavedId(comparison.id);
        },
      },
    );
  };

  const canUndo = (query.data?.stats.totalComparisons ?? 0) > 0;
  const undoLatest = () => {
    if (busy) return;
    if (savedId)
      undo.mutate(
        { comparisonId: savedId },
        {
          onSuccess: () => {
            setSavedId(null);
            // The voided pair can be judged again.
            setJudgedAt(null);
          },
        },
      );
    else if (canUndo)
      undo.mutate(
        { scope: input.scope, categoryId: input.categoryId },
        {
          onSuccess: (comparison) => {
            // The voided pair can be judged again.
            setJudgedAt(null);
            if (comparison.outcome === "skip") {
              setSkipped((current) =>
                current.filter((entry) => entry.comparisonId !== comparison.id),
              );
            }
          },
        },
      );
  };
  const keepComparing = () => {
    setSavedId(null);
    setFocused(false);
    onContinue?.();
  };

  useScopedHotkeys(
    (event) => {
      const key = event.key.toLowerCase();
      if (key === "z") {
        undoLatest();
        return true;
      }
      const outcome = HOTKEY_OUTCOME[key];
      if (!outcome || !canJudge || savedId) return false;
      judge(outcome);
      return true;
    },
    { ownerRef },
  );

  const columns =
    input.scope === "products" ? "grid-cols-2" : "grid-cols-1 md:grid-cols-2";
  const browse = RANKING_BROWSE[input.scope];
  const continueButton = (
    <Button size="sm" disabled={busy} onClick={keepComparing}>
      Compare another pair
    </Button>
  );

  return (
    <Section
      ref={ownerRef}
      headingAs="h2"
      title="Compare"
      caption={
        match && !savedId ? (
          <>
            Which did you enjoy more?
            <span className="max-md:hidden">
              {" "}
              1 or 2 picks a side, D is a draw, S skips, Z undoes.
            </span>
          </>
        ) : undefined
      }
    >
      {savedId ? (
        <EmptyState
          size="page"
          action={
            <Row align="center" justify="center" gap="sm" wrap>
              {continueButton}
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={undoLatest}
              >
                <UndoIcon aria-hidden />
                Undo <Kbd className="max-md:hidden">Z</Kbd>
              </Button>
              {completedAction}
            </Row>
          }
        >
          Comparison saved.
        </EmptyState>
      ) : query.isPending ? (
        <ArenaSkeleton columns={columns} />
      ) : query.isError ? (
        <QueryError query={query} title="the next matchup" />
      ) : match === null ? (
        <Stack gap="sm" className="items-center">
          <EmptyState
            size="page"
            description={
              query.data.stats.totalItems < 2
                ? "Rankings need at least two eligible items."
                : input.scope === "products" && skipped.length > 0
                  ? "You skipped the remaining pairs in this session."
                  : query.data.stats.skips > 0
                    ? "No matches are available. Skipped pairs are excluded."
                    : "No matches are available. New items or rechecks will show up here."
            }
            action={
              focused && query.data.stats.totalItems >= 2
                ? continueButton
                : (emptyAction ?? (
                    <Button
                      variant="outline"
                      size="sm"
                      render={<Link to={browse.to} />}
                    >
                      {browse.label}
                    </Button>
                  ))
            }
          >
            {query.data.stats.totalItems < 2
              ? "Not enough to compare yet."
              : "You're all caught up."}
          </EmptyState>
          {canUndo && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={undoLatest}
            >
              <UndoIcon aria-hidden />
              Undo last <Kbd className="max-md:hidden">Z</Kbd>
            </Button>
          )}
        </Stack>
      ) : (
        <Stack gap="sm">
          <div
            className={cn(
              "grid gap-3 transition-opacity",
              columns,
              !canJudge && "opacity-60",
            )}
            aria-busy={busy || undefined}
          >
            <MatchCard
              side="A"
              hotkey="1"
              target={match.targetA}
              score={match.aScore}
              isRecheck={match.isRecheck}
            />
            <MatchCard
              side="B"
              hotkey="2"
              target={match.targetB}
              score={match.bScore}
              isRecheck={match.isRecheck}
            />
          </div>
          {input.scope === "products" ? (
            <Disclosure key={match.pairKey} keepFolded summary="My notes">
              <CompareNotes
                targets={[match.targetA, match.targetB]}
                me={query.data.ledgerPartyId}
              />
            </Disclosure>
          ) : null}
          <div
            role="toolbar"
            aria-label="Judge this matchup"
            className="grid grid-cols-2 gap-2 sm:grid-cols-5"
          >
            <Button
              size="lg"
              variant="outline"
              disabled={!canJudge}
              onClick={() => judge("a")}
            >
              Pick A <Kbd className="max-md:hidden">1</Kbd>
            </Button>
            <Button
              size="lg"
              variant="outline"
              disabled={!canJudge}
              onClick={() => judge("b")}
              className="sm:order-3"
            >
              Pick B <Kbd className="max-md:hidden">2</Kbd>
            </Button>
            <Button
              size="lg"
              variant="secondary"
              disabled={!canJudge}
              onClick={() => judge("draw")}
              className="sm:order-2"
            >
              Draw <Kbd className="max-md:hidden">D</Kbd>
            </Button>
            <Button
              size="lg"
              variant="outline"
              disabled={!canJudge}
              onClick={() => judge("skip")}
              className="sm:order-4"
            >
              Skip <Kbd className="max-md:hidden">S</Kbd>
            </Button>
            <Button
              size="lg"
              variant="ghost"
              disabled={busy || !canUndo}
              onClick={undoLatest}
              className="max-sm:col-span-2 sm:order-5"
            >
              <UndoIcon aria-hidden />
              Undo <Kbd className="max-md:hidden">Z</Kbd>
            </Button>
          </div>
        </Stack>
      )}
    </Section>
  );
}
