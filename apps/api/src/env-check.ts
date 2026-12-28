// Fail loudly at boot if any secret is missing — no dev fallbacks in prod.
// Imported first by index.ts: imports are hoisted, so a check written inline
// there would run only after every module that reads these had loaded.
const REQUIRED = ['DATABASE_URL', 'REDIS_URL', 'AUTH_SECRET', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'AUTH_GITHUB_ID', 'AUTH_GITHUB_SECRET'];
for (const k of REQUIRED) if (!process.env[k]) throw new Error(`Missing required env var: ${k}`);
