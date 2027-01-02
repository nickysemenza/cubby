import type { ActorContext } from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import type {
  WardrobeOutfitPiece,
  WardrobeOutfitsInput,
  WardrobeOutfitsOut,
} from "@cubby/schemas/wardrobe";

import {
  classifyWardrobeSlot,
  matchWardrobeOutfits,
  outfitAlternativesFor,
  selectHostedOutfitCandidates,
} from "~/domains/inventory/server/policy/wardrobe-outfit-matching";
import {
  readAvailableWardrobeStock,
  readWardrobeColors,
} from "~/domains/inventory/server/repo/wardrobe-read";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import type { Database } from "~/server/db";
import { resolvePublicEntityDisplayCovers } from "~/server/entity-kernel/repo/entity-display-image";

/** Loads available wardrobe pieces for the current member and returns server-matched outfits. */
export async function readWardrobeOutfits(
  db: Database,
  actor: ActorContext,
  input: WardrobeOutfitsInput,
): Promise<WardrobeOutfitsOut> {
  const member = await currentMemberLedgerParty(db, actor);
  if (!member) {
    return {
      outfits: [],
      swapsByProductId: {},
      hostedCandidates: [],
      eligibleCount: 0,
      excludedByPromptCount: 0,
    };
  }
  const stock = await readAvailableWardrobeStock(db, [member.shortcode]);
  if (stock.length === 0) {
    return {
      outfits: [],
      swapsByProductId: {},
      hostedCandidates: [],
      eligibleCount: 0,
      excludedByPromptCount: 0,
    };
  }

  const [colors, covers] = await Promise.all([
    readWardrobeColors(db, stock),
    resolvePublicEntityDisplayCovers(
      db,
      stock.map(({ inventoryCode }) => ({
        entityKind: "inventory" as const,
        entityId: parseShortcodeFor("inventory", inventoryCode),
      })),
    ),
  ]);

  const byProduct = new Map<string, WardrobeOutfitPiece>();
  for (const row of stock) {
    const productId = parseShortcodeFor("product", row.productCode);
    const existing = byProduct.get(productId);
    if (existing) {
      existing.availableQuantity += row.amount;
      continue;
    }
    const id = parseShortcodeFor("inventory", row.inventoryCode);
    const cover = covers.get(entityRefKey("inventory", id));
    const resolvedColor = colors.get(row.productId);
    const primaryColor = resolvedColor?.family?.toLowerCase() ?? null;
    const secondaryColor = row.secondaryColorFamily?.toLowerCase() ?? null;
    byProduct.set(productId, {
      id,
      productId,
      title: row.name,
      type: row.garmentType ?? null,
      slot: classifyWardrobeSlot(row.garmentType),
      color: primaryColor,
      secondaryColor,
      photoUrl:
        cover && cover.sourceClass !== "brand-mark"
          ? preferredImageUrl(cover)
          : null,
      availableQuantity: row.amount,
    });
  }

  const pieces = [...byProduct.values()];
  const { outfits, eligible, excludedByPromptCount } = matchWardrobeOutfits({
    pieces,
    prompt: input.prompt,
    photoColor: input.photoColor,
    anchorProductId: input.anchorProductId,
    excludedProductIds: input.excludedProductIds,
  });

  const swapsByProductId: Record<string, WardrobeOutfitPiece[]> = {};
  for (const outfit of outfits) {
    const outfitProductIds = outfit.pieces.map((piece) => piece.productId);
    for (const piece of outfit.pieces) {
      if (piece.productId in swapsByProductId) continue;
      swapsByProductId[piece.productId] = outfitAlternativesFor({
        replaceProductId: piece.productId,
        outfitProductIds,
        pieces,
        prompt: input.prompt,
        anchorProductId: input.anchorProductId,
        excludedProductIds: input.excludedProductIds,
      }).slice(0, 12);
    }
  }

  const alternatives = input.alternativesFor
    ? outfitAlternativesFor({
        replaceProductId: input.alternativesFor.replaceProductId,
        outfitProductIds: input.alternativesFor.outfitProductIds,
        pieces,
        prompt: input.prompt,
        anchorProductId: input.anchorProductId,
        excludedProductIds: input.excludedProductIds,
      })
    : undefined;

  const hostedCandidates = selectHostedOutfitCandidates({
    pieces,
    prompt: input.prompt,
    photoColor: input.photoColor,
    anchorProductId: input.anchorProductId,
    excludedProductIds: input.excludedProductIds,
  });

  return {
    outfits,
    swapsByProductId,
    ...(alternatives !== undefined ? { alternatives } : {}),
    hostedCandidates,
    eligibleCount: eligible.length,
    excludedByPromptCount,
  };
}
