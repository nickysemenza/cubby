import { composeNotesMarkdown } from "@cubby/schemas/import-recipe";
import { uniq } from "es-toolkit";
import { memo, useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { MarkdownText } from "~/entity/prose/markdown";
import { Image } from "~/ui/domain/image";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { Spinner } from "~/ui/primitives/spinner";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { CookbookRecipeCardView } from "./cookbook-import/recipe-card-view";
import type { ImportResult, PhotoResult } from "./cookbook-import/types";
import { CopyImportRecipeParseButton } from "./copy-corpus-button";
import { CopyJsonButton } from "./copy-debug-button";
import {
  ParsedIngredientTable,
  type ParsedLineRow,
} from "./parsed-ingredient-table";
import { formatRichText, parseRichTextSafe } from "./richtext";
import type { IngredientMatchMap } from "./use-ingredient-matches";

export type RecipeImportStatus = "new" | "unchanged" | "will-update";

type RecipeImportCardProps = {
  /** The recipe to preview, in the cookbook shape (both importers map to this). */
  recipe: CookbookRecipeCardView;
  status: RecipeImportStatus;
  /** The existing Cubby recipe id, when already imported — drives the link pill. */
  existingId?: string;
  selected: boolean;
  onToggle: () => void;
  result?: ImportResult;
  photo?: PhotoResult;
  photoPreviewUrl?: string;
  onRetryPhoto?: () => void;
  /** The cookbook's parsed lines in recipe section order. */
  parsedLines: readonly (readonly ParsedLineRow[])[];
  ingredientMatches: IngredientMatchMap;
  ingredientMatchesLoading: boolean;
};

const STATUS_BADGE = {
  new: { label: "new", variant: "positive" },
  unchanged: { label: "imported · no changes", variant: "secondary" },
  "will-update": { label: "imported · will update", variant: "warning" },
} satisfies Record<
  RecipeImportStatus,
  {
    label: string;
    variant: "positive" | "secondary" | "warning" | "destructive";
  }
>;

export const RecipeImportCard = memo(RecipeImportCardImpl);

function RecipeImportCardImpl({
  recipe,
  status,
  existingId,
  selected,
  onToggle,
  result,
  photo,
  photoPreviewUrl,
  onRetryPhoto,
  parsedLines,
  ingredientMatches,
  ingredientMatchesLoading,
}: RecipeImportCardProps) {
  const existingRecipeRefs = useMemo(
    () =>
      existingId
        ? [{ entityKind: "recipe" as const, entityId: existingId }]
        : [],
    [existingId],
  );
  const existingRecipeImages = useEntityDisplayImages(existingRecipeRefs);
  // This recipe's ingredient names — used both to match against the DB and to
  // highlight ingredients in the instructions. When the caller supplied a parse
  // (the cookbook path), read the names off it rather than parsing again: a
  // second, disagreeing reading would highlight words the import never links.
  const ingredientNames = useMemo(
    () =>
      uniq(
        parsedLines
          .flatMap((section) => section.map((line) => line.parsed.name))
          .filter(Boolean),
      ),
    [parsedLines],
  );
  const matchReady = !ingredientMatchesLoading && ingredientMatches.size > 0;

  // The notes markdown exactly as import will store it (headnote + tips).
  const notesMarkdown = composeNotesMarkdown(
    recipe.meta.description,
    recipe.meta.notes,
  );

  const richBySection = useMemo(
    () =>
      recipe.sections.map((section) =>
        section.instructions.map((line) =>
          formatRichText(parseRichTextSafe(line, ingredientNames)),
        ),
      ),
    [recipe, ingredientNames],
  );

  const badge = STATUS_BADGE[status];

  return (
    <Panel tone="default">
      <Row align="center" gap="sm">
        <Checkbox
          checked={selected}
          onCheckedChange={onToggle}
          aria-label={`Select ${recipe.meta.title}`}
        />
        <Row wrap align="center" gap="sm" className="flex-1">
          <span className="font-medium">
            {recipe.meta.title || "(untitled)"}
          </span>
          {recipe.meta.recipe_yield && (
            <Description as="span" size="xs">
              {recipe.meta.recipe_yield}
            </Description>
          )}
          <Badge variant={badge.variant}>{badge.label}</Badge>
          {existingId && (
            <EntityRefLink
              displayImage={
                existingRecipeImages[
                  entityDisplayImageKey({
                    entityKind: "recipe",
                    entityId: existingId,
                  })
                ] ?? null
              }
              entity="recipe"
              data={{
                id: existingId,
                name: recipe.meta.title,
              }}
            />
          )}
        </Row>
        <CopyImportRecipeParseButton
          recipe={recipe}
          parsedLines={parsedLines}
        />
        <CopyJsonButton
          value={recipe}
          title="Copy the full extracted recipe as JSON (for an ingredient-parser session)"
          toastLabel="Copied recipe JSON"
        />
        <ImportStatus result={result} recipeName={recipe.meta.title} />
      </Row>

      {photo && (
        <Row align="center" gap="sm" className="mt-2 pl-6 text-xs">
          {photoPreviewUrl && (
            <Image
              src={photoPreviewUrl}
              alt=""
              displayWidth={40}
              className="size-10 rounded object-cover"
            />
          )}
          <PhotoStatus result={photo} />
          {(photo.status === "error" || photo.status === "missing-bytes") &&
            onRetryPhoto && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRetryPhoto}
              >
                <ResetIcon className="mr-1 size-3" />
                Retry photo
              </Button>
            )}
        </Row>
      )}

      {notesMarkdown && (
        <MarkdownText className="mt-2 text-xs text-muted-foreground">
          {notesMarkdown}
        </MarkdownText>
      )}

      <div className="mt-2 grid gap-x-4 gap-y-2 md:grid-cols-2">
        <Stack gap="sm">
          {recipe.sections.map((section, sectionIndex) => (
            <Stack
              // oxlint-disable-next-line react/no-array-index-key -- Imported recipe sections are a fixed positional preview without stable ids.
              key={sectionIndex}
              gap="xs"
            >
              {section.name && (
                <div className="text-xs font-medium text-muted-foreground">
                  {section.name}
                </div>
              )}
              <ParsedIngredientTable
                rows={parsedLines[sectionIndex] ?? []}
                matchMap={ingredientMatches}
                matchReady={matchReady}
              />
            </Stack>
          ))}
        </Stack>
        <Stack gap="sm">
          {recipe.sections.map((section, si) =>
            section.instructions.length > 0 ? (
              <Stack
                // oxlint-disable-next-line react/no-array-index-key -- Imported recipe sections are a fixed positional preview without stable ids.
                key={si}
                gap="xs"
              >
                {section.name && (
                  <div className="text-xs font-medium text-muted-foreground">
                    {section.name}
                  </div>
                )}
                <ol className="list-decimal space-y-1 pl-4 text-xs leading-snug text-muted-foreground">
                  {richBySection[si]!.map((rich, instructionIndex) => (
                    <li
                      // oxlint-disable-next-line react/no-array-index-key -- Instructions are a fixed positional preview, and duplicate lines are valid.
                      key={instructionIndex}
                    >
                      {rich}
                    </li>
                  ))}
                </ol>
              </Stack>
            ) : null,
          )}
        </Stack>
      </div>
    </Panel>
  );
}

function ImportStatus({
  result,
  recipeName,
}: {
  result: ImportResult | undefined;
  recipeName: string;
}) {
  if (!result) return null;
  if (result.status === "importing") return <Spinner className="size-4" />;
  if (result.status === "done") {
    return (
      <Row as="span" align="center" gap="xs" className="text-sm text-positive">
        <CheckIcon className="size-4" />
        <EntityRefLink
          entity="recipe"
          id={result.id}
          name={recipeName}
          shortLabel="Imported"
          bare
        />
      </Row>
    );
  }
  return (
    <Row as="span" align="center" gap="xs" className="text-sm text-destructive">
      <ErrorIcon className="size-4" /> {result.message}
    </Row>
  );
}

function PhotoStatus({ result }: { result: PhotoResult }) {
  if (result.status === "ready") {
    return <span className="text-muted-foreground">Photo ready</span>;
  }
  if (result.status === "pending") {
    return (
      <Row as="span" align="center" gap="xs" className="text-muted-foreground">
        <Spinner className="size-3" /> Attaching photo…
      </Row>
    );
  }
  if (result.status === "attached" || result.status === "reused") {
    return (
      <Row as="span" align="center" gap="xs" className="text-positive">
        <CheckIcon className="size-3" />
        {result.status === "reused"
          ? "Photo already attached"
          : "Photo attached"}
        {result.cleanupWarning ? ` ${result.cleanupWarning}` : ""}
      </Row>
    );
  }
  if (result.status === "skipped-existing") {
    return (
      <span className="text-muted-foreground">Existing photo preserved</span>
    );
  }
  if (result.status !== "missing-bytes" && result.status !== "error") {
    return null;
  }
  return (
    <span className="text-warning-ink">
      {result.message}
      {result.status === "error" && result.cleanupWarning
        ? ` ${result.cleanupWarning}`
        : ""}
    </span>
  );
}
