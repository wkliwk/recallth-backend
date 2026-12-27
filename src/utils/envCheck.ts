export const REQUIRED_ENV = ['JWT_SECRET', 'MONGODB_URI', 'GOOGLE_GEMINI_API_KEY'] as const;
export const OPTIONAL_ENV = ['GOOGLE_CLIENT_ID', 'RESEND_API_KEY', 'FRONTEND_URL', 'PEXELS_API_KEY'] as const;

export interface EnvCheckResult {
  missing: string[];
  warnings: string[];
}

const isSet = (env: NodeJS.ProcessEnv, name: string): boolean => (env[name] ?? '').trim() !== '';

/** Reports variable names only; never values. */
export function checkEnv(env: NodeJS.ProcessEnv = process.env): EnvCheckResult {
  return {
    missing: REQUIRED_ENV.filter((n) => !isSet(env, n)),
    warnings: OPTIONAL_ENV.filter((n) => !isSet(env, n)),
  };
}

/** Logs warnings for optional vars; exits the process if a required var is missing. */
export function assertEnv(env: NodeJS.ProcessEnv = process.env): void {
  const { missing, warnings } = checkEnv(env);
  for (const envVar of warnings) {
    console.warn(`[config] Optional env var ${envVar} is not set; the related feature is disabled or uses a default.`);
  }
  if (missing.length > 0) {
    console.error(`[config] Missing required environment variable(s): ${missing.join(', ')}. Refusing to start.`);
    process.exit(1);
  }
}
