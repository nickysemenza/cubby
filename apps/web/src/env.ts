import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";

export const env = createEnv({
  server: {
    DATABASE_URL: z.string().url().optional(),
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    APP_ORIGIN: z.string().url().optional(),
    R2_BUCKET_NAME: z.string().min(1),
    R2_PUBLIC_URL: z.string().url(),
    R2_KEY_PREFIX: z.string().min(1).default("cubby-dev"),
    // Dev/E2E: skip the upcitemdb fallback and answer from UpcLookupCache only.
    UPC_UPSTREAM_DISABLED: z.enum(["true", "false"]).default("false"),
    // Deployed Workers read this from Secrets Store, never from process.env;
    // `getAuthConfiguration` requires it.
    BETTER_AUTH_SECRET: z.string().min(1).optional(),
    BETTER_AUTH_URL: z.string().url().optional(),
    // Personal instance: signup is closed unless this is explicitly "true".
    ALLOW_SIGNUP: z.enum(["true", "false"]).default("false"),
    // E2E-only (wrangler --var in e2e-global-setup): serve plain (non-Secure,
    // unprefixed) auth cookies so WebKit accepts them over http. See auth.ts.
    INSECURE_AUTH_COOKIES: z.enum(["true", "false"]).default("false"),
    // E2E-only: the harness shares one local Worker identity across the whole
    // suite, so Better Auth's production request limit would reject healthy
    // parallel browser traffic. Never enable this in a deployed Worker.
    E2E_AUTH_TEST_MODE: z.enum(["true", "false"]).default("false"),
    E2E_GOOGLE_PROVIDER_URL: z.url().optional(),
    AI_GATEWAY_API_KEY: z.string().min(1).optional(),
    GOOGLE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
    // How command search ranks candidates. Unset everywhere but production, where
    // Neon has the `lakebase_text` extension; unsetting it there is the rollback.
    LEXICAL_SEARCH_INDEX: z.enum(["lakebase"]).optional(),
    PORT: z.coerce.number().int().positive().optional(),
  },

  clientPrefix: "VITE_",

  client: {},

  runtimeEnv: {
    // E2E_DATABASE_URL takes precedence - it won't be overwritten by Vite's .env loading
    DATABASE_URL: process.env.E2E_DATABASE_URL || process.env.DATABASE_URL,
    NODE_ENV: process.env.NODE_ENV,
    APP_ORIGIN: process.env.APP_ORIGIN,
    R2_BUCKET_NAME: process.env.R2_BUCKET_NAME,
    R2_PUBLIC_URL: process.env.R2_PUBLIC_URL,
    R2_KEY_PREFIX: process.env.R2_KEY_PREFIX,
    UPC_UPSTREAM_DISABLED: process.env.UPC_UPSTREAM_DISABLED,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    ALLOW_SIGNUP: process.env.ALLOW_SIGNUP,
    INSECURE_AUTH_COOKIES: process.env.INSECURE_AUTH_COOKIES,
    E2E_AUTH_TEST_MODE: process.env.E2E_AUTH_TEST_MODE,
    E2E_GOOGLE_PROVIDER_URL: process.env.E2E_GOOGLE_PROVIDER_URL,
    AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    LEXICAL_SEARCH_INDEX: process.env.LEXICAL_SEARCH_INDEX,
    PORT: process.env.PORT,
  },

  skipValidation: !!process.env.SKIP_ENV_VALIDATION,
  emptyStringAsUndefined: true,
});
