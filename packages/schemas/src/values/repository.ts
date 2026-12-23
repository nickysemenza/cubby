/** Cubby's public source on GitHub. */
export const REPOSITORY_URL = "https://github.com/nickysemenza/cubby";

export const commitUrl = (hash: string) => `${REPOSITORY_URL}/commit/${hash}`;

/** A repository file as it is on main. */
export const sourceFileUrl = (path: string) =>
  `${REPOSITORY_URL}/blob/main/${path}`;
