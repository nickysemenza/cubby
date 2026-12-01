import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Page } from "~/entity/page/page";
import { FindSuggestionsDialog } from "~/entity/suggestions/find-suggestions-dialog";
import { Button } from "~/ui/primitives/button";

import { AutomaticChanges } from "./automatic-changes";
import { ScopeChips } from "./scope-chips";
import { parseRecordParam, type SuggestionsSearch } from "./suggestions-search";
import { SweepStatusLine, useRunningSweep } from "./sweep-status";

/**
 * The changes Cubby made on its own. Pending Suggestions are reviewed in
 * Today's Needs you; a Sweep started here is followed there.
 */
export function SuggestionsPage({
  search,
  onSearch,
}: {
  search: SuggestionsSearch;
  onSearch: (patch: Partial<SuggestionsSearch>, replace?: boolean) => void;
}) {
  const navigate = useNavigate();
  const [finding, setFinding] = useState(false);
  const runningSweep = useRunningSweep(!search.sweep);
  const sweep = search.sweep ?? runningSweep;
  return (
    <Page
      variant="list"
      listChrome="workbench"
      title="Changes by Cubby"
      layout="full"
      bodyGutter="none"
      actions={
        <Button onClick={() => setFinding(true)}>Find suggestions…</Button>
      }
    >
      <FindSuggestionsDialog
        open={finding}
        onOpenChange={setFinding}
        onStarted={(runId) =>
          void navigate({ to: "/", search: { sweep: runId } })
        }
      />
      <div className="flex flex-col gap-2 px-2 py-2 md:px-4">
        {sweep ? <SweepStatusLine key={sweep} runId={sweep} /> : null}
        <ScopeChips
          record={search.record}
          onClear={() => onSearch({ record: undefined })}
        />
        <AutomaticChanges
          key={search.auditFamily ?? "all"}
          auditFamily={search.auditFamily}
          record={parseRecordParam(search.record)?.code}
        />
      </div>
    </Page>
  );
}
