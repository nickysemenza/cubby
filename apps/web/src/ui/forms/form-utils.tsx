import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { VariantProps } from "class-variance-authority";
import { cn } from "cn";
import {
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  Controller,
  type FieldValues,
  type FieldPathByValue,
  type FieldPathValue,
  FormProvider,
  type UseFormReturn,
} from "react-hook-form";
import { toast } from "sonner";

import { FLAGS } from "~/lib/flags";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { NumberInput } from "~/ui/forms/number-input";
import { QuantityInput } from "~/ui/forms/quantity-input";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Button, type buttonVariants } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Spinner } from "~/ui/primitives/spinner";
import { Textarea } from "~/ui/primitives/textarea";
import { Stack } from "~/ui/surfaces/stack";

import "~/ui/domain/ledger.css";
import { FormFieldGroup } from "./form-field-group";

// Build-time guard so the bundler eliminates the @hookform/devtools import (and
// its lodash dependency) from production builds. build:cf pins NODE_ENV=production
// so DEV is false there, but keep the __CF_WORKERS__ check as a belt-and-braces
// guard (same pattern as server/db.ts) — a dev-mode CF build must never ship
// the lodash-importing devtools, which break the Workers server build.
//
// At runtime the devtools are additionally gated behind the `formDevtools`
// developer flag (Settings → Developer), so they stay off by default in dev and
// the user opts in. The build-time constant must remain a separate gate so the
// lazy import is tree-shaken in prod regardless of the flag.
declare const __CF_WORKERS__: boolean | undefined;
const readCloudflareWorkersFlag = (): boolean | undefined => {
  try {
    return __CF_WORKERS__;
  } catch {
    return undefined;
  }
};
const FORM_DEVTOOLS_BUNDLED =
  import.meta.env.DEV && readCloudflareWorkersFlag() !== true;

const DevTool = FORM_DEVTOOLS_BUNDLED
  ? lazy(() =>
      import("@hookform/devtools").then((m) => ({ default: m.DevTool })),
    )
  : () => null;

function devToolControl<TFieldValues extends FieldValues>(
  control: UseFormReturn<TFieldValues>["control"],
) {
  // SAFETY: @hookform/devtools accepts the same control at runtime but
  // publishes an incompatible private generic surface.
  return control as never;
}

export function getSubmitButtonText(mode: "create" | "edit"): string {
  return mode === "create" ? "Create" : "Save";
}

// Active-tense label shown while a submit is in flight, so the pending state
// reads clearly (not just a static label with a spinner).
function getPendingButtonText(text: string): string {
  if (text === "Save") return "Saving…";
  if (text === "Create") return "Creating…";
  return `${text}…`;
}

/**
 * Submission-level feedback banner for a form — distinct from per-field
 * `FieldError`. Surfaces a server/mutation error (the `error` flows up from the
 * entity mutation hooks) in the same `destructive` Alert chrome used across the
 * app. A refusal can name several reasons at once — a lifecycle blocker per
 * edge — so a list is rendered in full rather than reduced to its first line.
 * Not exported standalone until a non-wrapper consumer needs it (keeps the
 * lint/knip unused-export gate clean).
 */
function FormStatusBanner({ error }: { error?: string | readonly string[] }) {
  const lines = isFormErrorMessage(error) ? [error] : (error ?? []);
  if (lines.length === 0) return null;
  return (
    <Alert variant="destructive" data-slot="form-status-banner">
      <AlertTitle>Couldn’t save</AlertTitle>
      <AlertDescription>
        {lines.length === 1 ? (
          lines[0]
        ) : (
          <ul className="space-y-1">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </AlertDescription>
    </Alert>
  );
}

type FormError = string | readonly string[] | undefined;
const isFormErrorMessage = (error: FormError): error is string =>
  typeof error === "string";

/**
 * Fire a success toast on the pending → settled transition (when no error
 * landed). Kept generic so any `FormWrapper`-based form can opt in by passing
 * `successMessage`; the edge-trigger on `isPending` avoids re-toasting on
 * unrelated re-renders.
 */
function useSubmitSuccessToast(
  isPending: boolean,
  error: string | readonly string[] | undefined,
  successMessage: string | undefined,
) {
  const wasPending = useRef(false);
  const failed = isFormErrorMessage(error) ? error.length > 0 : !!error?.length;
  useEffect(() => {
    if (wasPending.current && !isPending && !failed && successMessage) {
      toast.success(successMessage);
    }
    wasPending.current = isPending;
  }, [isPending, failed, successMessage]);
}

// Every footer reads `[Cancel] [Submit]`, right-aligned, in DOM and visual
// order alike; phones stack the same order full-width.
const FORM_FOOTER_CLASS = {
  sticky:
    "sticky bottom-[calc(var(--app-chrome-bottom)+0.5rem)] z-20 flex items-center gap-2 rounded-sheet border border-border bg-sheet px-2 py-2 shadow-overlay md:bottom-4",
  dialog:
    "flex shrink-0 flex-col gap-2 border-t bg-sheet px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:flex-row sm:justify-end sm:pb-3",
  inline: "flex flex-col gap-2 sm:flex-row sm:justify-end",
} as const;

const FOCUSABLE_SELECTOR =
  'input:not([type="hidden"]), textarea, select, button, [role="combobox"], [tabindex]:not([tabindex="-1"])';

/** The first invalid control in the form, or the focusable inside an invalid wrapper. */
function firstInvalidControl(form: HTMLElement): HTMLElement | null {
  const invalid = form.querySelector<HTMLElement>('[aria-invalid="true"]');
  if (!invalid) return null;
  if (invalid.matches(FOCUSABLE_SELECTOR)) return invalid;
  return invalid.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? invalid;
}

/** Leaf errors in an RHF `FieldErrors` tree (nested objects and field arrays). */
function countFieldErrors(errors: unknown): number {
  if (!errors || typeof errors !== "object") return 0;
  if ("type" in errors && typeof errors.type === "string") return 1;
  return Object.values(errors).reduce<number>(
    (total, nested) => total + countFieldErrors(nested),
    0,
  );
}

function invalidSubmitMessage(count: number): string {
  if (count === 1) return "1 field needs attention before you can save.";
  if (count > 1) return `${count} fields need attention before you can save.`;
  return "Some fields need attention before you can save.";
}

function formFooterClassName(
  stickyFooter: boolean,
  footerMode: "inline" | "dialog",
) {
  return stickyFooter
    ? FORM_FOOTER_CLASS.sticky
    : FORM_FOOTER_CLASS[footerMode];
}

/**
 * The sticky bar's live tally stays in the form when its actions live in an overlay.
 */
function FormTallyLine({
  stickyFooter,
  footerStart,
}: {
  stickyFooter: boolean;
  footerStart: ReactNode;
}) {
  if (!stickyFooter || !footerStart) return null;
  return <div className="text-xs text-muted-foreground">{footerStart}</div>;
}

// Form wrapper component with common layout and buttons
export function FormWrapper<TFieldValues extends FieldValues = FieldValues>({
  form,
  id,
  hideActions = false,
  onSubmittingChange,
  onSubmit,
  error,
  isPending,
  onCancel,
  submitButtonText,
  submitButtonVariant = "default",
  children,
  stickyFooter = false,
  footerMode = "inline",
  footerStart,
  successMessage,
  fieldLayout,
}: {
  form: UseFormReturn<TFieldValues>;
  id?: string;
  hideActions?: boolean;
  /** Includes resolver validation and all awaited completion work. */
  onSubmittingChange?: (pending: boolean) => void;
  onSubmit: (values: TFieldValues) => void;
  error?: string | readonly string[];
  isPending: boolean;
  onCancel?: () => void;
  submitButtonText: string;
  submitButtonVariant?: VariantProps<typeof buttonVariants>["variant"];
  children: ReactNode;
  /** Float the actions in a chunky bar that stays in reach on long forms. */
  stickyFooter?: boolean;
  /** Dialog layout: fields scroll while actions remain fixed in the dialog shell. */
  footerMode?: "inline" | "dialog";
  /** Left slot of the sticky bar (e.g. a live tally). Sticky mode only. */
  footerStart?: ReactNode;
  /**
   * Toast shown once a submit settles successfully (pending → done, no error).
   * Omit to keep the form silent on success (e.g. when the caller toasts).
   */
  successMessage?: string;
  /** `"ledger"` puts labels in a quiet left column beside their controls
   * (`ledger.css`); dialog forms only. Stacked by default. */
  fieldLayout?: "ledger";
}) {
  // Compile-time opt-in via the `formDevtools` flag. The panel only mounts
  // when the devtools are bundled (dev) AND the flag is on (see flags.ts).
  const formDevtoolsEnabled = FLAGS.formDevtools;

  const localFormId = useId();
  const formId = id ?? localFormId;
  const submitting = useRef(false);
  const [submitError, setSubmitError] = useState<string>();
  const effectiveError = Array.from(
    new Set(
      [
        ...(typeof error === "string" ? [error] : (error ?? [])),
        ...(submitError ? [submitError] : []),
      ].filter(Boolean),
    ),
  );
  useSubmitSuccessToast(isPending, effectiveError, successMessage);
  const submitText = isPending
    ? getPendingButtonText(submitButtonText)
    : submitButtonText;

  return (
    <FormProvider {...form}>
      {FORM_DEVTOOLS_BUNDLED && formDevtoolsEnabled ? (
        <Suspense>
          <DevTool control={devToolControl(form.control)} />
        </Suspense>
      ) : null}
      <Stack
        as="form"
        id={formId}
        gap={footerMode === "dialog" ? null : "sm"}
        className={cn(footerMode === "dialog" && "min-h-0 flex-1")}
        onSubmit={(e: React.FormEvent<HTMLElement>) => {
          // https://github.com/orgs/react-hook-form/discussions/7038#discussioncomment-11376398
          e.stopPropagation();
          e.preventDefault();
          // Pass an invalid handler so failed validation isn't swallowed silently
          // (react-hook-form otherwise no-ops the submit). Custom inputs don't all
          // receive RHF's auto-focus, so scroll the first invalid field into view.
          const formElement = e.currentTarget;
          if (submitting.current || isPending) return;
          submitting.current = true;
          onSubmittingChange?.(true);
          setSubmitError(undefined);
          void form
            .handleSubmit(onSubmit, (errors) => {
              toast.error(invalidSubmitMessage(countFieldErrors(errors)));
              // aria-invalid lands with the next render.
              requestAnimationFrame(() => {
                const target = firstInvalidControl(formElement);
                target?.scrollIntoView({ block: "center", behavior: "auto" });
                target?.focus({ preventScroll: true });
              });
            })(e)
            .catch((failure: unknown) => {
              setSubmitError(getErrorMessage(failure));
            })
            .finally(() => {
              submitting.current = false;
              onSubmittingChange?.(false);
            });
        }}
      >
        {footerMode === "dialog" ? (
          <div
            data-slot="dialog-form-body"
            data-field-layout={fieldLayout}
            className={cn(
              "min-h-0 flex-1 space-y-1.5 overflow-y-auto overscroll-contain px-3 pt-1 pb-3",
              "[&_[data-slot=section-heading]_h4]:text-(length:--text-2xs) [&_[data-slot=section-heading]_h4]:font-semibold [&_[data-slot=section-heading]_h4]:tracking-[0.06em] [&_[data-slot=section-heading]_h4]:text-muted-foreground [&_[data-slot=section-heading]_h4]:uppercase",
            )}
          >
            {children}
            <FormStatusBanner error={effectiveError} />
          </div>
        ) : (
          <>
            {children}
            <FormStatusBanner error={effectiveError} />
          </>
        )}

        {hideActions ? (
          <FormTallyLine
            stickyFooter={stickyFooter}
            footerStart={footerStart}
          />
        ) : (
          <div
            data-slot={
              footerMode === "dialog" ? "dialog-form-footer" : "form-footer"
            }
            className={formFooterClassName(stickyFooter, footerMode)}
          >
            {stickyFooter && footerStart && (
              <div className="min-w-0 flex-1">{footerStart}</div>
            )}
            <div
              className={cn(
                stickyFooter ? "flex shrink-0 items-center gap-2" : "contents",
              )}
            >
              <Button
                type="button"
                variant={stickyFooter ? "ghost" : "outline"}
                onClick={onCancel}
                disabled={isPending}
                className={cn(
                  "max-sm:h-11",
                  !stickyFooter && "w-full sm:w-auto",
                )}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={isPending}
                variant={submitButtonVariant}
                className={cn(
                  "max-sm:h-11",
                  !stickyFooter && "w-full sm:w-auto",
                )}
              >
                {isPending && <Spinner size="sm" aria-hidden="true" />}
                {submitText}
              </Button>
            </div>
          </div>
        )}
      </Stack>
    </FormProvider>
  );
}

/**
 * The one textarea field primitive. `nullable` maps an emptied box to `null`;
 * `description` and `rows` tune the surrounding group and box.
 */
export function TextareaField<TFieldValues extends FieldValues = FieldValues>({
  form,
  name,
  label,
  placeholder,
  description,
  rows = 3,
  nullable = false,
}: {
  form: UseFormReturn<TFieldValues>;
  name: FieldPathByValue<TFieldValues, string | null | undefined>;
  label: string;
  placeholder?: string;
  description?: ReactNode;
  rows?: number;
  nullable?: boolean;
}) {
  return (
    <Controller
      control={form.control}
      name={name}
      render={({ field, fieldState }) => (
        <FormFieldGroup
          label={label}
          description={description}
          invalid={fieldState.invalid}
          error={fieldState.error}
        >
          {({ controlId, describedBy }) => (
            <Textarea
              {...field}
              id={controlId}
              value={field.value ?? ""}
              placeholder={placeholder}
              className="min-h-0 px-2 py-1"
              rows={rows}
              onChange={(event) =>
                field.onChange(
                  event.target.value === "" && nullable
                    ? null
                    : event.target.value,
                )
              }
              aria-invalid={fieldState.invalid}
              aria-describedby={describedBy}
            />
          )}
        </FormFieldGroup>
      )}
    />
  );
}

/**
 * A plain "YYYY-MM-DD" calendar-date field (task due date, expense date,
 * project start/end date) — backed by the shared `DatePickerInput`, which
 * speaks the same "YYYY-MM-DD" string end to end.
 */
export function PlainDateField<TFieldValues extends FieldValues = FieldValues>({
  form,
  name,
  label,
  description,
  clearable = true,
  clearLabel = "Clear date",
  clearDisabledReason,
  namedClear = false,
  showClearAction = true,
}: {
  form: UseFormReturn<TFieldValues>;
  name: FieldPathByValue<TFieldValues, string | null | undefined>;
  label: string;
  description?: ReactNode;
  clearable?: boolean;
  clearLabel?: string;
  clearDisabledReason?: string | undefined;
  /** The clear action records a domain state ("Date unknown") worth its own
   * labeled button; a plain clear is the picker's own ×. */
  namedClear?: boolean;
  showClearAction?: boolean;
}) {
  return (
    <Controller
      control={form.control}
      name={name}
      render={({ field, fieldState }) => (
        <FormFieldGroup
          label={label}
          description={description}
          invalid={fieldState.invalid}
          error={fieldState.error}
        >
          {({ controlId, describedBy }) => (
            <Stack gap="xs">
              <DatePickerInput
                id={controlId}
                name={name}
                value={field.value ?? null}
                onChange={(v) => field.onChange(v)}
                onBlur={field.onBlur}
                clearable={clearable}
                required={!clearable}
                aria-label={label}
                aria-invalid={fieldState.invalid}
                aria-describedby={describedBy}
              />
              {clearable && showClearAction && namedClear ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="self-start"
                  onClick={() => field.onChange(null)}
                >
                  {clearLabel}
                </Button>
              ) : showClearAction && clearDisabledReason ? (
                <span className="text-xs text-muted-foreground">
                  {clearDisabledReason}
                </span>
              ) : null}
            </Stack>
          )}
        </FormFieldGroup>
      )}
    />
  );
}

// Helper for handling nullable numeric fields with number input type
export function NullableNumericField<
  TFieldValues extends FieldValues = FieldValues,
>({
  form,
  name,
  label,
  placeholder,
  step = "1",
  prefix,
  fraction = false,
}: {
  form: UseFormReturn<TFieldValues>;
  name: FieldPathByValue<TFieldValues, number | null | undefined>;
  label: string;
  placeholder: string;
  step?: string;
  /** A currency symbol or unit drawn inside the field's frame. */
  prefix?: string;
  /**
   * Render the fraction-aware {@link QuantityInput} instead of a raw number
   * input, so "1 1/2" parses/displays correctly. Use for measure amounts; leave
   * off for counts, IDs, and currency (where fraction formatting is wrong).
   */
  fraction?: boolean;
}) {
  return (
    <Controller
      control={form.control}
      name={name}
      // SAFETY: this nullable field's unknown value is null; RHF's generic
      // path lookup cannot carry that constraint into its defaultValue type.
      defaultValue={null as FieldPathValue<TFieldValues, typeof name>}
      render={({ field, fieldState }) => (
        <FormFieldGroup
          label={label}
          invalid={fieldState.invalid}
          error={fieldState.error}
        >
          {({ controlId, describedBy }) =>
            fraction ? (
              <QuantityInput
                id={controlId}
                placeholder={placeholder}
                value={field.value ?? null}
                onChange={(value) => field.onChange(value)}
                onBlur={field.onBlur}
                aria-invalid={fieldState.invalid}
                aria-describedby={describedBy}
              />
            ) : (
              <NumberInput
                id={controlId}
                name={field.name}
                ref={field.ref}
                onBlur={field.onBlur}
                step={step === "any" ? "any" : Number(step)}
                placeholder={placeholder}
                startAdornment={prefix}
                value={field.value ?? null}
                onValueChange={field.onChange}
                aria-invalid={fieldState.invalid}
                aria-describedby={describedBy}
              />
            )
          }
        </FormFieldGroup>
      )}
    />
  );
}

// Generic function to build an update object based on changed fields
export function buildUpdateObject<
  T extends object,
  K extends keyof T,
  F extends Pick<T, K>,
>(entity: T, formValues: F, fields: readonly K[]): Partial<T> {
  const updates: Partial<T> = {};

  fields.forEach((field) => {
    const entityValue = entity[field];
    const formValue = formValues[field];
    if (JSON.stringify(entityValue) !== JSON.stringify(formValue)) {
      Object.assign(updates, { [field]: formValue });
    }
  });

  return updates;
}

// Helper to build a common form layout with two fields side by side
export function SideBySideFields({
  children,
  className,
  narrowFirst = false,
}: {
  children: ReactNode;
  className?: string;
  /**
   * Pin the first field to a tight fixed width (for short numeric inputs like a
   * quantity) and let the second field take the remaining space, instead of the
   * default 50/50 split. Used by the compact qty/unit rows.
   */
  narrowFirst?: boolean;
}): ReactNode {
  return (
    <div
      data-slot="side-by-side-fields"
      className={cn("flex flex-col gap-2 sm:flex-row", className)}
    >
      <div
        className={
          narrowFirst ? "min-w-0 sm:w-20 sm:shrink-0" : "min-w-0 flex-1"
        }
      >
        {Array.isArray(children) ? children[0] : children}
      </div>
      <div className="min-w-0 flex-1">
        {Array.isArray(children) && children.length > 1 ? children[1] : null}
      </div>
    </div>
  );
}

// Unified text field component that combines nullable and required functionality
export function UnifiedTextField<
  TFieldValues extends FieldValues = FieldValues,
>({
  form,
  name,
  label,
  hideLabel,
  description,
  placeholder,
  nullable = false,
  getIcon,
  focusOnMount = false,
  suggestion,
}: {
  form: UseFormReturn<TFieldValues>;
  name: FieldPathByValue<TFieldValues, string | null | undefined>;
  label: string;
  hideLabel?: boolean;
  description?: ReactNode;
  placeholder: string;
  nullable?: boolean;
  getIcon?: (value: string | null) => ReactNode;
  /** Focus this field on mount — e.g. a quick-add dialog's name field. */
  focusOnMount?: boolean;
  /** Rendered under the input — an entity field's AI suggestion slot. */
  suggestion?: ReactNode;
}) {
  return (
    <Controller
      control={form.control}
      name={name}
      render={({ field, fieldState }) => {
        const value = field.value ?? "";
        const icon = getIcon ? getIcon(field.value ?? null) : null;
        return (
          <FormFieldGroup
            label={label}
            hideLabel={hideLabel}
            description={description}
            invalid={fieldState.invalid}
            error={fieldState.error}
          >
            {({ controlId, describedBy }) => (
              <>
                <div className="relative">
                  {/* oxlint-disable jsx-a11y/no-autofocus -- Quick-add dialogs intentionally focus their primary field when requested. */}
                  <Input
                    placeholder={placeholder}
                    {...field}
                    id={controlId}
                    value={value}
                    onChange={(e) => {
                      const v = e.target.value;
                      field.onChange(nullable ? (v === "" ? null : v) : v);
                    }}
                    className={
                      icon
                        ? "pe-10" /* tight: clears absolute icon */
                        : undefined
                    }
                    aria-invalid={fieldState.invalid}
                    aria-describedby={describedBy}
                    autoFocus={focusOnMount}
                  />
                  {/* oxlint-enable jsx-a11y/no-autofocus */}
                  {icon && (
                    <span className="absolute inset-y-0 end-3 flex items-center">
                      {icon}
                    </span>
                  )}
                </div>
                {suggestion}
              </>
            )}
          </FormFieldGroup>
        );
      }}
    />
  );
}
