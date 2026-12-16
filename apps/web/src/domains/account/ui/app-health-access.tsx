import type { HealthGrant } from "@cubby/schemas/health";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Stack } from "~/ui/surfaces/stack";

export function useAppHealthAccess(client?: string) {
  const status = useQuery({
    ...health.status.queryOptions({}),
    enabled: !!client,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
  const save = useMutation(
    health.grant.mutationOptions({
      retry: false,
      onSuccess: async () => {
        await status.refetch();
      },
    }),
  );
  const grant =
    client && status.data?.owner && !status.isError
      ? (status.data.grants.find((g) => g.client === client) ?? {
          client,
          read: false,
          history: false,
        })
      : undefined;
  return { grant, save, status };
}

export function HealthReadChoice({
  name,
  checked,
  onChange,
  disabled,
}: {
  name: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
}) {
  const hint = useId();
  return (
    <div>
      <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-describedby={hint}
          onChange={(event) => onChange(event.target.checked)}
        />
        Allow {name} to read my Health archive and coaching data
      </label>
      <p id={hint} className="text-sm text-muted-foreground">
        Choose this only if the app provides you a health or fitness service. It
        may share sensitive records with its AI provider.
      </p>
    </div>
  );
}

export function AppHealthAccess({
  client,
  name,
  onSaved,
}: {
  client: string;
  name: string;
  onSaved: () => void;
}) {
  const { grant, status, save } = useAppHealthAccess(client);
  const hint = useId();
  const [draft, setDraft] = useState<HealthGrant>();
  if (status.isPending)
    return (
      <output>
        {status.isPaused
          ? "Health access unavailable offline."
          : "Loading access…"}
      </output>
    );
  if (!grant)
    return (
      <Description role="alert">Unable to load your permissions.</Description>
    );
  const value = draft ?? grant;
  return (
    <Stack gap="sm">
      <HealthReadChoice
        name={name}
        disabled={save.isPending}
        checked={value.read}
        onChange={(read) => setDraft({ ...value, read })}
      />
      <div>
        <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            checked={value.history}
            disabled={save.isPending}
            aria-describedby={hint}
            onChange={(event) =>
              setDraft({ ...value, history: event.target.checked })
            }
          />
          Allow changes to my nutrition history
        </label>
        <p id={hint} className="text-sm text-muted-foreground">
          This app can add, correct or delete historical records in Cubby. Apple
          Health stays read-only.
        </p>
      </div>
      {save.isError && (
        <Description role="alert">
          Unable to save access. Try again.
        </Description>
      )}
      <Button
        disabled={
          save.isPending ||
          (value.read === grant.read && value.history === grant.history)
        }
        onClick={() => save.mutate(value, { onSuccess: onSaved })}
      >
        {save.isPending ? "Saving…" : "Save access"}
      </Button>
    </Stack>
  );
}
