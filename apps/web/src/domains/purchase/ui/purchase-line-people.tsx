import type {
  PurchaseLinePeople,
  PurchaseLinePeopleUndo,
} from "@cubby/schemas/purchase";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import {
  type Person,
  PersonChoices,
  usePeople,
} from "~/domains/inventory/ui/person-choices";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { purchase } from "~/integrations/tanstack-query/generated/domains/purchase.gen";
import { formatCurrency } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Spinner } from "~/ui/primitives/spinner";
import { Overlay } from "~/ui/surfaces/overlay";

type Line = PurchaseLinePeople["lines"][number];

function LineRow({
  line,
  checked,
  onChecked,
}: {
  line: Line;
  checked: boolean;
  onChecked: (next: boolean) => void;
}) {
  const cost = line.cost === null ? null : formatCurrency(line.cost);
  if (!line.open)
    return (
      <li className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 py-1 ps-6 text-sm">
        <span className="min-w-0 flex-auto">
          <EntityRefLink
            entity="expense"
            id={line.expenseId}
            name={line.name}
          />
        </span>
        {!line.people.length ? <span>Review separately</span> : null}
        {line.people.map((person) => (
          <EntityRefLink
            key={person.id}
            entity="ledgerParty"
            id={person.id}
            name={person.name}
          />
        ))}
        <span className="tabular-nums">{cost}</span>
      </li>
    );
  return (
    <li>
      <label className="flex min-h-9 cursor-pointer items-center gap-2 py-1 text-sm">
        <Checkbox checked={checked} onCheckedChange={onChecked} />
        <span className="min-w-0 flex-auto">{line.name}</span>
        <span className="text-muted-foreground">Unassigned</span>
        <span className="tabular-nums">{cost}</span>
      </label>
    </li>
  );
}

function PeopleDialog({
  purchaseId,
  onClose,
}: {
  purchaseId: DetailRecordOf<"purchase">["id"];
  onClose: () => void;
}) {
  const plan = useQuery({
    ...purchase.linePeople.queryOptions({ purchaseId }),
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const { query: parties, people } = usePeople();
  const [picked, setPicked] = useState<Person | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const save = useMutation(purchase.setLinePerson.mutationOptions());
  const undo = useMutation(purchase.undoLinePerson.mutationOptions());
  const lines = plan.data?.lines ?? [];
  const open = lines.filter((line) => line.open);
  const chosen = open.filter((line) => selected.has(line.expenseId));

  const restore = (receipt: PurchaseLinePeopleUndo) =>
    void undo.mutateAsync(receipt).then(
      ({ message }) => toast.success(message),
      (error) => showErrorToast(error, "Couldn’t undo that"),
    );
  const submit = () => {
    if (!picked || !plan.data || !chosen.length || save.isPending || failed)
      return;
    void save
      .mutateAsync({
        purchaseId,
        partyId: picked.id,
        expenseIds: chosen.map((line) => line.expenseId),
        fingerprint: plan.data.fingerprint,
      })
      .then(
        ({ message, undo: receipt }) => {
          onClose();
          toast.success(message, {
            action: { label: "Undo", onClick: () => restore(receipt) },
          });
        },
        (error) => {
          showErrorToast(error, "Couldn’t save who it’s for");
          setPicked(null);
          void plan.refetch();
        },
      );
  };
  const failed = plan.isError ? plan : parties.isError ? parties : null;

  return (
    <Overlay
      open
      onOpenChange={(next) => {
        if (!next && !save.isPending) onClose();
      }}
      title="Who is this for?"
      description="Select the lines that count toward this person’s spending. Stock can inherit their name. Owners set by hand stay the same."
      primary={
        open.length > 0
          ? {
              label:
                picked && chosen.length > 0
                  ? `Set ${countLabel(chosen.length, "line")} to ${picked.name}`
                  : "Set lines",
              onClick: submit,
              disabled:
                plan.isFetching || !!failed || !picked || chosen.length === 0,
              pending: save.isPending,
            }
          : undefined
      }
    >
      {failed ? (
        <QueryError query={failed} title="these lines" />
      ) : !plan.data || !parties.data ? (
        <output className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-3.5" /> Loading lines…
        </output>
      ) : lines.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          This purchase has no lines yet.
        </p>
      ) : (
        <div className="grid gap-4">
          {open.length > 0 ? (
            <PersonChoices
              legend="Person"
              options={people}
              value={picked?.id}
              onPick={setPicked}
            />
          ) : null}
          {open.length > 1 ? (
            <label className="flex min-h-9 items-center gap-2 text-sm font-medium">
              <Checkbox
                checked={chosen.length === open.length}
                onCheckedChange={(all) =>
                  setSelected(
                    new Set(all ? open.map((line) => line.expenseId) : []),
                  )
                }
              />
              {open.length === lines.length
                ? "Everything here"
                : "All unassigned lines"}
            </label>
          ) : null}
          <ul className="divide-y divide-hairline-soft">
            {lines.map((line) => (
              <LineRow
                key={line.expenseId}
                line={line}
                checked={selected.has(line.expenseId)}
                onChecked={(next) =>
                  setSelected((held) => {
                    const following = new Set(held);
                    if (next) following.add(line.expenseId);
                    else following.delete(line.expenseId);
                    return following;
                  })
                }
              />
            ))}
          </ul>
          {open.length < lines.length ? (
            <p className="text-xs text-muted-foreground">
              Existing assignments stay as they are.
            </p>
          ) : null}
        </div>
      )}
    </Overlay>
  );
}

export function PurchaseLinePeopleAction({
  record,
}: {
  record: DetailRecordOf<"purchase">;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Who is this for?
      </Button>
      {open ? (
        <PeopleDialog purchaseId={record.id} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}
