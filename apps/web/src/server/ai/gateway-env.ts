import { env } from "~/env";
import {
  type AiGatewayEnvironment,
  aiGatewayEnvironment,
} from "~/server/ai/gateway-metadata";

/** This runtime's `environment` label, from runtime variables only. */
export function gatewayEnvironment(): AiGatewayEnvironment {
  return aiGatewayEnvironment({
    NODE_ENV: env.NODE_ENV,
    E2E_AUTH_TEST_MODE: env.E2E_AUTH_TEST_MODE,
    CI: process.env.CI,
  });
}
