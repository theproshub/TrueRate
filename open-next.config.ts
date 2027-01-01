import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import r2IncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";
import { withRegionalCache } from "@opennextjs/cloudflare/overrides/incremental-cache/regional-cache";
import doShardedTagCache from "@opennextjs/cloudflare/overrides/tag-cache/do-sharded-tag-cache";
import doQueue from "@opennextjs/cloudflare/overrides/queue/do-queue";

// Next.js's own cache (ISR pages, `export const revalidate`, revalidatePath),
// stored on Cloudflare. Without this, every cached page was re-rendered and
// re-queried from Supabase on each request, and revalidatePath did nothing.
// Docs: https://opennext.js.org/cloudflare/caching
//
// Layers, outermost first:
//   1. Workers Cache ("cache" in wrangler.jsonc, policy in src/lib/edge-cache.ts),
//      purged by cloudflare-worker.ts after admin saves and /api/revalidate.
//   2. Regional cache: a per-location copy of R2 entries, so most hits skip R2.
//   3. R2 (NEXT_INC_CACHE_R2_BUCKET): the durable store, filled on deploy.
// The tag cache records revalidatePath/revalidateTag times. It is checked on
// regional hits too (the Next 16 default), so a revalidation is never masked.
//
// No OpenNext zone purge (`cachePurge`): layer 1 is already purged by the
// Worker, and the zone purge would need a separate API token.
//
// Every binding is optional at run time: without one (PR previews) the adapter
// skips that layer and renders normally.
export default defineCloudflareConfig({
  incrementalCache: withRegionalCache(r2IncrementalCache, { mode: "long-lived" }),
  // Sharded Durable Objects: no table to create (unlike D1), and the adapter's
  // recommended tag cache for sites beyond the smallest.
  tagCache: doShardedTagCache({ baseShardSize: 12 }),
  // Background ISR regeneration, de-duplicated so a burst of visits to a stale
  // page renders it once.
  queue: doQueue,
  // Serve cached pages before loading the Next.js server. Incompatible only
  // with PPR, which TrueRate does not use.
  enableCacheInterception: true,
});
