import { cn } from "cn";
import {
  type CSSProperties,
  type FC,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { type Control, Controller, type FieldValues } from "react-hook-form";

import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { RemoveButton } from "~/ui/forms/remove-button";
import { AddIcon } from "~/ui/icons/add.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

export interface ChipsInputProps {
  id?: string;
  value: string[] | null;
  onChange: (values: string[]) => void;
  onBlur?: () => void;
  inputRef?: (input: HTMLInputElement | null) => void;
  className?: string;
  placeholder?: string;
  commitOnBlur?: boolean;
  disabled?: boolean;
  "aria-label"?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  /** Focus the text input on mount. Opt-in — used by the inline cell editor so
   * it opens ready to type; the recipe form leaves it off. */
  focusOnMount?: boolean;
  /** Seed the text input with an initial value (type-to-edit: the character
   * that opened the editor starts a NEW chip; existing chips are kept). */
  initialInputValue?: string;
  /** Enter with an EMPTY input (Enter otherwise adds a chip). Opt-in — the
   * inline cell editor commits on it (type tag → Enter chips it → Enter
   * again saves); the recipe form leaves Enter-on-empty a no-op. */
  onEmptyEnter?: () => void;
  /** Transform raw typed/pasted text before adding. Default: trim only — pass
   * e.g. `(s) => s.trim().toLowerCase()` for a case-normalized vocabulary
   * (recipe tags). Return "" to reject the input (no-op). */
  normalize?: (raw: string) => string;
  /** Custom chip visuals (icon/color/etc). Default: plain text. The remove
   * ("x") button is always rendered by the base component. */
  renderChip?: (value: string) => ReactNode;
  /** Per-chip inline style (e.g. recipe tag prefix border/tint colors, which
   * are computed at runtime — not expressible as a static className). */
  chipStyle?: (value: string) => CSSProperties | undefined;
  /** Why a chip deserves a second look (a tag restating a sibling field), or
   * undefined. A flagged chip takes the warning tone and glyph across its whole
   * body, shows the reason on hover, and gives it to assistive tech as its remove
   * button's description, so the flag is never color alone. */
  chipWarning?: (value: string) => string | undefined;
  /**
   * Suggestions to show below the input while typing, recomputed from the
   * current input value on every keystroke. The base component filters out
   * values already added. Omit entirely for no suggestions dropdown.
   */
  getSuggestions?: (inputValue: string) => string[];
  /** Custom suggestion row visuals. Default: plain text. */
  renderSuggestion?: (suggestion: string) => ReactNode;
  /**
   * Handle a suggestion click. Default: add it as a chip. Return `true` to
   * mark it fully handled (skip the default add) — e.g. a prefix suggestion
   * that fills the input instead of adding a chip outright.
   */
  onSuggestionClick?: (
    suggestion: string,
    helpers: {
      setInputValue: (v: string) => void;
    },
  ) => boolean | undefined;
}

const defaultNormalize = (raw: string) => raw.trim();

/**
 * Theme-agnostic chips (tag-pills) input: type + Enter/comma/button to add, x
 * to remove, optional filtered suggestions listbox. Owns state, keyboard
 * (Arrow keys walk suggestions, Enter picks, Escape closes), and
 * outside-click behavior; visuals (chip content, suggestion rows) and the
 * suggestion corpus are fully injectable so themed wrappers (recipe's
 * prefix-colored `TagInput`) and plain ones (project `locations`) share one
 * implementation. See `recipe-form/tag-input.tsx` for the themed wrapper.
 */
export const ChipsInput: FC<ChipsInputProps> = ({
  id,
  value,
  onChange,
  onBlur,
  inputRef: forwardedInputRef,
  className,
  placeholder = "Add value...",
  commitOnBlur,
  disabled,
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalid,
  "aria-describedby": ariaDescribedBy,
  focusOnMount,
  initialInputValue,
  onEmptyEnter,
  normalize = defaultNormalize,
  renderChip,
  chipStyle,
  chipWarning,
  getSuggestions,
  renderSuggestion,
  onSuggestionClick,
}) => {
  const tags = value ?? [];
  const [inputValue, setInputValue] = useState(initialInputValue ?? "");
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const setInputRef = useCallback(
    (input: HTMLInputElement | null) => {
      inputRef.current = input;
      forwardedInputRef?.(input);
    },
    [forwardedInputRef],
  );
  const containerRef = useRef<HTMLElement>(null);
  const listboxId = useId();
  const optionId = (index: number) => `${listboxId}-option-${index}`;

  useEffect(() => {
    if (focusOnMount) inputRef.current?.focus();
  }, [focusOnMount]);

  const hasSuggestions = getSuggestions !== undefined;
  useEffect(() => {
    if (!hasSuggestions || disabled) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (
        containerRef.current &&
        (!(event.target instanceof Node) ||
          !containerRef.current.contains(event.target))
      ) {
        setShowSuggestions(false);
        setActiveIndex(-1);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [hasSuggestions, disabled]);

  const suggestions = (getSuggestions?.(inputValue) ?? []).filter(
    (s) => !tags.includes(s),
  );
  const listOpen = showSuggestions && suggestions.length > 0 && !disabled;
  const activeSuggestion = listOpen ? suggestions[activeIndex] : undefined;

  useEffect(() => {
    if (activeIndex < 0) return;
    document
      .getElementById(`${listboxId}-option-${activeIndex}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, listboxId]);

  const closeSuggestions = () => {
    setShowSuggestions(false);
    setActiveIndex(-1);
  };

  const addTags = (raws: readonly string[]) => {
    const next = [...tags];
    for (const raw of raws) {
      const normalized = normalize(raw);
      if (normalized && !next.includes(normalized)) next.push(normalized);
    }
    if (next.length !== tags.length) onChange(next);
  };

  const addTag = (raw: string) => {
    addTags([raw]);
    setInputValue("");
    closeSuggestions();
    inputRef.current?.focus();
  };

  const chooseSuggestion = (suggestion: string) => {
    const handled = onSuggestionClick?.(suggestion, {
      setInputValue: (v) => {
        setInputValue(v);
        setActiveIndex(-1);
        inputRef.current?.focus();
      },
    });
    if (!handled) addTag(suggestion);
  };

  const removeTag = (index: number) => {
    onChange(tags.filter((_, i) => i !== index));
    // Focus the chip that slid into this slot, else the one before, else the input.
    const remaining = tags.length - 1;
    requestAnimationFrame(() => {
      const removeButtons =
        containerRef.current?.querySelectorAll<HTMLElement>(
          "[data-chip-remove]",
        );
      const target =
        remaining > 0 ? removeButtons?.[Math.min(index, remaining - 1)] : null;
      (target ?? inputRef.current)?.focus();
    });
  };

  const handleInputChange = (raw: string) => {
    // A typed or pasted comma commits everything before it as chips.
    if (raw.includes(",")) {
      const parts = raw.split(",");
      const rest = parts.pop() ?? "";
      addTags(parts);
      setInputValue(rest.trimStart());
    } else {
      setInputValue(raw);
    }
    setShowSuggestions(true);
    setActiveIndex(-1);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (commitOnBlur && e.key === "Escape" && inputValue.trim() && !listOpen) {
      e.preventDefault();
      e.stopPropagation();
      addTag(inputValue);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (suggestions.length === 0) return;
      e.preventDefault();
      setShowSuggestions(true);
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((current) =>
        current < 0 && step < 0
          ? suggestions.length - 1
          : (current + step + suggestions.length) % suggestions.length,
      );
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (activeSuggestion !== undefined) chooseSuggestion(activeSuggestion);
      else if (inputValue.trim()) addTag(inputValue);
      else onEmptyEnter?.();
    } else if (e.key === "Backspace" && !inputValue && tags.length > 0) {
      removeTag(tags.length - 1);
    } else if (e.key === "Escape" && listOpen) {
      // Close the list only; a surrounding dialog keeps its own Escape.
      e.preventDefault();
      e.stopPropagation();
      closeSuggestions();
    } else if (e.key === "Tab") {
      closeSuggestions();
    }
  };

  return (
    <Stack
      ref={containerRef}
      gap="sm"
      className={className}
      onBlur={(event) => {
        if (containerRef.current?.contains(event.relatedTarget)) return;
        if (commitOnBlur && inputValue.trim()) {
          addTags([inputValue]);
          setInputValue("");
        }
        closeSuggestions();
        onBlur?.();
      }}
    >
      {tags.length > 0 && (
        <Row wrap gap="xs">
          {tags.map((tag, index) => {
            const warning = chipWarning?.(tag);
            const labelId = `${listboxId}-chip-${index}`;
            const warningId = `${listboxId}-warning-${index}`;
            return (
              <Badge
                key={tag}
                variant={warning ? "warning" : "outline"}
                title={warning}
                className={cn(
                  // Free-form user-entered chips — opt out of the mono-uppercase stamp.
                  "gap-1 pe-0.5 font-sans font-normal tracking-normal normal-case",
                  "max-w-full has-[[data-entity-pill]]:h-auto has-[[data-entity-pill]]:border-transparent has-[[data-entity-pill]]:bg-transparent has-[[data-entity-pill]]:p-0",
                  warning && "border-warning/60",
                )}
                style={chipStyle?.(tag)}
              >
                {warning ? (
                  <WarningIcon aria-hidden className="size-3" />
                ) : null}
                <span id={labelId} className="min-w-0">
                  {renderChip ? renderChip(tag) : tag}
                </span>
                {warning ? (
                  <span id={warningId} className="sr-only">
                    {warning}
                  </span>
                ) : null}
                <RemoveButton
                  type="button"
                  data-chip-remove=""
                  id={`${listboxId}-remove-${index}`}
                  aria-label="Remove"
                  aria-labelledby={`${listboxId}-remove-${index} ${labelId}`}
                  aria-describedby={warning ? warningId : undefined}
                  disabled={disabled}
                  onClick={() => removeTag(index)}
                  // Drawn at 16px so it fits the 22px chip; `::after` grows the
                  // hit target to 24px on desktop and 44px on phones.
                  mobileSize="compact"
                  className="relative size-4 rounded-chip after:absolute after:-inset-1 hover:bg-well max-md:after:-inset-3.5 [&_svg]:size-2.5"
                />
              </Badge>
            );
          })}
        </Row>
      )}

      <div className="relative">
        <Row gap="sm">
          <Input
            id={id}
            ref={setInputRef}
            value={inputValue}
            disabled={disabled}
            onChange={(e) => handleInputChange(e.target.value)}
            onFocus={() => setShowSuggestions(true)}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            aria-label={ariaLabel}
            aria-invalid={ariaInvalid || undefined}
            aria-describedby={ariaDescribedBy}
            {...(getSuggestions
              ? {
                  role: "combobox",
                  "aria-autocomplete": "list" as const,
                  "aria-expanded": listOpen,
                  "aria-controls": listboxId,
                  "aria-activedescendant":
                    activeSuggestion !== undefined
                      ? optionId(activeIndex)
                      : undefined,
                }
              : {})}
            className="flex-1"
          />
          <Button
            type="button"
            aria-label="Add value"
            variant="outline"
            size="icon"
            onClick={() => inputValue.trim() && addTag(inputValue)}
            disabled={disabled || !inputValue.trim()}
          >
            <AddIcon aria-hidden className="size-4" />
          </Button>
        </Row>

        {getSuggestions ? (
          /* oxlint-disable jsx-a11y/prefer-tag-over-role, jsx-a11y/interactive-supports-focus, jsx-a11y/click-events-have-key-events -- ARIA combobox pattern: focus stays in the input, which drives the options through aria-activedescendant; native <select>/<datalist> cannot render custom rows. */
          <div
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel ? `${ariaLabel} suggestions` : "Suggestions"}
            hidden={!listOpen}
            className="absolute z-50 mt-1 max-h-60 w-full overflow-y-auto overscroll-contain rounded-sheet border border-border bg-sheet p-1 shadow-overlay"
          >
            {listOpen
              ? suggestions.map((suggestion, index) => (
                  <div
                    id={optionId(index)}
                    key={suggestion}
                    role="option"
                    aria-selected={index === activeIndex}
                    // Keep focus in the input so typing and arrows continue.
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => chooseSuggestion(suggestion)}
                    className="flex w-full cursor-default items-center gap-2 rounded-control px-2 py-1.5 text-start text-sm aria-selected:bg-menu-focus"
                  >
                    {renderSuggestion ? (
                      renderSuggestion(suggestion)
                    ) : (
                      <span>{suggestion}</span>
                    )}
                  </div>
                ))
              : null}
          </div>
        ) : /* oxlint-enable jsx-a11y/prefer-tag-over-role, jsx-a11y/interactive-supports-focus, jsx-a11y/click-events-have-key-events */
        null}
      </div>
    </Stack>
  );
};

/**
 * React Hook Form field wrapper around `ChipsInput` for plain `string[]`
 * columns such as `aliases`.
 */
export function AliasesField<TFieldValues extends FieldValues>({
  form,
  name = "aliases",
  placeholder = name === "aliases" ? "Alias name" : undefined,
  title = "Aliases",
  renderChip,
  commitOnBlur,
}: {
  form: { control: Control<TFieldValues> };
  /** Form path holding the `string[]`. Defaults to `aliases`. */
  name?: string;
  placeholder?: string;
  title?: string;
  commitOnBlur?: boolean;
  renderChip?: ChipsInputProps["renderChip"];
}) {
  return (
    <Controller
      control={form.control}
      // SAFETY: the path is a caller-supplied `name`, so React Hook Form
      // cannot verify it against TFieldValues here.
      name={name as Parameters<typeof Controller<TFieldValues>>[0]["name"]}
      render={({ field, fieldState }) => (
        <FormFieldGroup
          label={title}
          invalid={fieldState.invalid}
          error={fieldState.error}
        >
          {({ controlId, describedBy }) => (
            <ChipsInput
              renderChip={renderChip}
              commitOnBlur={commitOnBlur}
              id={controlId}
              aria-invalid={fieldState.invalid}
              aria-describedby={describedBy}
              value={Array.isArray(field.value) ? field.value : []}
              onChange={field.onChange}
              onBlur={field.onBlur}
              inputRef={field.ref}
              placeholder={placeholder}
            />
          )}
        </FormFieldGroup>
      )}
    />
  );
}
