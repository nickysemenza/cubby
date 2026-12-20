import { type ProductShortcode } from "@cubby/schemas/identifiers";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { publicManualCase } from "~/contracts/public-manual-case";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import {
  publicManualIdentity,
  publicManualRunnerPath,
} from "~/lib/public-manual-pickup";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { Button } from "~/ui/primitives/button";

const memberUrl = `${publicManualRunnerPath}/member`;
const settingsKey = [memberUrl, "settings"] as const;
const pickupSettings = z.object({
  available: z.boolean(),
  hasSavedGrant: z.boolean(),
  enabled: z.boolean(),
  cases: z.array(publicManualCase),
});
const targetPreview = z.object({ identity: publicManualIdentity.nullable() });

async function requestPickupSettings(path: string, init?: RequestInit) {
  const response = await fetch(path, { ...init, credentials: "same-origin" });
  if (!response.ok)
    throw new Error(
      "The request could not be saved. Refresh and check that the product still needs a manual.",
    );
  return response.json() as Promise<unknown>;
}

/** Member-only Work control for public Product manual discovery. */
export function ResearchPickupControls() {
  const [selection, setSelection] =
    useState<ComboboxItem<ProductShortcode> | null>(null);
  const [showError, setShowError] = useState(false);
  const settings = useQuery({
    queryKey: settingsKey,
    meta: { cacheTags: [["product"]] },
    queryFn: async () =>
      pickupSettings.parse(await requestPickupSettings(memberUrl)),
    refetchInterval: (query) =>
      query.state.data?.cases.some((row) => row.status === "pending")
        ? 15_000
        : false,
  });
  const preview = useQuery({
    queryKey: [memberUrl, "target", selection?.id],
    meta: { cacheTags: [["product"]] },
    enabled: selection !== null && settings.data?.enabled === true,
    queryFn: async () =>
      targetPreview.parse(
        await requestPickupSettings(
          `${memberUrl}?product=${encodeURIComponent(selection?.id ?? "")}`,
        ),
      ),
  });
  const handBack = useMutation(
    runOperations.handBackManual.mutationOptions({
      onMutate: () => setShowError(false),
      onError: () => setShowError(true),
      onSettled: async () => {
        await settings.refetch();
      },
    }),
  );
  const queueManual = useMutation(
    runOperations.queueManual.mutationOptions({
      onMutate: () => setShowError(false),
      onError: () => setShowError(true),
      onSuccess: async () => {
        setSelection(null);
        await settings.refetch();
      },
    }),
  );
  const update = useMutation({
    mutationFn: async (enabled: boolean) =>
      requestPickupSettings(memberUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set_enabled", enabled }),
      }),
    onMutate: () => setShowError(false),
    onSuccess: async () => {
      await settings.refetch();
    },
    onError: () => setShowError(true),
  });
  const busy = update.isPending || handBack.isPending || queueManual.isPending;
  const data = settings.data;
  if (settings.isPending) return <output>Loading manual pickup…</output>;
  if (settings.isError || !data)
    return (
      <p role="alert">
        Manual pickup settings couldn't load.{" "}
        <Button variant="link" onClick={() => void settings.refetch()}>
          Try again
        </Button>
      </p>
    );

  return (
    <section aria-label="Public product manual pickup" className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-medium">Public product manual pickup</h2>
          <p className="text-foreground-secondary">
            Share a confirmed product brand and model with the approved manual
            research runner.
          </p>
        </div>
        {(data.available || data.hasSavedGrant) && (
          <Button
            variant="outline"
            type="button"
            disabled={busy}
            onClick={() => update.mutate(!data.hasSavedGrant)}
          >
            {data.hasSavedGrant ? "Revoke permission" : "Allow manual pickup"}
          </Button>
        )}
      </div>
      {!data.available && (
        <p className="text-foreground-secondary">
          No approved runner is configured. Continue manually from the product.
        </p>
      )}
      {data.available && data.hasSavedGrant && !data.enabled && (
        <p className="text-foreground-secondary">
          Pickup permission belongs to a previous runner. Revoke it before
          allowing the current runner.
        </p>
      )}
      {data.enabled && (
        <>
          <EntityReferencePicker
            entity="product"
            label="Product missing a manual"
            value={selection}
            setValue={setSelection}
            disabled={busy}
            placeholder="Choose a product"
          />
          {selection && preview.isPending && (
            <output>Checking the product…</output>
          )}
          {selection && preview.isError && (
            <p role="alert">Couldn't check this product.</p>
          )}
          {selection &&
            preview.data &&
            (preview.data.identity ? (
              <div className="flex flex-wrap items-center gap-2">
                <p>
                  Public identifiers: {preview.data.identity.brand}{" "}
                  {preview.data.identity.model}
                </p>
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (preview.data?.identity)
                      queueManual.mutate({
                        product: selection.id,
                        identity: preview.data.identity,
                      });
                  }}
                >
                  Queue manual search
                </Button>
              </div>
            ) : (
              <p>
                This product needs a saved brand and model and an open manual
                gap.
              </p>
            ))}
        </>
      )}
      {showError && (
        <p role="alert">
          Couldn't update pickup. Refresh and check the product and pickup
          permission.
        </p>
      )}
      {data.cases.length > 0 && (
        <ul className="divide-y">
          {data.cases.map((row) => (
            <li
              key={row.run}
              className="flex flex-wrap items-center gap-2 py-2"
            >
              <EntityRefLink
                entity="product"
                id={row.product}
                name={row.productName}
              />
              <span>
                {row.brand} {row.model}
              </span>
              {row.status === "pending" && (
                <Button
                  variant="link"
                  type="button"
                  disabled={busy}
                  onClick={() => handBack.mutate({ runId: row.run })}
                >
                  Continue manually
                </Button>
              )}
              {row.status === "manual" && !row.hasPdf && (
                <span>Continue on the product</span>
              )}
              {row.status === "candidate" && row.evidenceUrl && (
                <a
                  className="text-link underline-offset-4 hover:underline"
                  href={row.evidenceUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {row.historical
                    ? "View historical candidate"
                    : "Review candidate manual"}
                </a>
              )}
              {row.hasPdf && (
                <span className="text-foreground-secondary">PDF attached</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
