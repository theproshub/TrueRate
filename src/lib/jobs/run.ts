// Manual job runner, for running a job from a terminal:
//
//   npm run job:local -- sync-cbl
//
// Scheduled runs happen on Cloudflare (JobWorkflow in cloudflare-worker.ts).
// This runs the same job code directly, judges the result with the same rules
// (src/lib/jobs/workflow.ts), then asks the live site to drop the caches the
// job invalidated. `revalidatePath` only exists inside the Next runtime, so it
// goes through the site's own /api/revalidate endpoint.
//
// Env required: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
//               CRON_SECRET, TRUERATE_SITE_URL
//               AI_GATEWAY_API_KEY (generate-feed only)
//               JOB_ALERT_WEBHOOK_URL (optional: release notices)

import { syncCbl } from './sync-cbl';
import { snapshotQuotes } from './snapshot-quotes';
import { generateFeed } from './generate-feed';
import { evaluateJob, isJobName, JOB_NAMES, postAlert, type JobName } from './workflow';

const JOBS: Record<JobName, (log: (m: string) => void) => Promise<object>> = {
  'sync-cbl': syncCbl,
  'snapshot-quotes': snapshotQuotes,
  'generate-feed': generateFeed,
};

function log(message: string) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

/**
 * Ask the live site to revalidate. A failure here leaves the site serving stale
 * data until the cache TTL, but the data is already committed, so it is
 * reported rather than thrown.
 */
async function revalidate(tags: readonly string[]): Promise<void> {
  if (tags.length === 0) return;

  const siteUrl = process.env.TRUERATE_SITE_URL;
  const secret = process.env.CRON_SECRET;
  if (!siteUrl || !secret) {
    log('WARN revalidate skipped: TRUERATE_SITE_URL or CRON_SECRET is unset');
    return;
  }

  try {
    const res = await fetch(`${siteUrl.replace(/\/$/, '')}/api/revalidate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tags }),
    });
    if (res.ok) log(`revalidated: ${tags.join(', ')}`);
    else log(`WARN revalidate failed: HTTP ${res.status} ${await res.text()}`);
  } catch (err) {
    log(`WARN revalidate failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main() {
  const name = process.argv[2];
  if (!isJobName(name)) {
    console.error(`Unknown job ${JSON.stringify(name)}. Available: ${JOB_NAMES.join(', ')}`);
    process.exit(2);
  }

  log(`${name}: start`);
  const result = (await JOBS[name](log)) as Record<string, unknown>;
  const outcome = evaluateJob(name, result);
  log(`${name}: ${JSON.stringify(outcome.summary)}`);

  await revalidate(outcome.tags);
  if (outcome.notice) {
    try {
      const delivered = await postAlert(process.env.JOB_ALERT_WEBHOOK_URL, outcome.notice);
      log(delivered ? 'notice delivered' : `WARN notice not delivered\n${outcome.notice}`);
    } catch (err) {
      log(`WARN notice failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (outcome.degraded) {
    log(`${name}: FAILED — ${outcome.degradedReason ?? 'run completed but degraded'}`);
    process.exit(1);
  }
  log(`${name}: done`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
