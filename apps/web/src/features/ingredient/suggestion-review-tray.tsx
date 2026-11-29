import { countLabel } from "@cubby/shared/pluralize";

import type { IngredientEnrichmentRead } from "~/contracts/ingredient.contract";
import { AiProvenance } from "~/entity/suggestions/ai-proposal-card";
import { AiProposalList } from "~/entity/suggestions/ai-proposal-list";
import { ProgressMeter, countedProgress } from "~/ui/feedback/progress-meter";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Input } from "~/ui/primitives/input";
import { Description } from "~/ui/text/description";

import { UnitInput } from "./workbench-editor-core";
import type { Suggestion } from "./workbench-row";

type SuggestionPrice = { dollars: string; qty: string; unit: string };

/**
 * The bulk-review tray for pending AI USDA suggestions. Each suggestion can be
 * rejected or given an optional package price before bulk-creating products.
 * Purely presentational — all state lives in {@link EnrichmentWorkbench}.
 *
 * On the shared {@link AiProposalList} so it reads like the other multi-row AI
 * surfaces. Two things the tray was missing come with it: the reasoning is
 * visible rather than sitting in a `title` tooltip no touch device can open,
 * and "Reject all" exists — previously the only way out of thirty suggestions
 * you disagreed with was thirty ✕ taps. Acceptance stays a single bulk create
 * (`onAcceptAll`), because that is genuinely one request, not N.
 */
export function SuggestionReviewTray({
  rows,
  suggestions,
  suggestionPrices,
  creatableCount,
  isPending,
  progress,
  onCreate,
  onReject,
  onPriceChange,
}: {
  rows: IngredientEnrichmentRead[];
  suggestions: Record<string, Suggestion>;
  suggestionPrices: Record<string, SuggestionPrice>;
  creatableCount: number;
  isPending: boolean;
  progress: { done: number; total: number } | null | undefined;
  onCreate: () => void;
  onReject: (id: string) => void;
  onPriceChange: (id: string, patch: Partial<SuggestionPrice>) => void;
}) {
  const proposalRows = Object.entries(suggestions).flatMap(([id, sug]) => {
    const row = rows.find((candidate) => candidate.id === id);
    if (!row) return [];
    const price = suggestionPrices[id] ?? { dollars: "", qty: "1", unit: "lb" };
    return [
      {
        id,
        title: `${row.name} → ${sug.food.foodInfo.description}`,
        confidence: sug.confidence,
        reasoning: sug.reasoning,
        aside: (
          <Row as="span" align="center" gap="xs" className="text-xs">
            <span className="text-muted-foreground">$</span>
            <Input
              value={price.dollars}
              onChange={(event) =>
                onPriceChange(id, { dollars: event.target.value })
              }
              placeholder="price"
              aria-label={`Price for ${row.name}`}
              className="h-7 w-16 max-sm:h-11"
            />
            <span className="text-muted-foreground">/</span>
            <Input
              value={price.qty}
              onChange={(event) =>
                onPriceChange(id, { qty: event.target.value })
              }
              aria-label={`Price quantity for ${row.name}`}
              className="h-7 w-12 max-sm:h-11"
            />
            <UnitInput
              value={price.unit}
              onChange={(value) => onPriceChange(id, { unit: value })}
              ariaLabel={`Price unit for ${row.name}`}
            />
          </Row>
        ),
      },
    ];
  });

  return (
    <Stack gap="sm">
      {progress && (
        <ProgressMeter
          value={countedProgress({
            done: progress.done,
            total: progress.total,
            unit: "suggestions",
          })}
        />
      )}
      <AiProposalList
        heading="USDA suggestions"
        // The proposals arrive through the enrichment precompute cache, which
        // returns the match alone — no model, no analysis timestamp. Widening
        // `EnrichmentProposal` is what would fill this in.
        provenance={<AiProvenance />}
        rows={proposalRows}
        onReject={onReject}
        onAcceptAll={onCreate}
        acceptAllLabel={`Create ${countLabel(creatableCount, "product")}`}
        rejectAllLabel="Reject all"
        pending={isPending}
        acceptAllDisabled={creatableCount === 0}
        footer={
          <Description size="2xs">
            Price optional — leave blank to create the USDA link and price
            later. Foods are usually priced by package (e.g. $5.99 / 2 lb); a
            unit of “each” stores a per-item price.
          </Description>
        }
      />
    </Stack>
  );
}
