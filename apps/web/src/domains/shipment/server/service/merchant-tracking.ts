import type { EmailStructuredSignals } from "@cubby/schemas/email-fields";
import { z } from "zod";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
  carrierFromNumberInContext,
  trackingIdentityNumber,
} from "~/domains/shipment/server/repo/carrier-recognition";
import { senderAddress } from "~/lib/vendor/domains";
import {
  fetchExternalResponse,
  readResponseWithLimit,
} from "~/server/external-fetch";

type Proof = NonNullable<EmailStructuredSignals["resolvedTracking"]>[number];

const publicOrder = z.object({
  data: z.object({
    reference_number: z.string(),
    canceled: z.boolean().optional(),
    shipments: z
      .array(
        z.object({
          service: z.string().nullish(),
          tracking_number: z.string().nullish(),
        }),
      )
      .max(50),
  }),
});

/** Only the terminal merchant URL can prove a shipment. Never store a tracker credential. */
export async function merchantTracking(
  target: string,
  sender: string,
  orderKeys: readonly string[],
  fetcher?: typeof fetch,
): Promise<Proof[] | null> {
  const url = new URL(target);
  if (
    url.username ||
    url.password ||
    url.protocol !== "https:" ||
    url.port ||
    !orderKeys.length
  )
    return [];
  const address = senderAddress(sender) ?? "";
  if (
    /^[^@\s]+@order\.homedepot\.com$/u.test(address) &&
    (url.hostname === "delivery-tracker.extapps.homedepot.com" ||
      url.hostname ===
        "delivery-tracker.pr-sc-delivery-execution.gcp.homedepot.com")
  ) {
    const current = /^\/v1\/orders\/.+\/tracking\/(\d{12})\/?$/u.exec(
      url.pathname,
    );
    const legacy = /^\/ui\/v2\/.+\/(\d{12})\/?$/u.exec(url.pathname);
    const number = current?.[1] ?? legacy?.[1];
    const ids = [
      ...url.searchParams.getAll("ecc_ord"),
      ...url.searchParams.getAll("h_ord"),
    ];
    if (!number || ids.length !== 1 || !ids[0]) return [];
    const order = normalizeOrderKey(ids[0]);
    // A numeric reference alone cannot prove which carrier took the box.
    return orderKeys.includes(order) ? [{ order, number, carrier: null }] : [];
  }
  if (
    !/^[^@\s]+@sendcutsend\.com$/u.test(address) ||
    url.hostname !== "app.sendcutsend.com" ||
    url.pathname !== "/public"
  )
    return [];
  const code = /^#\/tracker\?code=([a-zA-Z0-9+/_=-]{16,256})$/u.exec(
    url.hash,
  )?.[1];
  if (!code) return [];
  try {
    const response = await fetchExternalResponse(
      "https://app.sendcutsend.com/public/orders/" + encodeURIComponent(code),
      {
        fetcher,
        maxRedirects: 0,
        timeoutMs: 6000,
        headers: { Accept: "application/json" },
      },
    );
    if (
      !response.ok ||
      !response.headers.get("content-type")?.includes("application/json")
    ) {
      await response.body?.cancel();
      return response.status >= 500 || [408, 429].includes(response.status)
        ? null
        : [];
    }
    const bytes = await readResponseWithLimit(response, 512_000);
    const { data } = publicOrder.parse(
      JSON.parse(new TextDecoder().decode(bytes)),
    );
    const order = normalizeOrderKey(data.reference_number);
    if (data.canceled || !order || !orderKeys.includes(order)) return [];
    return data.shipments.flatMap((line) => {
      if (!line.tracking_number) return [];
      const number = trackingIdentityNumber(line.tracking_number);
      const carrier = carrierFromNumberInContext(number, line.service ?? "");
      return carrier ? [{ order, number, carrier }] : [];
    });
  } catch {
    // SILENT: maintenance retries failed reads within the link lifetime.
    return null;
  }
}
