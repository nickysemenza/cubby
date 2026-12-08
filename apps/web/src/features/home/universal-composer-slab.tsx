import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import {
  mealCaptureRequest,
  taskCaptureRequest,
} from "~/entity/editing/editor-requests";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import { useOpenSearch } from "~/features/shell/shell-commands";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";

type Command = "/meal" | "/recount" | "/receipt" | "/task";

const COMMANDS: {
  command: Command;
  glyph: string;
  label: string;
  hint: string;
}[] = [
  {
    command: "/meal",
    glyph: "🍜",
    label: "Log meal",
    hint: "Opens a new meal for today, named from your text",
  },
  {
    command: "/recount",
    glyph: "⚖️",
    label: "Pantry",
    hint: "Opens Inventory, filtered by your text, to recount stock",
  },
  {
    command: "/receipt",
    glyph: "🧾",
    label: "Receipt",
    hint: "Opens photo upload for a receipt",
  },
  {
    command: "/task",
    glyph: "✓",
    label: "Task",
    hint: "Opens a new task, named from your text",
  },
];

/** `/meal Chicken ramen` → `{ command: "/meal", rest: "Chicken ramen" }`. */
function parseCommand(text: string): { command: Command | null; rest: string } {
  const trimmed = text.trim();
  const match = /^(\/[a-z]+)\b\s*(.*)$/isu.exec(trimmed);
  const command = COMMANDS.find(
    (entry) => entry.command === match?.[1]?.toLowerCase(),
  )?.command;
  return command
    ? { command, rest: match?.[2]?.trim() ?? "" }
    : { command: null, rest: trimmed };
}

function isTypingTarget(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
  );
}

/**
 * Today's docked `/command` slab. Every command dispatches into a flow Cubby
 * already has — a seeded meal or task capture dialog, Inventory filtered for a
 * recount, photo upload for a receipt, or Search — and nothing here answers
 * on its own. `/` focuses it from anywhere on Today; ⌘K stays the global menu.
 */
export function UniversalComposerSlab({ today }: { today: string }) {
  const navigate = useNavigate();
  const openSearch = useOpenSearch();
  const inputRef = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const [text, setText] = useState("");
  const [dialog, setDialog] = useState<{
    kind: "meal" | "task";
    name: string;
  } | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isTypingTarget(event.target)
      )
        return;
      event.preventDefault();
      inputRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const run = (command: Command | null, rest: string) => {
    switch (command) {
      case "/meal":
      case "/task":
        setDialog({ kind: command === "/meal" ? "meal" : "task", name: rest });
        break;
      case "/recount":
        void navigate({
          to: "/inventory",
          search: rest ? { searchQuery: rest } : {},
        });
        break;
      case "/receipt":
        void navigate({ to: "/images", search: { upload: true } });
        break;
      default:
        if (rest) void navigate({ to: "/search", search: { q: rest } });
        else openSearch?.();
    }
    setText("");
  };

  const chip = (command: Command | null) => {
    const parsed = parseCommand(text);
    // A chip runs on plain text already typed; otherwise it starts the command.
    if (parsed.command === null && parsed.rest) {
      run(command, parsed.rest);
      return;
    }
    if (command === null || command === "/receipt") {
      run(command, parsed.rest);
      return;
    }
    setText(`${command} `);
    inputRef.current?.focus();
  };

  return (
    <section
      aria-label="Command composer"
      className="sunroom-sheet flex flex-col gap-2 p-2.5"
    >
      <form
        className="flex min-w-0 items-center gap-2 rounded-well border border-border bg-well px-2.5 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30"
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = parseCommand(text);
          run(parsed.command, parsed.rest);
        }}
      >
        <span aria-hidden="true" className="text-sm text-muted-foreground">
          ✦
        </span>
        <input
          ref={inputRef}
          value={text}
          onChange={(event) => setText(event.target.value)}
          aria-label="Command or search"
          aria-describedby={hintId}
          aria-keyshortcuts="/"
          autoComplete="off"
          spellCheck={false}
          placeholder="Log a meal, recount the pantry, drop a receipt, or search… type /"
          className="h-10 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
        />
        <Button type="submit" size="sm" disabled={!text.trim() && !openSearch}>
          Run <span aria-hidden="true">↵</span>
        </Button>
      </form>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {COMMANDS.map((entry) => (
          <ComposerChip
            key={entry.command}
            title={entry.hint}
            active={text.trim().toLowerCase().startsWith(entry.command)}
            onClick={() => chip(entry.command)}
          >
            <span aria-hidden="true">{entry.glyph}</span>
            <code className="font-mono text-foreground-strong">
              {entry.command}
            </code>
            {entry.label}
          </ComposerChip>
        ))}
        <ComposerChip
          title="Search everything for your text, or open the command menu"
          onClick={() => chip(null)}
        >
          <MagnifyingGlassIcon aria-hidden="true" className="size-3" />
          Search
        </ComposerChip>
        <span
          id={hintId}
          className="ml-auto hidden items-center gap-1 text-2xs text-muted-foreground sm:inline-flex"
        >
          <Kbd>/</Kbd> here · <Kbd>⌘K</Kbd> anywhere
        </span>
      </div>
      {dialog?.kind === "meal" ? (
        <EntityEditDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          request={mealCaptureRequest({
            date: today,
            ...(dialog.name ? { name: dialog.name } : {}),
          })}
        />
      ) : null}
      {dialog?.kind === "task" ? (
        <EntityEditDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          request={taskCaptureRequest(
            dialog.name ? { name: dialog.name } : undefined,
          )}
        />
      ) : null}
    </section>
  );
}

function ComposerChip({
  title,
  active = false,
  onClick,
  children,
}: {
  title: string;
  active?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-full border border-border bg-card px-2.5 text-xs text-foreground-secondary hover:border-hairline-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:h-9",
        active && "border-foreground-strong text-foreground-strong",
      )}
    >
      {children}
    </button>
  );
}
