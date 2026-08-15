// src/lib/verify/claims.ts
// Numeric claim extraction. Ported from the Deno MCP tool
// (supabase/functions/truerate-mcp/index.ts) so the app and the MCP server apply
// the same interpretation. Pure — no I/O.
//
// Currency values are normalised to MILLIONS, matching how cbl_observations
// stores them.

import type { ArticleInput, Claim } from './types';
import { bodyParagraphs } from './rules';

const CONTEXT_BEFORE = 40;
const CONTEXT_AFTER = 40;

// KNOWN AMBIGUITY: a bare currency figure with no magnitude word and no thousands
// separator (e.g. "US$5.2" in running prose) is treated as a raw currency amount
// and divided down to 1/1,000,000th, same as "L$500,000". That is correct when the
// figure really is raw. It is wrong when the sentence elliptically drops "million"
// after a prior sentence already established the magnitude ("Revenue was US$304.5
// million... US$5.2 was earned from fees alone." — the second figure means US$5.2
// million, not five-and-a-fifth US dollars). CLAUDE.md bans bare "$" but not bare
// magnitude, so this ambiguity is real, not hypothetical. We do not attempt to
// resolve it here — there is no reliable local signal to distinguish the two cases.
// The consequence downstream (Task 4's matcher) is benign: a wrongly-shrunk value
// like 0.0000052 will not equal any real cbl_observations figure and the claim
// surfaces as UNMATCHED, not as a false match against the wrong series/period. Task
// 4 must not treat such claims as verified ground truth.
function multiplierFor(word: string | undefined): number {
  const w = (word ?? '').toLowerCase();
  if (w === 'billion' || w === 'b') return 1000;
  if (w === 'million' || w === 'm') return 1; // cbl_observations stores millions
  return 1 / 1_000_000; // bare figure (e.g. "L$500,000") is a raw currency amount, not millions
}

function contextAround(text: string, start: number, length: number): string {
  return text
    .slice(Math.max(0, start - CONTEXT_BEFORE), Math.min(text.length, start + length + CONTEXT_AFTER))
    .trim();
}

/** Extract every numeric claim from one part of an article. */
function claimsIn(where: string, text: string): Claim[] {
  const out: Claim[] = [];
  // Spans already consumed by a currency match, so the index pattern cannot
  // re-read "304.5" out of "US$304.5 million" as a bare index value.
  const consumed: [number, number][] = [];
  const overlaps = (start: number, end: number) =>
    consumed.some(([s, e]) => start < e && end > s);

  const currency: [RegExp, Claim['unit']][] = [
    [/US\$([\d,]+\.?\d*)\s*(million|billion|M|B)?/gi, 'USD_M'],
    [/L\$([\d,]+\.?\d*)\s*(billion|million|B|M)?/gi, 'LRD_M'],
  ];
  for (const [pattern, unit] of currency) {
    for (const m of text.matchAll(pattern)) {
      const raw = parseFloat(m[1].replace(/,/g, ''));
      if (!Number.isFinite(raw)) continue;
      const start = m.index ?? 0;
      consumed.push([start, start + m[0].length]);
      out.push({
        text: m[0],
        value: raw * multiplierFor(m[2]),
        unit,
        where,
        context: contextAround(text, start, m[0].length),
      });
    }
  }

  for (const m of text.matchAll(/(\d{2,3}\.\d{1,2})\s*(?:LRD|per\s*(?:US\s*)?dollar|per\s*USD)/gi)) {
    const start = m.index ?? 0;
    if (overlaps(start, start + m[0].length)) continue;
    consumed.push([start, start + m[0].length]);
    out.push({
      text: m[0],
      value: parseFloat(m[1]),
      unit: 'rate',
      where,
      context: contextAround(text, start, m[0].length),
    });
  }

  for (const m of text.matchAll(/([\d]+\.?\d*)\s*(?:percent|%)/gi)) {
    const value = parseFloat(m[1]);
    if (!(value > 0.01 && value < 200)) continue;
    const start = m.index ?? 0;
    if (overlaps(start, start + m[0].length)) continue;
    consumed.push([start, start + m[0].length]);
    out.push({
      text: m[0],
      value,
      unit: 'pct',
      where,
      context: contextAround(text, start, m[0].length),
    });
  }

  // Index pattern runs last and only reads `overlaps` — it never pushes onto
  // `consumed`. Harmless today because nothing runs after it, but if a future
  // pattern is added or these are reordered, it would not see index matches as
  // consumed. Push here too if that ever changes.
  for (const m of text.matchAll(/\b(\d{3,4}\.\d{1,2})\b/g)) {
    const value = parseFloat(m[1]);
    if (!(value > 100 && value < 5000)) continue;
    const start = m.index ?? 0;
    if (overlaps(start, start + m[0].length)) continue;
    out.push({
      text: m[1],
      value,
      unit: 'index',
      where,
      context: contextAround(text, start, m[0].length),
    });
  }

  return out;
}

export function extractClaims(article: ArticleInput): Claim[] {
  const parts: [string, string | null][] = [
    ['title', article.title],
    ['dek', article.dek],
    ...bodyParagraphs(article.body).map((p, i) => [`body ¶${i + 1}`, p] as [string, string]),
  ];

  const out: Claim[] = [];
  for (const [where, text] of parts) {
    if (text) out.push(...claimsIn(where, text));
  }
  return out;
}
