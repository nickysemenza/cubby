import type {
  RankingNextMatchOut,
  RankingOutcome,
  RankingTargetSummaryOut,
  rankingNextMatchInput,
} from "@cubby/schemas/ranking";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useRef, useState } from "react";
import type { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { formatPlainDate } from "~/lib/date-format";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import { UndoIcon } from "~/ui/icons/undo.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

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
  const detail = [
    target.subtitle,
    target.date ? formatPlainDate(target.date) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <article
      aria-label={`Option ${side}: ${target.label}`}
      className="flex min-w-0 flex-col gap-2 rounded-sheet border border-hairline-soft bg-sheet p-4 shadow-sheet"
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
          {score.rank !== null ? (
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
      <p className="text-lg/6 font-semibold text-balance text-foreground-strong">
        {target.label}
      </p>
      {detail ? (
        <p className="text-sm/4.5 text-muted-foreground">{detail}</p>
      ) : null}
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
    </article>
  );
}

function ArenaSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      <Skeleton className="h-40" />
      <Skeleton className="h-40" />
    </div>
  );
}

/**
 * The signed-in member's comparison arena: the next pair side by side, judged
 * with 1 / 2 / D / S and undone with Z, or the tap bar below the cards.
 */
export function RankingArena({
  input,
}: {
  input: Omit<
    z.input<typeof rankingNextMatchInput>,
    "excludePairKeys" | "focusTargetIds"
  >;
}) {
  const ownerRef = useRef<HTMLElement>(null);
  const [skipped, setSkipped] = useState<string[]>([]);
  // A matchup keeps one idempotency key until it is judged, so a retry after a
  // failure replays rather than double-counts.
  const [attempt, setAttempt] = useState<{
    pairKey: string;
    key: string;
  } | null>(null);
  // The read a judgement was recorded against; its pair stays locked until a
  // fresher read replaces it.
  const [judgedAt, setJudgedAt] = useState<number | null>(null);

  const query = useQuery({
    ...ranking.nextMatch.queryOptions({ ...input, excludePairKeys: skipped }),
    placeholderData: keepPreviousData,
  });
  const record = useMutation(ranking.recordComparison.mutationOptions());
  const undo = useMutation(ranking.undoComparison.mutationOptions());

  const match = query.data?.match ?? null;
  const busy = record.isPending || undo.isPending;
  const stale = judgedAt !== null && judgedAt === query.dataUpdatedAt;
  const canJudge =
    match !== null && !busy && !stale && !query.isPlaceholderData;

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
        targetAId: match.targetA.id,
        targetBId: match.targetB.id,
        outcome,
        isRecheck: match.isRecheck,
        idempotencyKey: key,
      },
      {
        onSuccess: () => {
          setAttempt(null);
          setJudgedAt(readAt);
          if (outcome === "skip")
            setSkipped((current) =>
              [...current, match.pairKey].slice(-MAX_EXCLUDED_PAIRS),
            );
        },
      },
    );
  };

  const canUndo = (query.data?.stats.activeComparisons ?? 0) > 0;
  const undoLatest = () => {
    if (busy || !canUndo) return;
    undo.mutate({ scope: input.scope });
  };

  useScopedHotkeys(
    (event) => {
      const key = event.key.toLowerCase();
      if (key === "z") {
        undoLatest();
        return true;
      }
      const outcome = HOTKEY_OUTCOME[key];
      if (!outcome || !match) return false;
      judge(outcome);
      return true;
    },
    { ownerRef },
  );

  return (
    <Section
      ref={ownerRef}
      headingAs="h2"
      title="Compare"
      caption={
        match
          ? "Which did you enjoy more? 1 or 2 picks a side, D is a draw, S skips, Z undoes."
          : undefined
      }
    >
      {query.isPending ? (
        <ArenaSkeleton />
      ) : query.isError ? (
        <InlineLoadFailure
          title="the next matchup"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : match === null ? (
        <Stack gap="sm" className="items-center">
          <EmptyState
            size="page"
            description={
              query.data.stats.totalItems < 2
                ? "Rankings need at least two eligible items."
                : "Every pair has been judged. New items or rechecks will show up here."
            }
            action={
              <Button
                variant="outline"
                size="sm"
                render={
                  <Link
                    to={input.scope === "recipes" ? "/recipes" : "/outings"}
                  />
                }
              >
                {input.scope === "recipes"
                  ? "Browse recipes"
                  : "Browse outings"}
              </Button>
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
              "grid grid-cols-1 gap-3 transition-opacity md:grid-cols-2",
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
              disabled={busy}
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
