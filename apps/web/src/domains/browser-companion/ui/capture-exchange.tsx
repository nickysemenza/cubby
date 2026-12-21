import {
  browserCaptureMs,
  type BrowserCaptureMs,
} from "@cubby/schemas/browser-evidence";
import { browserCommandObservation } from "@cubby/schemas/browser-repair";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";

import { captureExchange } from "~/domains/system/corpus";
import { authClient } from "~/lib/auth-client";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { Disclosure } from "~/ui/surfaces/disclosure";

const photoContext = browserCommandObservation
  .pick({
    visibleOrders: true,
    images: true,
    positions: true,
  })
  .extend({
    links: browserCommandObservation.shape.links.optional(),
  });

const collapsedItemsContext = browserCommandObservation.pick({
  collapsedItems: true,
});

function readCaptureMs(
  response: Record<string, unknown> | null | undefined,
): BrowserCaptureMs | null {
  if (!response) return null;
  const observation = response.observation;
  if (
    typeof observation === "object" &&
    observation !== null &&
    "captureMs" in observation
  ) {
    const parsed = browserCaptureMs.safeParse(observation.captureMs);
    if (parsed.success) return parsed.data;
  }
  const parsed = browserCaptureMs.safeParse(response.captureMs);
  return parsed.success ? parsed.data : null;
}

export function CaptureTimings({
  captureMs,
  className,
}: {
  captureMs: BrowserCaptureMs;
  className?: string;
}) {
  const imagePhaseEntries = Object.entries(captureMs.imagePhases ?? {}).flatMap(
    ([phase, ms]) =>
      ms === undefined ? [] : [`${formatDuration(ms)} ${phase}`],
  );
  return (
    <div
      className={cn("text-xs text-muted-foreground tabular-nums", className)}
    >
      <div>
        On device · {formatDuration(captureMs.load)} loading ·{" "}
        {formatDuration(captureMs.settle)} settling ·{" "}
        {formatDuration(captureMs.read)} reading ·{" "}
        {formatDuration(captureMs.images)} staging images
      </div>
      {imagePhaseEntries.length > 0 ? (
        <div>
          Longest image operations (may overlap) ·{" "}
          {imagePhaseEntries.join(" · ")}
        </div>
      ) : null}
    </div>
  );
}

function OrderPhotos({ observation }: { observation: unknown }) {
  const result = photoContext.safeParse(observation);
  if (!result.success) return null;
  const { visibleOrders, images, links, positions } = result.data;
  const photos = new Map(images.map((image) => [image.ref, image.alt]));
  if (positions?.some(({ ref }) => photos.has(ref))) {
    const labels = new Map(photos);
    const occurrences = new Map<string, number>();
    for (const link of links ?? [])
      if (link.kind === "order") labels.set(link.ref, "Order link");
    for (const row of visibleOrders ?? [])
      labels.set(row.linkRef, `Order ${row.orderId}`);
    return (
      <Disclosure trace summary="Photos in page order">
        <p className="text-xs text-muted-foreground">
          A photo can appear more than once. Its position alone cannot verify a
          Product match.
        </p>
        <ol className="divide-y">
          {positions
            .toSorted((a, b) => a.offset - b.offset)
            .map(({ ref, offset }) => {
              if (!labels.has(ref)) return null;
              const count = (occurrences.get(ref) ?? 0) + 1;
              occurrences.set(ref, count);
              return (
                <li
                  key={`${ref}:${offset}:${count}`}
                  className={cn(
                    "py-2 break-words",
                    !photos.has(ref) && "font-medium",
                  )}
                >
                  <code className="text-xs text-muted-foreground">{ref}</code>{" "}
                  {labels.get(ref) || "Unlabelled photo"}
                </li>
              );
            })}
        </ol>
      </Disclosure>
    );
  }
  const rows = visibleOrders?.filter((row) => row.imageRefs?.length);
  if (!rows?.length) return null;
  return (
    <Disclosure trace summary="Photos by order">
      <p className="text-xs text-muted-foreground">
        Grouped by page layout. Product matches require separate evidence.
      </p>
      <dl className="divide-y">
        {rows.map((row) => (
          <div key={row.linkRef} className="py-2">
            <dt className="font-medium">Order {row.orderId}</dt>
            {row.imageRefs?.map((ref) => (
              <dd key={ref} className="break-words">
                <code className="text-xs text-muted-foreground">{ref}</code>{" "}
                {photos.has(ref)
                  ? photos.get(ref) || "Unlabelled photo"
                  : "Photo unavailable"}
              </dd>
            ))}
          </div>
        ))}
      </dl>
    </Disclosure>
  );
}

function CollapsedItems({ observation }: { observation: unknown }) {
  const result = collapsedItemsContext.safeParse(observation);
  const items = result.success ? result.data.collapsedItems : undefined;
  if (!items?.length) return null;
  const occurrences = new Map<string, number>();
  return (
    <Disclosure
      trace
      summary="Collapsed items"
      meta={formatCount(items.length)}
    >
      <p className="text-xs text-muted-foreground">
        Chrome found these rows in closed sections. Pi can read them, but only
        visible text can support a quote.
      </p>
      <ol
        aria-label="Collapsed items"
        className="mt-1.5 max-h-80 divide-y divide-border overflow-auto text-xs"
      >
        {items.map((item) => {
          const count = (occurrences.get(item) ?? 0) + 1;
          occurrences.set(item, count);
          return (
            <li
              key={`${item}:${count}`}
              className="py-2 break-words whitespace-pre-wrap"
            >
              {item}
            </li>
          );
        })}
      </ol>
    </Disclosure>
  );
}

export function CaptureExchange({
  data,
  source,
  showTimings = true,
}: {
  data: ReturnType<typeof captureExchange.parse>;
  source: string;
  showTimings?: boolean;
}) {
  const captureMs = showTimings ? readCaptureMs(data.response) : null;
  return (
    <section className="min-w-0 space-y-2 text-sm text-foreground">
      <p className="text-xs text-muted-foreground">
        {source} · Stored payloads · Credentials excluded
        {data.createdAt && " · " + data.createdAt}
        {data.completedAt && " → " + data.completedAt}
      </p>
      {captureMs ? <CaptureTimings captureMs={captureMs} /> : null}
      {data.request ? (
        <Disclosure trace summary="To Chrome · request">
          <pre className="max-h-80 overflow-auto bg-well p-3 text-xs break-all whitespace-pre-wrap">
            {JSON.stringify(data.request, null, 2)}
          </pre>
        </Disclosure>
      ) : (
        <p>
          {data.seed
            ? "Capture supplied the starting page. No command was sent."
            : "Request unavailable in this recording."}
        </p>
      )}
      <OrderPhotos observation={data.response?.observation} />
      <CollapsedItems observation={data.response?.observation} />
      {data.response ? (
        <Disclosure trace summary="From Chrome · saved report">
          <pre className="max-h-96 overflow-auto bg-well p-3 text-xs break-all whitespace-pre-wrap">
            {JSON.stringify(data.response, null, 2)}
          </pre>
        </Disclosure>
      ) : (
        <p>No report was recorded.</p>
      )}
    </section>
  );
}

export function RunCaptureExchange({
  runId,
  pageRef,
  status,
  showTimings = true,
}: {
  runId: string;
  pageRef: string;
  status: string;
  showTimings?: boolean;
}) {
  const user = authClient.useSession().data?.user.id;
  const query = useQuery({
    queryKey: ["run-capture", user, runId, pageRef, status],
    enabled: !!user,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        "/api/import/runs/" +
          encodeURIComponent(runId) +
          "/capture/" +
          encodeURIComponent(pageRef),
        { signal, cache: "no-store" },
      );
      if (!res.ok) throw new Error("Unable to read this Capture exchange.");
      return captureExchange.parse(await res.json());
    },
  });
  if (query.isError)
    return <p role="alert">Unable to read this Capture exchange.</p>;
  if (!query.data) return <p>Loading stored payloads…</p>;
  return (
    <CaptureExchange
      source="Run history"
      data={query.data}
      showTimings={showTimings}
    />
  );
}
