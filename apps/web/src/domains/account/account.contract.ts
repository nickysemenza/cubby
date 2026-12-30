import { dateTime } from "@cubby/schemas/codec";
import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

const targetMemberInput = z
  .strictObject({
    member: ledgerPartyShortcode.optional(),
  })
  .optional();

const memberSettingsProfileOut = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  image: z.string().nullable(),
  ledgerPartyShortcode,
  ledgerPartyName: z.string(),
  isSelf: z.boolean(),
});

const memberGoogleAccountOut = z.object({
  accountId: z.string(),
  createdAt: dateTime,
  gmail: z.boolean(),
  calendar: z.boolean(),
});

const memberSettingsOut = z.object({
  profile: memberSettingsProfileOut,
  hasPassword: z.boolean(),
  google: memberGoogleAccountOut.nullable(),
});

const memberSessionOut = z.object({
  id: z.string(),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
  expiresAt: dateTime,
  isCurrent: z.boolean(),
});

const memberApiKeyOut = z.object({
  id: z.string(),
  name: z.string().nullable(),
  start: z.string().nullable(),
  prefix: z.string().nullable(),
  createdAt: dateTime,
  lastRequest: dateTime.nullable(),
  expiresAt: dateTime.nullable(),
});

/**
 * Household-member Account & Access settings operations. Any linked household
 * member can read and edit their own or another member's server-managed
 * settings directly from Settings; interactive browser OAuth and password
 * changes remain self-only on the client.
 */
export const accountContract = defineContract(
  "account",
  {
    memberSettings: query({
      exposure: "internal",
      input: targetMemberInput,
      output: memberSettingsOut,
      cache: { tags: [["account", "memberSettings"]], profile: "live-status" },
    }),
    updateProfileName: mutation({
      exposure: "internal",
      input: z.strictObject({
        member: ledgerPartyShortcode.optional(),
        name: z.string().trim().min(1).max(120),
      }),
      output: memberSettingsProfileOut,
      invalidates: ["accountMemberSettings", "memberLogins"],
    }),
    listSessions: query({
      exposure: "internal",
      input: targetMemberInput,
      output: z.array(memberSessionOut),
      cache: { tags: [["account", "sessions"]], profile: "live-status" },
    }),
    revokeSession: mutation({
      exposure: "internal",
      input: z.strictObject({
        member: ledgerPartyShortcode.optional(),
        sessionId: z.string().min(1),
      }),
      output: z.object({ revoked: z.boolean() }),
      invalidates: ["accountSessions"],
    }),
    revokeOtherSessions: mutation({
      exposure: "internal",
      input: targetMemberInput,
      output: z.object({ revokedCount: z.int().nonnegative() }),
      invalidates: ["accountSessions"],
    }),
    listApiKeys: query({
      exposure: "internal",
      input: targetMemberInput,
      output: z.array(memberApiKeyOut),
      cache: { tags: [["account", "apiKeys"]], profile: "live-status" },
    }),
    createApiKey: mutation({
      exposure: "internal",
      input: z.strictObject({
        member: ledgerPartyShortcode.optional(),
        name: z.string().trim().min(1).max(120),
      }),
      output: memberApiKeyOut.extend({
        key: z.string(),
      }),
      invalidates: ["accountApiKeys"],
    }),
    deleteApiKey: mutation({
      exposure: "internal",
      input: z.strictObject({
        member: ledgerPartyShortcode.optional(),
        keyId: z.string().min(1),
      }),
      output: z.object({ deleted: z.boolean() }),
      invalidates: ["accountApiKeys"],
    }),
  },
  { exposure: "internal" },
);
