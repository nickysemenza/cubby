import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { MapPinIcon } from "@phosphor-icons/react/dist/csr/MapPin";
import { QuestionIcon } from "@phosphor-icons/react/dist/csr/Question";
import { SkipForwardIcon } from "@phosphor-icons/react/dist/csr/SkipForward";
import { TrashIcon } from "@phosphor-icons/react/dist/csr/Trash";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { ProductBulkAddToInventoryDialog } from "~/features/product/product-bulk-add-to-inventory-dialog";
import { ProductDiscardDialog } from "~/features/product/product-discard-dialog";
import { defaultStockAmount } from "~/features/product/product-hero-presence";
import { QueuePassPosition } from "~/features/work-queue/queue-pass-progress";
import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { formatCurrency } from "~/lib/number-format";
import { showErrorToast } from "~/ui/feedback/error-details";
import { Panel } from "~/ui/layout/panel";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Image } from "~/ui/media/image";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/text/description";

import type { TriageProduct } from "./triage-types";

/**
 * One product, exactly three ways out: discard it, stock it at a location, or
 * park it in the household Unknown. Skipping only defers.
 *
 * Nothing here receives or decrements anything on its own — every choice is an
 * explicit write the operator just made, and the proposed amount is a default
 * in a field they can change (Park is the one path with no field, so it writes
 * the same proposal and the entry remains a normal shelf row to recount).
 */
export function TriageStopCard({
  product,
  index,
  total,
  onSettled,
  onSkip,
}: {
  product: TriageProduct;
  index: number;
  total: number;
  /** Called once a choice has been written — the pass moves on. */
  onSettled: () => void;
  onSkip: () => void;
}) {
  const [stockOpen, setStockOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);

  const expected = product.quantityLedger.expectedQuantity;
  const expenseTotal = fieldValueOf(product.fields.expenseTotal);
  const proposed = defaultStockAmount({
    expectedQuantity: expected,
    onHandUnits: fieldValueOf(product.fields.onHandUnits),
  });

  const ensureUnknown = useMutation(
    location.ensureGlobalUnknown.mutationOptions({
      onError: (error) => showErrorToast(error, "Could not create Unknown"),
    }),
  );
  const park = useActionMutation({
    mutationFn: inventory.bulkAdd.mutationOptions,
    success: () => `Parked ${product.name} in Unknown.`,
    onSuccess: onSettled,
  });

  const parkInUnknown = async () => {
    // Idempotent: returns the existing Unknown when there is one, so the pass
    // never creates a second and never depends on it having been resolved
    // before this click.
    const unknown = await ensureUnknown
      .mutateAsync(undefined)
      .catch(() => null);
    // SILENT: ensureUnknown's onError already showErrorToast'd this failure.
    if (!unknown) return;
    park.mutate({
      locationId: unknown.id,
      items: [{ productId: product.id, amount: proposed }],
    });
  };

  const busy = ensureUnknown.isPending || park.isPending;
  const cover = fieldValueOf(product.fields.displayImages)?.[0]?.url;

  return (
    <Panel tone="default">
      <Stack gap="md">
        <Row align="start" gap="md" className="min-w-0">
          <Image
            src={cover}
            alt={product.name}
            displayWidth={96}
            className="size-24 shrink-0 border border-[var(--border)] object-cover"
          />
          <Stack gap="xs" className="min-w-0 flex-1">
            <QueuePassPosition
              index={index}
              total={total}
              className="text-left"
            />
            <h2 className="min-w-0 font-heading text-xl font-semibold">
              <EntityRefLink bare entity="product" data={product} />
            </h2>
            {fieldValueOf(product.fields.brandName) && (
              <Description size="xs">
                {fieldValueOf(product.fields.brandName)}
              </Description>
            )}
            <Description>
              The ledger says {expected} bought
              {expenseTotal !== null && expenseTotal > 0
                ? ` for ${formatCurrency(expenseTotal ?? 0)}`
                : ""}
              . Nothing is on a shelf.
            </Description>
          </Stack>
        </Row>

        <Row gap="sm" wrap>
          <Button
            type="button"
            className="min-h-12 md:min-h-10"
            disabled={busy}
            onClick={() => setStockOpen(true)}
          >
            <MapPinIcon />
            Stock at a location
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-12 md:min-h-10"
            disabled={busy}
            onClick={() => void parkInUnknown()}
          >
            <QuestionIcon />
            Park in Unknown
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="min-h-12 md:min-h-10"
            disabled={busy}
            onClick={() => setDiscardOpen(true)}
          >
            <TrashIcon />
            Discard
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="min-h-12 md:min-h-10"
            disabled={busy}
            onClick={onSkip}
          >
            <SkipForwardIcon />
            Skip for now
          </Button>
        </Row>
        <Description size="xs">
          Parked items show up under Items parked in Unknown, ready to move once
          you find where they live.
        </Description>
      </Stack>

      <ProductBulkAddToInventoryDialog
        key={`stock:${product.id}`}
        open={stockOpen}
        onOpenChange={setStockOpen}
        products={[
          {
            id: product.id,
            name: product.name,
            brandName: fieldValueOf(product.fields.brandName),
            defaultAmount: proposed,
          },
        ]}
        onComplete={onSettled}
      />
      <ProductDiscardDialog
        key={`discard:${product.id}`}
        open={discardOpen}
        onOpenChange={setDiscardOpen}
        product={product}
        defaultQuantity={expected > 0 ? expected : undefined}
        onComplete={onSettled}
      />
    </Panel>
  );
}
