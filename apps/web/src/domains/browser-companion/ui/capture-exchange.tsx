import { useQuery } from "@tanstack/react-query";

import { captureExchange } from "~/domains/system/corpus";
import { authClient } from "~/lib/auth-client";
import { Disclosure } from "~/ui/surfaces/disclosure";

export function CaptureExchange({
  data,
  source,
}: {
  data: ReturnType<typeof captureExchange.parse>;
  source: string;
}) {
  return (
    <section className="min-w-0 space-y-2 text-sm text-foreground">
      <p className="text-xs text-muted-foreground">
        {source} · Stored payloads · Credentials excluded
        {data.createdAt && " · " + data.createdAt}
        {data.completedAt && " → " + data.completedAt}
      </p>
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
}: {
  runId: string;
  pageRef: string;
  status: string;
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
  return <CaptureExchange source="Run history" data={query.data} />;
}
