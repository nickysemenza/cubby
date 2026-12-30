import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import * as wardrobe from "@cubby/schemas/wardrobe";
import type { z } from "zod";

import {
  readAvailableWardrobeStock,
  readWardrobeColors,
  wardrobeConflict,
} from "~/domains/inventory/server/repo/wardrobe-read";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import type { Database } from "~/server/db";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import { generateWardrobeStyles } from "./wardrobe-styling";

type PreviewInput = z.output<typeof wardrobe.wardrobeStylePreviewInput>;
type Preview = z.output<typeof wardrobe.wardrobeStylePreviewOut>;

export async function previewWardrobeStyle(
  db: Database,
  actor: ActorContext,
  input: PreviewInput,
): Promise<Preview> {
  const member = await currentMemberLedgerParty(db, actor);
  if (!member)
    throw wardrobeConflict(
      "Link your login to a household member to use AI styling.",
    );
  const excluded = new Set(input.excludedProductIds);
  if (input.anchorProductId && excluded.has(input.anchorProductId))
    throw wardrobeConflict("The selected piece is also excluded.");
  const codes = [
    ...new Set([
      ...input.candidateProductIds,
      ...(input.anchorProductId ? [input.anchorProductId] : []),
    ]),
  ].filter((code) => !excluded.has(code));
  const rows = await readAvailableWardrobeStock(db, [member.shortcode], {
    productCodes: codes,
  });
  const colors = await readWardrobeColors(db, rows);
  const candidates = [
    ...new Map(
      rows.map((row) => [
        row.productCode,
        {
          productId: parseShortcodeFor("product", row.productCode),
          name: row.name,
          brand: row.brand,
          garmentType: row.garmentType,
          color: colors.get(row.productId)?.words ?? null,
          cut: row.cut,
        },
      ]),
    ).values(),
  ];
  if (
    input.anchorProductId &&
    !candidates.some(({ productId }) => productId === input.anchorProductId)
  )
    throw wardrobeConflict(
      "The selected piece is no longer available in your wardrobe.",
    );
  if (!candidates.length)
    throw wardrobeConflict(
      "Choose at least one available piece from your wardrobe.",
    );
  const previewToken = await sha256CanonicalJson(
    jsonSnapshot.parse({
      userId: actor.userId,
      memberId: member.id,
      anchor: input.anchorProductId ?? null,
      candidates,
    }),
  );
  return { candidates, previewToken };
}

export async function styleWardrobe(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof wardrobe.styleWardrobeInput>,
  generate: typeof generateWardrobeStyles = generateWardrobeStyles,
) {
  const preview = await previewWardrobeStyle(db, actor, input);
  if (preview.previewToken !== input.previewToken)
    throw wardrobeConflict(
      "Your styling preview changed. Review it again before sending.",
    );
  const byRef = new Map(
    preview.candidates.map((candidate, index) => [`p${index + 1}`, candidate]),
  );
  const anchorRef = [...byRef].find(
    ([, candidate]) => candidate.productId === input.anchorProductId,
  )?.[0];
  const candidates = [...byRef].map(
    ([ref, { productId: _productId, ...description }]) => ({
      ref,
      ...description,
    }),
  );
  let provider: wardrobe.WardrobeStyleProviderOut;
  try {
    provider = wardrobe.wardrobeStyleProviderOut.parse(
      await generate({
        anchorRef,
        candidates,
        request: input.request,
        inspirationImage: input.inspirationImage,
      }),
    );
  } catch {
    throw wardrobeConflict(
      "AI styling is unavailable. You can still build a look manually.",
    );
  }
  const stillCurrent = await previewWardrobeStyle(db, actor, input);
  if (stillCurrent.previewToken !== preview.previewToken)
    throw wardrobeConflict(
      "Your wardrobe changed while styling. Review the current pieces and try again.",
    );
  const seen = new Set<string>();
  const validOptions = [];
  for (const { refs, reason, gaps } of provider.options) {
    const unique = new Set(refs);
    const key = [...unique].sort().join(",");
    if (
      unique.size !== refs.length ||
      seen.has(key) ||
      (anchorRef && !unique.has(anchorRef)) ||
      refs.some((ref) => !byRef.has(ref))
    )
      continue;
    seen.add(key);
    validOptions.push({
      productIds: refs.map((ref) => byRef.get(ref)!.productId),
      reason,
      gaps,
    });
  }
  return { options: validOptions };
}
