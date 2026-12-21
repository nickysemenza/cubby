import { cn } from "cn";
import { type ReactNode } from "react";

import { Image } from "~/ui/domain/image";
import { Panel } from "~/ui/surfaces/panel";

export type PhotoGridImage = {
  id: string;
  filename: string;
};

interface PhotoGridProps<TImage extends PhotoGridImage> {
  images: TImage[];
  imageUrl: (image: TImage) => string | undefined;
  onSelect?: (image: TImage, index: number) => void;
  renderOverlay?: (image: TImage, index: number) => ReactNode;
  fit?: "cover" | "contain";
  className?: string;
  tileClassName?: string;
}

/** Compact, selectable image grid used for saved records and unsaved drafts. */
export function PhotoGrid<TImage extends PhotoGridImage>({
  images,
  imageUrl,
  onSelect,
  renderOverlay,
  fit = "cover",
  className,
  tileClassName,
}: PhotoGridProps<TImage>) {
  return (
    <div
      className={cn(
        "grid grid-cols-[repeat(auto-fill,minmax(min(100%,7.5rem),1fr))] gap-2",
        className,
      )}
    >
      {images.map((image, index) => (
        <Panel
          key={image.id}
          tone="default"
          flush
          className={cn(
            "group relative aspect-square bg-muted/30",
            tileClassName,
          )}
        >
          {onSelect ? (
            <button
              type="button"
              className="absolute inset-0 z-10 cursor-zoom-in rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              aria-label={`View ${image.filename}`}
              onClick={() => onSelect(image, index)}
            />
          ) : null}
          <Image
            src={imageUrl(image)}
            alt={image.filename}
            displayWidth={320}
            className={cn(
              "h-full w-full",
              fit === "contain" ? "object-contain" : "object-cover",
            )}
          />
          {renderOverlay?.(image, index)}
        </Panel>
      ))}
    </div>
  );
}
