import { cn } from "cn";

import { copyShortcodes } from "~/lib/clipboard";
import { useCopiedFlag } from "~/lib/hooks/use-copied-flag";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";

/**
 * A shortcode, click-to-copy.
 *
 * The shortcode is the id every other surface speaks — MCP payloads, QR labels,
 * URLs — so wherever one is on screen it should hand itself over rather than be
 * retypeable-only. Not a `Button`: it sits inline in breadcrumb and metadata
 * type, and a button variant would fight that type. The caller's `className`
 * sets the tone and size of the surrounding line.
 */
export function CopyableShortcode({
  code,
  className,
  hoverIcon = false,
  title = "Copy shortcode",
}: {
  code: string;
  className?: string;
  /** Keep the clipboard icon hidden until hover and omit its SVG during SSR. */
  hoverIcon?: boolean;
  title?: string;
}) {
  const [copied, setCopied] = useCopiedFlag();
  const hydrated = useHydrated();
  const showIcon = !hoverIcon || hydrated || copied;

  return (
    <>
      <button
        type="button"
        title={title}
        className={cn(
          "inline-flex items-center gap-1 font-mono transition-colors hover:text-foreground focus-visible:text-foreground",
          hoverIcon &&
            "[&_svg]:hidden hover:[&_svg]:inline focus-visible:[&_svg]:inline",
          className,
        )}
        onClick={async () => {
          if (!(await copyShortcodes([code]))) return;
          setCopied(true);
        }}
      >
        {code}
        {showIcon &&
          (copied ? (
            <CheckIcon className="size-3" />
          ) : (
            <CopyIcon className="size-3 opacity-60" />
          ))}
      </button>
      <span aria-live="polite" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </>
  );
}
