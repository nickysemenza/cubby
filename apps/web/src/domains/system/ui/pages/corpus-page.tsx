import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { CaptureExchange } from "~/domains/browser-companion/ui/capture-exchange";
import { corpusAssets, corpusCase, corpusIndex } from "~/domains/system/corpus";
import { Page } from "~/entity/page/page";
import { authClient } from "~/lib/auth-client";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { LoadingLine } from "~/ui/primitives/loading-line";
// oxlint-disable-next-line cubby/no-raw-table-primitive -- renders arbitrary captured HTML tables with dynamic column counts
import { Table } from "~/ui/primitives/table";
import { Disclosure } from "~/ui/surfaces/disclosure";

async function readCorpus(
  search: string,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch("/api/debug/capture-corpus" + search, {
    signal,
    cache: "no-store",
  });
  if (!response.ok)
    throw new Error(
      response.status === 409
        ? "The corpus changed. Reload to see the latest revision."
        : response.status === 404
          ? "No corpus is available for this account."
          : "Couldn’t load the private corpus.",
    );
  return response.json();
}

const CORPUS_QUICK_FILTERS = [
  ["html", "HTML"],
  ["reviewed", "Reviewed"],
  ["unreviewed", "Unreviewed"],
] as const;

function CorpusFilterChips({
  search,
  onSelect,
}: {
  search: string;
  onSelect: (value: string) => void;
}) {
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {CORPUS_QUICK_FILTERS.map(([keyword, labelText]) => {
        const active = search === keyword;
        return (
          <Button
            key={keyword}
            type="button"
            size="xs"
            variant={active ? "secondary" : "outline"}
            aria-pressed={active}
            onClick={() => onSelect(active ? "" : keyword)}
          >
            {labelText}
          </Button>
        );
      })}
    </div>
  );
}

export function CorpusPage() {
  const user = authClient.useSession().data?.user.id;
  const [filter, setFilter] = useState("");
  const [selected, select] = useState("");
  const index = useQuery({
    queryKey: ["capture-corpus", user],
    enabled: !!user,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) =>
      corpusIndex.parse(await readCorpus("", signal)),
  });
  const revision = index.data?.revision;
  const search = filter.trim().toLowerCase();
  const cases = index.data?.cases.filter((item) => {
    if (search === "html") return item.markup;
    if (search === "reviewed" || search === "unreviewed")
      return item.reviewed === (search === "reviewed");
    return [item.site, item.title, item.id, item.kind, item.source ?? ""].some(
      (field) => field.toLowerCase().includes(search),
    );
  });
  const current = cases?.find((item) => item.id === selected) ?? cases?.[0];
  const id = current?.id;
  const detail = useQuery({
    queryKey: ["capture-corpus", user, revision, id],
    enabled: !!id && !!user,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const data = corpusCase.parse(
        await readCorpus(`?id=${id}&revision=${revision}`, signal),
      );
      if (data.id !== id)
        throw new Error("The case ID changed. Reload the corpus.");
      return data;
    },
  });
  const entry = detail.data;
  return (
    <Page
      variant="list"
      title="Capture corpus"
      layout="full"
      bodyGutter="standard"
    >
      {index.error ? (
        <QueryError query={index} title="private corpus" />
      ) : !cases ? (
        <LoadingLine label="Loading cases…" />
      ) : (
        <div className="grid min-w-0 gap-6 md:grid-cols-[minmax(15rem,19rem)_minmax(0,1fr)]">
          <section aria-label="Cases" className="min-w-0">
            <Input
              type="search"
              aria-label="Search cases"
              placeholder="Site, title, type or case ID"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <CorpusFilterChips search={search} onSelect={setFilter} />
            <p className="py-2 text-xs text-muted-foreground">
              {cases.length} cases · Revision{" "}
              <code title={revision}>{revision?.slice(0, 8)}</code>
            </p>
            <div className="max-h-52 overflow-y-auto md:max-h-[65vh]">
              {cases.map((item) => (
                <Button
                  key={item.id}
                  variant={id === item.id ? "secondary" : "ghost"}
                  aria-pressed={id === item.id}
                  onClick={() => select(item.id)}
                  className="h-auto w-full justify-start px-2 py-2 text-left"
                >
                  <span className="min-w-0">
                    <span className="block truncate">
                      {item.title || item.site}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {item.site} · {item.kind} · {item.observedAt.slice(0, 10)}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {item.reviewed ? "Expected results" : "Unreviewed"}
                      {item.source ? " · " + item.source : ""}
                      {item.markup ? " · HTML" : ""} · {item.id.slice(0, 8)}
                    </span>
                  </span>
                </Button>
              ))}
            </div>
          </section>
          {!current ? (
            <p>No matching cases.</p>
          ) : detail.error ? (
            <QueryError query={detail} title="corpus case" />
          ) : !entry ? (
            <LoadingLine label="Loading case…" />
          ) : (
            <article className="min-w-0 space-y-4">
              <header>
                <h2 className="heading-page">
                  {current.title || current.site}
                </h2>
                <p className="text-sm break-all">
                  {entry.observation?.finalUrl}
                </p>
                <p className="text-xs text-muted-foreground">
                  Case <code>{current.id}</code> · {current.observedAt}
                </p>
              </header>
              <section>
                <h3 className="font-medium">Expected results</h3>
                {entry.expected ? (
                  <pre className="max-h-72 overflow-auto rounded-well bg-well p-3 font-mono text-xs">
                    {JSON.stringify(entry.expected, null, 2)}
                  </pre>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No verified expectations yet.
                  </p>
                )}
              </section>
              <section>
                <CapturedAssets entry={entry} />
              </section>
              <section>
                <h3 className="font-medium">Captured text</h3>
                <pre className="max-h-96 overflow-auto rounded-well bg-well p-3 font-mono text-xs break-words whitespace-pre-wrap">
                  {entry.observation?.text ?? "No page text was recorded."}
                </pre>
              </section>
              <CaptureExchange
                source={entry.source ?? "Unlabelled archive"}
                data={
                  entry.exchange ?? {
                    request: null,
                    response: { observation: entry.observation },
                  }
                }
              />
              {entry.html && (
                <Disclosure summary="Rendered HTML">
                  <pre className="max-h-96 overflow-auto rounded-well bg-well p-3 font-mono text-xs">
                    {entry.html}
                  </pre>
                </Disclosure>
              )}
            </article>
          )}
        </div>
      )}
    </Page>
  );
}

function CapturedAssets({
  entry,
}: {
  entry: ReturnType<typeof corpusCase.parse>;
}) {
  const result = corpusAssets.safeParse(entry.observation);
  if (!result.success) {
    return entry.observation ? (
      <p>
        Couldn’t display the captured assets. Check the Capture exchange below.
      </p>
    ) : null;
  }
  const { tables = [], images = [], links = [] } = result.data;
  return (
    <>
      {Array.from(tables.entries()).map(([t, { rows, rowAssets, caption }]) => (
        <div key={entry.id + "-table-" + t} className="max-h-96 overflow-auto">
          <Table className="caption-top text-left text-sm">
            <caption className="text-left font-medium">
              {caption || "Captured table " + (t + 1)}
            </caption>
            <tbody>
              {Array.from(rows.entries()).map(([r, cells]) => {
                const assets = rowAssets?.find((item) => item.row === r);
                return (
                  <tr
                    key={entry.id + "-row-" + r}
                    className="border-b align-top"
                  >
                    {Array.from(cells.entries()).map(([c, cell]) => (
                      <td
                        key={entry.id + "-cell-" + c}
                        className="px-2 py-1 wrap-anywhere"
                      >
                        {cell}
                        {c === 0 && assets && (
                          <div className="text-xs text-muted-foreground">
                            {assets.imageRef}{" "}
                            {assets.linkRefs.map((ref) => (
                              <p key={ref}>
                                {ref} ·{" "}
                                {links.find((link) => link.ref === ref)?.href}
                              </p>
                            ))}
                          </div>
                        )}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </div>
      ))}
      {images.length > 0 && (
        <section>
          <h3 className="font-medium">Captured images</h3>
          {images.map((image) => {
            const thumbnail = entry.thumbnails?.[image.ref];
            return (
              <figure key={image.ref} className="flex items-center gap-3 py-2">
                {thumbnail && (
                  <img
                    src={thumbnail}
                    alt={image.alt}
                    className="size-16 object-contain"
                  />
                )}
                <figcaption className="text-sm break-all">
                  {image.ref} · {image.alt || "No description"} · {image.width}{" "}
                  × {image.height}
                  <p className="text-xs text-muted-foreground">{image.src}</p>
                </figcaption>
              </figure>
            );
          })}
        </section>
      )}
    </>
  );
}
