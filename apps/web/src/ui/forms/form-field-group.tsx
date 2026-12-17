import { createContext, type ReactNode, useContext, useId } from "react";
import type { FieldError as RHFFieldError } from "react-hook-form";

import { Field, FieldError, FieldLabel } from "~/ui/primitives/field";

/** The ids `FormFieldGroup` wires between its label, control, and messages. */
export type FormFieldIds = {
  /** Put on the control so the label's `htmlFor` names it. */
  controlId: string;
  descriptionId: string;
  errorId: string;
  /** The control's `aria-describedby`: the description and error when shown. */
  describedBy: string | undefined;
  invalid: boolean;
};

/**
 * A muted, decorative glyph the next `FormFieldGroup` label leads with (an
 * entity field's attribute icon). Only the nearest group draws it; nested
 * groups inside its control do not inherit it.
 */
export const FormFieldLabelIcon = createContext<ReactNode>(null);

/**
 * Standardized labeled-field block: `<Field>` wrapper + optional `<FieldLabel>`,
 * the input `children`, an optional muted description, and the field error.
 *
 * This is the single source of truth for the repeated
 * `<Field data-invalid>… <FieldLabel>… {error && <FieldError/>}` shape used by
 * the field helpers in `form-utils.tsx`. Render your control as `children` and
 * let this own the surrounding chrome so labels, descriptions, invalid styling,
 * and error rendering stay consistent across every form.
 *
 * The group owns its ids: pass `children` as a function to receive
 * `{ controlId, describedBy, … }` and spread them on the control, or pass
 * `htmlFor` / `descriptionId` / `errorId` to use ids you already have.
 */
export function FormFieldGroup({
  htmlFor,
  label,
  hideLabel,
  required,
  description,
  error,
  invalid,
  descriptionId: descriptionIdProp,
  errorId: errorIdProp,
  children,
}: {
  /** `id` of the control, wired to the label via `htmlFor`. */
  htmlFor?: string;
  /** Field label. Omit for an unlabeled control (e.g. a bare combobox). */
  label?: string;
  /** Preserve the accessible name when a surrounding grid supplies visible headings. */
  hideLabel?: boolean;
  /** Mark the label as required. The control still owns `required`. */
  required?: boolean;
  /** Muted helper text rendered between the control and the error. */
  description?: ReactNode;
  /** The field's error (from RHF `fieldState.error`), rendered if present. */
  error?: RHFFieldError;
  /** Drives the `data-invalid` / `aria` invalid styling on the group. */
  invalid?: boolean;
  descriptionId?: string;
  errorId?: string;
  children: ReactNode | ((ids: FormFieldIds) => ReactNode);
}) {
  const labelIcon = useContext(FormFieldLabelIcon);
  const autoId = useId();
  const controlId = htmlFor ?? `${autoId}-control`;
  const descriptionId = descriptionIdProp ?? `${autoId}-description`;
  const errorId = errorIdProp ?? `${autoId}-error`;
  const showsError = Boolean(error?.message);
  const ids: FormFieldIds = {
    controlId,
    descriptionId,
    errorId,
    describedBy:
      [description ? descriptionId : null, showsError ? errorId : null]
        .filter(Boolean)
        .join(" ") || undefined,
    invalid: Boolean(invalid),
  };
  return (
    <Field data-invalid={invalid}>
      {label && (
        <FieldLabel
          // A static child carries its own id; only the render prop gets ours.
          htmlFor={typeof children === "function" ? controlId : htmlFor}
          className={hideLabel ? "sr-only" : undefined}
        >
          {labelIcon ? (
            <span
              aria-hidden="true"
              data-slot="field-label-icon"
              className="-me-0.5 inline-flex items-center text-muted-foreground"
            >
              {labelIcon}
            </span>
          ) : null}
          {label}
          {required ? (
            <>
              <span aria-hidden className="text-muted-foreground">
                *
              </span>
              <span className="sr-only">(required)</span>
            </>
          ) : null}
        </FieldLabel>
      )}
      <FormFieldLabelIcon value={null}>
        {typeof children === "function" ? children(ids) : children}
      </FormFieldLabelIcon>
      {description && (
        <p id={descriptionId} className="text-xs text-muted-foreground">
          {description}
        </p>
      )}
      {error && (
        <FieldError id={errorId} className="text-xs" errors={[error]} />
      )}
    </Field>
  );
}
