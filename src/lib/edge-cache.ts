/**
 * Page-cache policy for Cloudflare Workers Cache ("cache" in wrangler.jsonc).
 *
 * Workers Cache stores whatever the Worker's response headers allow, its key
 * ignores cookies, and it keeps a 200 with no Cache-Control for two hours. So
 * this is a strict allowlist: only the public pages and feeds below may be
 * stored, and every other response is marked `no-store`.
 *
 * The policy goes in `Cloudflare-CDN-Cache-Control`, which Cloudflare reads and
 * removes. Browsers still see the headers Next.js sent.
 */

const CDN_HEADER = 'Cloudflare-CDN-Cache-Control';

/** Seconds that a page may be served from cache. Publishing purges it sooner. */
const PAGE_TTL = 120;
const ARTICLE_TTL = 300;
const ANALYTICS_TTL = 900;
/** Seconds that an expired copy may still be served while a new one is built. */
const STALE_TTL = 600;

const PUBLIC_PAGES = new Set([
  '/',
  '/news',
  '/news/finance',
  '/markets',
  '/economy',
  '/small-business',
  '/technology',
]);

/** Public JSON routes. Each sets its own s-maxage, but only on good data. */
const PUBLIC_API = new Set([
  '/api/rates',
  '/api/indicators',
  '/api/commodities',
  '/api/feed',
  '/api/news',
]);

function pageTtl(pathname: string): number | null {
  if (PUBLIC_PAGES.has(pathname)) return PAGE_TTL;
  if (pathname === '/analytics') return ANALYTICS_TTL;
  if (/^\/news\/[^/]+$/.test(pathname)) return ARTICLE_TTL;
  if (/^\/(economy|technology)\/[^/]+$/.test(pathname)) return PAGE_TTL;
  return null;
}

/** The CDN cache policy for one response. `no-store` unless clearly public. */
export function edgeCachePolicy(request: Request, response: Response): string {
  const url = new URL(request.url);

  if (request.method !== 'GET' && request.method !== 'HEAD') return 'no-store';
  if (response.status !== 200 || response.headers.has('set-cookie')) return 'no-store';
  // Searches and in-app navigations (?_rsc=…) vary by more than the path.
  if (url.search !== '' || request.headers.has('rsc')) return 'no-store';

  const type = response.headers.get('content-type') ?? '';

  if (PUBLIC_API.has(url.pathname)) {
    const sMaxAge = /(?:^|,)\s*s-maxage=(\d+)/i.exec(response.headers.get('cache-control') ?? '');
    return sMaxAge ? `public, max-age=${sMaxAge[1]}` : 'no-store';
  }

  const ttl = pageTtl(url.pathname);
  if (ttl === null || !type.startsWith('text/html')) return 'no-store';
  return `public, max-age=${ttl}, stale-while-revalidate=${STALE_TTL}`;
}

/** Returns the response with the CDN cache policy set. */
export function withEdgeCachePolicy(request: Request, response: Response): Response {
  const policy = edgeCachePolicy(request, response);
  const out = new Response(response.body, response);
  out.headers.set(CDN_HEADER, policy);
  // Next.js varies pages on its navigation headers. Those requests are never
  // stored (above), so a stored page has a single variant.
  if (policy !== 'no-store') out.headers.delete('vary');
  return out;
}

/**
 * True when a request changed published content, so cached pages must go:
 * an admin save, or an authorised call to /api/revalidate. A save can end in a
 * 303 (a server action's redirect). Rejected requests never purge: the admin
 * gate answers 307, and /api/revalidate answers 401.
 */
export function shouldPurgeAfter(request: Request, response: Response): boolean {
  if (request.method !== 'POST' || !(response.ok || response.status === 303)) return false;
  const { pathname } = new URL(request.url);
  return pathname === '/admin' || pathname.startsWith('/admin/') || pathname === '/api/revalidate';
}
