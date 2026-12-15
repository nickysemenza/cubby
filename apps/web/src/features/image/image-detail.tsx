import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { image as imageOperations } from "~/integrations/tanstack-query/generated/domains/image.gen";
import { Image } from "~/ui/domain/image";
import { Picker } from "~/ui/forms/picker";
import { ImageIcon } from "~/ui/icons/image.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Panel } from "~/ui/surfaces/panel";

interface ImageDetailProps {
  image: ImageWithEntity;
}

/** The record's media, shared by the phone hero and desktop detail rail. */
export function ImageDetailMedia({ image }: ImageDetailProps) {
  const [preview, setPreview] = useState<"original" | "transparent" | null>(
    null,
  );
  const transparent = fieldValueOf(image.fields.representations)?.transparent;
  const showTransparent =
    transparent &&
    (preview === "transparent" ||
      (preview === null &&
        fieldValueOf(image.fields.representations)?.preferredKind ===
          "transparent"));
  const url = fieldValueOf(image.fields.url);
  if (image.status === "UPLOADED" && image.contentType === "application/pdf")
    return <DocumentPreview key={image.id} image={image} />;
  const canPreviewImage =
    image.status !== "FAILED" &&
    image.contentType !== "application/pdf" &&
    Boolean(url);
  const placeholder = (
    <div className="flex h-full w-full items-center justify-center bg-muted/30">
      <div className="text-center">
        <ImageIcon className="mx-auto size-12 text-muted-foreground/50" />
        <Description className="mt-2">
          {image.status === "PENDING" ? "Upload pending..." : "Upload failed"}
        </Description>
      </div>
    </div>
  );
  return (
    <div className="space-y-2">
      {image.status === "UPLOADED" ? (
        <Picker
          mode="segmented"
          label="Image preview representation"
          options={[
            { value: "original", label: "Original" },
            {
              value: "transparent",
              label: "Transparent",
              ...(!transparent && {
                disabledReason: "No transparent version yet",
              }),
            },
          ]}
          value={showTransparent ? "transparent" : "original"}
          onValueChange={(value) => {
            if (value === "original" || value === "transparent")
              setPreview(value);
          }}
        />
      ) : null}
      <Panel
        tone="default"
        flush
        className="relative aspect-square w-full max-md:rounded-none max-md:border-x-0 md:max-w-sm"
      >
        {canPreviewImage ? (
          <Image
            src={
              preview === "original"
                ? (url ?? undefined)
                : showTransparent
                  ? (transparent ?? url ?? undefined)
                  : preferredImageUrl({
                      url: url ?? "",
                      representations:
                        fieldValueOf(image.fields.representations) ?? undefined,
                    })
            }
            alt={image.filename}
            displayWidth={640}
            fallback={image.status === "PENDING" ? placeholder : undefined}
            className="absolute inset-0 h-full w-full object-contain"
            style={
              showTransparent
                ? {
                    backgroundColor: "var(--color-card)",
                    backgroundImage:
                      "conic-gradient(var(--color-muted) 25%, transparent 0 50%, var(--color-muted) 0 75%, transparent 0)",
                    backgroundSize: "16px 16px",
                  }
                : undefined
            }
          />
        ) : (
          placeholder
        )}
      </Panel>
    </div>
  );
}

function DocumentPreview({ image }: ImageDetailProps) {
  const [expanded, setExpanded] = useState(false);
  const text = useQuery({
    ...imageOperations.readDocumentText.queryOptions({ id: image.id }),
    enabled: expanded,
    retry: false,
    staleTime: Infinity,
  });
  const url = fieldValueOf(image.fields.url);
  return (
    <div className="space-y-2">
      {url && (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="block text-sm underline"
        >
          Open {image.filename}
        </a>
      )}
      <Button
        type="button"
        variant="outline"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? "Hide document text" : "Read document text"}
      </Button>
      {expanded &&
        (text.isError ? (
          <ErrorDisplay
            title="document text"
            error={text.error}
            onRetry={() => void text.refetch()}
          />
        ) : text.data ? (
          <pre className="max-h-96 overflow-auto text-sm whitespace-pre-wrap">
            {text.data.markdown}
          </pre>
        ) : (
          <output>Extracting text…</output>
        ))}
    </div>
  );
}

type ImageWithEntity = DetailRecordOf<"image">;
