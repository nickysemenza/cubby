import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  parseShortcodeFor,
  type LedgerPartyShortcode,
  type WishlistItemShortcode,
} from "@cubby/schemas/identifiers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useState } from "react";
import { toast } from "sonner";

import { ProductChromeRefreshAction } from "~/domains/browser-companion/ui/chrome-actions";
import { ReceiptInvestigationDetailActions } from "~/domains/browser-companion/ui/receipt-investigation";
import { RatingsLink } from "~/domains/ranking/ui/products/ratings-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { EntityIcon } from "~/entity/entity-identity";
import { entityListFor } from "~/entity/entity-list-query";
import { rippleFor } from "~/integrations/tanstack-query/cache-tags";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { PersonAvatar } from "~/ui/domain/person-avatar";
import { CheckIcon } from "~/ui/icons/check.gen";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Spinner } from "~/ui/primitives/spinner";
import { Row } from "~/ui/surfaces/row";

interface PartyOption {
  id: LedgerPartyShortcode;
  name: string;
  kind: string;
}

function partyLabel(party: PartyOption): string {
  return party.kind === "household" ? party.name : `${party.name}’s wishlist`;
}

/** Inline wishlist quick-toggle for Product detail actions, reusing shared PersonAvatar marks. */
export function ProductWishlistToggle({ productId }: { productId: string }) {
  const queryClient = useQueryClient();
  const [pendingPartyId, setPendingPartyId] =
    useState<LedgerPartyShortcode | null>(null);
  const productCode = parseShortcodeFor("product", productId);

  const partiesQuery = useQuery(
    entityListFor("ledgerParty").queryOptions({
      filters: {},
      pagination: { pageIndex: 0, pageSize: 50 },
    }),
  );

  const parties: PartyOption[] = (partiesQuery.data?.items ?? [])
    .filter((party) => party.kind === "member" || party.kind === "household")
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "member" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  const itemsQuery = useQuery({
    ...entityListFor("wishlistItem").queryOptions({
      filters: {
        productId: [productCode],
        ledgerPartyId: parties.map((party) => party.id),
      },
      pagination: { pageIndex: 0, pageSize: 50 },
    }),
    enabled: parties.length > 0,
  });

  const mutate = useMutation({
    ...entityMutation.mutate.forEntity("wishlistItem").mutationOptions(),
    onSuccess: () => {
      return invalidateOperationTags(queryClient, rippleFor(["wishlistItem"]));
    },
  });

  const savedByParty = new Map<
    LedgerPartyShortcode,
    { id: WishlistItemShortcode; effectiveBought: boolean }
  >();
  for (const row of itemsQuery.data?.items ?? []) {
    savedByParty.set(row.ledgerPartyId, {
      id: row.id,
      effectiveBought: Boolean(fieldValueOf(row.fields.effectiveBought)),
    });
  }

  const toggleParty = async (party: PartyOption) => {
    if (pendingPartyId || !itemsQuery.isSuccess || itemsQuery.isFetching)
      return;
    setPendingPartyId(party.id);
    const existing = savedByParty.get(party.id);
    try {
      if (existing) {
        await mutate.mutateAsync({
          entity: "wishlistItem",
          action: "delete",
          ids: [existing.id],
        });
        toast.success(`Removed from ${partyLabel(party)}`);
      } else {
        await mutate.mutateAsync({
          entity: "wishlistItem",
          action: "create",
          data: {
            productId: productCode,
            ledgerPartyId: party.id,
          },
        });
        toast.success(`Saved to ${partyLabel(party)}`);
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Couldn’t update wishlist.",
      );
    } finally {
      setPendingPartyId(null);
    }
  };

  return (
    <div className="flex w-full min-w-52 flex-col gap-1 border-y border-hairline-soft py-2">
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="inline-flex items-center gap-1.5 text-2xs font-medium whitespace-nowrap text-muted-foreground">
          <EntityIcon entity="wishlistItem" className="size-3.5 shrink-0" />
          <span>Save to wishlist</span>
        </span>
        <Link
          to="/wishlist"
          className="text-2xs font-medium text-link underline-offset-2 hover:underline"
        >
          View all
        </Link>
      </div>
      {itemsQuery.isError ? (
        <QueryError query={itemsQuery} title="Wishlist memberships" />
      ) : partiesQuery.isError ? (
        <QueryError query={partiesQuery} title="Wishlist members" />
      ) : (parties.length > 0 && itemsQuery.isPending) ||
        partiesQuery.isPending ? (
        <LoadingLine label="Loading wishlists…" className="px-1 py-2" />
      ) : parties.length === 0 ? (
        <p className="px-1 py-1 text-xs text-muted-foreground">
          No household members configured yet.
        </p>
      ) : (
        <div className="flex flex-col gap-0.5">
          {parties.map((party) => {
            const saved = savedByParty.get(party.id);
            const busy = pendingPartyId === party.id;
            return (
              <button
                key={party.id}
                type="button"
                aria-pressed={Boolean(saved)}
                disabled={pendingPartyId !== null || itemsQuery.isFetching}
                onClick={() => {
                  void toggleParty(party);
                }}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-control px-1.5 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60 pointer-coarse:min-h-11",
                  saved && "font-medium text-foreground-strong",
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <PersonAvatar
                    id={party.id}
                    name={party.name}
                    size="default"
                  />
                  <span className="truncate" title={party.name}>
                    {party.name}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {saved?.effectiveBought ? (
                    <span className="text-2xs text-muted-foreground">
                      Bought
                    </span>
                  ) : null}
                  {busy ? (
                    <Spinner className="size-3.5" />
                  ) : saved ? (
                    <CheckIcon className="size-3.5 text-primary" />
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Combined Product detail header actions: inline wishlist toggle + Chrome research actions. */
export function ProductHeaderActions({
  record,
}: {
  record: DetailRecordOf<"product">;
}) {
  return (
    <Row gap="xs" wrap className="w-full">
      <ReceiptInvestigationDetailActions entity="product" record={record} />
      <ProductWishlistToggle productId={record.id} />
      {record.category ? (
        <RatingsLink categoryId={record.category.id} productId={record.id} />
      ) : null}
      <ProductChromeRefreshAction record={record} />
    </Row>
  );
}
