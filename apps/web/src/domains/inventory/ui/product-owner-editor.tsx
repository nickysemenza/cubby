import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  ProductOwnerPlan,
  ProductOwnerUndo,
} from "@cubby/schemas/inventory-ownership";
import { useMutation, useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { type ReactNode, useId, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { FieldEditorProps } from "~/entity/plugin-types";
import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { formatCurrency } from "~/lib/number-format";
import { tryFormatAmount } from "~/lib/quantity-presentation-core";
import { EditIcon } from "~/ui/icons/edit.gen";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";

import { PersonChoices, usePeople } from "./person-choices";

/** Household is stock with no person on it, so it has no party of its own. */
const HOUSEHOLD = "household";
type Choice = LedgerPartyShortcode | typeof HOUSEHOLD;
interface Owner {
  id: Choice;
  name: string;
}

function OwnerMark({ owner }: { owner: Owner }) {
  return owner.id === HOUSEHOLD ? (
    <span>Household</span>
  ) : (
    <EntityRefLink entity="ledgerParty" id={owner.id} name={owner.name} />
  );
}

/** Where the pick will be recorded, or why it cannot be. */
function destination(plan: ProductOwnerPlan, pick: Owner, keepSpend: boolean) {
  const line = plan.purchaseLine;
  const lineTakesPick =
    line !== null &&
    pick.id !== HOUSEHOLD &&
    (line.beneficiary === null || line.beneficiary.id === pick.id);
  if (lineTakesPick && !(keepSpend && plan.entries.length > 0))
    return { writeTo: "purchaseLine" as const, line, canKeepSpend: true };
  if (plan.entries.length === 0) return null;
  return { writeTo: "stock" as const, line, canKeepSpend: lineTakesPick };
}

function OwnerForm({
  productId,
  onSaved,
}: {
  productId: string;
  onSaved: (owner: Owner | null) => void;
}) {
  const id = parseShortcodeFor("product", productId);
  const plan = useQuery({
    ...inventory.productOwnerPlan.queryOptions({ productId: id }),
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const { query: parties, people } = usePeople();
  const [picked, setPicked] = useState<Owner | null>(null);
  const keepSpendId = useId();
  const [keepSpend, setKeepSpend] = useState(false);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const undo = useMutation(inventory.undoProductOwner.mutationOptions());
  const save = useMutation(inventory.setProductOwner.mutationOptions());

  if (plan.isError || parties.isError)
    return (
      <QueryError query={plan.isError ? plan : parties} title="the owners" />
    );
  if (!plan.data || !parties.data)
    return <LoadingLine label="Loading people…" />;

  const current = plan.data;
  const options: Owner[] = [...people, { id: HOUSEHOLD, name: "Household" }];
  const target = picked ? destination(current, picked, keepSpend) : null;
  const chosen = current.entries.filter((entry) => !left.has(entry.id));

  const restore = (receipt: ProductOwnerUndo) =>
    void undo.mutateAsync(receipt).then(
      ({ message }) => {
        onSaved(null);
        toast.success(message);
      },
      (error) => showErrorToast(error, "Couldn’t undo the owner"),
    );
  const submit = () => {
    if (
      !picked ||
      !target ||
      save.isPending ||
      plan.isFetching ||
      (target.writeTo === "stock" && !chosen.length)
    )
      return;
    void save
      .mutateAsync({
        productId: id,
        ownerId: picked.id === HOUSEHOLD ? null : picked.id,
        writeTo: target.writeTo,
        ...(target.writeTo === "stock" && left.size > 0
          ? { entryIds: chosen.map((entry) => entry.id) }
          : {}),
        fingerprint: current.fingerprint,
      })
      .then(
        ({ message, undo: receipt }) => {
          // A partial change leaves several owners, which the record names.
          onSaved(target.writeTo === "stock" && left.size > 0 ? null : picked);
          toast.success(
            message,
            receipt
              ? { action: { label: "Undo", onClick: () => restore(receipt) } }
              : undefined,
          );
        },
        (error) => {
          showErrorToast(error, "Couldn’t set the owner");
          setPicked(null);
          void plan.refetch();
        },
      );
  };

  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        // The popover renders inside the page's React tree, not its DOM.
        event.stopPropagation();
        submit();
      }}
    >
      <PersonChoices<Choice>
        legend="Owner"
        options={options}
        value={picked?.id}
        onPick={setPicked}
        avatarFor={(option) => option !== HOUSEHOLD}
      />
      {picked && target?.canKeepSpend && current.entries.length > 0 ? (
        <label htmlFor={keepSpendId} className="flex items-start gap-2 text-sm">
          <Checkbox
            id={keepSpendId}
            checked={keepSpend}
            onCheckedChange={setKeepSpend}
            className="mt-0.5"
          />
          <span>It changed hands later, so leave the purchase alone</span>
        </label>
      ) : null}
      {picked && target?.writeTo === "stock" && current.entries.length > 1 ? (
        <fieldset className="grid gap-1.5 text-sm">
          <legend className="mb-1 text-muted-foreground">
            Which ones? {chosen.length} of {current.entries.length}
          </legend>
          {current.entries.map((entry) => (
            <label key={entry.id} className="flex items-start gap-2">
              <Checkbox
                checked={!left.has(entry.id)}
                onCheckedChange={(next) =>
                  setLeft((held) => {
                    const following = new Set(held);
                    if (next) following.delete(entry.id);
                    else following.add(entry.id);
                    return following;
                  })
                }
                className="mt-0.5"
              />
              <span className="min-w-0">
                {tryFormatAmount(entry.amount)} in{" "}
                <EntityRefLink
                  entity="location"
                  id={entry.locationId}
                  name={entry.locationName}
                />
                {entry.owner ? (
                  <span className="text-muted-foreground">
                    {" "}
                    · {entry.owner.name}
                  </span>
                ) : null}
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <p
        aria-live="polite"
        className={cn(
          "text-xs leading-5 text-pretty text-muted-foreground",
          !picked && "sr-only",
        )}
      >
        {picked ? (
          <Consequence plan={current} pick={picked} target={target} />
        ) : null}
      </p>
      <Button
        type="submit"
        size="sm"
        disabled={
          !target ||
          plan.isFetching ||
          save.isPending ||
          (target.writeTo === "stock" && chosen.length === 0)
        }
      >
        {save.isPending
          ? "Saving…"
          : picked
            ? `Set owner to ${picked.name}`
            : "Set owner"}
      </Button>
    </form>
  );
}

function Consequence({
  plan,
  pick,
  target,
}: {
  plan: ProductOwnerPlan;
  pick: Owner;
  target: ReturnType<typeof destination>;
}): ReactNode {
  const line = plan.purchaseLine;
  if (!target)
    return pick.id === HOUSEHOLD
      ? "Add this to a place first. Household is recorded on the stock."
      : `${plan.purchaseLineReason ?? "The purchase counts toward someone else."} Add this to a place first, then set its owner.`;
  if (target.writeTo === "purchaseLine")
    return (
      <>
        <EntityRefLink
          entity="expense"
          id={target.line.expenseId}
          name={target.line.name}
        />{" "}
        {target.line.cost === null
          ? "will count"
          : `(${formatCurrency(target.line.cost)}) counts`}{" "}
        toward {pick.name}’s spending. Stock inherits this owner.
      </>
    );
  if (line?.beneficiary && line.beneficiary.id !== pick.id)
    return (
      <>
        Recorded on the stock. The purchase still counts toward{" "}
        {line.beneficiary.name}. Review{" "}
        <EntityRefLink entity="expense" id={line.expenseId} name={line.name} />.
      </>
    );
  if (target.canKeepSpend || pick.id === HOUSEHOLD)
    return "Recorded on the stock. Past spending stays as it is.";
  return `Recorded on the stock. ${plan.purchaseLineReason ?? ""}`;
}

/** Sets who a Product belongs to, wherever that fact is best recorded. */
export function ProductOwnerEditor({
  id,
  current,
  children,
}: FieldEditorProps) {
  const [open, setOpen] = useState(false);
  // Cubby republishes the owner in the background; the pick shows until it does.
  const [saved, setSaved] = useState<{ owner: Owner; over: string } | null>(
    null,
  );
  const published = JSON.stringify([id, current ?? null]);
  if (saved && saved.over !== published) setSaved(null);
  const shown = saved?.over === published ? saved.owner : null;
  const row = children !== undefined;
  return (
    <span
      className={cn(
        "group/row-editor min-w-0 items-start gap-1.5",
        row ? "flex flex-1 flex-wrap" : "inline-flex",
      )}
    >
      {row ? (
        <span className="min-w-0 flex-[1_1_9rem]">
          {shown ? <OwnerMark owner={shown} /> : children}
        </span>
      ) : null}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            row ? (
              <Button variant="link" size="xs">
                <EditIcon aria-hidden /> Set owner
              </Button>
            ) : (
              <Button variant="link" size="xs">
                Set owner…
              </Button>
            )
          }
        />
        <PopoverContent
          align="end"
          className="max-h-[min(32rem,85dvh,var(--available-height))] w-[min(20rem,calc(100vw-1rem))] gap-3 overflow-y-auto overscroll-contain"
        >
          <PopoverTitle>Whose is this?</PopoverTitle>
          {open ? (
            <OwnerForm
              productId={id}
              onSaved={(owner) => {
                setSaved(owner ? { owner, over: published } : null);
                setOpen(false);
              }}
            />
          ) : null}
        </PopoverContent>
      </Popover>
    </span>
  );
}
