import type { Entity } from "@cubby/schemas/entity";
import type { imageChainExplanation } from "@cubby/schemas/field-explanation";
import {
  selectImageRepresentationUrl,
  type ImageUrlSummary,
  type ImageDisplaySourceClass,
} from "@cubby/schemas/image-summary";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import type { ReactNode } from "react";
import type { z } from "zod";

import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { entityMedia } from "~/integrations/tanstack-query/generated/domains/entityMedia.gen";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { Image } from "~/ui/domain/image";
import { SourceStack } from "~/ui/machinery/source-stack";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { LazyPopover, PopoverTitle } from "~/ui/primitives/popover";

import { ExplanationEntityLink } from "./explanation-primitives";

export type ImageChainQueryOptions =
  typeof fieldExplanation.imageChain.queryOptions;

type Chain = z.infer<typeof imageChainExplanation>;

const SOURCE_CLASS_LABEL: Record<ImageDisplaySourceClass, string> = {
  own: "Direct",
  "subject-evidence": "Subject",
  "catalog-reference": "Catalog",
  context: "Context",
  "brand-mark": "Brand",
};

function CoverChainThumbnail({
  src,
  alt,
  chosen,
  hidden,
  contain,
  label,
}: {
  src: string;
  alt: string;
  chosen?: boolean;
  hidden?: boolean;
  contain?: boolean;
  label?: string;
}) {
  return (
    <div className="w-16 shrink-0">
      <Image
        src={src}
        alt={alt}
        displayWidth={64}
        fit={contain ? "contain" : "cover"}
        className={cn(
          "size-16 rounded-md bg-well",
          contain ? "object-contain" : "object-cover",
          chosen && "outline-2 outline-offset-2 outline-info",
          hidden && "opacity-40 grayscale",
        )}
      />
      {label && (
        <div className="mt-1 text-2xs leading-tight text-muted-foreground">
          {label}
        </div>
      )}
    </div>
  );
}

function coverThumbnails(image: ImageUrlSummary, entity?: Entity) {
  const original = selectImageRepresentationUrl(image, { surface: "strip" });
  const cutout = image.representations?.transparent;
  const cover = selectImageRepresentationUrl(image, {
    surface: "hero",
    entityKind: entity,
  });
  return {
    original,
    cutout: cutout === cover && cutout !== original ? cutout : undefined,
  };
}

export function ImageChain({
  chain,
  entity,
  id,
}: {
  chain: Chain;
  entity?: Entity;
  id?: string;
}) {
  const resetCover = useActionMutation({
    mutationFn: entityMedia.setCoverPreference.mutationOptions,
    success: "Cover reset to automatic",
  });
  const unhideImage = useActionMutation({
    mutationFn: entityMedia.setImageHidden.mutationOptions,
    success: "Photo restored to this record",
  });

  return (
    <div className="grid min-w-0 gap-2">
      {chain.coverMode !== "auto" && entity && id ? (
        <div className="flex items-center justify-between gap-2 rounded-well bg-well px-2.5 py-1.5 text-xs">
          <span className="text-muted-foreground">
            {chain.coverMode === "none"
              ? "Cover is hidden for this record."
              : "Cover is pinned manually."}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            disabled={resetCover.isPending}
            onClick={() =>
              resetCover.mutate({
                entity: { entityKind: entity, entityId: id },
                mode: "auto",
              })
            }
          >
            Reset to auto
          </Button>
        </div>
      ) : null}
      <SourceStack
        label="Display image chain"
        rows={chain.levels.map((level, index) => ({
          key: `${level.ruleId}:${level.source?.entityId ?? "own"}:${level.via?.entityId ?? ""}:${index}`,
          status: level.images.some((image) => image.chosen)
            ? "deciding"
            : "skipped",
          title: (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              {level.source ? (
                <ExplanationEntityLink
                  entity={level.source.entityKind}
                  id={level.source.entityId}
                  name={level.label}
                />
              ) : (
                <span>{level.label}</span>
              )}
              <Badge variant="outline" className="h-4 px-1 text-2xs">
                {SOURCE_CLASS_LABEL[level.sourceClass ?? "own"]}
              </Badge>
              {level.via ? (
                <span className="inline-flex min-w-0 flex-wrap items-center gap-1 font-normal text-muted-foreground">
                  via
                  <ExplanationEntityLink
                    entity={level.via.entityKind}
                    id={level.via.entityId}
                    name={level.via.entityId}
                  />
                </span>
              ) : null}
              {level.images.length === 0 ? (
                <span className="font-normal text-muted-foreground">
                  No images
                </span>
              ) : null}
            </span>
          ),
          children:
            level.images.length > 0 ? (
              <div className="flex gap-2 overflow-x-auto p-1">
                {level.images.map((image) => {
                  const { original, cutout } = coverThumbnails(image, entity);
                  const chosenCutout = image.chosen ? cutout : undefined;
                  return (
                    <figure
                      key={image.id}
                      className={cn(
                        "shrink-0",
                        chosenCutout && "rounded-md bg-well/55 p-1.5",
                      )}
                    >
                      <div className="flex items-start gap-2">
                        {chosenCutout && (
                          <CoverChainThumbnail
                            src={chosenCutout}
                            alt={`Chosen cover from ${level.label}`}
                            chosen
                            contain
                            label="Cutout · Derived"
                          />
                        )}
                        <CoverChainThumbnail
                          src={original}
                          alt={
                            image.chosen && !chosenCutout
                              ? `Chosen cover from ${level.label}`
                              : `${level.label} photo`
                          }
                          chosen={image.chosen && !chosenCutout}
                          hidden={image.hidden}
                          label={chosenCutout ? "Original" : undefined}
                        />
                      </div>
                      <figcaption className="mt-1 flex flex-col gap-0.5 text-2xs leading-tight text-muted-foreground">
                        {image.chosen && (
                          <span className="font-medium text-foreground">
                            {image.pinned ? "Pinned" : "Cover"}
                          </span>
                        )}
                        {image.hidden && entity && id && (
                          <Button
                            type="button"
                            variant="link"
                            size="xs"
                            className="h-auto justify-start p-0 text-2xs"
                            disabled={unhideImage.isPending}
                            aria-label={`Restore photo from ${level.label}`}
                            onClick={() =>
                              unhideImage.mutate({
                                entity: { entityKind: entity, entityId: id },
                                imageId: image.id,
                                hidden: false,
                              })
                            }
                          >
                            Restore
                          </Button>
                        )}
                      </figcaption>
                    </figure>
                  );
                })}
              </div>
            ) : null,
        }))}
      />
    </div>
  );
}

export function RecordImageChain({
  entity,
  id,
  explain = fieldExplanation.imageChain.queryOptions,
}: {
  entity: Entity;
  id: string;
  explain?: ImageChainQueryOptions;
}) {
  const result = useQuery(
    explain({
      entityKind: entity,
      entityId: id,
    }),
  );
  if (result.isError)
    return (
      <InlineLoadFailure error={result.error} title="display image chain" />
    );
  if (result.isPending) return <LoadingLine label="Loading image sources…" />;
  return <ImageChain chain={result.data} entity={entity} id={id} />;
}

export function ImageChainPopover({
  entity,
  id,
  explain,
  children,
}: {
  entity: Entity;
  id: string;
  explain?: ImageChainQueryOptions;
  children: ReactNode;
}) {
  return (
    <LazyPopover
      stopPropagation
      contentClassName="max-h-[85dvh] w-[min(28rem,calc(100dvw-1rem))] overflow-y-auto"
      trigger={
        <button
          type="button"
          className="inline-flex h-auto cursor-pointer items-center justify-center rounded-sm p-0 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="Why this cover"
        >
          {children}
        </button>
      }
      content={() => (
        <>
          <PopoverTitle className="mb-3 text-sm font-semibold">
            Why this cover
          </PopoverTitle>
          <RecordImageChain entity={entity} id={id} explain={explain} />
        </>
      )}
    />
  );
}
