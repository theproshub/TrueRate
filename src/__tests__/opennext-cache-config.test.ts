// Contract tests for the OpenNext page cache. The pieces live in three files
// that nothing else checks against each other: a binding the Worker does not
// export, or a class with no migration, fails only at deploy time.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

const read = (file: string) => readFileSync(join(process.cwd(), file), 'utf8');
const wrangler = JSON.parse(read('wrangler.jsonc').replace(/^\s*\/\/.*$/gm, ''));
const worker = read('cloudflare-worker.ts');
const openNext = read('open-next.config.ts');

const CACHE_CLASSES = ['DOQueueHandler', 'DOShardedTagCache'];

describe('OpenNext page cache', () => {
  it('uses R2 behind a regional cache, the DO tag cache and the DO queue', () => {
    expect(openNext).toMatch(/incrementalCache:\s*withRegionalCache\(r2IncrementalCache/);
    expect(openNext).toMatch(/tagCache:\s*doShardedTagCache\(/);
    expect(openNext).toMatch(/queue:\s*doQueue/);
    expect(openNext).toMatch(/enableCacheInterception:\s*true/);
  });

  it('binds the R2 bucket under the name the adapter reads', () => {
    expect(wrangler.r2_buckets).toContainEqual({
      binding: 'NEXT_INC_CACHE_R2_BUCKET',
      bucket_name: 'truerate-inc-cache',
    });
  });

  it('binds the queue and tag cache Durable Objects', () => {
    expect(wrangler.durable_objects.bindings).toEqual(
      expect.arrayContaining([
        { name: 'NEXT_CACHE_DO_QUEUE', class_name: 'DOQueueHandler' },
        { name: 'NEXT_TAG_CACHE_DO_SHARDED', class_name: 'DOShardedTagCache' },
      ]),
    );
  });

  it('gives every Durable Object class a SQLite migration', () => {
    const migrated = wrangler.migrations.flatMap((m: { new_sqlite_classes?: string[] }) => m.new_sqlite_classes ?? []);
    for (const cls of CACHE_CLASSES) expect(migrated).toContain(cls);
  });

  it('re-exports the Durable Object classes from the custom Worker entry', () => {
    for (const cls of CACHE_CLASSES) {
      expect(worker).toMatch(new RegExp(`export \\{[^}]*\\b${cls}\\b[^}]*\\} from "\\./\\.open-next/worker\\.js"`));
    }
  });

  it('lets the queue reach this Worker through a self-reference', () => {
    expect(wrangler.services).toContainEqual({ binding: 'WORKER_SELF_REFERENCE', service: wrangler.name });
  });

  it('keeps the cache bindings out of PR previews, so previews cannot write the production cache', () => {
    for (const key of ['r2_buckets', 'durable_objects', 'services']) {
      expect(wrangler.previews?.[key]).toBeUndefined();
    }
  });
});
