import type {
  CookbookExtraction,
  CookbookIngredientLine,
  CookbookRecipe,
} from "@cubby/schemas/cookbook";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQueries } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useId, useMemo, useRef, useState } from "react";

import { useSecondClock } from "~/domains/run/ui/run-health-model";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { flattenRecipes } from "~/lib/cookbook-graph";
import { normalizeTitle } from "~/lib/recipe-normalization";
import { cookbookRecipeSignature } from "~/lib/recipe-signature";
import { Image } from "~/ui/domain/image";
import { RemoveButton } from "~/ui/forms/remove-button";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { DownloadIcon } from "~/ui/icons/download.gen";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { Input } from "~/ui/primitives/input";
import { formatCountedProgressNote } from "~/ui/primitives/progress-eta";
import { ProgressMeter, countedProgress } from "~/ui/primitives/progress-meter";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { SubRecipeLink } from "../parsed-ingredient-table";
import {
  RecipeImportCard,
  type RecipeImportStatus,
} from "../recipe-import-card";
import {
  useChunkedIngredientMatches,
  type IngredientMatchMap,
} from "../use-ingredient-matches";
import { EstimatePanel } from "./estimate-panel";
import {
  CookbookRunPill,
  ExtractProgressPanel,
  ExtractStageStrip,
  ExtractStatusLine,
  ImportStageStrip,
} from "./extract-status";
import { parsedLinesFor, toRecipeCardView } from "./recipe-card-view";
import { FailuresPanel, RunReportPanel } from "./run-report-panel";
import type { Book, BookHandlers } from "./types";

type ExistingRecipe = { id: string; sig: string; hasImage: boolean };

/**
 * One row of the book's tree.
 *
 * Techniques and essays ride on their chapter row rather than getting rows of
 * their own: they are not importable, but hiding them entirely would suggest
 * the extractor skipped that part of the book. Collapsed context says the whole
 * book was read and this piece of it simply is not a recipe.
 */
type TreeRow =
  | {
      kind: "chapter";
      key: string;
      title: string;
      context: { id: string; title: string; kind: "technique" | "essay" }[];
    }
  | {
      kind: "recipe";
      key: string;
      item: CookbookRecipe;
      chapter: string | null;
    };

const buildRows = (extraction: CookbookExtraction): TreeRow[] =>
  extraction.chapters.flatMap((chapter) => {
    const context = chapter.items.flatMap((item) =>
      item.kind === "recipe"
        ? []
        : [{ id: item.id, title: item.title, kind: item.kind }],
    );
    const recipes = chapter.items.flatMap<TreeRow>((item) =>
      item.kind === "recipe"
        ? [
            {
              kind: "recipe",
              key: item.id,
              item,
              chapter: chapter.title ?? null,
            },
          ]
        : [],
    );
    if (recipes.length === 0 && context.length === 0) return [];
    return [
      {
        kind: "chapter" as const,
        key: `chapter:${chapter.id}`,
        title: chapter.title ?? "(front matter)",
        context,
      },
      ...recipes,
    ];
  });

export function BookGroupCard({
  book,
  handlers,
  importing,
}: {
  book: Book;
  handlers: BookHandlers;
  importing: boolean;
}) {
  const name = book.name.trim();
  const extraction = book.extraction;
  const ready = book.extract.status === "ready" && extraction !== undefined;

  const flat = useMemo(
    () => (extraction ? flattenRecipes(extraction) : []),
    [extraction],
  );

  // Collect every parsed ingredient name across the whole book once and resolve
  // matches in bounded chunks so scrolling virtualized cards fires zero queries.
  const bookIngredientNames = useMemo(() => {
    const names: string[] = [];
    for (const entry of flat) {
      for (const section of entry.recipe.sections) {
        for (const line of section.ingredients) {
          const primary = line.parsed.items[0];
          if (!primary) continue;
          if (primary.name.length > 0) names.push(primary.name);
          if (
            primary.canonical_name.length > 0 &&
            primary.canonical_name !== primary.name
          ) {
            names.push(primary.canonical_name);
          }
        }
      }
    }
    return names;
  }, [flat]);
  const { matchMap: bookMatchMap, isLoading: bookMatchesLoading } =
    useChunkedIngredientMatches(bookIngredientNames, { enabled: ready });

  // Recipes already imported from this book, by normalized name → { id, sig }.
  // The id links to the existing Cubby recipe; the content signature lets each
  // card show "no changes" vs "will update". It also decides whether a
  // sub-recipe reference can link to something that is already there.
  const existingQueries =
    ready && name.length > 0
      ? [recipe.getCookbookDiff.queryOptions({ book: name })]
      : [];
  const existingData = useQueries({
    queries: existingQueries,
    combine: (results) => results[0]?.data,
  });
  const existingByName = useMemo(
    () =>
      new Map<string, ExistingRecipe>(
        (existingData ?? []).map((row) => [
          normalizeTitle(row.title),
          { id: row.id, sig: row.sig, hasImage: row.hasImage },
        ]),
      ),
    [existingData],
  );

  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const allSelected = flat.length > 0 && book.selected.size === flat.length;
  const bookLabel = name || "book";
  const hasWorkToLose =
    book.extraction != null ||
    book.extract.status === "extracting" ||
    book.importProgress != null ||
    book.photoProgress != null ||
    book.importStage !== undefined;

  return (
    <Panel tone="default">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {ready && flat.length > 0 ? (
          <Checkbox
            aria-label={`Select all recipes in ${bookLabel}`}
            checked={allSelected}
            onCheckedChange={() => handlers.toggleAll(book.source)}
          />
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={() => handlers.toggleExpanded(book.source)}
          className="text-muted-foreground"
          aria-label={
            book.expanded ? `Collapse ${bookLabel}` : `Expand ${bookLabel}`
          }
          aria-expanded={book.expanded}
        >
          {book.expanded ? (
            <ChevronDownIcon className="size-4" aria-hidden />
          ) : (
            <ChevronRightIcon className="size-4" aria-hidden />
          )}
        </Button>
        <Input
          value={book.name}
          onChange={(e) => handlers.rename(book.source, e.target.value)}
          placeholder="Book name"
          className="h-8 max-w-xs font-medium"
          aria-label="Book name"
        />
        {(book.importProgress ||
          book.photoProgress ||
          book.importStage !== undefined) && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => handlers.cancel(book.source)}
          >
            Cancel import
          </Button>
        )}
        <Row
          align="center"
          justify="end"
          gap="sm"
          className="flex-1 basis-40 text-sm"
        >
          {!book.expanded && book.runId ? (
            <CookbookRunPill runId={book.runId} />
          ) : null}
          <ExtractStatusLine
            book={book}
            recipeCount={flat.length}
            onRetry={
              book.extract.status === "error" && book.outline
                ? () => handlers.extract(book.source)
                : undefined
            }
            onExpand={
              !book.expanded
                ? () => handlers.toggleExpanded(book.source)
                : undefined
            }
          />
          {ready && flat.length > 0 && (
            <Button
              type="button"
              size="sm"
              onClick={() => handlers.import(book.source)}
              disabled={
                importing || book.selected.size === 0 || name.length === 0
              }
            >
              <DownloadIcon className="mr-1 size-4" aria-hidden />
              Import {countLabel(book.selected.size, "recipe")}
            </Button>
          )}
          <RemoveButton
            type="button"
            onClick={() => {
              if (hasWorkToLose) setConfirmRemoveOpen(true);
              else handlers.remove(book.source);
            }}
            className="text-muted-foreground hover:text-destructive"
            aria-label={`Remove ${bookLabel}`}
          />
        </Row>
      </div>

      <ConfirmDialog
        irreversible
        title={`Remove ${bookLabel}?`}
        description="Removing this book discards extracted recipes, run reports, and cached images on this page."
        action="Remove book"
        cancel="Keep book"
        open={confirmRemoveOpen}
        onOpenChange={setConfirmRemoveOpen}
        onConfirm={() => {
          setConfirmRemoveOpen(false);
          handlers.remove(book.source);
        }}
        onCancel={() => setConfirmRemoveOpen(false)}
      />

      {book.expanded && (
        <BookDetails
          book={book}
          handlers={handlers}
          ready={ready}
          name={name}
          flat={flat}
          existingByName={existingByName}
          ingredientMatches={bookMatchMap}
          ingredientMatchesLoading={bookMatchesLoading}
        />
      )}
    </Panel>
  );
}

function BookDetails({
  book,
  handlers,
  ready,
  name,
  flat,
  existingByName,
  ingredientMatches,
  ingredientMatchesLoading,
}: {
  book: Book;
  handlers: BookHandlers;
  ready: boolean;
  name: string;
  flat: ReturnType<typeof flattenRecipes>;
  existingByName: Map<string, ExistingRecipe>;
  ingredientMatches: IngredientMatchMap;
  ingredientMatchesLoading: boolean;
}) {
  const extraction = book.extraction;
  return (
    <div className="mt-2 space-y-2">
      <BookIdentity book={book} />
      <ExtractStageStrip book={book} />
      {book.bundleManifest && (
        <Stack gap="xs">
          {book.bundleManifest.incomplete && (
            <Description className="text-warning-ink">
              This extraction is incomplete. Review the available recipes and
              the run report before importing.
            </Description>
          )}
          <Input
            aria-label="Existing cookbook code (optional)"
            placeholder="Existing cookbook code (optional)"
            value={book.targetCookbookId ?? ""}
            onChange={(event) =>
              handlers.target(book.source, event.target.value)
            }
          />
          <Description size="xs">
            Leave blank to reuse the matching source. To replace another
            cookbook’s saved source, enter its code; choose a distinct book name
            to keep this source separate.
          </Description>
        </Stack>
      )}

      {ready && name.length === 0 && (
        <p className="text-xs text-warning-ink">
          Set a book name before importing.
        </p>
      )}

      {book.extract.status === "opened" && book.estimate && (
        <EstimatePanel
          estimate={book.estimate}
          onExtract={() => handlers.extract(book.source)}
        />
      )}

      {book.extract.status === "extracting" && (
        <ExtractProgressPanel
          live={book.extract.live}
          estimateChunks={book.estimate?.chunks}
          onCancel={() => handlers.cancel(book.source)}
        />
      )}

      {book.report && (
        <>
          <FailuresPanel
            report={book.report}
            // Retrying needs the EPUB (a book loaded from stored source or JSON
            // has only the tree), and a run already in flight is the retry.
            canRetry={
              book.hasArchiveBytes === true &&
              book.extract.status !== "extracting"
            }
            onRetry={() => handlers.retryExtraction(book.source)}
          />
          <RunReportPanel report={book.report} />
        </>
      )}

      <ImportStageStrip book={book} />

      <ImportProgress book={book} total={flat.length} />

      <PhotoImportControls
        book={book}
        flat={flat}
        handlers={handlers}
        existingByName={existingByName}
      />

      {ready && extraction && (
        <BookTree
          book={book}
          extraction={extraction}
          flat={flat}
          handlers={handlers}
          existingByName={existingByName}
          ingredientMatches={ingredientMatches}
          ingredientMatchesLoading={ingredientMatchesLoading}
        />
      )}
    </div>
  );
}

/** Cover, title, authors — what the outline says before anything is extracted. */
function BookIdentity({ book }: { book: Book }) {
  const outline = book.outline;
  if (!outline && !book.coverPreviewUrl) return null;
  return (
    <Row align="start" gap="sm">
      {book.coverPreviewUrl && (
        <Image
          src={book.coverPreviewUrl}
          alt=""
          displayWidth={64}
          className="h-20 w-auto rounded object-contain"
        />
      )}
      {outline && (
        <Stack gap="xs">
          <span className="text-sm font-medium">{outline.title}</span>
          {outline.authors.length > 0 && (
            <Description size="xs">{outline.authors.join(", ")}</Description>
          )}
          <Description size="xs">
            {countLabel(outline.chapters, "chapter")} ·{" "}
            {countLabel(outline.navRecipeTitles, "recipe")} in contents ·{" "}
            {outline.lines} lines
          </Description>
        </Stack>
      )}
    </Row>
  );
}

function ImportProgress({ book, total }: { book: Book; total: number }) {
  const now = useSecondClock(Boolean(book.importProgress));
  const doneCount = [...book.results.values()].filter(
    (result) => result.status === "done",
  ).length;
  if (book.importProgress) {
    const progress = book.importProgress;
    return (
      <ProgressMeter
        value={countedProgress({
          done: Math.max(0, progress.done - (progress.failed ?? 0)),
          total: progress.total,
          active: progress.active ?? 0,
          failed: progress.failed ?? 0,
          unit: "recipes",
        })}
        label={`Importing ${progress.done} of ${progress.total}`}
        note={formatCountedProgressNote(progress, now)}
      />
    );
  }
  if (doneCount === 0) return null;
  return (
    <Description size="xs">
      {doneCount} of {total} imported
    </Description>
  );
}

function PhotoImportControls({
  book,
  flat,
  handlers,
  existingByName,
}: {
  book: Book;
  flat: ReturnType<typeof flattenRecipes>;
  handlers: BookHandlers;
  existingByName: Map<string, ExistingRecipe>;
}) {
  const now = useSecondClock(Boolean(book.photoProgress));
  const originalEpubInputId = useId();
  const recipesById = useMemo(
    () =>
      new Map(flat.map((entry) => [entry.recipe.id, entry.recipe] as const)),
    [flat],
  );
  const needsOriginalEpub = [...book.selected].some((id) => {
    const item = recipesById.get(id);
    return (
      item !== undefined &&
      item.photos.length > 0 &&
      !existingByName.get(normalizeTitle(item.name))?.hasImage
    );
  });
  const photoWarningCount = [...book.photos.values()].filter(
    (photo) => photo.status === "error" || photo.status === "missing-bytes",
  ).length;

  return (
    <>
      {needsOriginalEpub && !book.hasArchiveBytes && (
        <Panel tone="warning" render={<Row align="center" gap="sm" />}>
          <Description as="span" size="xs" className="text-warning-ink">
            Recipe photos need the original{" "}
            {book.bundleManifest ? ".cookbook file" : "EPUB or PDF"}.
          </Description>
          <Input
            id={originalEpubInputId}
            type="file"
            accept=".epub,.pdf,.cookbook,application/epub+zip,application/pdf"
            className="peer sr-only"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void handlers.bindOriginalEpub(book.source, file);
              event.target.value = "";
            }}
          />
          <label
            htmlFor={originalEpubInputId}
            className="cursor-pointer text-xs font-medium text-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring hover:underline"
          >
            Choose original {book.bundleManifest ? ".cookbook" : "EPUB or PDF"}
          </label>
        </Panel>
      )}
      {book.photoProgress ? (
        <ProgressMeter
          value={countedProgress({
            done: Math.max(
              0,
              book.photoProgress.done - (book.photoProgress.failed ?? 0),
            ),
            total: book.photoProgress.total,
            active: book.photoProgress.active ?? 0,
            failed: book.photoProgress.failed ?? 0,
            unit: "photos",
          })}
          label={`Adding photos ${book.photoProgress.done} of ${book.photoProgress.total}`}
          note={formatCountedProgressNote(book.photoProgress, now)}
        />
      ) : photoWarningCount > 0 ? (
        <Description size="xs" className="text-warning-ink">
          {photoWarningCount} recipe photo
          {photoWarningCount === 1 ? " needs attention" : "s need attention"}
        </Description>
      ) : null}
    </>
  );
}

/**
 * The book, virtualized.
 *
 * A 200-recipe book is far too much to render at once, so only the rows in or
 * near the viewport exist (while ingredient matches are resolved once at book
 * level in bounded chunks). That is also what makes "jump to the sub-recipe"
 * work: scrolling to a row index brings an unmounted card into being.
 */
function BookTree({
  book,
  extraction,
  flat,
  handlers,
  existingByName,
  ingredientMatches,
  ingredientMatchesLoading,
}: {
  book: Book;
  extraction: CookbookExtraction;
  flat: ReturnType<typeof flattenRecipes>;
  handlers: BookHandlers;
  existingByName: Map<string, ExistingRecipe>;
  ingredientMatches: IngredientMatchMap;
  ingredientMatchesLoading: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => buildRows(extraction), [extraction]);
  // oxlint-disable-next-line react/incompatible-library -- TanStack Virtual useVirtualizer returns a mutable instance by design.
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 360,
    overscan: 8,
  });

  const rowIndexById = useMemo(() => {
    const map = new Map<string, number>();
    rows.forEach((row, index) => {
      if (row.kind === "recipe") map.set(row.item.id, index);
    });
    return map;
  }, [rows]);

  // Read the row index through a ref so `scrollToId` stays referentially
  // stable, and the memoized cards don't churn when the map is rebuilt.
  const rowIndexRef = useRef(rowIndexById);
  rowIndexRef.current = rowIndexById;
  const scrollToId = useCallback(
    (id: string) => {
      const index = rowIndexRef.current.get(id);
      if (index != null) virtualizer.scrollToIndex(index, { align: "start" });
    },
    [virtualizer],
  );

  const namesById = useMemo(
    () =>
      new Map(
        flat.map((entry) => [entry.recipe.id, entry.recipe.name] as const),
      ),
    [flat],
  );

  // A reference links only if its target will exist once this import finishes:
  // selected here, or already imported from this book. Anything else stays a
  // plain ingredient line, and the chip says so rather than promising a link.
  const linkFor = useCallback(
    (line: CookbookIngredientLine): SubRecipeLink | undefined => {
      // Only an ingredient-position reference becomes a recipe link on import;
      // a mention in a step or a note is prose, not a dependency.
      const ref = line.refs?.find(
        (candidate) => candidate.kind === "ingredient",
      );
      if (!ref) return undefined;
      const targetId = ref.target_id;
      const targetName = namesById.get(targetId);
      if (!targetName) return undefined;
      const linkable =
        book.selected.has(targetId) ||
        existingByName.has(normalizeTitle(targetName));
      return {
        label: targetName,
        linkable,
        onJump: () => scrollToId(targetId),
      };
    },
    [book.selected, existingByName, namesById, scrollToId],
  );

  // Card views and parsed lines are built for the whole book rather than per
  // visible row: they are plain array mapping (no WASM, no queries), and
  // building them here keeps each card's props referentially stable so the
  // memoized card actually skips work between renders.
  const cardViews = useMemo(
    () =>
      new Map(
        flat.map(
          (entry) => [entry.recipe.id, toRecipeCardView(entry.recipe)] as const,
        ),
      ),
    [flat],
  );
  const parsedLines = useMemo(
    () =>
      new Map(
        flat.map(
          (entry) =>
            [entry.recipe.id, parsedLinesFor(entry.recipe, linkFor)] as const,
        ),
      ),
    [flat, linkFor],
  );

  return (
    <div ref={scrollRef} className="max-h-[70vh] overflow-auto">
      <div
        className="relative w-full"
        style={{ height: `${virtualizer.getTotalSize()}px` }}
      >
        {virtualizer.getVirtualItems().map((vi) => {
          const row = rows[vi.index];
          if (!row) return null;
          return (
            <div
              key={row.key}
              data-index={vi.index}
              ref={virtualizer.measureElement}
              className="absolute top-0 left-0 w-full pb-2"
              style={{ transform: `translateY(${vi.start}px)` }}
            >
              {row.kind === "chapter" ? (
                <ChapterRow title={row.title} context={row.context} />
              ) : (
                <RecipeRow
                  book={book}
                  row={row}
                  handlers={handlers}
                  existingByName={existingByName}
                  cardView={cardViews.get(row.item.id)}
                  parsedLines={parsedLines.get(row.item.id)}
                  ingredientMatches={ingredientMatches}
                  ingredientMatchesLoading={ingredientMatchesLoading}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ChapterRow({
  title,
  context,
}: {
  title: string;
  context: { id: string; title: string; kind: "technique" | "essay" }[];
}) {
  return (
    <Stack gap="xs" className="pt-2">
      <div className="text-xs font-semibold text-muted-foreground">{title}</div>
      {context.length > 0 && (
        <Disclosure
          summary={`${countLabel(context.length, "reading section")} — read, not importable`}
        >
          <ul className="space-y-0.5 text-2xs text-muted-foreground">
            {context.map((item) => (
              <li key={item.id}>
                {item.title}
                <span> · {item.kind}</span>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </Stack>
  );
}

function RecipeRow({
  book,
  row,
  handlers,
  existingByName,
  cardView,
  parsedLines,
  ingredientMatches,
  ingredientMatchesLoading,
}: {
  book: Book;
  row: Extract<TreeRow, { kind: "recipe" }>;
  handlers: BookHandlers;
  existingByName: Map<string, ExistingRecipe>;
  cardView: ReturnType<typeof toRecipeCardView> | undefined;
  parsedLines: ReturnType<typeof parsedLinesFor> | undefined;
  ingredientMatches: IngredientMatchMap;
  ingredientMatchesLoading: boolean;
}) {
  const item = row.item;
  const existing = existingByName.get(normalizeTitle(item.name));
  // An imported recipe compares its would-be signature to the stored one →
  // "no changes" vs "will update"; anything not yet imported is "new".
  const status: RecipeImportStatus = !existing
    ? "new"
    : cookbookRecipeSignature(item, row.chapter) !== existing.sig
      ? "will-update"
      : "unchanged";
  if (!cardView || !parsedLines) return null;
  return (
    <RecipeImportCard
      recipe={cardView}
      status={status}
      existingId={existing?.id}
      selected={book.selected.has(item.id)}
      onToggle={() => handlers.toggleRecipe(book.source, item.id)}
      result={book.results.get(item.id)}
      photo={book.photos.get(item.id)}
      photoPreviewUrl={book.photoPreviewUrls.get(item.id)}
      onRetryPhoto={() => handlers.retryPhoto(book.source, item.id)}
      parsedLines={parsedLines}
      ingredientMatches={ingredientMatches}
      ingredientMatchesLoading={ingredientMatchesLoading}
    />
  );
}
