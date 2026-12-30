import { useEffect, useState } from "react";

import { generateQrDataUrl } from "~/lib/label-generator";

import type { LabelItem } from "./sheet-layouts";

const NO_QR_URLS: Record<string, string> = {};

type QrResult = {
  items: LabelItem[];
  attempt: number;
} & (
  | { urls: Record<string, string>; error?: never }
  | { error: Error; urls?: never }
);

/** Generate QR codes for the current sheet's labels in the browser. */
export function useQrUrls(items: LabelItem[], format: string) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<QrResult>();
  const enabled = items.length > 0 && format !== "ptouch";
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void Promise.all(
      items.map(async (item) => {
        const url = await generateQrDataUrl(item.shortcode);
        return [item.shortcode, url] as const;
      }),
    ).then(
      (entries) => {
        if (!cancelled)
          setResult({ items, attempt, urls: Object.fromEntries(entries) });
      },
      (error: unknown) => {
        if (cancelled) return;
        setResult({
          items,
          attempt,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [items, enabled, attempt]);

  const current =
    enabled && result?.items === items && result.attempt === attempt
      ? result
      : undefined;
  return {
    qrUrls: current?.urls ?? NO_QR_URLS,
    error: current?.error ?? null,
    retry: () => setAttempt((previous) => previous + 1),
  };
}
