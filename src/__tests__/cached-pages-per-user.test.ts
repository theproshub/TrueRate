// Pages the Workers Cache stores are shared by every visitor: its key ignores
// cookies. A page that reads the visitor's session renders one person's state
// into HTML that everyone then receives. (It happened: /news/[id] baked the
// reader's "saved" state into the cached article for up to 5 minutes.)
// Per-user state on these pages must load in the browser instead.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { edgeCachePolicy } from '@/lib/edge-cache';
import { hasSupabaseSession } from '@/lib/supabase/session-cookie';

/** Each edge-cached route, with a sample URL and its page file. */
const CACHED_PAGES: [url: string, file: string][] = [
  ['/', 'src/app/page.tsx'],
  ['/news', 'src/app/news/page.tsx'],
  ['/news/finance', 'src/app/news/finance/page.tsx'],
  ['/news/some-story', 'src/app/news/[id]/page.tsx'],
  ['/markets', 'src/app/markets/page.tsx'],
  ['/economy', 'src/app/economy/page.tsx'],
  ['/economy/trade', 'src/app/economy/[topic]/page.tsx'],
  ['/small-business', 'src/app/small-business/page.tsx'],
  ['/technology', 'src/app/technology/page.tsx'],
  ['/technology/ai', 'src/app/technology/[topic]/page.tsx'],
  ['/analytics', 'src/app/analytics/page.tsx'],
];

/** Reading any of these makes the HTML depend on who is asking. */
const PER_USER = [
  /@\/lib\/supabase\/server['"]/,
  /@\/lib\/saved-articles['"]/,
  /\bcookies\(\)/,
  /\bauth\.getUser\(/,
];

describe('edge-cached pages render the same HTML for everyone', () => {
  const html = new Response('<html></html>', { headers: { 'content-type': 'text/html' } });

  it.each(CACHED_PAGES)('%s is edge-cached (keeps this list honest)', (url) => {
    expect(edgeCachePolicy(new Request(`https://truerateliberia.com${url}`), html)).not.toBe('no-store');
  });

  it.each(CACHED_PAGES)('%s reads no per-user state on the server', (_url, file) => {
    const source = readFileSync(join(process.cwd(), file), 'utf8');
    for (const pattern of PER_USER) expect(source).not.toMatch(pattern);
  });
});

describe('hasSupabaseSession', () => {
  it('finds the auth cookie, whole or chunked', () => {
    expect(hasSupabaseSession('sb-xryhgfpudlpcxgpsytcc-auth-token=base64-abc')).toBe(true);
    expect(hasSupabaseSession('theme=dark; sb-xryhgfpudlpcxgpsytcc-auth-token.0=base64-abc')).toBe(true);
  });

  it('ignores other cookies, including the PKCE verifier', () => {
    expect(hasSupabaseSession('')).toBe(false);
    expect(hasSupabaseSession('theme=dark; _fbp=fb.1.2')).toBe(false);
    expect(hasSupabaseSession('sb-xryhgfpudlpcxgpsytcc-auth-token-code-verifier=abc')).toBe(false);
  });

  it('treats an emptied cookie as signed out', () => {
    expect(hasSupabaseSession('sb-xryhgfpudlpcxgpsytcc-auth-token=')).toBe(false);
  });
});
