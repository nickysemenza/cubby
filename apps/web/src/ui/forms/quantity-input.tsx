import { cn } from "cn";
import {
  type FC,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { wasm } from "~/lib/wasm";
import { Input } from "~/ui/primitives/input";

interface QuantityInputProps {
  /** The numeric quantity, or null when empty. */
  value: number | null;
  /** Called on blur/Enter with the parsed number, or null when cleared. */
  onChange: (value: number | null) => void;
  /** For callers that submit outside a native form. */
  onDraftErrorChange?: (message: string | null) => void;
  /** Fired after a successful commit when Enter is pressed (e.g. append a row). */
  onEnter?: () => void;
  className?: string;
  /** Forwarded to the input so a `<label htmlFor>` can associate with it. */
  id?: string;
  "aria-label"?: string;
  /** The field's own invalid state (e.g. a form error); a parse failure adds to it. */
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  placeholder?: string;
  disabled?: boolean;
  readOnly?: boolean;
  /** Fired after the blur commit, so a form can mark the field touched. */
  onBlur?: () => void;
}

const PARSE_HINT = "Enter a number or fraction like 1.5 or 1/2";

function parseDraft(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  try {
    return wasm.parse_quantity(trimmed);
  } catch {
    // SILENT: the input shows the correction hint and preserves the draft.
    return undefined;
  }
}

/**
 * A text quantity field that displays fractions and parses them back. The stored
 * value is a plain `number` (e.g. `0.333…`); this renders it as an editable ASCII
 * fraction (`1/3`, `1 1/2`) via {@link wasm.format_quantity} and parses `1/3` / `⅓`
 * / `1 1/2` / decimals back via {@link wasm.parse_quantity} on blur/Enter — so an
 * imported `1/3 cup` reads as `1/3`, not `0.333333333333`.
 *
 * Intentionally not coupled to react-hook-form: wrap it in a `Controller` (the
 * recipe editor) or drive it with `useState` (the design gallery). WASM is touched
 * when validating the draft and committing a value.
 */
export const QuantityInput: FC<QuantityInputProps> = ({
  value,
  onChange,
  onDraftErrorChange,
  onEnter,
  className,
  id,
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalid,
  "aria-describedby": ariaDescribedBy,
  placeholder,
  disabled,
  readOnly,
  onBlur,
}) => {
  const hintId = useId();
  const [text, setText] = useState(() =>
    value != null ? wasm.format_quantity(value) : "",
  );
  const [focused, setFocused] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const draftError = invalid && !disabled && !readOnly ? PARSE_HINT : null;
  const errorListener = useRef(onDraftErrorChange);
  useLayoutEffect(() => {
    errorListener.current = onDraftErrorChange;
  }, [onDraftErrorChange]);
  useLayoutEffect(() => {
    inputRef.current?.setCustomValidity(draftError ?? "");
    errorListener.current?.(draftError);
  }, [draftError]);

  // Resync from the external value when not actively editing and the last commit
  // parsed cleanly — so a re-parse that rewrites the form value reflows in, while a
  // typed-but-unparseable value is retained for the user to fix (see `commit`).
  useEffect(() => {
    if (!focused && !invalid) {
      setText(value != null ? wasm.format_quantity(value) : "");
    }
  }, [value, focused, invalid]);

  const commit = () => {
    const parsed = parseDraft(text);
    setInvalid(parsed === undefined);
    if (parsed === undefined) return false;
    setText(parsed === null ? "" : wasm.format_quantity(parsed));
    onChange(parsed);
    return true;
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !readOnly && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (commit()) onEnter?.();
    }
  };

  const describedBy =
    [ariaDescribedBy, draftError ? hintId : null].filter(Boolean).join(" ") ||
    undefined;

  return (
    <>
      <Input
        ref={inputRef}
        type="text"
        inputMode="text"
        id={id}
        aria-label={ariaLabel}
        aria-invalid={Boolean(draftError) || ariaInvalid || undefined}
        aria-describedby={describedBy}
        placeholder={placeholder}
        disabled={disabled}
        readOnly={readOnly}
        className={cn("text-end font-mono tabular-nums", className)}
        value={text}
        onFocus={() => setFocused(true)}
        onChange={(e) => {
          const next = e.currentTarget.value;
          setText(next);
          setInvalid(parseDraft(next) === undefined);
        }}
        onBlur={() => {
          setFocused(false);
          if (!readOnly) commit();
          onBlur?.();
        }}
        onKeyDown={handleKeyDown}
      />
      {draftError ? (
        // A full row of its own in the grid and flex rows QuantityInput sits in.
        <p
          id={hintId}
          className="col-span-full basis-full text-xs text-destructive"
        >
          {draftError}
        </p>
      ) : null}
    </>
  );
};
