import type { WIngredient } from "@cubby/recipebridge";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { EyeIcon } from "@phosphor-icons/react/dist/csr/Eye";
import { EyeSlashIcon } from "@phosphor-icons/react/dist/csr/EyeSlash";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { cn } from "cn";
import { uniq } from "es-toolkit";
import { useMemo, useState } from "react";
import type { ReadonlyDeep } from "type-fest";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { captureRequest } from "~/entity/editing/editor-requests";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { formatAmounts } from "~/ui/primitives/format-amount";
import { NoneValue } from "~/ui/primitives/none-value";
import { Spinner } from "~/ui/primitives/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/ui/primitives/tooltip";
import { Row } from "~/ui/surfaces/row";

import { DecompositionView } from "../decomposition-view";
import {
  type IngredientMatch,
  useIngredientMatches,
} from "../use-ingredient-matches";
import {
  ingredientNameKey,
  useResolveIngredientNames,
} from "../use-resolve-ingredient-names";
import {
  alternateIngredientNames,
  type ParsedIngredientLine,
  parsedIngredientLinesFromSection,
  parsedIngredientNames,
  parsedIngredientToFormItem,
  parseIngredientLines,
  primaryIngredientName,
  resolveParsedIngredientGroups,
} from "./ingredient-line-utils";
import type { IngItem } from "./types";

/**
 * Parse ingredient lines via WASM and match each unique parsed name against the
 * ingredient DB. Shared by IngredientPreviewTable (display) and useIngredientImport
 * (form import) so the parse + lookup logic lives in exactly one place.
 *
 * Returns a Map keyed by parsed name: a value of `null` means "looked up, not found",
 * while a missing key means "still loading".
 */
function useParsedIngredientMatches(ingredientLines: string[]) {
  const parsedIngredients = useMemo<ParsedIngredientLine[]>(
    () => parseIngredientLines(ingredientLines, { requireName: true }),
    [ingredientLines],
  );

  const uniqueIngredientNames = useMemo(
    () => parsedIngredientNames(parsedIngredients),
    [parsedIngredients],
  );

  // One batched `matchNames` lookup (shared with the cookbook importer) instead
  // of one `getByName` per name.
  const { matchMap, isLoading } = useIngredientMatches(uniqueIngredientNames);

  // Re-key by the original-case parsed name for this module's consumers. A
  // missing key means "still loading"; `null` means "looked up, not found".
  const ingredientMatchMap = useMemo(() => {
    const map = new Map<string, IngredientMatch | null>();
    if (!isLoading) {
      for (const name of uniqueIngredientNames) {
        map.set(name, matchMap.get(name.toLowerCase()) ?? null);
      }
    }
    return map;
  }, [uniqueIngredientNames, matchMap, isLoading]);

  return { parsedIngredients, ingredientMatchMap, isLoading };
}

interface ParsedIngredientWithMatch {
  rowKey: string;
  raw: string;
  parsed: ParsedIngredientLine["parsed"];
  match: {
    id: string;
    name: string;
  } | null;
  isLoading: boolean;
}

interface IngredientPreviewTableProps {
  ingredientLines: string[];
}

export function IngredientPreviewTable({
  ingredientLines,
}: IngredientPreviewTableProps) {
  const {
    parsedIngredients,
    ingredientMatchMap,
    isLoading: isLoadingIngredients,
  } = useParsedIngredientMatches(ingredientLines);

  const ingredientsWithMatch: ParsedIngredientWithMatch[] = useMemo(() => {
    const occurrences = new Map<string, number>();
    return parsedIngredients.map((p) => {
      const name = primaryIngredientName(p.parsed);
      const match = ingredientMatchMap.get(name) ?? null;
      const occurrence = occurrences.get(p.raw) ?? 0;
      occurrences.set(p.raw, occurrence + 1);
      return {
        ...p,
        rowKey: `${p.raw}\u0000${occurrence}`,
        match: match ? { id: match.id, name: match.name } : null,
        isLoading: !ingredientMatchMap.has(name),
      };
    });
  }, [parsedIngredients, ingredientMatchMap]);
  const imageRefs = useMemo(
    () =>
      ingredientsWithMatch.flatMap((item) =>
        item.match
          ? [{ entityKind: "ingredient" as const, entityId: item.match.id }]
          : [],
      ),
    [ingredientsWithMatch],
  );
  const displayImages = useEntityDisplayImages(imageRefs);

  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [selectedIngredientName, setSelectedIngredientName] = useState("");
  // Whether the optional "Raw" carve column is shown (off by default).
  const [showRaw, setShowRaw] = useState(false);

  const handleCreateIngredient = (name: string) => {
    setSelectedIngredientName(name);
    setCreateDialogOpen(true);
  };

  if (ingredientLines.length === 0) {
    return <Description as="div">Enter ingredients to see preview</Description>;
  }

  return (
    <>
      <EntityEditDialog
        open={createDialogOpen}
        onOpenChange={setCreateDialogOpen}
        request={captureRequest("ingredient", { name: selectedIngredientName })}
      />

      {/* "Raw" shows the grammar's carve of each source line. Off by default so
          the common view stays a tidy 3-column table; toggle it on to inspect
          how a line parsed (the carve column wraps, the others don't). */}
      <Row justify="end" className="mb-1">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="gap-1 text-2xs text-muted-foreground"
          onClick={() => setShowRaw((v) => !v)}
        >
          {showRaw ? (
            <EyeSlashIcon className="size-3" />
          ) : (
            <EyeIcon className="size-3" />
          )}
          {showRaw ? "Hide raw" : "Show raw"}
        </Button>
      </Row>

      <StaticTable
        rows={ingredientsWithMatch}
        rowKey={(item) => item.rowKey}
        rowClassName={(item) =>
          cn(
            item.isLoading && "text-muted-foreground",
            item.match && "bg-positive/10",
            !item.match && !item.isLoading && "bg-warning/10",
          )
        }
        columns={[
          {
            id: "ingredient",
            header: "Ingredient",
            headClassName: showRaw ? "w-[30%]" : "w-1/2",
            cell: (item) => (
              <IngredientNameCell
                item={item}
                displayImage={
                  item.match
                    ? (displayImages[
                        entityDisplayImageKey({
                          entityKind: "ingredient",
                          entityId: item.match.id,
                        })
                      ] ?? null)
                    : null
                }
                onCreateClick={() =>
                  handleCreateIngredient(primaryIngredientName(item.parsed))
                }
              />
            ),
          },
          // A number the parser could not read stays visible before saving.
          {
            id: "amount",
            header: "Amount",
            headClassName: showRaw ? "w-[20%]" : "w-1/4",
            cellClassName: "text-muted-foreground",
            cell: (item) =>
              item.parsed.effective_amounts.length > 0 ? (
                formatAmounts(item.parsed.effective_amounts)
              ) : item.parsed.parse_notes.unparsed_digit ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span className="inline-flex cursor-help items-center gap-1 text-warning-ink" />
                    }
                  >
                    <WarningIcon className="size-3.5" />
                    <span className="text-xs">No amount read</span>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-xs">
                    This line has a number, but the parser couldn't read a
                    quantity from it. Check the line and add an amount before
                    saving.
                  </TooltipContent>
                </Tooltip>
              ) : (
                <NoneValue />
              ),
          },
          {
            id: "modifier",
            header: "Modifier",
            headClassName: showRaw ? "w-[16%]" : "w-1/4",
            cellClassName: "text-muted-foreground",
            cell: (item) => item.parsed.modifier || <NoneValue />,
          },
          // The raw carve complements the parser's structured reading and wraps within its column.
          {
            id: "raw",
            header: "Raw",
            hidden: !showRaw,
            headClassName: "w-[34%]",
            cellClassName:
              "text-xs leading-loose break-words whitespace-normal",
            cell: (item) => (
              <DecompositionView
                rawLine={item.raw}
                className="text-foreground"
              />
            ),
          },
        ]}
      />
      {isLoadingIngredients && (
        <Row
          align="center"
          gap="sm"
          className="px-2 py-1.5 text-muted-foreground"
        >
          <Spinner />
          Matching ingredients...
        </Row>
      )}
    </>
  );
}

function IngredientNameCell({
  item,
  displayImage,
  onCreateClick,
}: {
  item: ParsedIngredientWithMatch;
  displayImage: ImageUrlSummary | null;
  onCreateClick: () => void;
}) {
  const isMatched = item.match !== null;
  const isLoading = item.isLoading;
  const name = primaryIngredientName(item.parsed);
  return (
    <>
      <Row align="center" gap="sm" className="min-w-0">
        {isLoading ? (
          <>
            <Spinner className="text-muted-foreground" />
            <span className="min-w-0 truncate">{name}</span>
          </>
        ) : isMatched && item.match ? (
          <EntityRefLink
            displayImage={displayImage}
            entity="ingredient"
            data={{
              id: item.match.id,
              name: item.match.name,
            }}
          />
        ) : (
          <>
            <WarningCircleIcon className="size-4 text-warning" />
            <span className="min-w-0 truncate text-warning-ink">{name}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="size-6 p-0 text-warning hover:bg-warning/15 hover:text-warning"
              onClick={onCreateClick}
            >
              <PlusIcon className="size-4" />
            </Button>
          </>
        )}
      </Row>
    </>
  );
}

// Export helper to get structured ingredients for form
export function useIngredientImport(ingredientLines: string[]) {
  const { parsedIngredients, ingredientMatchMap, isLoading } =
    useParsedIngredientMatches(ingredientLines);

  const { namesForHighlighting, missingIngredients } = useMemo(() => {
    // Names to highlight in instructions: parsed names + matched canonical names + aliases
    const names = new Set<string>();
    parsedIngredients.forEach((p) => {
      const name = primaryIngredientName(p.parsed);
      if (name.length > 0) {
        names.add(name);
      }
      const match = ingredientMatchMap.get(name);
      if (match) {
        names.add(match.name);
        for (const alias of match.aliases) {
          names.add(alias);
        }
      }
    });

    // Parsed names with no existing match (created on import). A still-loading
    // name has no map entry yet, so it counts as missing until the lookup settles.
    const missing = uniq(
      parsedIngredients
        .map((p) => primaryIngredientName(p.parsed))
        .filter(
          (name) =>
            name.length > 0 &&
            (!ingredientMatchMap.has(name) ||
              ingredientMatchMap.get(name) === null),
        ),
    );

    return {
      namesForHighlighting: Array.from(names),
      missingIngredients: missing,
    };
  }, [parsedIngredients, ingredientMatchMap]);

  const { resolveNames, isResolving } = useResolveIngredientNames();

  // Resolve every parsed name (not just the ones the display map reads as
  // missing) and return structured form data. Handing the whole list to the
  // server costs the same one round-trip and keeps the import off the cached
  // match map, which can lag a create this same form just made.
  const importAll = async (): Promise<IngItem[]> => {
    const rows = parsedIngredients.filter(
      (p) => primaryIngredientName(p.parsed).length > 0,
    );
    const matches = await resolveNames(parsedIngredientNames(rows));

    return rows.map((p) => {
      const name = primaryIngredientName(p.parsed);
      const match = matches.get(ingredientNameKey(name));
      if (!match) {
        throw new Error(`No match found for ingredient: ${name}`);
      }
      const options = alternateIngredientNames(p.parsed)
        .map((altName) => matches.get(ingredientNameKey(altName)))
        .filter((altMatch): altMatch is NonNullable<typeof altMatch> =>
          Boolean(altMatch),
        )
        .map((altMatch) => ({
          type: "ingredient" as const,
          ingredientId: altMatch.id,
          name: altMatch.name,
        }));
      return parsedIngredientToFormItem(p, match, options);
    });
  };

  return {
    isLoading,
    missingCount: missingIngredients.length,
    matchedCount: parsedIngredients.filter((p) => {
      const name = primaryIngredientName(p.parsed);
      return name.length > 0 && ingredientMatchMap.get(name) !== null;
    }).length,
    totalCount: parsedIngredients.filter(
      (p) => primaryIngredientName(p.parsed).length > 0,
    ).length,
    namesForHighlighting,
    importAll,
    isImporting: isResolving,
  };
}

export type IngredientResolveGroup =
  | readonly string[]
  | {
      ingredients: readonly string[];
      parsedIngredients?: readonly ReadonlyDeep<WIngredient>[];
    };

/**
 * Imperatively resolve grouped ingredient lines (e.g. one group per scraped
 * recipe section) into structured form ingredients, creating any missing
 * ingredients in the DB. Unlike useIngredientImport — which reactively tracks a
 * single flat textarea and collapses everything into one section — this
 * preserves section grouping. Each unique name is resolved once across all
 * groups, so a name repeated across sections is only created once.
 */
export function useIngredientResolver() {
  const { resolveNames, isResolving } = useResolveIngredientNames();
  // How many names the in-flight resolve covers, for user-visible feedback.
  const [progress, setProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });

  const resolveGroups = async (
    groups: readonly IngredientResolveGroup[],
  ): Promise<IngItem[][]> => {
    const parsedGroups = groups.map((group) =>
      !("ingredients" in group)
        ? parseIngredientLines(group, { requireName: true })
        : parsedIngredientLinesFromSection(group, { requireName: true }),
    );
    const uniqueNames = parsedIngredientNames(parsedGroups.flat());
    setProgress({ done: 0, total: uniqueNames.length });

    const matches = await resolveNames(uniqueNames);
    setProgress({ done: uniqueNames.length, total: uniqueNames.length });

    return resolveParsedIngredientGroups(parsedGroups, async (name) => {
      const match = matches.get(ingredientNameKey(name));
      if (!match) {
        throw new Error(`Failed to resolve ingredient: ${name}`);
      }
      return match;
    });
  };

  return { resolveGroups, isResolving, progress };
}
