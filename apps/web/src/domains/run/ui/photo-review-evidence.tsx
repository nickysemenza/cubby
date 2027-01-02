import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import { publicImageUrl } from "@cubby/schemas/image-summary";
import type {
  PhotoFieldCrossCheck,
  PhotoGroupProposal,
  PhotoProductEvidence,
} from "@cubby/schemas/photo-import-run";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useState, type ReactNode } from "react";

import {
  EntityRefLink,
  EntityRouteLink,
} from "~/entity/components/entity-ref-link";
import { formatCurrency } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { Image } from "~/ui/domain/image";
import { CheckIcon } from "~/ui/icons/check.gen";
import { PendingIcon } from "~/ui/icons/pending.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { FieldRecordValue } from "~/ui/machinery/record-value";
import { Button } from "~/ui/primitives/button";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { NoneValue } from "~/ui/primitives/none-value";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { ImagesById } from "./photo-review-model";

// Style/model codes: letters and digits mixed, at least five characters.
const LABEL_IDENTIFIER = /^(?=.*\p{L})(?=.*\p{N})[\p{L}\p{N}-]{5,}$/u;

function labelLines(text: string) {
  const seen = new Set<string>();
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => {
      const key = line.toLocaleLowerCase();
      if (!line || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function labelLineParts(line: string) {
  const parts: { text: string; key: string; identifier: boolean }[] = [];
  let offset = 0;
  for (const text of line.split(/(\s+)/)) {
    parts.push({
      text,
      key: `${offset}:${text}`,
      identifier: LABEL_IDENTIFIER.test(text),
    });
    offset += text.length;
  }
  return parts;
}

function LabelText({ text }: { text: string }) {
  const lines = labelLines(text);
  if (!lines.length) return null;
  return (
    <p
      className="rounded bg-muted px-1.5 py-1 font-mono text-2xs leading-relaxed break-words"
      aria-label="Label text"
    >
      {lines.map((line, index) => (
        <span key={line}>
          {index ? <span className="text-muted-foreground"> · </span> : null}
          {labelLineParts(line).map((part) =>
            part.identifier ? (
              <strong key={part.key} className="font-semibold">
                {part.text}
              </strong>
            ) : (
              part.text
            ),
          )}
        </span>
      ))}
    </p>
  );
}

function ClampedText({ children }: { children: string }) {
  const [open, setOpen] = useState(false);
  const long = children.length > 140;
  return (
    <div>
      <p className={open || !long ? undefined : "line-clamp-3"}>{children}</p>
      {long ? (
        <Button
          type="button"
          variant="link"
          size="xs"
          className="px-0 text-muted-foreground"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Less" : "More"}
        </Button>
      ) : null}
    </div>
  );
}

/** The label photos' own words, readable without opening the evidence. */
export function LabelPhotoText({
  proposal,
  imagesById,
}: {
  proposal: PhotoGroupProposal;
  imagesById: ImagesById;
}) {
  const text = proposal.images
    .filter((entry) => entry.purpose === "label")
    .flatMap((entry) => imagesById.get(entry.id)?.recognizedText ?? [])
    .join("\n");
  return text.trim() ? (
    <div title={text} className="line-clamp-4">
      <LabelText text={text} />
    </div>
  ) : null;
}

export function GroupEvidence({
  proposal,
  imagesById,
}: {
  proposal: PhotoGroupProposal;
  imagesById: ImagesById;
}) {
  const photos = [...proposal.images, ...proposal.skip].flatMap((entry) => {
    const photo = imagesById.get(entry.id);
    return photo ? [photo] : [];
  });
  const missing = photos.filter(
    (photo) =>
      photo.descriptionEvidence?.missingReason && !photo.recognizedText?.trim(),
  ).length;
  return (
    <section aria-label="Photo evidence" className="space-y-2 text-xs">
      {photos.map((photo) => {
        const description =
          photo.descriptionEvidence?.description ?? photo.description;
        const claims = photo.descriptionEvidence?.claims ?? [];
        if (!description && !photo.recognizedText?.trim()) return null;
        return (
          <div key={photo.id} className="space-y-1">
            {photo.recognizedText ? (
              <LabelText text={photo.recognizedText} />
            ) : null}
            {description ? (
              <div className="text-muted-foreground">
                {photo.descriptionEvidence?.authority === "member" ? (
                  <span className="font-medium text-foreground">Yours · </span>
                ) : photo.descriptionEvidence?.authority === "correction" ? (
                  <span className="font-medium text-foreground">
                    From your correction ·{" "}
                  </span>
                ) : null}
                <ClampedText>{description}</ClampedText>
              </div>
            ) : null}
            {photo.descriptionEvidence?.correction ? (
              <Disclosure summary="Correction evidence" keepFolded>
                <p>
                  Applied from your confirmed description for identical image
                  content.
                </p>
                <p>
                  Application receipt:{" "}
                  <code>
                    {
                      photo.descriptionEvidence.correction
                        .sourceApplicationFeedbackId
                    }
                  </code>
                </p>
              </Disclosure>
            ) : null}
            {claims.length ? (
              <Disclosure summary="Claims" meta={claims.length} keepFolded>
                <ul className="space-y-0.5 text-muted-foreground">
                  {claims.map((claim) => (
                    <li key={`${claim.evidenceKind}-${claim.text}`}>
                      {claim.text}
                    </li>
                  ))}
                </ul>
              </Disclosure>
            ) : null}
          </div>
        );
      })}
      {missing ? (
        <p className="text-muted-foreground">
          {missing === photos.length
            ? "No description analysis retained."
            : `${countLabel(missing, "photo")} without description analysis.`}
        </p>
      ) : null}
    </section>
  );
}

const crossCheckMeaning = {
  agree: "Matches the label",
  "disagree-or-missing": "Label differs or adds a term",
  unknown: "Label doesn't confirm this",
} as const;

export function FieldMark({ check }: { check: PhotoFieldCrossCheck }) {
  return (
    <span
      className={
        check.mark === "agree"
          ? "inline-flex items-center text-positive"
          : check.mark === "disagree-or-missing"
            ? "inline-flex items-center text-warning-ink"
            : "inline-flex items-center text-muted-foreground"
      }
      title={`${crossCheckMeaning[check.mark]}${check.source === "model" ? " (model judgment)" : ""}`}
    >
      {check.mark === "agree" ? (
        <CheckIcon aria-hidden className="size-3.5" />
      ) : check.mark === "disagree-or-missing" ? (
        <WarningIcon aria-hidden className="size-3.5" />
      ) : (
        <PendingIcon aria-hidden className="size-3.5" />
      )}
      <span className="sr-only">{crossCheckMeaning[check.mark]}</span>
    </span>
  );
}

const fieldLabel = (field: PhotoFieldCrossCheck["field"]) => field;

export function FieldCrossChecks({
  checks,
  product,
  structuredApparel,
  unavailable,
  identifiers,
}: {
  checks: readonly PhotoFieldCrossCheck[];
  product?: Pick<PhotoProductEvidence, "name" | "fields" | "model">;
  structuredApparel?: { size?: string | null; color?: string | null };
  unavailable: boolean;
  identifiers?: ReactNode;
}) {
  const evidenced = checks.filter(
    (check) =>
      Boolean(check.labelValue) || check.mark === "disagree-or-missing",
  );
  if (!evidenced.length) return null;
  const stored = (check: PhotoFieldCrossCheck) => {
    if (check.field === "identifiers") return identifiers;
    if (
      check.field === "brandName" ||
      check.field === "model" ||
      check.field === "name"
    )
      return product
        ? check.field === "brandName"
          ? fieldValueOf(product.fields.brandName)
          : product[check.field]
        : unavailable
          ? "Current product unavailable"
          : "Loading current product…";
    if (check.field === "size" && structuredApparel?.size)
      return structuredApparel.size;
    if (check.field === "color" && structuredApparel?.color)
      return structuredApparel.color;
    return check.productValue;
  };
  return (
    <div className="space-y-1 text-xs" aria-label="Field cross-checks">
      <div className="grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-[5.5rem_minmax(0,1fr)_minmax(0,1fr)_1rem]">
        <span className="hidden sm:block" />
        <span className="hidden text-muted-foreground sm:block">
          Photo label
        </span>
        <span className="hidden text-muted-foreground sm:block">
          Current product
        </span>
        <span className="hidden sm:block" />
        {evidenced.map((check) => {
          const hasStructuredValue =
            (check.field === "size" && Boolean(structuredApparel?.size)) ||
            (check.field === "color" && Boolean(structuredApparel?.color));
          const storedValue = stored(check);
          return (
            <div
              key={check.field}
              className="grid grid-cols-1 gap-y-1 sm:contents"
              data-cross-check={check.field}
            >
              <span className="text-muted-foreground">
                {fieldLabel(check.field)}
              </span>
              <span className="break-words">
                <span className="mb-0.5 block text-2xs text-muted-foreground sm:hidden">
                  Photo label
                </span>
                <span>{check.labelValue ?? "Not shown on label"}</span>
                {check.field === "identifiers" &&
                check.labelValue &&
                check.mark !== "agree" ? (
                  <span className="block text-muted-foreground">
                    Printed code · type unverified
                  </span>
                ) : null}
              </span>
              <span className="break-words">
                <span className="mb-0.5 block text-2xs text-muted-foreground sm:hidden">
                  Current product
                </span>
                <span>
                  {storedValue || (
                    <span className="text-muted-foreground">Not recorded</span>
                  )}
                </span>
                {(check.field === "size" || check.field === "color") &&
                !hasStructuredValue &&
                Boolean(storedValue) ? (
                  <span className="block text-muted-foreground">
                    From product name
                  </span>
                ) : null}
              </span>
              <div className="flex justify-end sm:justify-start">
                <FieldMark check={check} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

type PurchaseLine = NonNullable<PhotoProductEvidence["purchaseLines"]>[number];

export function PurchaseLineRow({ line }: { line: PurchaseLine }) {
  return (
    <Row gap="xs" wrap align="center" className="min-w-0">
      <span className="text-muted-foreground">{line.dateLabel ?? "Paid"}</span>
      {line.date ? <DateDisplay start={line.date} /> : <span>Undated</span>}
      {line.purchaseId ? (
        <EntityRefLink
          entity="purchase"
          id={line.purchaseId}
          name={
            line.purchaseLabel && line.purchaseLabel !== line.vendor
              ? line.purchaseLabel
              : "Order"
          }
        />
      ) : null}
      {line.vendorId && line.vendor ? (
        <EntityRefLink entity="vendor" id={line.vendorId} name={line.vendor} />
      ) : line.vendor && !line.purchaseId ? (
        <span>{line.vendor}</span>
      ) : null}
      <EntityRefLink
        entity="expense"
        data={{
          id: line.expenseId,
          name: line.cost == null ? "Price unknown" : formatCurrency(line.cost),
        }}
      />
      {line.productQuantity != null && line.productQuantity !== 1 ? (
        <span className="text-muted-foreground">× {line.productQuantity}</span>
      ) : null}
    </Row>
  );
}

function PurchaseLines({
  lines,
  total,
  productId,
}: {
  lines: readonly PurchaseLine[];
  total: number;
  productId: ProductShortcode;
}) {
  const [latest, ...rest] = lines;
  if (!latest)
    return <p className="text-muted-foreground">No purchases recorded</p>;
  const hidden = total - lines.length;
  return (
    <div className="space-y-1">
      <PurchaseLineRow line={latest} />
      {rest.length || hidden > 0 ? (
        <Disclosure summary="More purchases" meta={total - 1} keepFolded>
          <div className="space-y-1">
            {rest.map((line) => (
              <PurchaseLineRow key={line.expenseId} line={line} />
            ))}
            {hidden > 0 ? (
              <EntityRouteLink
                to="/products/$shortcode"
                params={{ shortcode: productId }}
                className="underline"
              >
                All {total} on the Product
              </EntityRouteLink>
            ) : null}
          </div>
        </Disclosure>
      ) : null}
    </div>
  );
}

function OnHand({ product }: { product: PhotoProductEvidence }) {
  const entries = product.inventoryEntries ?? [];
  if (entries.length)
    return (
      <Row gap="xs" wrap align="center">
        <span className="text-muted-foreground">On hand</span>
        {entries.map((entry) => {
          const amount = fieldValueOf(entry.fields.amount);
          return (
            <Row key={entry.id} gap="xs" align="center">
              <span>
                <FieldRecordValue record={entry} field="amount">
                  {amount ? tryFormatAmount(amount) : <NoneValue />}
                </FieldRecordValue>
              </span>
              <EntityRefLink
                entity="location"
                data={{ id: entry.location.id, name: entry.location.name }}
              />
            </Row>
          );
        })}
      </Row>
    );
  const units = product.quantity?.onHandUnitsLabel;
  return units == null ? null : (
    <p>
      <span className="text-muted-foreground">On hand</span> {units}
    </p>
  );
}

export function SelectedProductEvidence({
  product,
  showCover = false,
  identifiers,
}: {
  product: PhotoProductEvidence;
  showCover?: boolean;
  identifiers?: ReactNode;
}) {
  const brandId = fieldValueOf(product.fields.brandId);
  const brandName = fieldValueOf(product.fields.brandName);
  return (
    <Stack gap="xs" className="text-xs">
      {showCover ? (
        <Row gap="sm" align="start">
          {product.coverUrl ? (
            <Image
              src={product.coverUrl}
              alt="In Cubby cover"
              displayWidth={112}
              className="size-28 shrink-0 rounded object-contain"
            />
          ) : (
            <span className="flex size-28 shrink-0 items-center justify-center rounded bg-background text-muted-foreground">
              No cover photo
            </span>
          )}
          <div className="min-w-0">
            <p className="text-muted-foreground">In Cubby</p>
            <EntityRefLink
              entity="product"
              data={{ id: product.id, name: product.name }}

              className="font-medium"
            />
            {brandId ? (
              <EntityRefLink entity="vendor" id={brandId} name={brandName} />
            ) : brandName ? (
              <p>{brandName}</p>
            ) : null}
            {product.model ? <p>{product.model}</p> : null}
          </div>
        </Row>
      ) : null}
      {identifiers ? (
        <Row gap="sm" align="start">
          <span className="text-muted-foreground">Identifiers</span>
          {identifiers}
        </Row>
      ) : null}
      <PurchaseLines
        lines={product.purchaseLines ?? []}
        total={product.purchaseLineCount ?? product.purchaseLines?.length ?? 0}
        productId={product.id}
      />
      <OnHand product={product} />
      {product.ownPhotos?.length ? (
        <Row gap="sm" wrap>
          <span className="text-muted-foreground">Your photos</span>
          {product.ownPhotos.map((photo) => (
            <div key={photo.id}>
              <Image
                src={publicImageUrl(photo)}
                alt="Own Product photo"
                displayWidth={56}
                className="size-14 object-contain"
              />
              <p>
                Taken{" "}
                {photo.capturedAt ? (
                  <DateDisplay start={photo.capturedAt} />
                ) : (
                  "date unknown"
                )}
              </p>
            </div>
          ))}
        </Row>
      ) : null}
    </Stack>
  );
}
