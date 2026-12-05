import { AsyncLocalStorage } from "node:async_hooks";

// Resolve the member only for operations which actually use an external account.
const member = new AsyncLocalStorage<() => Promise<string | null>>();
export const withExternalOAuthMember = <T>(
  resolve: () => Promise<string | null>,
  work: () => Promise<T>,
) => member.run(resolve, work);
export const externalOAuthMember = () => member.getStore()?.();
