// Secrets wrangler.jsonc does not require, so `wrangler types` leaves them out: Storage's S3 key may be
// set after go-live (src/config.ts, photosReady).
interface Env {
  SUPABASE_S3_ACCESS_KEY_ID?: string;
  SUPABASE_S3_SECRET_ACCESS_KEY?: string;
  // Only in tests: vitest.config.ts passes it for scripts/dump-tools.sh.
  DUMP_TOOLS?: string;
  // "on" only in production, where the zone has image transformations (src/api/routes/attachments.ts).
  IMAGE_TRANSFORMS?: string;
}

declare namespace Cloudflare {
  interface Env {
    SUPABASE_S3_ACCESS_KEY_ID?: string;
    SUPABASE_S3_SECRET_ACCESS_KEY?: string;
    DUMP_TOOLS?: string;
    IMAGE_TRANSFORMS?: string;
  }
}
