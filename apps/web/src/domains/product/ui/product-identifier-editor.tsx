import {
  canonicalExternalIdUrl,
  displayGtin,
  externalIdKind,
  GTIN_KIND,
  identifierKindPresentation,
  storedExternalIdUrl,
} from "@cubby/schemas/external-id";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from "react";
import {
  type FieldError as FormFieldError,
  type FieldValues,
  get,
  useController,
  type UseFormReturn,
  useFormState,
  useWatch,
} from "react-hook-form";
import { z } from "zod";

import {
  type CollectionRow,
  collectionEditSchema,
} from "~/entity/editing/collection-edit";
import { useDisplaysFieldError } from "~/entity/editing/displayed-errors";
import { OptionSelectField } from "~/entity/editing/option-select-field";
import { basisValueOf } from "~/entity/suggestions/field-suggestion";
import { Image } from "~/ui/domain/image";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { UnifiedTextField } from "~/ui/forms/form-utils";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Input } from "~/ui/primitives/input";
import { Spinner } from "~/ui/primitives/spinner";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { ExternalIdKindSuggestion } from "./external-id-kind-suggestion";
import { applyBarcodeLookup } from "./product-barcode-lookup";
import {
  barcodeValue,
  describeIdentifier,
  identifierProblem,
  type IdentifierRow,
  isBarcodeRow,
  isPrimaryRow,
  makePrimary,
  newIdentifierRow,
  primaryBarcode,
  removedMatch,
  restoreRow,
} from "./product-identifier-draft";
import { useProductBrandIngress } from "./use-product-brand-ingress";

import "./product-identifier-editor.css";

type Form = UseFormReturn<FieldValues>;

/** Phones get a full 44px target; a wrapped row of actions leaves no room for
 * the button's own overhanging hit area. */
const ACTION =
  "max-sm:min-h-11 max-sm:min-w-11 aria-disabled:cursor-default aria-disabled:opacity-50";

const STORE_KINDS = externalIdKind.options
  .filter((kind) => kind !== GTIN_KIND)
  .map((kind) => ({
    value: kind,
    label: identifierKindPresentation[kind].label,
  }));

const textOf = z.string().catch("");
const storeEntrySchema = z
  .object({
    source: textOf,
    kind: textOf,
    externalId: textOf,
    url: textOf,
  })
  .catch({ source: "", kind: "", externalId: "", url: "" });
type StoreEntry = z.infer<typeof storeEntrySchema>;
/** Text a person typed but has not added; a suggested kind alone is nothing. */
const storeEntryPending = (entry: StoreEntry) =>
  [entry.source, entry.externalId, entry.url].some((value) => value.trim());

const savedLink = (value: CollectionRow): string | null => {
  const kind = externalIdKind.safeParse(value.kind);
  const url = textOf.parse(value.url);
  if (!kind.success) return null;
  if (value.source === "amazon" && kind.data === "asin")
    return canonicalExternalIdUrl({
      source: value.source,
      kind: kind.data,
      externalId: textOf.parse(value.externalId),
    });
  return URL.canParse(url) && /^https?:/u.test(url)
    ? storedExternalIdUrl({
        source: textOf.parse(value.source),
        kind: kind.data,
        url,
      })
    : null;
};

function IdentifierText({
  value,
  removed = false,
}: {
  value: CollectionRow;
  removed?: boolean;
}) {
  const { label, code } = describeIdentifier(value);
  const href = savedLink(value);
  const shown = removed ? <s>{code}</s> : code;
  return (
    <div className="min-w-0 flex-1 basis-40 text-xs">
      <div className="break-words text-muted-foreground">{label}</div>
      {href && !removed ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="font-mono text-sm break-all text-link tabular-nums hover:underline max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
        >
          {shown}
        </a>
      ) : (
        <span className="font-mono text-sm break-all tabular-nums">
          {shown}
        </span>
      )}
    </div>
  );
}

function StoreIdentifierFields({ form, path }: { form: Form; path: string }) {
  return (
    <div className="space-y-2 pointer-coarse:[&_[role=combobox]]:min-h-11">
      <UnifiedTextField
        form={form}
        name={`${path}.source`}
        label="Source"
        placeholder="e.g. oak-supply"
      />
      <OptionSelectField
        form={form}
        name={`${path}.kind`}
        label="Kind"
        options={STORE_KINDS}
      />
      <UnifiedTextField
        form={form}
        name={`${path}.externalId`}
        label="Identifier"
        placeholder="e.g. OS-229"
      />
      <UnifiedTextField
        form={form}
        name={`${path}.url`}
        label="Product page URL"
        placeholder="Optional"
        nullable
      />
    </div>
  );
}

type LookupState = {
  /** The entry field or the row that asked. */
  target: string;
  barcode: string;
  message: string;
  failed: boolean;
  image: { url: string; barcode: string } | null;
};

function useIdentifierLookup(
  form: Form,
  readBarcode: (target: string) => string | null,
) {
  const brands = useProductBrandIngress();
  const [pending, setPending] = useState<string | null>(null);
  const [state, setState] = useState<LookupState | null>(null);
  const active = useRef<{ target: string; barcode: string } | null>(null);

  // Retire results when an edit, removal or form reset changes the target.
  useEffect(() => {
    if (
      active.current &&
      readBarcode(active.current.target) !== active.current.barcode
    ) {
      active.current = null;
      setPending(null);
    }
    if (state && readBarcode(state.target) !== state.barcode) setState(null);
  }, [readBarcode, state]);
  useEffect(
    () => () => {
      active.current = null;
    },
    [],
  );

  const lookup = async (target: string, barcode: string) => {
    const request = { target, barcode };
    active.current = request;
    const isCurrent = () =>
      active.current === request && readBarcode(target) === barcode;
    setPending(target);
    setState(null);
    const settle = (
      message: string,
      failed = false,
      image: LookupState["image"] = null,
    ) => {
      if (isCurrent()) setState({ target, barcode, message, failed, image });
    };
    try {
      // Hold the autofill together until brand resolution finishes. The
      // shared lookup still reads the live draft, and a stale target cannot
      // start a brand resolution that may create a Vendor.
      const writes: Parameters<Form["setValue"]>[] = [];
      const answer = await applyBarcodeLookup({
        form: {
          ...form,
          setValue: (...write) => {
            writes.push(write);
          },
        },
        brands: {
          ...brands,
          resolve: async (name) => (isCurrent() ? brands.resolve(name) : null),
        },
        barcode,
        keepExisting: true,
      });
      if (!isCurrent()) return;
      if (!answer) {
        settle("No match found. Keep the barcode or try another number.");
        return;
      }
      const { result, brandError } = answer;
      const filled: string[] = [];
      for (const [key, value, options] of writes) {
        const values = form.getValues();
        if (key in values && (values[key] == null || values[key] === "")) {
          form.setValue(key, value, options);
          filled.push(key === "brandId" ? "brand" : key);
        }
      }
      settle(
        [
          `Found “${result.name}”.`,
          filled.length > 0
            ? `Filled ${filled.join(", ")}.`
            : "Existing values were kept.",
          brandError && `Brand was not filled: ${brandError}`,
        ]
          .filter(Boolean)
          .join(" "),
        brandError !== null,
        result.imageUrl ? { url: result.imageUrl, barcode } : null,
      );
    } catch (error) {
      settle(
        `Lookup failed. The number is still in your draft. ${getErrorMessage(error)}`,
        true,
      );
    } finally {
      if (active.current === request) {
        active.current = null;
        setPending(null);
      }
    }
  };
  return { lookup, pending, state };
}

function rowLookupBarcode(row: IdentifierRow) {
  if (!row.value || row.value.kind !== GTIN_KIND) return null;
  const code = textOf.parse(row.value.externalId);
  // The provider indexes the printed width of a stored GTIN-14.
  return code === row.baseline?.externalId ? displayGtin(code) : code;
}

export function UpcLookupPreviewImage({ src }: { src: string }) {
  return (
    <Image
      src={src}
      alt="Product from UPC lookup"
      width={64}
      height={64}
      displayWidth={64}
      className="rounded-chip border-0 bg-logo-plate object-contain outline-1 -outline-offset-1 outline-(--thumbnail-ring-color)"
    />
  );
}

/**
 * Product identifiers as two groups over one `externalIds` draft: barcodes,
 * which a provider can look up, and the store and maker codes. Each source and
 * kind has its own primary.
 */
export function ProductIdentifierEditor({
  form,
  name,
  creating,
  productName,
  brandName,
}: {
  form: Form;
  name: string;
  creating: boolean;
  productName: string | null;
  brandName: string | null | undefined;
}) {
  const baseId = useId();
  const rowsPath = `${name}.collectionEdit.rows`;
  // Unadded text lives beside the rows in the same draft, so a refresh of the
  // saved record keeps it. The draft's schema drops it before anything is sent.
  const barcodePath = `${name}.collectionEdit.entry.barcode`;
  const storePath = `${name}.collectionEdit.entry.store`;

  const raw: unknown = useWatch({ control: form.control, name });
  const barcodeEntry = textOf.parse(
    useWatch({ control: form.control, name: barcodePath }),
  );
  const storeEntry = storeEntrySchema.parse(
    useWatch({ control: form.control, name: storePath }),
  );
  const parsed = collectionEditSchema.safeParse(raw);
  const rows = parsed.success ? parsed.data.collectionEdit.rows : [];

  const readRows = () =>
    collectionEditSchema.safeParse(form.getValues(name)).data?.collectionEdit
      .rows ?? [];
  // Rows are one atomic value: recursive dirty tracking must not split saved
  // identities from a removal during a refresh.
  useController({
    control: form.control,
    name: rowsPath,
    rules: {
      validate: () => {
        const current = readRows();
        for (const row of current) {
          const problem = identifierProblem(current, row);
          if (problem) return problem.message;
        }
        if (textOf.parse(form.getValues(barcodePath)).trim())
          return "Add the typed barcode or clear it before saving.";
        if (
          storeEntryPending(storeEntrySchema.parse(form.getValues(storePath)))
        )
          return "Add the typed identifier or clear it before saving.";
        return true;
      },
    },
  });
  useDisplaysFieldError(form.control, name);
  const { errors } = useFormState({ control: form.control });
  const messageAt = (path: string) =>
    get<typeof errors, FormFieldError | undefined>(errors, path)?.message;
  const refused = messageAt(rowsPath);
  const error = messageAt(name) ?? refused;

  // An issue set on the collection has no registered control to clear it, and
  // a remaining form error blocks the next submit. Any correction retires it.
  const signature = JSON.stringify(raw);
  const retireErrors = useEffectEvent(() => {
    if (errors[name] || errors.barcode) form.clearErrors([name, "barcode"]);
  });
  useEffect(() => retireErrors(), [signature]);

  const [removed, setRemoved] = useState<ReadonlyMap<string, IdentifierRow>>(
    new Map(),
  );
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [announcement, setAnnouncement] = useState("");
  const [entryRefusal, setEntryRefusal] = useState<{
    text: string;
    message: string;
  } | null>(null);
  const [storeOpen, setStoreOpen] = useState(false);
  const {
    lookup,
    pending,
    state: found,
  } = useIdentifierLookup(form, (target) => {
    if (target === "entry") return textOf.parse(form.getValues(barcodePath));
    const row = readRows().find(({ localKey }) => localKey === target);
    return row ? rowLookupBarcode(row) : null;
  });

  // An action can replace the button that had focus; hand it to the successor.
  const nextFocus = useRef<string | null>(null);
  const idOf = (...parts: string[]) => [baseId, ...parts].join("-");
  useEffect(() => {
    if (nextFocus.current === null) return;
    const target = document.getElementById(nextFocus.current);
    nextFocus.current = null;
    (target instanceof HTMLFieldSetElement
      ? target.querySelector<HTMLElement>("input")
      : target
    )?.focus();
  });

  const commit = (next: IdentifierRow[], shouldDirty = true) => {
    setEntryRefusal(null);
    form.setValue(rowsPath, next, { shouldDirty });
    // The create input takes the primary GTIN as `barcode` (that is what asks
    // for the catalog cover), so the scalar mirrors this draft and is never
    // edited on its own.
    if (creating && "barcode" in form.getValues())
      form.setValue("barcode", primaryBarcode(next), { shouldDirty });
  };

  // A caller may seed a new Product with a scalar barcode: adopt it as a row.
  const adoptSeed = useEffectEvent(() => {
    if (!creating) return;
    const seeded = basisValueOf(form.getValues("barcode"));
    if (!seeded) return;
    const current = collectionEditSchema.safeParse(form.getValues(name));
    if (!current.success) return;
    const existing = current.data.collectionEdit.rows;
    if (existing.some((row) => row.value?.kind === GTIN_KIND)) return;
    // The person has edited nothing yet, so the form stays clean.
    commit([...existing, newIdentifierRow(barcodeValue(seeded))], false);
  });
  // Every render, because a form reset can restore the seed without changing any
  // value this component watched.
  useEffect(() => adoptSeed());

  if (!parsed.success)
    return <p role="alert">Load the saved external IDs before editing them.</p>;

  const touch = (key: string) => setTouched((keys) => new Set(keys).add(key));
  const patchRow = (key: string, patch: Partial<IdentifierRow>) =>
    commit(
      readRows().map((row) =>
        row.localKey === key ? { ...row, ...patch } : row,
      ),
    );
  const remove = (row: IdentifierRow) => {
    setRemoved((kept) => new Map(kept).set(row.localKey, row));
    patchRow(row.localKey, {
      value: null,
      primaryIntent: false,
      replacing: false,
    });
    nextFocus.current = idOf(row.localKey, "undo");
  };
  const undo = (row: IdentifierRow) => {
    commit(
      restoreRow(
        readRows(),
        removed.get(row.localKey) ?? { ...row, value: row.baseline },
      ),
    );
    nextFocus.current = idOf(row.localKey, "remove");
  };
  /** Adds a value, or brings back the removed saved row that already holds it. */
  const add = (value: CollectionRow) => {
    const current = readRows();
    const gone = removedMatch(current, value);
    if (gone) {
      commit(restoreRow(current, { ...gone, value: gone.baseline }));
      setAnnouncement("Identifier restored.");
      return null;
    }
    const row = newIdentifierRow(value);
    const problem = identifierProblem([...current, row], row);
    if (problem) return problem;
    commit([...current, row]);
    const { label, code } = describeIdentifier(value);
    setAnnouncement(`${label} ${code} added.`);
    return null;
  };

  const addBarcode = () => {
    const problem = add(barcodeValue(barcodeEntry));
    nextFocus.current = idOf("barcode");
    if (problem) {
      setEntryRefusal({ text: barcodeEntry, message: problem.message });
      return;
    }
    form.setValue(barcodePath, undefined, { shouldDirty: true });
  };
  const addStoreIdentifier = () => {
    const isBarcode = storeEntry.kind === GTIN_KIND;
    const problem = add(
      isBarcode
        ? barcodeValue(storeEntry.externalId)
        : {
            source: storeEntry.source.trim().toLowerCase(),
            kind: storeEntry.kind,
            externalId: storeEntry.externalId.trim(),
            url: storeEntry.url.trim() || null,
          },
    );
    if (problem) {
      form.setError(
        `${storePath}.${problem.field}`,
        { type: "client", message: problem.message },
        { shouldFocus: true },
      );
      return;
    }
    form.setValue(
      storePath,
      { source: "", kind: "", externalId: "", url: null },
      { shouldDirty: true },
    );
    form.setFocus(`${storePath}.source`);
  };
  /** Enter in an entry field adds it rather than submitting the whole record. */
  const onEnter = (action: () => void) => (event: KeyboardEvent) => {
    if (
      event.key !== "Enter" ||
      event.nativeEvent.isComposing ||
      !(event.target instanceof HTMLInputElement)
    )
      return;
    event.preventDefault();
    action();
  };

  const lookupButton = (target: string, barcode: string, label?: string) => (
    <Button
      type="button"
      size={label ? "sm" : "default"}
      variant={label ? "ghost" : "outline"}
      className={ACTION}
      aria-label={label}
      // Kept focusable while it runs, so the result is announced in place.
      aria-disabled={pending !== null || !barcode.trim()}
      onClick={() => {
        if (pending === null && barcode.trim()) void lookup(target, barcode);
      }}
    >
      {pending === target ? (
        <Spinner aria-hidden="true" />
      ) : (
        <SearchIcon aria-hidden="true" />
      )}
      Lookup
    </Button>
  );
  const lookupResult = (target: string, barcode: string) => (
    <output className="block text-xs break-words">
      {pending === target ? "Looking up…" : null}
      {found?.target === target && found.barcode === barcode ? (
        <>
          <span className={found.failed ? "text-destructive" : undefined}>
            {found.message}
          </span>
          {found.image ? (
            <span className="mt-1 flex items-center gap-2 text-muted-foreground">
              <UpcLookupPreviewImage src={found.image.url} />
              <span>
                {creating && primaryBarcode(rows) === found.image.barcode.trim()
                  ? "Image will be imported on save"
                  : "Provider image, for comparison only"}
              </span>
            </span>
          ) : null}
        </>
      ) : null}
    </output>
  );

  const renderRow = (row: IdentifierRow, index: number): ReactNode => {
    const key = row.localKey;
    const barcode = isBarcodeRow(row);
    if (row.value === null) {
      const gone = row.baseline ?? removed.get(key)?.value;
      if (!gone) return null;
      const { label, code } = describeIdentifier(gone);
      return (
        <li key={key} className="flex flex-wrap items-center gap-2 py-2">
          <IdentifierText value={gone} removed />
          <span className="text-xs text-muted-foreground">
            {row.baseline === null ? "Not added" : "Removed on save"}
          </span>
          <Button
            id={idOf(key, "undo")}
            type="button"
            size="sm"
            variant="ghost"
            className={ACTION}
            aria-label={`Undo removing ${label} ${code}`}
            onClick={() => undo(row)}
          >
            Undo
          </Button>
          {row.baseline?.isPrimary === true ? (
            <Description size="xs" className="basis-full">
              If others of this kind remain, the oldest becomes primary unless
              you choose one.
            </Description>
          ) : null}
        </li>
      );
    }
    const saved = row.baseline !== null;
    const problem = identifierProblem(rows, row);
    const shownProblem =
      problem && (refused !== undefined || touched.has(key)) ? problem : null;
    // A new row stays open until it can be saved.
    const editing = row.replacing || (!saved && problem !== null);
    const summary = row.baseline ?? row.value;
    const { label, code } = describeIdentifier(summary);
    const noun = `${label} ${code}`;
    const primary = isPrimaryRow(rows, row, creating);
    const codeText = textOf.parse(row.value.externalId);
    const lookupBarcode = rowLookupBarcode(row);
    const toggleEditing = () => {
      touch(key);
      if (!editing) patchRow(key, { replacing: true });
      else if (saved) patchRow(key, { replacing: false, value: row.baseline });
      else patchRow(key, { replacing: false });
      nextFocus.current =
        editing && (saved || problem === null)
          ? idOf(key, "edit")
          : idOf(key, "input");
    };
    return (
      <li key={key} className="space-y-1 py-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <IdentifierText value={summary} />
          <span className="text-xs text-muted-foreground">
            {primary ? "Primary" : "Secondary"}
            {saved && primary !== (row.baseline?.isPrimary === true)
              ? " on save"
              : null}
          </span>
          {lookupBarcode !== null
            ? lookupButton(key, lookupBarcode, `Lookup ${noun}`)
            : null}
        </div>
        {editing ? (
          <div className="space-y-1" onBlur={() => touch(key)}>
            {barcode ? (
              <FormFieldGroup
                label={saved ? "Replacement barcode" : "Barcode"}
                htmlFor={idOf(key, "input")}
                errorId={idOf(key, "error")}
                invalid={shownProblem !== null}
                error={
                  shownProblem
                    ? { type: "client", message: shownProblem.message }
                    : undefined
                }
              >
                <Input
                  id={idOf(key, "input")}
                  autoComplete="off"
                  value={codeText}
                  aria-invalid={shownProblem !== null}
                  aria-describedby={
                    shownProblem ? idOf(key, "error") : undefined
                  }
                  onChange={(event) =>
                    patchRow(key, {
                      value: { ...row.value, externalId: event.target.value },
                    })
                  }
                />
              </FormFieldGroup>
            ) : (
              <fieldset
                id={idOf(key, "input")}
                className="min-w-0"
                aria-label={saved ? `Replacement for ${noun}` : noun}
                aria-describedby={shownProblem ? idOf(key, "error") : undefined}
              >
                <StoreIdentifierFields
                  form={form}
                  path={`${rowsPath}.${index}.value`}
                />
                {shownProblem ? (
                  <p
                    id={idOf(key, "error")}
                    role="alert"
                    className="text-xs text-destructive"
                  >
                    {shownProblem.message}
                  </p>
                ) : null}
              </fieldset>
            )}
          </div>
        ) : null}
        <div className="-ml-2 flex flex-wrap items-center gap-1">
          <Button
            id={idOf(key, "edit")}
            type="button"
            size="sm"
            variant="ghost"
            className={ACTION}
            aria-label={
              saved
                ? `${editing ? "Cancel replacing" : "Replace"} ${noun}`
                : `${editing ? "Finish editing" : "Edit"} ${noun}`
            }
            onClick={toggleEditing}
          >
            {saved
              ? editing
                ? "Cancel replacement"
                : "Replace"
              : editing
                ? "Done"
                : "Edit"}
          </Button>
          {primary ? null : (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={ACTION}
              aria-label={`Make ${noun} primary`}
              onClick={() => {
                commit(makePrimary(readRows(), row, creating));
                setAnnouncement(`${noun} will be primary.`);
                nextFocus.current = idOf(key, "edit");
              }}
            >
              Make primary
            </Button>
          )}
          <Button
            id={idOf(key, "remove")}
            type="button"
            size="sm"
            variant="ghost"
            className={ACTION}
            aria-label={`Remove ${noun}`}
            onClick={() => remove(row)}
          >
            Remove
          </Button>
        </div>
        {lookupBarcode !== null ? lookupResult(key, lookupBarcode) : null}
      </li>
    );
  };
  const renderRows = (barcodes: boolean) => {
    const items = rows.flatMap((row, index) => {
      const shown =
        row.value === null && row.baseline === null
          ? (removed.get(row.localKey) ?? row)
          : row;
      return isBarcodeRow(shown) === barcodes ? [renderRow(row, index)] : [];
    });
    return items.some(Boolean) ? (
      <ul className="divide-y">{items}</ul>
    ) : (
      <Description size="xs">None added.</Description>
    );
  };

  const entryError =
    entryRefusal?.text === barcodeEntry
      ? entryRefusal.message
      : refused !== undefined && barcodeEntry.trim()
        ? "Add this barcode or clear it before saving."
        : undefined;
  const storePending = storeEntryPending(storeEntry);
  const storeRefused = refused !== undefined && storePending;
  return (
    <div className="min-w-0 space-y-4">
      {error ? (
        <p role="alert" className="text-xs break-words text-destructive">
          {error}
        </p>
      ) : null}
      <output className="sr-only">{announcement}</output>
      <fieldset className="min-w-0 space-y-2">
        <legend className="text-sm font-medium">Barcodes</legend>
        <FormFieldGroup
          label="Barcode or ISBN"
          htmlFor={idOf("barcode")}
          errorId={idOf("barcode", "error")}
          invalid={entryError !== undefined}
          error={
            entryError ? { type: "client", message: entryError } : undefined
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={idOf("barcode")}
              className="min-w-40 flex-1 basis-40"
              autoComplete="off"
              value={barcodeEntry}
              aria-invalid={entryError !== undefined}
              aria-describedby={
                entryError ? idOf("barcode", "error") : undefined
              }
              onChange={(event) => {
                setEntryRefusal(null);
                form.setValue(barcodePath, event.target.value || undefined, {
                  shouldDirty: true,
                });
              }}
              onKeyDown={onEnter(addBarcode)}
            />
            {lookupButton("entry", barcodeEntry)}
            <Button
              type="button"
              variant="outline"
              className={ACTION}
              onClick={addBarcode}
            >
              Add barcode
            </Button>
          </div>
        </FormFieldGroup>
        {lookupResult("entry", barcodeEntry)}
        {renderRows(true)}
      </fieldset>
      <fieldset className="min-w-0 space-y-2">
        <legend className="text-sm font-medium">Store and maker IDs</legend>
        {renderRows(false)}
        <Disclosure
          summary="Add store or maker ID"
          open={storeOpen || storeRefused}
          onOpenChange={setStoreOpen}
          // Its typed text is checked on Save, so it stays registered.
          keepMounted
        >
          {/* oxlint-disable jsx-a11y/no-noninteractive-element-interactions -- Enter bubbles from the fields inside, which would otherwise submit the whole record. */}
          <fieldset
            className="min-w-0 space-y-2"
            aria-label="New store or maker ID"
            onKeyDown={onEnter(addStoreIdentifier)}
          >
            <StoreIdentifierFields form={form} path={storePath} />
            {storeEntry.kind === GTIN_KIND ? (
              <Description size="xs">
                This is a barcode. It will be added under Barcodes.
              </Description>
            ) : (
              <ExternalIdKindSuggestion
                form={form}
                kindPath={`${storePath}.kind`}
                sourcePath={`${storePath}.source`}
                externalIdPath={`${storePath}.externalId`}
                urlPath={`${storePath}.url`}
                productName={productName}
                brandName={brandName}
              />
            )}
            {storeRefused ? (
              <p
                id={idOf("store", "error")}
                role="alert"
                className="text-xs text-destructive"
              >
                Add this identifier or clear it before saving.
              </p>
            ) : null}
            <Button
              type="button"
              variant="outline"
              className={ACTION}
              aria-describedby={
                storeRefused ? idOf("store", "error") : undefined
              }
              aria-invalid={storeRefused || undefined}
              onClick={addStoreIdentifier}
            >
              Add ID
            </Button>
          </fieldset>
          {/* oxlint-enable jsx-a11y/no-noninteractive-element-interactions */}
        </Disclosure>
      </fieldset>
    </div>
  );
}
