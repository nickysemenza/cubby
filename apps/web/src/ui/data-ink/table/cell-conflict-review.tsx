"use client";

import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/ui/primitives/button";

import type { CellSaveConflict, CellSaveReview } from "./cell-save-conflict";

export function CellConflictReview({
  conflict,
  saving,
  onApply,
}: {
  conflict: CellSaveConflict;
  saving: boolean;
  onApply: (save: CellSaveReview["save"]) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [current, setCurrent] = useState<CellSaveReview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (current) heading.current?.focus({ preventScroll: true });
  }, [current]);

  const compare = async () => {
    setLoading(true);
    setError("");
    try {
      setCurrent(await conflict.readReview());
    } catch (failure) {
      setError(getErrorMessage(failure));
    } finally {
      setLoading(false);
    }
  };

  return (
    <section
      aria-label="Review inline edit"
      className="max-w-80 space-y-2 py-2 text-sm"
    >
      {current ? (
        <>
          <h3 ref={heading} tabIndex={-1} className="font-medium">
            Review {current.field}
          </h3>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
            <div className="min-w-0">
              <dt className="font-medium">Current value</dt>
              <dd className="wrap-anywhere whitespace-pre-wrap">
                {current.current}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium">Your draft</dt>
              <dd className="wrap-anywhere whitespace-pre-wrap">
                {current.draft}
              </dd>
            </div>
          </dl>
          <Button
            type="button"
            size="xs"
            disabled={saving}
            onClick={() => onApply(current.save)}
          >
            Save reviewed draft
          </Button>
        </>
      ) : (
        <>
          <output>{conflict.message}</output>
          {error ? <p role="alert">{error}</p> : null}
          <Button
            type="button"
            size="xs"
            data-cell-review-action=""
            disabled={loading || saving}
            onClick={() => void compare()}
          >
            {loading ? "Loading current value…" : "Compare with current value"}
          </Button>
        </>
      )}
    </section>
  );
}
