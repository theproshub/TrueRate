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

function multiplierFor(word: string | undefined): number {
  const w = (word ?? '').toLowerCase();
  if (w === 'billion' || w === 'b') return 1000;
  if (w === 'million' || w === 'm') return 1; // cbl_observations stores millions
  return 0.000001; // bare figure (e.g. "L$500,000") is a raw currency amount, not millions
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
