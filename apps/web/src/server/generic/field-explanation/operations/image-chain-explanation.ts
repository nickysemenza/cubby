import type { entityRefSchema } from "@cubby/schemas/entity";
import {
  entityInspectorMetadata,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import type { imageChainExplanation } from "@cubby/schemas/field-explanation";
import type { z } from "zod";

import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import {
  loadDisplayImageSources,
  resolveEntityDisplayImageChainDetailed,
} from "~/server/entity-kernel/repo/entity-display-image";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Display images grouped by terminal owner and rule, with real cover selection and full hop provenance. */
export async function explainImageChain(
  context: EntityKernelContext,
  input: z.infer<typeof entityRefSchema>,
): Promise<z.infer<typeof imageChainExplanation>> {
  const shortcodeEntity = shortcodeEntities.find(
    (candidate) => candidate === input.entityKind,
  );
  const internalId = shortcodeEntity
    ? await resolveLiveShortcode(context.db, input.entityId, shortcodeEntity)
    : null;
  if (!internalId) return { coverMode: "auto", levels: [] };
  const { coverMode, images: ranked } =
    await resolveEntityDisplayImageChainDetailed(context.db, {
      entityKind: input.entityKind,
      entityId: internalId,
    });
  const sources = await loadDisplayImageSources(context.db, ranked);
  const visible = ranked.filter((entry) => !entry.hidden);
  const chosenImageId =
    coverMode === "none"
      ? null
      : (visible.find((entry) => entry.pinned)?.image.id ??
        visible.find((entry) => entry.galleryEligible)?.image.id ??
        visible[0]?.image.id ??
        null);

  const levels: z.infer<typeof imageChainExplanation>["levels"] = [];
  const levelByKey = new Map<
    string,
    z.infer<typeof imageChainExplanation>["levels"][number]
  >();

  for (const entry of ranked) {
    const isOwn = entry.sourceClass === "own";
    const owner = isOwn
      ? null
      : (entry.ownerRef ??
        (entry.sourceId ? (sources.get(entry.sourceId) ?? null) : null));
    const hopPath = entry.hopIds
      .map((id) => sources.get(id))
      .filter((ref): ref is NonNullable<typeof ref> => ref !== undefined);
    const ownerSingular = owner
      ? (entityInspectorMetadata[owner.entityKind]?.singular ??
        owner.entityKind)
      : null;
    const ownerTitle = entry.ownerLabel?.trim() || owner?.entityId || null;
    const label = isOwn
      ? "Own"
      : entry.ruleId === "sourceTransactionRecord.inferred-merchant"
        ? `Inferred merchant logo · ${ownerTitle ?? "Vendor"}`
        : entry.sourceClass === "brand-mark" && entry.viaRef
          ? `Brand logo · ${ownerTitle ?? "Vendor"} (via ${entityInspectorMetadata[entry.viaRef.entityKind]?.singular ?? entry.viaRef.entityKind})`
          : ownerSingular && ownerTitle
            ? `${ownerSingular} · ${ownerTitle}`
            : owner
              ? `${ownerSingular ?? owner.entityKind} ${owner.entityId}`
              : entry.ruleId;

    const groupKey = isOwn
      ? "own"
      : `${entry.sourceClass}:${owner?.entityKind ?? ""}:${owner?.entityId ?? entry.ruleId}:${entry.viaRef?.entityId ?? ""}`;
    let level = levelByKey.get(groupKey);
    if (!level) {
      level = {
        label,
        source: owner,
        sourceClass: entry.sourceClass,
        ruleId: entry.ruleId,
        via: entry.viaRef,
        hopPath,
        images: [],
      };
      levelByKey.set(groupKey, level);
      levels.push(level);
    }
    level.images.push({
      id: entry.image.id,
      url: entry.image.url,
      chosen: chosenImageId !== null && entry.image.id === chosenImageId,
      isOwn,
      sourceClass: entry.sourceClass,
      owner,
      ownerLabel: entry.ownerLabel,
      via: entry.viaRef,
      ruleId: entry.ruleId,
      observedAt: entry.observedAt,
      caption: entry.caption,
      captureDeviceLabel: entry.captureDeviceLabel,
      representations: entry.image.representations,
      pinned: entry.pinned || undefined,
      hidden: entry.hidden || undefined,
    });
  }
  return { coverMode, levels };
}
