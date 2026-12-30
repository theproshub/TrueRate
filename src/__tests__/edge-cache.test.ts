import { describe, it, expect } from 'vitest';
import { edgeCachePolicy, shouldPurgeAfter, withEdgeCachePolicy } from '@/lib/edge-cache';

const req = (path: string, init?: RequestInit) => new Request(`https://truerateliberia.com${path}`, init);
const html = (headers: Record<string, string> = {}, status = 200) =>
  new Response('<html></html>', { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });

describe('edgeCachePolicy', () => {
  it.each(['/', '/news', '/news/finance', '/news/some-story', '/markets', '/economy/trade', '/technology/ai', '/analytics'])(
    'stores the public page %s',
    (path) => expect(edgeCachePolicy(req(path), html())).toMatch(/^public, max-age=\d+, stale-while-revalidate=600$/),
  );

  it.each(['/admin', '/admin/articles', '/saved', '/watchlist', '/sign-in', '/auth/callback', '/api/views', '/api/news', '/api/cron/sync-cbl', '/unknown'])(
    'never stores %s',
    (path) => expect(edgeCachePolicy(req(path), html())).toBe('no-store'),
  );

  it('never stores a response that sets a cookie', () => {
    expect(edgeCachePolicy(req('/'), html({ 'set-cookie': 'sb-x-auth-token=1' }))).toBe('no-store');
  });

  it('never stores searches, in-app navigations, errors or writes', () => {
    expect(edgeCachePolicy(req('/news?q=rice'), html())).toBe('no-store');
    expect(edgeCachePolicy(req('/news?_rsc=abc'), html())).toBe('no-store');
    expect(edgeCachePolicy(req('/news', { headers: { rsc: '1' } }), html())).toBe('no-store');
    expect(edgeCachePolicy(req('/news/missing'), html({}, 404))).toBe('no-store');
    expect(edgeCachePolicy(req('/'), html({}, 500))).toBe('no-store');
    expect(edgeCachePolicy(req('/', { method: 'POST' }), html())).toBe('no-store');
  });

  it('stores public API data only when the route marked it cacheable', () => {
    const json = (cc?: string) => new Response('{}', { headers: { 'content-type': 'application/json', ...(cc ? { 'cache-control': cc } : {}) } });
    expect(edgeCachePolicy(req('/api/rates'), json('public, s-maxage=900, stale-while-revalidate=300'))).toBe('public, max-age=900');
    expect(edgeCachePolicy(req('/api/rates'), json())).toBe('no-store');
  });
});

describe('withEdgeCachePolicy', () => {
  it('keeps the browser headers and always sets a policy', () => {
    const out = withEdgeCachePolicy(req('/'), html({ 'cache-control': 'private, no-store', vary: 'rsc' }));
    expect(out.headers.get('cache-control')).toBe('private, no-store');
    expect(out.headers.get('cloudflare-cdn-cache-control')).toMatch(/^public/);
    expect(out.headers.has('vary')).toBe(false);
    expect(withEdgeCachePolicy(req('/saved'), html()).headers.get('cloudflare-cdn-cache-control')).toBe('no-store');
  });
});

describe('shouldPurgeAfter', () => {
  it('purges after a successful admin save or revalidate call only', () => {
    expect(shouldPurgeAfter(req('/admin/articles/new', { method: 'POST' }), html())).toBe(true);
    expect(shouldPurgeAfter(req('/admin/articles/new', { method: 'POST' }), new Response(null, { status: 303 }))).toBe(true);
    expect(shouldPurgeAfter(req('/api/revalidate', { method: 'POST' }), html())).toBe(true);
    expect(shouldPurgeAfter(req('/api/revalidate', { method: 'POST' }), html({}, 401))).toBe(false);
    expect(shouldPurgeAfter(req('/admin/articles', { method: 'POST' }), html({}, 307))).toBe(false);
    expect(shouldPurgeAfter(req('/api/views', { method: 'POST' }), html())).toBe(false);
    expect(shouldPurgeAfter(req('/admin/articles'), html())).toBe(false);
  });
});
