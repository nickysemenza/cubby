import type { ReactNode } from "react";

export interface CellSaveReview {
  field: string;
  current: ReactNode;
  draft: ReactNode;
  save: () => Promise<void>;
}

/** A refused cell save can read a comparison without reissuing the write. */
export class CellSaveConflict extends Error {
  constructor(
    cause: unknown,
    readonly revision: string,
    readonly readReview: () => Promise<CellSaveReview>,
  ) {
    super("This record changed while you were editing. Your draft is kept.", {
      cause,
    });
  }
}
