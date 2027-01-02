import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { capitalize } from "@cubby/schemas/values/text-case";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailFor } from "~/entity/entity-detail";
import { usdaFood as usdaFoodOperations } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";
import {
  BASE_KINDS,
  type BaseKind,
  conversionCoverage,
} from "~/lib/conversion-coverage";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { tryFormatAmount } from "~/lib/quantity-presentation-core";
import { unitKindOrNull } from "~/lib/wasm";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { Row } from "~/ui/surfaces/row";

import { KindIcon } from "./kind-icon";

const baseKindForUnit = (unit: string): BaseKind | null => {
  const classified = unitKindOrNull(unit);
  return BASE_KINDS.find((kind) => kind === classified) ?? null;
};

// Leading per-row marker: the target amount's kind icon, lit when that big-4
// kind participates in a working conversion (ties each row to the coverage
// chips above). Nutrient/other rows get a muted dot so the column stays aligned.
const KindAccent: React.FC<{
  unit: string;
  covered: ReadonlySet<BaseKind>;
}> = ({ unit, covered }) => {
  const kind = baseKindForUnit(unit);
  if (!kind) {
    return (
      <span
        aria-hidden
        className="inline-block size-1 shrink-0 rounded-full bg-muted-foreground/30"
      />
    );
  }
  return <KindIcon kind={kind} lit={covered.has(kind)} />;
};

const LazyFoodPillLink: React.FC<{ fdcId: number }> = ({ fdcId }) => {
  const { data: usdaFood, isLoading: foodLoading } = useQuery({
    ...usdaFoodOperations.detail.queryOptions({ id: fdcId }),
  });
  // Hydration-stable — see the note on LazyProductPillLink below.
  const hydrated = useHydrated();
  const food = hydrated ? usdaFood : undefined;
  const isLoading = !hydrated || foodLoading;

  const displayFood = food || {
    fdc_id: fdcId,
    foodInfo: { description: `food ${fdcId}${isLoading ? "…" : ""}` },
  };

  return <EntityRefLink entity="usda-food" data={displayFood} />;
};

const LazyProductPillLink: React.FC<{ productId: string }> = ({
  productId,
}) => {
  const {
    data: fetched,
    isLoading: productLoading,
    isError: productError,
  } = useQuery(entityDetailFor("product").queryOptions(productId));
  // Hydration-stable. Whether this product has landed differs between the SSR
  // render and the first client render — TanStack Start's query stream races
  // React's hydration — and the two branches below differ by a whole element
  // (plain span vs. link) as well as by the "…" suffix. Gating on `hydrated`
  // makes both renders take the placeholder branch whatever either cache holds.
  // See useHydratedLoading.
  const hydrated = useHydrated();
  const product = hydrated ? fetched : undefined;
  const isLoading = !hydrated || productLoading;

  // No real shortcode to link to until the product loads — render plain text
  // rather than a link that would 404 (or worse, one keyed on the uuid).
  if (!product) {
    return (
      <span className="text-muted-foreground">
        product <span className="font-mono">{productId.slice(0, 8)}</span>
        {isLoading ? "…" : hydrated && productError ? " (unavailable)" : ""}
      </span>
    );
  }

  return (
    <EntityRefLink
      displayImage={fieldValueOf(product.fields.displayImages)?.[0] ?? null}
      entity="product"
      data={product}
    />
  );
};

// Source label + provenance pill, shared by the desktop cell and the mobile card.
const MappingSource: React.FC<{ mapping: UnitMapping; recordId?: string }> = ({
  mapping,
  recordId,
}) => {
  const { source, sourceMetadata } = mapping;
  const label = capitalize(source || "");
  // A pill naming the page it is on says nothing.
  if (
    !sourceMetadata ||
    (sourceMetadata.type === "product" && sourceMetadata.productId === recordId)
  ) {
    return label ? (
      <LazyTooltip content={label}>
        <span
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Tooltip reveals full truncated source to keyboard users.
          tabIndex={0}
          title={label}
          className="block truncate rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {label}
        </span>
      </LazyTooltip>
    ) : null;
  }
  return (
    <Row as="span" align="center" gap="xs" className="min-w-0">
      {label ? (
        <LazyTooltip content={label}>
          <span
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Tooltip reveals full truncated source to keyboard users.
            tabIndex={0}
            title={label}
            className="truncate rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {label}
          </span>
        </LazyTooltip>
      ) : null}
      {sourceMetadata.type === "food" && (
        <LazyFoodPillLink fdcId={sourceMetadata.fdcId} />
      )}
      {sourceMetadata.type === "product" && (
        <LazyProductPillLink productId={sourceMetadata.productId} />
      )}
    </Row>
  );
};

// Bare read-only conversions list for compact panels; the generic data-table's toolbar/pagination/selection chrome overflowed them (see PR for context).
export const UnitMappingsTable: React.FC<{
  mappings: UnitMapping[];
  /** Must match the `kinds` passed to the sibling ConversionCapabilities so
   * row icons and coverage chips grade against the same kind universe. */
  kinds?: readonly BaseKind[];
  /** Pre-computed covered kinds (honors prices not listed in the table). */
  covered?: ReadonlySet<BaseKind>;
  /** The record whose page this is; its own pill is left out. */
  recordId?: string;
}> = ({ mappings, kinds, covered: suppliedCovered, recordId }) => {
  // Same engine the coverage chips read, so a row's lit icon and the chip above
  // can't disagree. Cheap (6 cached probes), memoized per mapping set.
  const computedCovered = useMemo(
    () =>
      suppliedCovered ? null : conversionCoverage(mappings, kinds).covered,
    [suppliedCovered, mappings, kinds],
  );
  const covered = suppliedCovered ?? computedCovered!;

  if (mappings.length === 0) return null;

  // table-auto: From/To size to content (no overflow into neighbors); Source takes the slack via w-full and truncates the food name.
  return (
    <StaticTable
      rows={mappings}
      rowKey={(m, index) => {
        const metaKey =
          m.sourceMetadata?.type === "product"
            ? m.sourceMetadata.productId
            : m.sourceMetadata?.type === "food"
              ? String(m.sourceMetadata.fdcId)
              : String(index);
        return `${m.a.value}-${m.a.unit}-${m.b.value}-${m.b.unit}-${m.source}-${metaKey}`;
      }}
      className="table-auto"
      rowClassName="hover:bg-transparent"
      // Tighten header padding for this dense read-only conversion table.
      headClassName="h-auto p-1"
      cellClassName="p-1 align-middle whitespace-nowrap"
      columns={(col) => [
        col.text("From", (m) => tryFormatAmount(m.a), {
          cellClassName: "pe-4 tabular-nums",
        }),
        {
          id: "to",
          header: "To",
          cellClassName: "pe-4",
          cell: (m) => (
            <Row as="span" align="center" gap="xs">
              <KindAccent unit={m.b.unit} covered={covered} />
              <span className="tabular-nums">{tryFormatAmount(m.b)}</span>
            </Row>
          ),
        },
        col.text(
          "Source",
          (m) => <MappingSource mapping={m} recordId={recordId} />,
          {
            headClassName: "w-full",
            cellClassName: "w-full truncate text-muted-foreground",
          },
        ),
      ]}
    />
  );
};
