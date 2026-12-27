import type { SearchType } from "@cubby/schemas/search";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";

import { useSettledQuery } from "./search-results";

const URL_SYNC_MS = 120;

/**
 * Full Search's typed query and selected record, mirrored into the URL so See
 * all can hand both over and Back returns to them.
 */
export function useSearchLocation({
  query,
  type,
  selected,
}: {
  query: string;
  type: SearchType;
  selected: string | undefined;
}) {
  const navigate = useNavigate();
  const { history } = useRouter();
  const [draft, setDraft] = useState(query);
  const [selectedId, setSelectedId] = useState(selected);
  const lexical = useSettledQuery(draft, URL_SYNC_MS);
  const [settledId] = useDebouncedValue(selectedId, { wait: URL_SYNC_MS });

  // Adopt Back, Forward and See all. Our own write comes back equal to the
  // settled value and must not undo newer typing.
  const [adopted, setAdopted] = useState({ query, selected });
  if (adopted.query !== query || adopted.selected !== selected) {
    setAdopted({ query, selected });
    if (query !== lexical.debounced) setDraft(query);
    if (selected !== settledId) setSelectedId(selected);
  }

  const write = useCallback(
    (id: string | undefined) => {
      const nextSelected = draft.trim() ? id : undefined;
      if (draft === query && nextSelected === selected) return;
      void navigate({
        to: "/search",
        search: {
          q: draft || undefined,
          type: type === "all" ? undefined : type,
          selected: nextSelected,
        },
        replace: true,
      });
    },
    [draft, navigate, query, selected, type],
  );

  useEffect(() => {
    if (lexical.settled && settledId === selectedId) write(selectedId);
  }, [lexical.settled, selectedId, settledId, write]);

  /**
   * Save the record being opened before leaving. The browser history merges a
   * replace and a push queued together, so the replace is flushed first.
   */
  const rememberSelection = useCallback(
    (id: string) => {
      write(id);
      history.flush();
    },
    [history, write],
  );

  return {
    draft,
    setDraft: (value: string) => {
      setDraft(value);
      setSelectedId(undefined);
    },
    lexical,
    selectedId,
    setSelectedId,
    rememberSelection,
  };
}
