// Scheduled-job orchestration for Cloudflare Workflows.
//
// The jobs themselves stay in the /api/cron/* routes (one implementation
// each). This module decides what a route's result means — failed, degraded,
// worth a notice — and drives the steps around it: run, revalidate, notify,
// alert. cloudflare-worker.ts wires it to a real WorkflowStep; tests wire it
// to a fake one.
//
// Pure: no `next/*`, no Supabase, no `cloudflare:*` imports. The Worker
// bundles this file directly, outside the Next.js build.

import { formatReleaseNotice, type ReleaseFinding } from './cbl-releases';

export const JOB_NAMES = ['sync-cbl', 'snapshot-quotes', 'generate-feed'] as const;
export type JobName = (typeof JOB_NAMES)[number];

export function isJobName(value: unknown): value is JobName {
  return typeof value === 'string' && (JOB_NAMES as readonly string[]).includes(value);
}

/** The route that runs each job. */
export const JOB_ROUTES: Record<JobName, string> = {
  'sync-cbl': '/api/cron/sync-cbl',
  'snapshot-quotes': '/api/cron/snapshot-quotes',
  'generate-feed': '/api/cron/generate-feed',
};

/** Cron expression → job. Must match "triggers.crons" in wrangler.jsonc (UTC). */
export const JOB_SCHEDULES: Record<string, JobName> = {
  '0 6 * * *': 'generate-feed',
  '5 6 * * *': 'sync-cbl',
  '30 22 * * *': 'snapshot-quotes',
};

/** /api/revalidate tags each job invalidates after a successful run. */
export const JOB_REVALIDATE_TAGS: Record<JobName, readonly string[]> = {
  'sync-cbl': ['rates', 'indicators'],
  'snapshot-quotes': ['rates', 'commodities'],
  'generate-feed': ['feed'],
};

/**
 * Retries for the run step. Workflows retry a step 5 times unless told
 * otherwise, so every job sets this. sync-cbl and snapshot-quotes only upsert,
 * so a retry is safe. generate-feed INSERTs and must never run twice.
 */
export const RUN_RETRIES: Record<JobName, number> = {
  'sync-cbl': 1,
  'snapshot-quotes': 2,
  'generate-feed': 0,
};

/** Fraction of series that may fail before a sync-cbl run counts as degraded. */
export const FAILURE_THRESHOLD = 0.1;

/** Longest notice or alert posted to the webhook (Slack/Discord limits). */
const MAX_MESSAGE = 3_500;

export interface JobOutcome {
  /** The run finished but not cleanly: treated as a failure, and alerted. */
  degraded: boolean;
  degradedReason?: string;
  /** Succeeded, but worth telling a human. Posted to JOB_ALERT_WEBHOOK_URL. */
  notice?: string;
  /** Tags to revalidate. Empty when the run changed nothing. */
  tags: readonly string[];
  /** Small, log-safe copy of the route's result. */
  summary: Record<string, unknown>;
}

type Result = Record<string, unknown>;

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Trim long arrays before logging or persisting. A full list of 364 failed
 * mnemonics buries the one field that explains the failure, and a Workflow
 * step result is capped at 1 MiB.
 */
export function summarize(result: Result): Result {
  const out: Result = {};
  for (const [key, value] of Object.entries(result)) {
    if (key === 'release_findings') continue;
    if (Array.isArray(value) && value.length > 5) {
      out[key] = [...value.slice(0, 5), `…and ${value.length - 5} more`];
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function truncate(text: string, max = MAX_MESSAGE): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** What a job's result means. Mirrors the droplet runner's rules exactly. */
export function evaluateJob(job: JobName, result: Result): JobOutcome {
  const summary = summarize(result);

  switch (job) {
    case 'sync-cbl': {
      const failed = num(result.failed_count);
      const total = num(result.series_synced) + failed;
      // A handful of transient portal errors is normal. A large fraction
      // failing means the portal changed shape or is down.
      const massFailure = total > 0 && failed / total > FAILURE_THRESHOLD;
      // Detection breaking is degraded-but-synced: the data committed, but we
      // cannot say what changed, and that silence hides every other failure.
      const detectionError = str(result.detection_error);
      const findings = Array.isArray(result.release_findings)
        ? (result.release_findings as ReleaseFinding[])
        : [];
      const notice = formatReleaseNotice(findings);
      return {
        degraded: massFailure || detectionError !== undefined,
        degradedReason: massFailure
          ? `${failed} of ${total} series failed (threshold ${FAILURE_THRESHOLD * 100}%)`
          : detectionError,
        notice: notice === undefined ? undefined : truncate(notice),
        tags: JOB_REVALIDATE_TAGS[job],
        summary,
      };
    }

    case 'snapshot-quotes': {
      // ok:false means every live feed was unusable: nothing was written, and
      // a day with no close leaves a hole in the series.
      const ok = result.ok !== false;
      return {
        degraded: !ok,
        degradedReason: ok
          ? undefined
          : 'no live quote source returned usable data — nothing written',
        tags: ok ? JOB_REVALIDATE_TAGS[job] : [],
        summary,
      };
    }

    case 'generate-feed': {
      const partial = result.status === 'partial';
      // A skipped run changed nothing, so there is nothing to revalidate.
      return {
        degraded: partial,
        degradedReason: partial ? 'at least one card generator failed — see detail' : undefined,
        tags: result.skipped === true ? [] : JOB_REVALIDATE_TAGS[job],
        summary,
      };
    }
  }
}

/** One Workflow instance per job per UTC day, so a repeated trigger is a no-op. */
export function instanceId(job: JobName, at: Date): string {
  return `${job}-${at.toISOString().slice(0, 10)}`;
}

/** True for the error Workflows throws when an instance id is already taken. */
export function isAlreadyExists(err: unknown): boolean {
  return err instanceof Error && err.message.includes('(instance.already_exists)');
}

/**
 * Post a message to the alert webhook (Slack and Discord both accept this
 * body). A missing webhook is reported, never thrown: the caller decides
 * whether that matters.
 */
export async function postAlert(
  url: string | undefined,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!url) return false;
  const body = truncate(text);
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: body, content: body }),
  });
  return res.ok;
}

// ── Workflow orchestration ──────────────────────────────────────────────────

/** The subset of Cloudflare's WorkflowStep this module uses. */
export interface StepConfig {
  retries?: { limit: number; delay: string | number; backoff?: 'constant' | 'linear' | 'exponential' };
  timeout?: string | number;
}
export interface StepLike {
  do<T>(name: string, config: StepConfig, callback: () => Promise<T>): Promise<T>;
}

export interface JobDeps {
  /** Calls a job route through the Next.js handler, authorised. */
  callRoute(path: string): Promise<Response>;
  /** Revalidates tags and purges the page cache. Resolves false on failure. */
  revalidate(tags: readonly string[]): Promise<boolean>;
  /** Posts to the alert webhook. Resolves false when none is configured. */
  alert(text: string): Promise<boolean>;
  log(message: string): void;
}

export class JobFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobFailedError';
  }
}

async function readJson(res: Response): Promise<Result> {
  try {
    const body: unknown = await res.json();
    return body && typeof body === 'object' ? (body as Result) : {};
  } catch {
    return {};
  }
}

/**
 * Run one job as Workflow steps. Throws when the job failed or degraded, so
 * the instance ends Errored in the dashboard — after the alert has been sent.
 */
export async function runJob(job: JobName, step: StepLike, deps: JobDeps): Promise<JobOutcome> {
  const path = JOB_ROUTES[job];
  try {
    const outcome = await step.do(
      `run ${job}`,
      {
        retries: { limit: RUN_RETRIES[job], delay: '1 minute', backoff: 'constant' },
        timeout: '30 minutes',
      },
      async () => {
        const res = await deps.callRoute(path);
        const body = await readJson(res);
        if (!res.ok) {
          const reason = str(body.error) ?? res.statusText;
          throw new Error(`${path} returned HTTP ${res.status}${reason ? `: ${reason}` : ''}`);
        }
        return evaluateJob(job, body);
      },
    );
    deps.log(`${job}: ${JSON.stringify(outcome.summary)}`);

    if (outcome.tags.length > 0) {
      // The data is already committed. A failed revalidation leaves stale
      // pages until the cache TTL, so it is logged, not fatal.
      try {
        await step.do(
          'revalidate',
          { retries: { limit: 3, delay: '30 seconds', backoff: 'exponential' } },
          async () => {
            if (!(await deps.revalidate(outcome.tags))) throw new Error('revalidate failed');
            return true;
          },
        );
      } catch (err) {
        deps.log(`WARN ${job}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (outcome.notice) {
      const notice = outcome.notice;
      let delivered = false;
      try {
        delivered = await step.do(
          'notify',
          { retries: { limit: 2, delay: '30 seconds', backoff: 'exponential' } },
          () => deps.alert(notice),
        );
      } catch (err) {
        deps.log(`WARN ${job}: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Undelivered, the notice still reaches the Worker logs.
      if (!delivered) deps.log(`WARN ${job}: notice not delivered (JOB_ALERT_WEBHOOK_URL unset?)\n${notice}`);
    }

    if (outcome.degraded) {
      throw new JobFailedError(outcome.degradedReason ?? 'run completed but degraded');
    }
    deps.log(`${job}: done`);
    return outcome;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    deps.log(`${job}: FAILED — ${reason}`);
    // A broken webhook must not replace the job's own error.
    let delivered = false;
    try {
      delivered = await step.do(
        'alert failure',
        { retries: { limit: 2, delay: '30 seconds', backoff: 'exponential' } },
        () => deps.alert(`TrueRate job ${job} FAILED\n\n${reason}`),
      );
    } catch (alertErr) {
      deps.log(`WARN ${job}: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`);
    }
    if (!delivered) deps.log(`WARN ${job}: failure alert not delivered`);
    throw err;
  }
}
