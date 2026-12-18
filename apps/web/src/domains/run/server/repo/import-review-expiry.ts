export const findingHasExpired = (expiresAt: Date | string | null): boolean =>
  expiresAt !== null && new Date(expiresAt).getTime() <= Date.now();
