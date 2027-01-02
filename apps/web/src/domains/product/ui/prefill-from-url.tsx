import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";

import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";

export function PrefillFromUrl({ form }: { form: UseFormReturn<FieldValues> }) {
  const client = useQueryClient();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const fetchDetails = async () => {
    setBusy(true);
    setMessage("");
    try {
      const page = await client.fetchQuery(
        product.fetchPageMarkdown.queryOptions({ url: url.trim() }),
      );
      if (page.outcome !== "ok") {
        setMessage(page.detail);
        return;
      }
      if (page.status >= 400 || !page.markdown.trim())
        throw new Error("The page has no readable product details.");
      const name =
        page.markdown.match(/^#\s+(.+)$/mu)?.[1]?.trim() || page.title?.trim();
      const model = page.markdown
        .match(
          /^\s*(?:[-*]\s+)?(?:\*\*)?Model(?: number| no\.)?:\s*(?:\*\*)?\s*([^\n|]{1,100})$/imu,
        )?.[1]
        ?.trim();
      const filled = [];
      for (const [key, value] of [
        ["name", name],
        ["model", model],
        ["notes", page.finalUrl],
      ] as const) {
        if (value && !form.getValues(key)) {
          form.setValue(key, value, {
            shouldDirty: true,
            shouldValidate: true,
          });
          filled.push(key);
        }
      }
      setMessage(
        filled.length
          ? `Review the filled fields: ${filled.join(", ")}.`
          : "The available fields already have values.",
      );
    } catch (error) {
      setMessage(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Product page URL"
          inputMode="url"
          placeholder="https://example.com/product"
          value={url}
          disabled={busy}
          onChange={(event) => {
            setUrl(event.target.value);
            setMessage("");
          }}
          className="min-w-40 flex-1 basis-40"
        />
        <Button
          type="button"
          variant="outline"
          disabled={busy || !url.trim()}
          onClick={() => void fetchDetails()}
        >
          {busy ? "Reading page…" : "Prefill from URL"}
        </Button>
      </div>
      {message && (
        <output className="text-xs text-muted-foreground">{message}</output>
      )}
    </div>
  );
}
