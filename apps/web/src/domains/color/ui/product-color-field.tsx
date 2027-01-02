import type { ProductColorOut } from "@cubby/schemas/color";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { color as colorOperations } from "~/integrations/tanstack-query/generated/domains/color.gen";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Overlay } from "~/ui/surfaces/overlay";

import {
  drawingSourceText,
  familiesText,
  mixedNameText,
  productUseText,
  shadeSourceText,
} from "./color-copy";
import { ColorLink } from "./color-link";
import { ColorSwatch } from "./color-swatch";
import {
  NO_SHADE,
  readShadeDraft,
  type ShadeDraft,
  shadeDraft,
} from "./shade-draft";
import { ShadeFields } from "./shade-fields";
import { restoreOwn, useColorSaved } from "./use-color-undo";

type Scope = "shared" | "product";

const lowerFirst = (text: string) =>
  text.slice(0, 1).toLowerCase() + text.slice(1);

/**
 * The entry this product shares: its brand's color, or the word when it has no
 * brand. A word behind a branded product is only its fallback.
 */
const sharedEntry = ({ brand, record }: ProductColorOut) =>
  record && Boolean(record.brand) === Boolean(brand) ? record : null;

const sharedName = (product: ProductColorOut) => {
  const name = sharedEntry(product)?.name ?? product.color.name;
  return name && (product.brand ? `${product.brand.name} ${name}` : name);
};

function productShadeText(product: ProductColorOut): string {
  const { color, own, record } = product;
  if (own) return "This product only";
  if (color.from === "brand")
    return `${sharedName(product)}, ${lowerFirst(shadeSourceText(record, color))}`;
  if (color.from === "word" && !drawingSourceText(color.drawing))
    return `Typical ${record?.name ?? color.name}`;
  return shadeSourceText(null, color);
}

/** The Color row of a product: its shade, family and where that comes from. */
export function ProductColorField({
  productId,
  productName,
  name,
}: {
  productId: ProductShortcode;
  productName: string;
  /** The color text on the record, shown until the shade loads. */
  name: string | null;
}) {
  const [editing, setEditing] = useState<{
    state: "closed" | "open" | "closing";
    turn: number;
  }>({ state: "closed", turn: 0 });
  const query = useQuery(
    colorOperations.productColor.queryOptions({ productId }),
  );
  if (!query.data)
    return (
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        {query.isPending ? (
          <Skeleton className="size-5.5 shrink-0 rounded-[5px]" />
        ) : null}
        <span className="min-w-0">{name}</span>
        {query.isError ? (
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            Couldn’t load the shade.
            <Button
              variant="link"
              size="xs"
              mobileSize="touch"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              Try again
            </Button>
          </span>
        ) : null}
      </span>
    );
  const { color } = query.data;
  return (
    <span className="flex min-w-0 flex-col items-start gap-1">
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <ColorLink color={color} />
        <Button
          variant="outline"
          size="xs"
          mobileSize="touch"
          aria-haspopup="dialog"
          onClick={() =>
            setEditing((current) => ({
              state: "open",
              turn: current.turn + 1,
            }))
          }
        >
          Edit shade
        </Button>
      </span>
      <span className="text-xs text-muted-foreground">
        {familiesText(color.families)} · {productShadeText(query.data)}
      </span>
      {editing.state === "closed" ? null : (
        <ProductColorEditor
          key={editing.turn}
          open={editing.state === "open"}
          onOpenChange={(open) =>
            setEditing((current) => ({
              state: open ? "open" : "closing",
              turn: open ? current.turn + 1 : current.turn,
            }))
          }
          product={query.data}
          productName={productName}
        />
      )}
    </span>
  );
}

function ProductColorEditor({
  open,
  onOpenChange,
  product,
  productName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  product: ProductColorOut;
  productName: string;
}) {
  const formId = useId();
  const scopeName = useId();
  const shared = sharedName(product);
  const entry = sharedEntry(product);
  const seed = (scope: Scope) =>
    shadeDraft(
      scope === "product" && product.own ? product.own : entry,
      product.color,
    );
  const [scope, setScope] = useState<Scope>(
    product.own || !shared ? "product" : "shared",
  );
  const [edited, setEdited] = useState<ShadeDraft>();
  const draft = {
    ...(edited ?? seed(scope)),
    // A color is one shade; only this product's own can add a second.
    ...(scope === "shared" && { secondaryFamily: null }),
  };
  const mixed = scope === "shared" ? mixedNameText(entry, product.color) : null;
  const unedited = mixed !== null && !edited;
  // A shade set at the level being edited is what a blank field gives up.
  const falls =
    product.color.from === "word" ||
    product.color.from === "family" ||
    (scope === "product" && !product.own);
  const reading = readShadeDraft(
    draft,
    product.families,
    falls ? product.color : NO_SHADE,
  );

  const setColor = useMutation(colorOperations.setColor.mutationOptions());
  const setOwn = useMutation(colorOperations.setProductColor.mutationOptions());
  const pending = setColor.isPending || setOwn.isPending;
  const error = setColor.error ?? setOwn.error;
  const saved = useColorSaved();
  const done = (...report: Parameters<typeof saved>) => {
    saved(...report);
    onOpenChange(false);
  };

  const save = async () => {
    const { value } = reading;
    if (!value || unedited || pending) return;
    const { productId, brand, own } = product;
    try {
      if (scope === "product") {
        await setOwn.mutateAsync({ productId, own: value });
        done("Color saved", { own: restoreOwn(product) });
      } else if (product.color.name) {
        const color = await setColor.mutateAsync({
          family: value.family,
          hex: value.hex,
          name: entry?.name ?? product.color.name,
          brandId: brand?.id ?? null,
        });
        // Choosing the shared color for this product means it uses it again.
        if (own) await setOwn.mutateAsync({ productId, own: null });
        done("Color saved", {
          color,
          own: own ? restoreOwn(product) : undefined,
        });
      }
    } catch {
      // SILENT: the overlay shows the mutation's own error.
    }
  };

  const scopes = [
    ...(shared
      ? [
          {
            value: "shared" as const,
            label: shared,
            detail: productUseText(product.productCount, 0),
          },
        ]
      : []),
    {
      value: "product" as const,
      label: "Only this product",
      detail: "Faded, dyed or mislabeled",
    },
  ];
  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      title="Edit shade"
      error={error ? getErrorMessage(error) : undefined}
      primary={{
        label: "Save color",
        form: formId,
        pending,
        disabled: !reading.value || unedited,
      }}
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <ColorSwatch
            color={
              edited || (scope === "shared" && product.own)
                ? reading.preview
                : product.color
            }
            size="lg"
          />
          <div className="min-w-0">
            <p className="text-base font-semibold break-words text-foreground-strong">
              {product.color.name ?? familiesText(product.color.families)}
            </p>
            <p className="truncate text-xs text-muted-foreground">
              {productName}
            </p>
          </div>
        </div>
        <ShadeFields
          draft={draft}
          reading={reading}
          palette={product.families}
          withSecond={scope === "product"}
          onChange={setEdited}
        />
        {mixed ? (
          <p className="text-sm text-muted-foreground">{mixed}</p>
        ) : null}
        <fieldset className="grid gap-0.5">
          <legend className="mb-1 text-xs font-medium text-muted-foreground">
            Change it for
          </legend>
          {scopes.map(({ value, label, detail }) => (
            <label
              key={value}
              className="flex min-h-9 cursor-pointer items-start gap-2 rounded-control px-2 py-1.5 text-sm hover:bg-accent has-checked:bg-accent has-focus-visible:outline-2 has-focus-visible:outline-ring pointer-coarse:min-h-11"
            >
              <input
                type="radio"
                name={scopeName}
                value={value}
                checked={scope === value}
                onChange={() => {
                  setScope(value);
                  setEdited(undefined);
                }}
                className="mt-0.5 size-4 shrink-0 accent-primary outline-none"
              />
              <span className="min-w-0 break-words">
                {label}
                <span className="block text-xs text-muted-foreground">
                  {detail}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
        {product.own && shared ? (
          <Button
            variant="outline"
            size="sm"
            mobileSize="touch"
            className="justify-self-start"
            disabled={pending}
            onClick={() =>
              setOwn.mutate(
                { productId: product.productId, own: null },
                {
                  onSuccess: () =>
                    done(
                      product.brand
                        ? "Using the brand color"
                        : "Using the shared color",
                      { own: restoreOwn(product) },
                    ),
                },
              )
            }
          >
            {product.brand ? "Use brand color" : "Use shared color"}
          </Button>
        ) : null}
      </form>
    </Overlay>
  );
}
