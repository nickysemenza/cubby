import type { ProductIdentification } from "@cubby/schemas/ai";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { ProductRatingProfile } from "@cubby/schemas/product-rating-profiles";
import type {
  rankingLogExperienceInput,
  RatedProductOut,
} from "@cubby/schemas/ranking";
import { useId, useRef, useState } from "react";
import type { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { MediaCover } from "~/ui/domain/media-cover";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { SideBySideFields } from "~/ui/forms/form-utils";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Input } from "~/ui/primitives/input";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { PickerBoundary } from "./picker-boundary";
import {
  type ProductScope,
  productSummary,
  productTitle,
  rankFields,
} from "./product-rating-format";

export type ProductTarget = z.input<typeof rankingLogExperienceInput>["target"];

/** A Product already in Cubby, refused if it doesn't rank in this scope. */
export const knownTarget = (
  scope: ProductScope,
  productId: ProductShortcode,
): ProductTarget => ({ productId, categoryId: scope.categoryId });

/** Typed facts; blank text means the member doesn't know. */
export interface FactsDraft {
  name: string;
  brand: string;
  size: string;
  attributes: Record<string, string>;
}

export const factsDraft = (
  product?: Pick<RatedProductOut, "name" | "brand" | "size" | "attributes">,
): FactsDraft => ({
  name: product?.name ?? "",
  brand: product?.brand ?? "",
  size: product?.size ?? "",
  attributes: { ...product?.attributes },
});

/** The stated values only, trimmed: an absent key is unknown. */
export const statedAttributes = (attributes: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(attributes).flatMap(([key, value]) =>
      value.trim() ? [[key, value.trim()]] : [],
    ),
  );

export const sameFacts = (a: FactsDraft, b: FactsDraft): boolean => {
  const same = (left = "", right = "") => left.trim() === right.trim();
  return (
    same(a.name, b.name) &&
    same(a.brand, b.brand) &&
    same(a.size, b.size) &&
    Object.keys({ ...a.attributes, ...b.attributes }).every((key) =>
      same(a.attributes[key], b.attributes[key]),
    )
  );
};

const factsFromPhoto = (read: ProductIdentification): FactsDraft => ({
  name: read.name,
  brand:
    read.manufacturer.toLowerCase() === "(unspecified)"
      ? ""
      : read.manufacturer,
  size: read.size ?? "",
  attributes: Object.fromEntries(
    read.attributes.map(({ key, value }) => [key, value]),
  ),
});

function FactField({
  label,
  hint,
  options,
  value,
  onChange,
  required = false,
  disabled,
}: {
  label: string;
  hint?: string;
  options?: readonly string[];
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  disabled: boolean;
}) {
  const listId = useId();
  return (
    <FormFieldGroup label={label} description={hint} required={required}>
      {({ controlId, describedBy }) => (
        <>
          <Input
            id={controlId}
            aria-describedby={describedBy}
            value={value}
            required={required}
            disabled={disabled}
            maxLength={200}
            list={options ? listId : undefined}
            onChange={(event) => onChange(event.target.value)}
          />
          {options ? (
            <datalist id={listId}>
              {options.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </datalist>
          ) : null}
        </>
      )}
    </FormFieldGroup>
  );
}

/** The fields a category's profile names, with what decides a rank up front. */
export function FactsFields({
  profile,
  value,
  onChange,
  brand = true,
  disabled = false,
}: {
  profile: ProductRatingProfile;
  value: FactsDraft;
  onChange: (value: FactsDraft) => void;
  /** Off where the Product's own brand record must be edited instead. */
  brand?: boolean;
  disabled?: boolean;
}) {
  const { labels } = profile;
  const ranked = rankFields(profile);
  const details = profile.fields.filter((field) => !ranked.includes(field));
  // Facts read from a photo open the fold, so nothing is saved unseen.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const stated =
    value.size !== "" || details.some(({ key }) => value.attributes[key]);

  const attribute = ({
    key,
    label,
    hint,
    options,
  }: (typeof details)[number]) => (
    <FactField
      key={key}
      label={label}
      hint={hint}
      options={options}
      value={value.attributes[key] ?? ""}
      disabled={disabled}
      onChange={(next) =>
        onChange({ ...value, attributes: { ...value.attributes, [key]: next } })
      }
    />
  );
  const size = (
    <FactField
      label={labels.size}
      value={value.size}
      disabled={disabled}
      onChange={(next) => onChange({ ...value, size: next })}
    />
  );
  return (
    <Stack gap="md">
      <FactField
        label={labels.product}
        value={value.name}
        required
        disabled={disabled}
        onChange={(name) => onChange({ ...value, name })}
      />
      <SideBySideFields>
        {brand ? (
          <FactField
            label={labels.brand}
            value={value.brand}
            disabled={disabled}
            onChange={(next) => onChange({ ...value, brand: next })}
          />
        ) : null}
        {ranked.map(attribute)}
        {details.length === 0 ? size : null}
      </SideBySideFields>
      {details.length > 0 ? (
        <Disclosure
          open={toggled ?? stated}
          onOpenChange={setToggled}
          summary="More details"
        >
          <div className="grid gap-4 sm:grid-cols-2">
            {details.map(attribute)}
            {size}
          </div>
        </Disclosure>
      ) : null}
    </Stack>
  );
}

/**
 * Which Product an experience belongs to: one Cubby already has, or facts the
 * server matches. The owner holds this so it can submit it.
 */
export function useProductTarget({
  scope,
  initialId = null,
  initialFacts,
}: {
  scope: ProductScope;
  initialId?: ProductShortcode | null;
  initialFacts?: RatedProductOut;
}) {
  const [chosenId, setChosenId] = useState(initialId);
  const [draft, setDraft] = useState(() => factsDraft(initialFacts));
  const [categoryId, setCategoryId] = useState(() =>
    scope.assignableCategories.some(
      (category) => category.categoryId === initialFacts?.categoryId,
    )
      ? (initialFacts?.categoryId ?? null)
      : scope.defaultCategoryId,
  );
  const touched = useRef(new Set<string>());
  const fromPhoto = useRef<FactsDraft>(factsDraft());
  const editDraft = (next: FactsDraft) => {
    for (const key of ["name", "brand", "size"] as const)
      if (next[key] !== draft[key]) touched.current.add(key);
    for (const key of Object.keys(next.attributes))
      if (next.attributes[key] !== draft.attributes[key])
        touched.current.add(`attribute:${key}`);
    setDraft(next);
  };

  const applyPhoto = (identification: ProductIdentification) => {
    const read = factsFromPhoto(identification);
    const before = fromPhoto.current;
    fromPhoto.current = read;
    const fill = (key: string, current = "", previous = "", next = "") =>
      !touched.current.has(key) && (current === "" || current === previous)
        ? next
        : current;
    setDraft((current) => ({
      name: fill("name", current.name, before.name, read.name),
      brand: fill("brand", current.brand, before.brand, read.brand),
      size: fill("size", current.size, before.size, read.size),
      attributes: Object.fromEntries(
        scope.profile.fields.map(({ key }) => [
          key,
          fill(
            `attribute:${key}`,
            current.attributes[key],
            before.attributes[key],
            read.attributes[key],
          ),
        ]),
      ),
    }));
  };

  const target = (createNew: boolean): ProductTarget =>
    chosenId
      ? knownTarget(scope, chosenId)
      : {
          facts: {
            // Never sent without a choice: `ready` is false until there is one.
            categoryId: categoryId ?? scope.categoryId,
            name: draft.name.trim(),
            brand: draft.brand.trim() || null,
            size: draft.size.trim() || null,
            attributes: statedAttributes(draft.attributes),
          },
          createNew,
        };

  return {
    scope,
    chosenId,
    choose: setChosenId,
    draft,
    setDraft: editDraft,
    categoryId,
    setCategoryId,
    applyPhoto,
    target,
    ready:
      chosenId !== null || (categoryId !== null && draft.name.trim() !== ""),
  };
}

/** Where a new Product is filed, asked only when the ranking covers several categories. */
function CategoryField({
  target: { scope, categoryId, setCategoryId },
  disabled,
}: {
  target: ReturnType<typeof useProductTarget>;
  disabled: boolean;
}) {
  const { assignableCategories: categories, name } = scope;
  if (categories.length === 0)
    return (
      <Description>
        {name} only groups other categories. Add a category inside it before
        logging something new.
      </Description>
    );
  if (categories.length === 1) return null;
  return (
    <FormFieldGroup label="Category" required>
      {({ controlId, describedBy }) => (
        <Picker
          mode="choose"
          inputId={controlId}
          aria-describedby={describedBy}
          label="Category"
          placeholder="Choose a category"
          disabled={disabled}
          value={categoryId}
          onValueChange={(value) =>
            setCategoryId(
              categories.find((category) => category.categoryId === value)
                ?.categoryId ?? null,
            )
          }
          options={categories.map((category) => ({
            value: category.categoryId,
            label: [category.emoji, category.name].filter(Boolean).join(" "),
          }))}
        />
      )}
    </FormFieldGroup>
  );
}

export function ProductTargetFields({
  target,
  disabled,
  onDescribe,
}: {
  target: ReturnType<typeof useProductTarget>;
  disabled: boolean;
  /** The member went back from a chosen Product to describing one. */
  onDescribe?: () => void;
}) {
  const { scope, chosenId, choose, draft, setDraft } = target;
  if (chosenId)
    return (
      <Row align="center" gap="sm" justify="between">
        <EntityRefLink entity="product" id={chosenId} />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={() => {
            choose(null);
            onDescribe?.();
          }}
        >
          Change
        </Button>
      </Row>
    );
  return (
    <Stack gap="md">
      <FactsFields
        profile={scope.profile}
        value={draft}
        onChange={setDraft}
        disabled={disabled}
      />
      <CategoryField target={target} disabled={disabled} />
      <FormFieldGroup label="Or choose one already in Cubby">
        {({ controlId }) => (
          <PickerBoundary controlId={controlId}>
            <EntityReferencePicker
              entity="product"
              scope={{ categoryFilter: [scope.categoryId] }}
              inputId={controlId}
              label="Product already in Cubby"
              placeholder="Search products"
              disabled={disabled}
              value={null}
              setValue={(item) => {
                if (item) choose(item.id);
              }}
            />
          </PickerBoundary>
        )}
      </FormFieldGroup>
    </Stack>
  );
}

/** Products that could be the one described; nothing is saved until one is picked. */
export function CandidateList({
  candidates,
  profile,
  disabled = false,
  onPick,
}: {
  candidates: readonly RatedProductOut[];
  profile: ProductRatingProfile;
  disabled?: boolean;
  onPick: (product: RatedProductOut) => void;
}) {
  return (
    <RecordList aria-label="Possible matches">
      {candidates.map((product) => {
        const title = productTitle(product, profile);
        return (
          <RecordRow
            key={product.id}
            leading={
              <MediaCover
                images={product.photoUrl ? [{ url: product.photoUrl }] : []}
                size={40}
                fit="cover"
              />
            }
            primary={<span className="font-medium wrap-anywhere">{title}</span>}
            secondary={productSummary(product, profile) || undefined}
            clip={false}
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`This one: ${title}`}
                disabled={disabled}
                onClick={() => onPick(product)}
              >
                This one
              </Button>
            }
          />
        );
      })}
    </RecordList>
  );
}
