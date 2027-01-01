// CBL Statistics sync — cron route.
//
// Scheduled daily by JobWorkflow (cloudflare-worker.ts), which also alerts on
// failure and posts release notices; callable by hand with the secret. The sync
// itself lives in src/lib/jobs/sync-cbl.ts so the manual runner can use it
// without a Next runtime. This handler is the wrapper: auth, cache
// invalidation, JSON response.
//
// Env required: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET
// Auth: Authorization: Bearer <CRON_SECRET>.

import { syncCbl } from '@/lib/jobs/sync-cbl';
import { revalidatePath } from 'next/cache';

export const dynamic = 'force-dynamic';
export const maxDuration = 300; // Vercel-only setting; Cloudflare's limit is limits.cpu_ms in wrangler.jsonc

export async function GET(req: Request) {
  if (!process.env.CRON_SECRET || req.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response('Unauthorized', { status: 401 });
  }

  const result = await syncCbl();

  // Bust ISR caches so fresh data is served immediately
  revalidatePath('/api/rates');
  revalidatePath('/api/indicators');
  revalidatePath('/economy');
  revalidatePath('/markets');

  return Response.json(result);
}
