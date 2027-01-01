import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  evaluateJob,
  instanceId,
  isAlreadyExists,
  JOB_NAMES,
  JOB_SCHEDULES,
  JobFailedError,
  postAlert,
  runJob,
  summarize,
  type JobDeps,
  type StepConfig,
  type StepLike,
} from '@/lib/jobs/workflow';

/** Runs each step like Workflows does: 1 + retries.limit attempts, then throws. */
function fakeStep() {
  const calls: { name: string; attempts: number }[] = [];
  const step: StepLike = {
    async do<T>(name: string, config: StepConfig, callback: () => Promise<T>): Promise<T> {
      const record = { name, attempts: 0 };
      calls.push(record);
      const max = 1 + (config.retries?.limit ?? 5);
      let last: unknown;
      for (let i = 0; i < max; i++) {
        record.attempts++;
        try {
          return await callback();
        } catch (err) {
          last = err;
        }
      }
      throw last;
    },
  };
  return { step, calls };
}

function deps(route: () => Response | Promise<Response>, overrides: Partial<JobDeps> = {}) {
  return {
    callRoute: vi.fn(async () => route()),
    revalidate: vi.fn(async () => true),
    alert: vi.fn(async () => true),
    log: vi.fn(),
    ...overrides,
  } satisfies JobDeps;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

const cleanSync = { ok: true, series_synced: 360, failed_count: 2, failed: ['A', 'B'], release_findings: [] };

describe('evaluateJob', () => {
  it('passes a clean sync-cbl run and revalidates its tags', () => {
    const out = evaluateJob('sync-cbl', cleanSync);
    expect(out).toMatchObject({ degraded: false, notice: undefined, tags: ['rates', 'indicators'] });
  });

  it('degrades sync-cbl when more than 10% of series fail', () => {
    const out = evaluateJob('sync-cbl', { series_synced: 300, failed_count: 60 });
    expect(out.degraded).toBe(true);
    expect(out.degradedReason).toBe('60 of 360 series failed (threshold 10%)');
  });

  it('does not degrade at exactly 10%', () => {
    expect(evaluateJob('sync-cbl', { series_synced: 90, failed_count: 10 }).degraded).toBe(false);
  });

  it('degrades sync-cbl when release detection broke', () => {
    const out = evaluateJob('sync-cbl', { ...cleanSync, detection_error: 'index load failed: timeout' });
    expect(out).toMatchObject({ degraded: true, degradedReason: 'index load failed: timeout' });
  });

  it('turns release findings into a notice', () => {
    const out = evaluateJob('sync-cbl', {
      ...cleanSync,
      release_findings: [
        { kind: 'new_period', mnemonic: 'CPI', period_label: 'Nov-26', new_value: 10.2 },
      ],
    });
    expect(out.degraded).toBe(false);
    expect(out.notice).toContain('CBL warehouse changes detected');
    expect(out.notice).toContain('CPI gained Nov-26');
  });

  it('degrades snapshot-quotes when no live source was usable, and revalidates nothing', () => {
    const out = evaluateJob('snapshot-quotes', { ok: false, error: 'no live quotes available this run' });
    expect(out).toMatchObject({ degraded: true, tags: [] });
  });

  it('passes a good snapshot-quotes run', () => {
    expect(evaluateJob('snapshot-quotes', { ok: true })).toMatchObject({
      degraded: false,
      tags: ['rates', 'commodities'],
    });
  });

  it('degrades a partial generate-feed run', () => {
    expect(evaluateJob('generate-feed', { status: 'partial', skipped: false }).degraded).toBe(true);
  });

  it('revalidates nothing after a skipped generate-feed run', () => {
    expect(evaluateJob('generate-feed', { status: 'skipped', skipped: true })).toMatchObject({
      degraded: false,
      tags: [],
    });
  });
});

describe('summarize', () => {
  it('drops release_findings and trims long arrays', () => {
    const out = summarize({ failed: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], release_findings: [1], n: 3 });
    expect(out).toEqual({ failed: ['a', 'b', 'c', 'd', 'e', '…and 2 more'], n: 3 });
  });
});

describe('instanceId', () => {
  it('is one id per job per UTC day, within Workflows id rules', () => {
    const id = instanceId('snapshot-quotes', new Date('2027-01-01T22:30:00Z'));
    expect(id).toBe('snapshot-quotes-2027-01-01');
    for (const job of JOB_NAMES) {
      const each = instanceId(job, new Date());
      expect(each).toMatch(/^[a-zA-Z0-9_][a-zA-Z0-9-_]*$/);
      expect(each.length).toBeLessThanOrEqual(100);
    }
  });

  it('recognises the duplicate-instance error', () => {
    expect(isAlreadyExists(new Error('instance exists (instance.already_exists)'))).toBe(true);
    expect(isAlreadyExists(new Error('(body)'))).toBe(false);
    expect(isAlreadyExists('nope')).toBe(false);
  });
});

describe('postAlert', () => {
  it('reports false, without posting, when no webhook is configured', async () => {
    const fetchImpl = vi.fn();
    expect(await postAlert(undefined, 'x', fetchImpl)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts a Slack- and Discord-compatible body', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    expect(await postAlert('https://hooks.example/x', 'hello', fetchImpl)).toBe(true);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ text: 'hello', content: 'hello' });
  });
});

describe('runJob', () => {
  it('runs, revalidates and finishes without alerting on a clean run', async () => {
    const { step, calls } = fakeStep();
    const d = deps(() => json(cleanSync));
    const out = await runJob('sync-cbl', step, d);
    expect(out.degraded).toBe(false);
    expect(d.callRoute).toHaveBeenCalledWith('/api/cron/sync-cbl');
    expect(d.revalidate).toHaveBeenCalledWith(['rates', 'indicators']);
    expect(d.alert).not.toHaveBeenCalled();
    expect(calls.map((c) => c.name)).toEqual(['run sync-cbl', 'revalidate']);
  });

  it('never retries generate-feed, because it inserts', async () => {
    const { step, calls } = fakeStep();
    const d = deps(() => json({ ok: false, error: 'boom' }, 500));
    await expect(runJob('generate-feed', step, d)).rejects.toThrow('/api/cron/generate-feed returned HTTP 500: boom');
    expect(calls[0]).toEqual({ name: 'run generate-feed', attempts: 1 });
    expect(d.alert).toHaveBeenCalledWith(expect.stringContaining('TrueRate job generate-feed FAILED'));
  });

  it('retries sync-cbl once before failing', async () => {
    const { step, calls } = fakeStep();
    const d = deps(() => json({}, 502));
    await expect(runJob('sync-cbl', step, d)).rejects.toThrow('HTTP 502');
    expect(calls[0].attempts).toBe(2);
  });

  it('sends the notice, then alerts and fails a degraded run', async () => {
    const { step, calls } = fakeStep();
    const d = deps(() =>
      json({
        series_synced: 100,
        failed_count: 50,
        release_findings: [{ kind: 'revision', mnemonic: 'MPR', period_label: 'Dec-26', old_value: 17, new_value: 16.75 }],
      }),
    );
    await expect(runJob('sync-cbl', step, d)).rejects.toBeInstanceOf(JobFailedError);
    expect(calls.map((c) => c.name)).toEqual(['run sync-cbl', 'revalidate', 'notify', 'alert failure']);
    expect(d.alert).toHaveBeenNthCalledWith(1, expect.stringContaining('MPR Dec-26 restated'));
    expect(d.alert).toHaveBeenNthCalledWith(2, expect.stringContaining('50 of 150 series failed'));
  });

  it('treats a failed revalidation as a warning, not a failure', async () => {
    const { step } = fakeStep();
    const d = deps(() => json(cleanSync), { revalidate: vi.fn(async () => false) });
    await expect(runJob('sync-cbl', step, d)).resolves.toMatchObject({ degraded: false });
    expect(d.alert).not.toHaveBeenCalled();
    expect(d.log).toHaveBeenCalledWith(expect.stringContaining('WARN sync-cbl: revalidate failed'));
  });

  it('does not fail a successful run when the notice webhook is down', async () => {
    const { step } = fakeStep();
    const d = deps(
      () => json({ ...cleanSync, release_findings: [{ kind: 'new_period', mnemonic: 'CPI', period_label: 'Nov-26', new_value: 1 }] }),
      { alert: vi.fn(async () => { throw new Error('webhook down'); }) },
    );
    await expect(runJob('sync-cbl', step, d)).resolves.toMatchObject({ degraded: false });
  });

  it('keeps the job error when the failure alert itself throws', async () => {
    const { step } = fakeStep();
    const d = deps(() => json({ error: 'Unauthorized' }, 401), {
      alert: vi.fn(async () => { throw new Error('webhook down'); }),
    });
    await expect(runJob('snapshot-quotes', step, d)).rejects.toThrow('HTTP 401: Unauthorized');
  });
});

describe('wrangler.jsonc contract', () => {
  it('schedules exactly the crons that JOB_SCHEDULES maps to jobs', () => {
    const raw = readFileSync(join(process.cwd(), 'wrangler.jsonc'), 'utf8');
    const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
    expect([...config.triggers.crons].sort()).toEqual(Object.keys(JOB_SCHEDULES).sort());
    expect(new Set(Object.values(JOB_SCHEDULES))).toEqual(new Set(JOB_NAMES));
  });

  it('binds the job Workflow to the class the Worker exports', () => {
    const raw = readFileSync(join(process.cwd(), 'wrangler.jsonc'), 'utf8');
    const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
    expect(config.workflows).toEqual([
      { name: 'truerate-jobs', binding: 'JOB_WORKFLOW', class_name: 'JobWorkflow' },
    ]);
    const worker = readFileSync(join(process.cwd(), 'cloudflare-worker.ts'), 'utf8');
    expect(worker).toMatch(/export class JobWorkflow extends WorkflowEntrypoint/);
  });
});
