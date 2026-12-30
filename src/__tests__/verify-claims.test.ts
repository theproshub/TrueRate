// src/__tests__/verify-claims.test.ts
import { describe, it, expect } from 'vitest';
import { extractClaims } from '@/lib/verify/claims';
import type { ArticleInput } from '@/lib/verify/types';

const withBody = (body: string): ArticleInput => ({
  title: 'Test',
  dek: null,
  body,
  macroTags: ['X'],
});

const valuesOf = (body: string) => extractClaims(withBody(body)).map((c) => c.value);

describe('extractClaims', () => {
  it('normalises US$ billions to millions', () => {
    const c = extractClaims(withBody('Exports reached US$2.07 billion in 2025.'));
    expect(c[0].value).toBe(2070);
    expect(c[0].unit).toBe('USD_M');
  });

  it('keeps US$ millions as millions', () => {
    expect(valuesOf('Revenue was US$304.5 million in March 2026.')).toContain(304.5);
  });

  it('normalises L$ billions to millions', () => {
    const c = extractClaims(withBody('Broad money reached L$299.4 billion.'));
    expect(c[0].value).toBe(299400);
    expect(c[0].unit).toBe('LRD_M');
  });

  it('strips thousands separators', () => {
    expect(valuesOf('A loan of L$500,000 was issued.')).toContain(0.5);
  });

  it('extracts standalone percentages', () => {
    const c = extractClaims(withBody('The lending rate held at 13.11 percent.'));
    expect(c.find((x) => x.unit === 'pct')?.value).toBe(13.11);
  });

  it('extracts percent-sign form', () => {
    expect(valuesOf('Inflation ran at 5.02% over the year.')).toContain(5.02);
  });

  it('ignores implausible percentages', () => {
    expect(valuesOf('A 900 percent leap is impossible here.')).not.toContain(900);
  });

  it('extracts exchange rates', () => {
    const c = extractClaims(withBody('The rate was 189.45 LRD per USD in March 2026.'));
    expect(c.find((x) => x.unit === 'rate')?.value).toBe(189.45);
  });

  it('extracts index values', () => {
    const c = extractClaims(withBody('The index reached 822.59 in June 2026.'));
    expect(c.find((x) => x.unit === 'index')?.value).toBe(822.59);
  });

  it('does not double-count a currency figure as an index value', () => {
    const c = extractClaims(withBody('Revenue was US$304.5 million in March 2026.'));
    expect(c.filter((x) => x.unit === 'index')).toEqual([]);
  });

  it('records which part of the article each claim came from', () => {
    const c = extractClaims({
      title: 'Rate at 13.11%',
      dek: null,
      body: 'Opening line.\n\nThe index reached 822.59 in June.',
      macroTags: ['X'],
    });
    expect(c.find((x) => x.value === 13.11)?.where).toBe('title');
    expect(c.find((x) => x.value === 822.59)?.where).toBe('body ¶2');
  });

  it('returns nothing for prose with no figures', () => {
    expect(extractClaims(withBody('No numbers appear in this paragraph.'))).toEqual([]);
  });
});
