import type { Review } from "./review";

export function readYearInReview(
  headers: Headers,
  requestedYear?: number,
): Promise<Review>;
