import type { Entity } from "@cubby/schemas/entity";
import type { imageChainExplanation } from "@cubby/schemas/field-explanation";
import {
  selectImageRepresentationUrl,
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
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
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
    <div className="space-y-3">
      {chain.coverMode !== "auto" && entity && id ? (
        <div className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-2.5 py-2 text-xs">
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
              <Badge variant="outline" className="h-4 px-1 text-[10px]">
                {SOURCE_CLASS_LABEL[level.sourceClass ?? "own"]}
              </Badge>
            </span>
          ),
          children: (
            <div className="space-y-1.5">
              {level.via ? (
                <p className="text-xs text-muted-foreground">
                  Via{" "}
                  <ExplanationEntityLink
                    entity={level.via.entityKind}
                    id={level.via.entityId}
                    name={level.via.entityId}
                  />
                </p>
              ) : null}
              {level.images.length ? (
                <div className="flex gap-2 overflow-x-auto p-1">
                  {level.images.map((image) => (
                    <figure key={image.id} className="w-16 shrink-0">
                      <Image
                        src={selectImageRepresentationUrl(image, {
                          surface: "strip",
                        })}
                        alt={
                          image.chosen
                            ? `Chosen cover from ${level.label}`
                            : `${level.label} photo`
                        }
                        displayWidth={64}
                        fit="cover"
                        className={cn(
                          "size-16 rounded-md object-cover",
                          image.chosen &&
                            "outline-2 outline-offset-2 outline-info",
                          image.hidden && "opacity-40 grayscale",
                        )}
                      />
                      <figcaption className="mt-1 flex flex-col gap-0.5 text-[11px] leading-tight text-muted-foreground">
                        {image.pinned ? (
                          <span className="font-medium text-foreground">
                            Pinned
                          </span>
                        ) : image.chosen ? (
                          <span className="font-medium text-foreground">
                            Cover
                          </span>
                        ) : null}
                        {image.hidden && entity && id ? (
                          <button
                            type="button"
                            className="text-left text-link hover:underline"
                            onClick={() =>
                              unhideImage.mutate({
                                entity: { entityKind: entity, entityId: id },
                                imageId: image.id,
                                hidden: false,
                              })
                            }
                          >
                            Restore
                          </button>
                        ) : null}
                      </figcaption>
                    </figure>
                  ))}
                </div>
              ) : (
                <Description size="xs">No images</Description>
              )}
            </div>
          ),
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
    return <ErrorDisplay error={result.error} title="display image chain" />;
  if (result.isPending)
    return <Description size="xs">Loading image sources…</Description>;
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
      contentClassName="max-h-[85dvh] w-[min(28rem,calc(100vw-1rem))] overflow-y-auto"
      trigger={
        <button
          type="button"
          className="inline-flex h-auto cursor-pointer items-center justify-center rounded-sm p-0"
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
