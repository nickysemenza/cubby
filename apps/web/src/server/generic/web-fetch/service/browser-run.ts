import type {
  BrowserRun,
  BrowserRunResourceType,
} from "@cloudflare/workers-types";
import { escapeRegExp } from "es-toolkit";
import { z } from "zod";

import {
  MAX_EXTERNAL_HTML_BYTES,
  readResponseWithLimit,
  validateExternalHttpUrl,
} from "~/server/external-fetch";

/**
 * Cloudflare Browser Run quick actions (`/content` rendered HTML, `/markdown`
 * readable text) behind the web-fetch gateway's second tier. The SSRF guard
 * runs at this boundary for the requested and the rendered final URL.
 */

const BROWSER_GOTO_TIMEOUT_MAX_MS = 15_000;
const BROWSER_ACTION_TIMEOUT_MAX_MS = 10_000;
const BROWSER_REJECT_RESOURCE_TYPES: BrowserRunResourceType[] = [
  "image",
  "media",
  "font",
  "stylesheet",
];

const browserRunMetaSchema = z.object({
  status: z.number().int(),
  title: z.string().optional(),
  finalUrl: z.string().optional(),
});

const browserRunSuccessSchema = z.object({
  success: z.literal(true),
  result: z.string(),
  meta: browserRunMetaSchema.optional(),
});

// Keep text in reading order. Skip controls, image names, repeated heading
// children and page metadata so they cannot stand in for printed facts.
function citationText(root: unknown): string {
  const node = z.object({
    role: z.string(),
    level: z.number().optional(),
    name: z.string().optional(),
    children: z.array(z.unknown()).optional(),
  });
  const lines: string[] = [];
  const stack = [root];
  while (stack.length) {
    const item = node.parse(stack.pop());
    const name = item.name?.replace(/\s+/gu, " ").trim();
    if (item.role === "heading" && name) {
      lines.push(item.level === 1 ? "# " + name : "## " + name);
    } else if (item.role === "StaticText" && name) {
      lines.push(name);
    } else if (
      item.children &&
      !["button", "link", "textbox", "navigation", "dialog", "image"].includes(
        item.role,
      )
    ) {
      for (let i = item.children.length - 1; i >= 0; i--)
        stack.push(item.children[i]);
    }
  }
  return lines.join("\n");
}

const browserRunErrorSchema = z.object({
  success: z.literal(false),
  errors: z.array(
    z.object({
      message: z.string(),
      code: z.number().optional(),
      detail: z.string().optional(),
    }),
  ),
});

export type BrowserRunBinding = Pick<BrowserRun, "quickAction">;

export interface BrowserQuickActionResult {
  content: string;
  finalUrl: string;
  title: string | null;
  status: number;
  browserMsUsed: number | null;
}

/**
 * Settles at the deadline or on `signal`, whichever is first. Browser Run
 * quick actions take no signal, so an abandoned call is left to its own
 * goto/action timeouts while the caller moves on.
 */
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const settled = promise.catch((error) => {
    throw error;
  });
  // SILENT: prevent unhandled rejection if the deadline fires before the underlying call settles.
  void settled.catch(() => undefined);
  try {
    return await Promise.race([
      settled,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- relays the abort reason unchanged
        onAbort = () => reject(signal?.reason ?? new Error(message));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function parseBrowserMsUsed(response: Response): number | null {
  const raw = response.headers.get("X-Browser-Ms-Used");
  if (!raw || raw.trim() === "") return null;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function formatBrowserRunErrorBody(bodyText: string, status: number): string {
  try {
    const parsed = browserRunErrorSchema.safeParse(JSON.parse(bodyText));
    if (parsed.success && parsed.data.errors.length > 0) {
      return parsed.data.errors
        .map((error) =>
          error.detail ? `${error.message} (${error.detail})` : error.message,
        )
        .join("; ");
    }
  } catch {
    // SILENT: non-JSON Browser Run error bodies fall back to the raw status/snippet below.
  }
  const snippet = bodyText.trim().slice(0, 200);
  return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
}

export async function runBrowserQuickAction(
  browser: BrowserRunBinding,
  action: "content" | "markdown" | "accessibilityTree",
  url: string | URL,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BrowserQuickActionResult> {
  // Always enforce SSRF validation right at the Browser Run boundary.
  const validatedUrl = validateExternalHttpUrl(url);
  const gotoTimeout = Math.max(
    1_000,
    Math.min(timeoutMs, BROWSER_GOTO_TIMEOUT_MAX_MS),
  );
  const actionTimeout = Math.max(
    1_000,
    Math.min(timeoutMs, BROWSER_ACTION_TIMEOUT_MAX_MS),
  );

  const execute = async (): Promise<BrowserQuickActionResult> => {
    const quickActionOptions = {
      url: validatedUrl.toString(),
      gotoOptions: {
        waitUntil: "networkidle2" as const,
        timeout: gotoTimeout,
      },
      actionTimeout,
      rejectResourceTypes: BROWSER_REJECT_RESOURCE_TYPES,
    };
    const rawResponse =
      action === "accessibilityTree"
        ? await browser.quickAction("accessibilityTree", {
            ...quickActionOptions,
            rejectResourceTypes: ["image", "media", "font"],
            interestingOnly: false,
            allowRequestPattern: [
              "^" + escapeRegExp(validatedUrl.href) + "$",
              "^" +
                escapeRegExp(validatedUrl.origin) +
                String.raw`/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_.-]+\.(?:m?js|css)(?:\?v=[a-zA-Z0-9._-]{1,64})?$`,
            ],
          })
        : action === "content"
          ? await browser.quickAction("content", quickActionOptions)
          : await browser.quickAction("markdown", quickActionOptions);
    // SAFETY: workerd's BrowserRun returns the Fetch API Response, which differs
    // from DOM's Response only in HeadersIterator[Symbol.dispose].
    const response = rawResponse as unknown as Response;
    const browserMsUsed = parseBrowserMsUsed(response);
    const bodyText = new TextDecoder().decode(
      await readResponseWithLimit(response, MAX_EXTERNAL_HTML_BYTES),
    );
    if (!response.ok) {
      throw new Error(
        `Browser Run ${action} failed (${formatBrowserRunErrorBody(bodyText, response.status)})`,
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(bodyText);
    } catch {
      throw new Error(`Browser Run ${action} returned non-JSON response`);
    }

    if (action === "accessibilityTree") {
      const data = browserRunSuccessSchema
        .extend({
          meta: browserRunMetaSchema.extend({
            finalUrl: z.literal(validatedUrl.href),
            redirectChain: z.never().optional(),
          }),
          result: z.object({ accessibilityTree: z.unknown() }),
        })
        .safeParse(json);
      if (!data.success || data.data.meta.status !== 200)
        throw new Error("Browser Run could not confirm the cited page");
      return {
        content: citationText(data.data.result.accessibilityTree),
        finalUrl: validatedUrl.href,
        status: 200,
        title: null,
        browserMsUsed,
      };
    }
    const parsed = browserRunSuccessSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error(
        `Browser Run ${action} failed (${formatBrowserRunErrorBody(bodyText, response.status)})`,
      );
    }

    const finalUrl = parsed.data.meta?.finalUrl
      ? validateExternalHttpUrl(parsed.data.meta.finalUrl).toString()
      : validatedUrl.toString();
    const pageStatus = parsed.data.meta?.status ?? 200;
    if (pageStatus >= 400) {
      throw new Error(`rendered page returned HTTP ${pageStatus}`);
    }

    return {
      content: parsed.data.result,
      finalUrl,
      title: parsed.data.meta?.title?.trim() || null,
      status: pageStatus,
      browserMsUsed,
    };
  };

  return withTimeout(
    execute(),
    timeoutMs,
    `Browser Run ${action} timed out after ${timeoutMs}ms`,
    signal,
  );
}
