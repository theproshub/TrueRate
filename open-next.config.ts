import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// Default setup: no shared ISR cache yet. Pages still work; revalidated pages
// are re-rendered on request. Add an R2 incremental cache later if needed:
// https://opennext.js.org/cloudflare/caching
export default defineCloudflareConfig({});
