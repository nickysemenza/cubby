import type {
  WardrobeOutfit,
  WardrobeOutfitPiece,
  WardrobeOutfitsOut,
} from "@cubby/schemas/wardrobe";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { formatCount } from "~/lib/number-format";
import { Image } from "~/ui/domain/image";
import { ApparelIcon } from "~/ui/icons/apparel.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";

type PieceLinkRenderer = (
  piece: WardrobeOutfitPiece,
  children: ReactNode,
) => ReactNode;

const defaultPieceLink: PieceLinkRenderer = (piece) => (
  <EntityRefLink
    entity="inventory"
    id={piece.id}
    name={piece.title}
    bare
    className="mt-1.5 block truncate text-xs font-semibold text-foreground-strong hover:underline"
  />
);

function OutfitPieceCard({
  piece,
  alternatives,
  onSwap,
  onExclude,
  renderPieceLink,
}: {
  piece: WardrobeOutfitPiece;
  alternatives: readonly WardrobeOutfitPiece[];
  onSwap: (next: WardrobeOutfitPiece) => void;
  onExclude: () => void;
  renderPieceLink: PieceLinkRenderer;
}) {
  const [swapping, setSwapping] = useState(false);
  const swapListId = useId();
  const subtitle = [piece.color, piece.type].filter(Boolean).join(" · ");
  const fallback = (
    <span className="flex size-full flex-col items-center justify-center gap-1 bg-well px-1 text-center text-xs text-muted-foreground">
      <ApparelIcon aria-hidden className="size-4" />
      No photo
    </span>
  );
  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-well bg-sheet p-2">
      <div className="min-w-0">
        <span className="block aspect-square overflow-hidden rounded-chip bg-[var(--orchard-image-well)]">
          {piece.photoUrl ? (
            <Image
              alt=""
              src={piece.photoUrl}
              displayWidth={160}
              preview={false}
              fallback={fallback}
              loadingFallback={<span className="block size-full" />}
              className="size-full"
            />
          ) : (
            fallback
          )}
        </span>
        {renderPieceLink(piece, piece.title)}
        {subtitle && (
          <span
            title={subtitle}
            className="block truncate text-xs text-muted-foreground"
          >
            {subtitle}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {alternatives.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-expanded={swapping}
            aria-controls={swapListId}
            onClick={() => setSwapping((open) => !open)}
          >
            {swapping ? "Close swaps" : `Swap (${alternatives.length})`}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={onExclude}
          aria-label={`Skip ${piece.title}`}
        >
          Skip
        </Button>
      </div>
      {swapping && alternatives.length > 0 && (
        <ul
          id={swapListId}
          aria-label={`Alternatives for ${piece.title}`}
          className="grid max-h-36 gap-1 overflow-y-auto overscroll-contain border-t border-border pt-1.5"
        >
          {alternatives.map((alt) => (
            <li key={alt.productId}>
              <Button
                type="button"
                variant="outline"
                size="xs"
                title={alt.title}
                className="h-auto w-full justify-start py-1 text-left break-words whitespace-normal"
                onClick={() => {
                  onSwap(alt);
                  setSwapping(false);
                }}
              >
                {alt.title}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function OutfitCard({
  index,
  outfit,
  swapsByProductId,
  onExclude,
  renderPieceLink,
}: {
  index: number;
  outfit: WardrobeOutfit;
  swapsByProductId: Readonly<Record<string, readonly WardrobeOutfitPiece[]>>;
  onExclude: (productId: WardrobeOutfitPiece["productId"]) => void;
  renderPieceLink: PieceLinkRenderer;
}) {
  const [swapped, setSwapped] = useState<
    Record<string, WardrobeOutfitPiece | undefined>
  >({});
  const displayedPieces = outfit.pieces.map(
    (piece) => swapped[piece.productId] ?? piece,
  );
  const displayedIds = new Set(displayedPieces.map((piece) => piece.productId));

  return (
    <article className="grid gap-2.5 rounded-sheet border border-border bg-well/40 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground-strong">
          Option {index + 1}
        </h3>
        {outfit.explanation && (
          <p className="text-xs text-muted-foreground">{outfit.explanation}</p>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
        {outfit.pieces.map((original) => {
          const piece = swapped[original.productId] ?? original;
          const alternatives = (
            swapsByProductId[original.productId] ?? []
          ).filter((candidate) => !displayedIds.has(candidate.productId));
          return (
            <OutfitPieceCard
              key={original.productId}
              piece={piece}
              alternatives={alternatives}
              renderPieceLink={renderPieceLink}
              onSwap={(next) =>
                setSwapped((prev) => ({ ...prev, [original.productId]: next }))
              }
              onExclude={() => onExclude(piece.productId)}
            />
          );
        })}
      </div>
      {outfit.gaps.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {outfit.gaps.map((gap) => (
            <Badge key={gap} variant="secondary" size="xs">
              {gap}
            </Badge>
          ))}
        </div>
      )}
    </article>
  );
}

export function WardrobeOutfitsView({
  data,
  isPending,
  error,
  hasActiveFilters,
  onRetry,
  onSubmitPrompt,
  onReset,
  onExclude,
  renderPieceLink = defaultPieceLink,
}: {
  data: WardrobeOutfitsOut | undefined;
  isPending: boolean;
  error: unknown;
  hasActiveFilters: boolean;
  onRetry: () => void;
  onSubmitPrompt: (prompt: string) => void;
  onReset: () => void;
  onExclude: (productId: WardrobeOutfitPiece["productId"]) => void;
  renderPieceLink?: PieceLinkRenderer;
}) {
  const promptId = useId();
  const [promptDraft, setPromptDraft] = useState("");

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    onSubmitPrompt(promptDraft.trim());
  };

  const reset = () => {
    setPromptDraft("");
    onReset();
  };

  return (
    <section
      aria-labelledby="wardrobe-outfits-heading"
      className="border-b border-border bg-well/20 px-3 py-3 md:px-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2
            id="wardrobe-outfits-heading"
            className="text-sm font-semibold text-foreground-strong"
          >
            Outfit suggestions
          </h2>
          {data && (
            <p className="text-xs text-muted-foreground">
              {formatCount(data.eligibleCount)} eligible{" "}
              {data.eligibleCount === 1 ? "piece" : "pieces"}
              {data.excludedByPromptCount > 0
                ? ` · ${formatCount(data.excludedByPromptCount)} excluded by prompt`
                : ""}
            </p>
          )}
        </div>
        {hasActiveFilters && (
          <Button type="button" variant="ghost" size="xs" onClick={reset}>
            Reset
          </Button>
        )}
      </div>

      <form
        onSubmit={handleSubmit}
        className="mt-2.5 flex flex-wrap items-center gap-2"
      >
        <Label htmlFor={promptId} className="sr-only">
          Outfit prompt
        </Label>
        <Input
          id={promptId}
          type="text"
          value={promptDraft}
          onChange={(event) => setPromptDraft(event.target.value)}
          placeholder="Occasion or cues (e.g. casual warm weather, no heels)"
          className="min-w-0 flex-1 basis-56"
        />
        <Button type="submit" size="sm" variant="secondary">
          Match outfits
        </Button>
      </form>

      <div className="mt-3" aria-busy={isPending}>
        {isPending && (
          <LoadingLine label="Matching outfits from your wardrobe…" />
        )}
        {Boolean(error) && (
          <InlineLoadFailure
            title="Outfit suggestions"
            error={error}
            onRetry={onRetry}
          />
        )}
        {data && data.outfits.length === 0 && (
          <EmptyState
            size="inline"
            action={
              hasActiveFilters ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={reset}
                >
                  Reset filters
                </Button>
              ) : undefined
            }
          >
            No complete outfit pairings matched your current wardrobe and cues.
          </EmptyState>
        )}
        {data && data.outfits.length > 0 && (
          <div className="grid gap-3">
            {data.outfits.map((outfit, index) => (
              <OutfitCard
                key={outfit.id}
                index={index}
                outfit={outfit}
                swapsByProductId={data.swapsByProductId}
                renderPieceLink={renderPieceLink}
                onExclude={onExclude}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

export function WardrobeOutfitsPanel({ photoColor }: { photoColor?: string }) {
  const [submittedPrompt, setSubmittedPrompt] = useState("");
  const [excludedProductIds, setExcludedProductIds] = useState<
    WardrobeOutfitPiece["productId"][]
  >([]);

  const query = useQuery(
    inventory.wardrobeOutfits.queryOptions({
      ...(submittedPrompt ? { prompt: submittedPrompt } : {}),
      ...(photoColor && photoColor !== "none"
        ? { photoColor: photoColor.toLowerCase() }
        : {}),
      ...(excludedProductIds.length > 0 ? { excludedProductIds } : {}),
    }),
  );

  return (
    <WardrobeOutfitsView
      data={query.data}
      isPending={query.isPending}
      error={query.isError ? query.error : null}
      hasActiveFilters={
        Boolean(submittedPrompt) || excludedProductIds.length > 0
      }
      onRetry={() => void query.refetch()}
      onSubmitPrompt={setSubmittedPrompt}
      onReset={() => {
        setSubmittedPrompt("");
        setExcludedProductIds([]);
      }}
      onExclude={(productId) =>
        setExcludedProductIds((prev) =>
          prev.includes(productId) ? prev : [...prev, productId],
        )
      }
    />
  );
}
