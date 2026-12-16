import { CommandGroup, CommandItem } from "~/ui/primitives/command";

export function PaletteSearchNotice({
  title,
  error,
  reason,
  detail,
  onRetry,
}: {
  title: string;
  error: unknown;
  status?: "ready" | "unavailable";
  reason?: string;
  detail?: string;
  onRetry: () => void;
}) {
  const message = error instanceof Error ? error.message : detail;
  return (
    <CommandGroup
      heading={`${title} unavailable${reason ? ` (${reason})` : ""}`}
    >
      {message ? (
        <p className="px-2 text-xs text-muted-foreground">{message}</p>
      ) : null}
      <CommandItem value={`retry:${title}`} onSelect={onRetry}>
        Retry {title}
      </CommandItem>
    </CommandGroup>
  );
}
