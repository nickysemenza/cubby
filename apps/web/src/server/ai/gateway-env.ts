import {
  type AiGatewayEnvironment,
  aiGatewayEnvironment,
} from "@cubby/shared/ai/gateway-metadata";

import { env } from "~/env";

/** This runtime's `environment` label, from runtime variables only. */
export function gatewayEnvironment(): AiGatewayEnvironment {
  return aiGatewayEnvironment({
    NODE_ENV: env.NODE_ENV,
    E2E_AUTH_TEST_MODE: env.E2E_AUTH_TEST_MODE,
    CI: process.env.CI,
  });
}
