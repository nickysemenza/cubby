import {
  locationShortcode,
  productShortcode,
} from "@cubby/schemas/identifiers";
import type { SearchableEntity } from "@cubby/schemas/search";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  inventoryCaptureRequest,
  mealCaptureRequest,
  taskCaptureRequest,
} from "~/entity/editing/editor-requests";
import type { EntityEditDialogRequest } from "~/entity/editing/entity-edit-dialog";
import { EntityIcon } from "~/entity/entities";
import { lexicalSearch } from "~/integrations/tanstack-query/generated/domains/lexicalSearch.gen";
import { householdLocalDate } from "~/lib/household-date";
import { CommandGroup, CommandItem } from "~/ui/primitives/command";

import {
  QUICK_ADD_EXAMPLES,
  type QuickAddDraft,
  type SlashCommand,
} from "./quick-add";

/** Drafts that open an entity editor; the rest steer the palette itself. */
type EditorDraft = Exclude<
  QuickAddDraft,
  { verb: "where" } | { verb: "recount" } | { verb: "receipt" }
>;

const RESOLVE_DEBOUNCE_MS = 150;

interface ResolvedRecord {
  id: string;
  title: string;
}

/** `undefined` while the lookup runs; `null` when nothing matches. */
type Resolution = ResolvedRecord | null | undefined;

/** The top lexical match for a name, read through the palette's search. */
function useTopMatch(term: string | null, entityKind: SearchableEntity) {
  const currentTerm = term?.trim() ?? "";
  const [query] = useDebouncedValue(currentTerm, {
    wait: RESOLVE_DEBOUNCE_MS,
  });
  const enabled = query.length > 0;
  const result = useQuery({
    ...lexicalSearch.grouped.queryOptions({
      query: enabled ? query : "inactive-quick-add",
      entityKinds: [entityKind],
      limit: 1,
    }),
    enabled,
    staleTime: 30_000,
  });
  if (!currentTerm) return null;
  if (query !== currentTerm || result.isPending) return undefined;
  const primary = result.data?.groups[0]?.primary;
  return primary && primary.entityKind === entityKind
    ? { id: primary.id, title: primary.title }
    : null;
}

function useQuickAddResolution(draft: QuickAddDraft) {
  const productTerm =
    draft.verb === "add"
      ? draft.thing
      : draft.verb === "buy"
        ? draft.item
        : null;
  const placeTerm = draft.verb === "add" ? draft.place : null;
  return {
    product: useTopMatch(productTerm, "product"),
    location: useTopMatch(placeTerm, "location"),
  };
}

const capitalize = (text: string) =>
  text.charAt(0).toLocaleUpperCase() + text.slice(1);

function parseResolvedShortcodes(resolution: {
  product: Resolution;
  location: Resolution;
}) {
  const product = productShortcode.safeParse(resolution.product?.id);
  const location = locationShortcode.safeParse(resolution.location?.id);
  return {
    productId: product.success ? product.data : undefined,
    locationId: location.success ? location.data : undefined,
  };
}

/**
 * The existing editor request a draft opens. Only fields the parser or the
 * lookup resolved are seeded; the editor validates everything else, and the
 * member confirms the write there.
 */
function quickAddRequest(
  draft: EditorDraft,
  resolution: { product: Resolution; location: Resolution },
  parsed = parseResolvedShortcodes(resolution),
): EntityEditDialogRequest {
  switch (draft.verb) {
    case "add":
      return inventoryCaptureRequest({
        productId: parsed.productId,
        locationId: parsed.locationId,
        amount: draft.amount,
      });
    case "buy":
      // The shopping list is derived from planned meals; a one-off purchase
      // is a Task about the Product.
      return taskCaptureRequest({
        name: `Buy ${resolution.product?.title ?? draft.item}`,
        subjectProductId: parsed.productId,
      });
    case "log":
      return mealCaptureRequest({
        date: householdLocalDate(),
        name: draft.text,
        mealType: draft.mealType ?? undefined,
      });
    case "task":
      return taskCaptureRequest({ name: capitalize(draft.title) });
  }
}

function ResolvedValue({
  value,
  term,
  noun,
}: {
  value: Resolution;
  term: string;
  noun: string;
}) {
  if (value === undefined)
    return <span className="text-muted-foreground">Looking up “{term}”…</span>;
  if (value === null)
    return (
      <span className="text-muted-foreground">
        No {noun} matches “{term}”; pick one in the editor
      </span>
    );
  return <span>{value.title}</span>;
}

function draftRows(
  draft: EditorDraft,
  resolution: { product: Resolution; location: Resolution },
): { label: string; value: ReactNode }[] {
  switch (draft.verb) {
    case "add":
      return [
        {
          label: "Product",
          value: (
            <ResolvedValue
              value={resolution.product}
              term={draft.thing}
              noun="product"
            />
          ),
        },
        {
          label: "Amount",
          value: `${draft.amount.value} ${draft.amount.unit}`,
        },
        {
          label: "Place",
          value: draft.place ? (
            <ResolvedValue
              value={resolution.location}
              term={draft.place}
              noun="place"
            />
          ) : (
            <span className="text-muted-foreground">
              Type → and a place, or pick one in the editor
            </span>
          ),
        },
      ];
    case "buy":
      return [
        {
          label: "Product",
          value: (
            <ResolvedValue
              value={resolution.product}
              term={draft.item}
              noun="product"
            />
          ),
        },
        {
          label: "Stock",
          value: (
            <span className="text-muted-foreground">
              Not touched. Buying is not receiving.
            </span>
          ),
        },
      ];
    case "log":
      return [
        {
          label: "Meal",
          value: draft.mealType ? capitalize(draft.mealType) : "Meal",
        },
        { label: "Food", value: draft.text },
        { label: "Date", value: "Today" },
      ];
    case "task":
      return [{ label: "Title", value: capitalize(draft.title) }];
  }
}

const DRAFT_ENTITY = {
  add: "inventory",
  buy: "task",
  log: "meal",
  task: "task",
} as const;

const DRAFT_KIND = {
  add: "Inventory",
  buy: "Task",
  log: "Meal",
  task: "Task",
} as const;

/**
 * The palette's quick-add draft: what the verb will create, with resolved
 * records shown, ahead of ordinary search. Selecting it opens the existing
 * editor; `where's` narrows the palette to Inventory instead.
 */
export function QuickAddDraftGroup({
  draft,
  onOpenEditor,
  onFindWhere,
  onDropReceipt,
  onNavigate,
}: {
  draft: QuickAddDraft;
  onOpenEditor: (request: EntityEditDialogRequest) => void;
  onFindWhere: (term: string) => void;
  onDropReceipt: () => void;
  onNavigate?: () => void;
}) {
  const resolution = useQuickAddResolution(draft);
  if (draft.verb === "receipt")
    return (
      <CommandGroup heading="Receipt">
        <CommandItem value="quick-add receipt" onSelect={onDropReceipt}>
          <EntityIcon entity="purchase" className="size-4" />
          <span>Drop a receipt photo</span>
          <span className="ml-auto text-xs text-muted-foreground">
            Opens the photo inbox · import itemizes it
          </span>
        </CommandItem>
      </CommandGroup>
    );
  if (draft.verb === "recount" || draft.verb === "where") {
    const isRecount = draft.verb === "recount";
    return (
      <CommandGroup heading={isRecount ? "Recount" : "Where"}>
        <CommandItem
          value={`quick-add ${draft.verb} ${draft.term}`}
          onSelect={() => onFindWhere(draft.term)}
        >
          <EntityIcon entity="inventory" className="size-4" />
          <span>
            {isRecount ? (
              <>
                Recount <b className="font-medium">{draft.term}</b>
              </>
            ) : (
              <>
                Find where <b className="font-medium">{draft.term}</b> is
              </>
            )}
          </span>
          <span className="ml-auto text-xs text-muted-foreground">
            {isRecount
              ? "Searches Inventory · Space peeks to recount"
              : "Searches Inventory"}
          </span>
        </CommandItem>
      </CommandGroup>
    );
  }
  const pending =
    resolution.product === undefined || resolution.location === undefined;
  const parsed = parseResolvedShortcodes(resolution);
  const resolvedProduct = parsed.productId ? resolution.product : null;
  const resolvedLocation = parsed.locationId ? resolution.location : null;
  return (
    <CommandGroup heading="Quick add · draft">
      <CommandItem
        value={`quick-add ${draft.verb}`}
        disabled={pending}
        onSelect={() =>
          onOpenEditor(quickAddRequest(draft, resolution, parsed))
        }
        className="flex-col items-stretch gap-1.5 py-2"
      >
        <span className="flex items-center gap-2">
          <EntityIcon entity={DRAFT_ENTITY[draft.verb]} className="size-4" />
          <span className="font-medium">New {DRAFT_KIND[draft.verb]}</span>
          <span className="ml-auto text-xs text-muted-foreground">
            ↵ opens the editor · nothing is saved until you confirm
          </span>
        </span>
        <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-3 gap-y-0.5 ps-6 text-xs">
          {draftRows(draft, resolution).map((row) => (
            <div key={row.label} className="contents">
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd className="min-w-0 truncate">{row.value}</dd>
            </div>
          ))}
        </dl>
      </CommandItem>
      {resolvedProduct || resolvedLocation ? (
        <div
          className="flex flex-wrap items-center gap-2 px-8 pt-1 pb-1.5 text-xs text-muted-foreground"
          onClickCapture={(event) => {
            if (
              event.target instanceof HTMLElement &&
              event.target.closest("a")
            ) {
              onNavigate?.();
            }
          }}
        >
          <span>Matched:</span>
          {resolvedProduct ? (
            <EntityRefLink
              entity="product"
              id={resolvedProduct.id}
              name={resolvedProduct.title}
            />
          ) : null}
          {resolvedLocation ? (
            <EntityRefLink
              entity="location"
              id={resolvedLocation.id}
              name={resolvedLocation.title}
            />
          ) : null}
        </div>
      ) : null}
    </CommandGroup>
  );
}

/**
 * Slash-command discovery: `/` lists every composer command and a partial
 * `/re` narrows them. Selecting one fills the command so the member types its
 * argument next.
 */
export function SlashCommandGroup({
  commands,
  onFill,
}: {
  commands: readonly SlashCommand[];
  onFill: (text: string) => void;
}) {
  if (commands.length === 0) return null;
  return (
    <CommandGroup heading="Commands">
      {commands.map((entry) => (
        <CommandItem
          key={entry.command}
          value={`slash ${entry.command}`}
          onSelect={() =>
            onFill(
              entry.command === "receipt" ? "/receipt" : `/${entry.command} `,
            )
          }
        >
          <span className="font-mono text-sm text-foreground-strong">
            /{entry.command}
          </span>
          <span className="text-sm text-foreground-secondary">
            {entry.label}
          </span>
          <span className="ml-auto font-mono text-xs text-muted-foreground">
            {entry.example}
          </span>
        </CommandItem>
      ))}
    </CommandGroup>
  );
}

/** The empty palette's verb examples; selecting one fills the input. */
export function QuickAddExamples({
  onFill,
}: {
  onFill: (text: string) => void;
}) {
  return (
    <CommandGroup heading="Quick add · type / for commands">
      {QUICK_ADD_EXAMPLES.map((example) => (
        <CommandItem
          key={example.verb}
          value={`quick-add example ${example.verb}`}
          onSelect={() => onFill(example.text)}
        >
          <span className="font-mono text-xs">{example.text}</span>
          <span className="ml-auto text-xs text-muted-foreground">
            {example.label}
          </span>
        </CommandItem>
      ))}
    </CommandGroup>
  );
}
