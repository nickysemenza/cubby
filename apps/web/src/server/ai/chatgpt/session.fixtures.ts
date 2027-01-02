import type {
  ChatGptConnection,
  CredentialStore,
  StoredPlanValue,
} from "./session";

export const syntheticChatGptCredential = (
  overrides: Partial<ChatGptConnection> = {},
): ChatGptConnection => ({
  connected: true,
  clientId: "oaiapp_example",
  subject: "example-subject",
  email: "user@example.com",
  accessToken: "example-access",
  refreshToken: "example-refresh",
  expiresAt: 0,
  ...overrides,
});

export function memoryCredentialStore(
  initial: Iterable<[string, StoredPlanValue]> = [],
) {
  const records = new Map<string, StoredPlanValue>(initial);
  const store: CredentialStore = {
    get: async (key) => records.get(key),
    put: async (key, value) => {
      records.set(key, value);
    },
  };
  return { records, store };
}
