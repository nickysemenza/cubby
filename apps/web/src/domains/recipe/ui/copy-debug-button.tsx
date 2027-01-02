import { copyTextWithToast } from "~/lib/clipboard";
import { useCopiedFlag } from "~/lib/hooks/use-copied-flag";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { Button } from "~/ui/primitives/button";

/**
 * Shared shell for the "copy as debug" buttons that drop facts into a Claude
 * session on the `ingredient-parser` repo. Owns the copied-state, toast, and
 * icon-swap; callers supply the payload via `getText` (a thunk, so it's only
 * built on click). See {@link CopyJsonButton} for the JSON convenience wrapper,
 * and `CopyCorpusButton` / `CopyRecipeParseButton` for the text-report ones.
 */
export function CopyDebugButton({
  getText,
  label,
  toastLabel,
  title,
}: {
  getText: () => string;
  /** Button text; omit for an icon-only button. */
  label?: string;
  toastLabel: string;
  title: string;
}) {
  const [copied, setCopied] = useCopiedFlag();

  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="px-1 text-xs text-muted-foreground hover:text-foreground"
      title={title}
      aria-label={label ? undefined : copied ? toastLabel : title}
      onClick={async (e) => {
        e.stopPropagation();
        if (!(await copyTextWithToast(getText(), toastLabel))) return;
        setCopied(true);
      }}
    >
      {copied ? (
        <CheckIcon className="size-3" aria-hidden />
      ) : (
        <CopyIcon className="size-3" aria-hidden />
      )}
      {label}
    </Button>
  );
}

/** Copy any value as pretty JSON — e.g. the `ImportRecipe` extraction fixture. */
export function CopyJsonButton({
  value,
  title,
  label = "copy json",
  toastLabel = "Copied JSON",
}: {
  value: unknown;
  title: string;
  label?: string;
  toastLabel?: string;
}) {
  return (
    <CopyDebugButton
      getText={() => JSON.stringify(value, null, 2)}
      label={label}
      toastLabel={toastLabel}
      title={title}
    />
  );
}
