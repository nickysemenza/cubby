import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { UnitMappingInput } from "@cubby/schemas/unitmapping";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { match } from "ts-pattern";

import { captureRequest } from "~/entity/editing/editor-requests";
import type { EntityEditDialogRequest } from "~/entity/editing/entity-edit-dialog";
import { RequestedEntityDialog } from "~/entity/editing/requested-entity-dialog";
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import { entityDetailFor } from "~/entity/entity-detail";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import type { EntityDetailByEntity } from "~/entity/model/detail-contracts";
import { isMoneyUnit } from "~/lib/price-mapping-utils";
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { UnitCoverageItem } from "./unit-coverage-items";

type ProductDetail = NonNullable<EntityDetailByEntity["product"]>;
const updateProduct = entityMutationOptionsFactory("product", "update");

/** Parse a text input as a positive number, or null if blank/invalid. */
const parsePositive = (raw: string): number | null => {
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Merge new mappings onto a product's existing rows for a `product.update`,
 * which replace-all's the whole set — so omitting the existing rows (carried
 * with their ids) would silently delete every current mapping. Returns null
 * when the product hasn't loaded yet, so callers refuse rather than wipe.
 */
function withExistingMappings(
  product: ProductDetail | null | undefined,
  newMappings: UnitMappingInput[],
): UnitMappingInput[] | null {
  if (!product) return null;
  return [
    ...product.unitMappings.map((m) => ({
      id: m.id,
      a: m.a,
      b: m.b,
      source: m.source,
    })),
    ...newMappings,
  ];
}

/** The inline fix body — variant chosen by the item's kind / ingredient flag. */
export function UnitCoverageInlineFix({
  item,
  close,
}: {
  item: UnitCoverageItem;
  close: () => void;
}) {
  // Ingredient cases (`partial`) are handled by a "Fix in workbench" link in
  // the section — the workbench is the one editor for ingredient enrichment —
  // so they never reach here. Only bridge islands and title-derivable sizes
  // use inline fixes.
  return match(item)
    .with({ kind: "islanded" }, (i) => (
      <DisconnectedFix id={i.id} islands={i.islands} close={close} />
    ))
    .with({ kind: "titleSize" }, (i) => (
      <TitleSizeFix
        id={i.id}
        proposed={i.proposed}
        token={i.token}
        close={close}
      />
    ))
    .otherwise(() => null);
}

/**
 * Accept a size the product's own title already states.
 *
 * The amount is pre-parsed server-side by the Rust grammar, so this form only
 * confirms it — but it stays EDITABLE, because the one thing a human can see
 * that the parser cannot is whether the number belongs to this product at all.
 * Titles carrying a pack count are refused upstream (they parse 6-12x too
 * small); this is the last line for the rest.
 */
function TitleSizeFix({
  id,
  proposed,
  token,
  close,
}: {
  id: string;
  proposed: { value: number; unit: string };
  token: string;
  close: () => void;
}) {
  const [value, setValue] = useState(String(proposed.value));
  const {
    data: product,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery(entityDetailFor("product").queryOptions(id));
  const update = useActionMutation({
    mutationFn: updateProduct,
    success: "Size saved",
    onSuccess: close,
  });

  const save = () => {
    const parsed = parsePositive(value);
    if (parsed == null) {
      toast.error("Enter a size greater than 0");
      return;
    }
    const merged = withExistingMappings(product, [
      {
        a: { value: 1, unit: "each" },
        b: { value: parsed, unit: proposed.unit },
        source: `title: "${token}"`,
      },
    ]);
    if (!merged) {
      toast.error("Couldn't load current conversions — try again");
      return;
    }
    update.mutate({ id, data: { unitMappings: merged } });
  };

  return (
    <Stack gap="sm">
      <p className="text-xs text-muted-foreground">
        Read “{token}” from the product name. Check it describes one unit of
        this product, not a multi-pack.
      </p>
      <Row align="center" gap="sm" wrap className="text-sm">
        <span>1 each =</span>
        <NumberInput
          aria-label={`${proposed.unit} per each`}
          min={0}
          step={0.01}
          value={draftNumber(value)}
          onValueChange={(next) => setValue(numberDraft(next))}
          className="w-24"
        />
        <span className="font-mono">{proposed.unit}</span>
        <Button
          size="sm"
          onClick={save}
          disabled={update.isPending || isLoading || !product}
        >
          {isLoading ? "Loading…" : "Save size"}
        </Button>
      </Row>
      {isError && (
        <InlineLoadFailure
          error={error}
          title="this product's current conversions"
          onRetry={() => void refetch()}
        />
      )}
    </Stack>
  );
}

/**
 * Disconnected mappings: pre-fill N−1 bridge rows chaining each physical
 * island's representative unit, and append the filled ones to the product's
 * existing mappings. Money groups are never offered as a bridge side; if only
 * money separated the groups, direct the member to record a Price instead.
 */
function DisconnectedFix({
  id,
  islands,
  close,
}: {
  id: ProductShortcode;
  islands: { units: string[]; exampleUnit: string }[];
  close: () => void;
}) {
  // Drop money units and money-only islands so a bridge can never propose a
  // money conversion, even when rendering stale pre-renewal problem rows.
  const physicalIslands = islands.flatMap((isl) => {
    const nonMoneyUnits = isl.units.filter((unit) => !isMoneyUnit(unit));
    const exampleUnit = !isMoneyUnit(isl.exampleUnit)
      ? isl.exampleUnit
      : nonMoneyUnits[0];
    return exampleUnit ? [{ units: nonMoneyUnits, exampleUnit }] : [];
  });
  // One bridge per adjacent physical island pair connects all N into one graph.
  const bridges: { from: string; to: string }[] = [];
  for (let i = 0; i < physicalIslands.length - 1; i += 1) {
    const current = physicalIslands[i];
    const next = physicalIslands[i + 1];
    if (current && next) {
      bridges.push({ from: current.exampleUnit, to: next.exampleUnit });
    }
  }
  const [values, setValues] = useState<string[]>(() => bridges.map(() => ""));
  const [priceRequest, setPriceRequest] =
    useState<EntityEditDialogRequest | null>(null);

  // Load the current mappings so we can resend them — product.update replaces the
  // whole set, so omitting them would silently delete every existing mapping.
  const {
    data: product,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    ...entityDetailFor("product").queryOptions(id),
    enabled: bridges.length > 0,
  });
  const update = useActionMutation({
    mutationFn: updateProduct,
    success: "Conversion saved",
    onSuccess: close,
  });

  if (bridges.length === 0) {
    return (
      <Stack gap="sm">
        <Description size="xs">
          Conversions are physical only — record a Price instead of bridging
          money.
        </Description>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            setPriceRequest(captureRequest("price", { productId: id }))
          }
        >
          Add price
        </Button>
        <RequestedEntityDialog
          request={priceRequest}
          setRequest={setPriceRequest}
        />
      </Stack>
    );
  }

  const save = () => {
    const newMappings = bridges.flatMap((b, i) => {
      const value = parsePositive(values[i] ?? "");
      if (value == null) return [];
      return [
        {
          a: { value: 1, unit: b.from },
          b: { value, unit: b.to },
          source: "manual: bridge (problems page)",
        },
      ];
    });
    if (newMappings.length === 0) {
      toast.error("Fill in at least one conversion");
      return;
    }
    const merged = withExistingMappings(product, newMappings);
    if (!merged) {
      toast.error("Couldn't load current conversions — try again");
      return;
    }
    update.mutate({ id, data: { unitMappings: merged } });
  };

  return (
    <Stack gap="sm">
      <Description size="xs">
        Add the missing conversion(s) to connect the groups.
      </Description>
      {bridges.map((b, i) => (
        <Row
          key={`${b.from}-${b.to}`}
          align="center"
          gap="sm"
          wrap
          className="text-sm"
        >
          <span>1 {b.from} =</span>
          <NumberInput
            aria-label={`${b.to} per ${b.from}`}
            min={0}
            step="any"
            value={draftNumber(values[i] ?? "")}
            onValueChange={(next) =>
              setValues((v) =>
                v.map((x, j) => (j === i ? numberDraft(next) : x)),
              )
            }
            className="w-20"
          />
          <span>{b.to}</span>
        </Row>
      ))}
      {isError && (
        <InlineLoadFailure
          error={error}
          title="this product's current conversions"
          onRetry={() => void refetch()}
        />
      )}
      <Button
        size="sm"
        onClick={save}
        disabled={update.isPending || isLoading || !product}
      >
        {isLoading ? "Loading…" : "Save conversion"}
      </Button>
    </Stack>
  );
}
