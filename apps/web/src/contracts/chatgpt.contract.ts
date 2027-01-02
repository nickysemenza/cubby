import {
  chatGptAuthorization,
  chatGptAuthorizationHost,
  chatGptStatus,
} from "@cubby/schemas/chatgpt";
import { z } from "zod";

import { defineContract, query, mutation } from "~/contracts/define";

export const chatgptContract = defineContract(
  "chatgpt",
  {
    authorizationHost: query({
      native: { method: "chatGptAuthorizationHost" },
      input: z.undefined(),
      output: chatGptAuthorizationHost,
      cache: { profile: "live-status" },
    }),
    connect: mutation({
      native: { method: "connectChatGpt" },
      note: "Interactive ChatGPT OAuth connect after browser or native sign-in",
      input: chatGptAuthorization,
      output: chatGptStatus,
    }),
  },
  { exposure: "view", browserDomain: false },
);
