// src/__tests__/verify-rules.test.ts
import { describe, it, expect } from 'vitest';
import { checkEditorial, checkPrecisionConsistency } from '@/lib/verify/rules';
import type { ArticleInput } from '@/lib/verify/types';

const article = (over: Partial<ArticleInput> = {}): ArticleInput => ({
  title: 'Lending Rate Holds at 13.11% in June',
  dek: 'The rate was unchanged in June 2026.',
  body: 'The lending rate held at 13.11 percent in June 2026.',
  macroTags: ['LBR_INR_LRL_2'],
  ...over,
});

const codes = (f: { code: string }[]) => f.map((x) => x.code).sort();

describe('checkEditorial', () => {
  it('passes a clean article', () => {
    expect(checkEditorial(article())).toEqual([]);
  });

  it('E1 flags a bare dollar sign before a number', () => {
    const f = checkEditorial(article({ body: 'Revenue reached $304 million in March 2026.' }));
    expect(codes(f)).toContain('E1');
  });

  it('E1 flags LD$ — the Liberian dollar is L$', () => {
    const f = checkEditorial(article({ body: 'A loan of LD$500,000 costs more now.' }));
    expect(codes(f)).toContain('E1');
  });

  it('E1 accepts US$ and L$', () => {
    const f = checkEditorial(article({ body: 'Exports hit US$2.07 billion; a L$500,000 loan.' }));
    expect(codes(f)).not.toContain('E1');
  });

  it('E2 flags a headline leading with Liberia', () => {
    const f = checkEditorial(article({ title: "Liberia's Exports Climb 12%" }));
    expect(codes(f)).toContain('E2');
  });

  it('E2 allows Liberia mid-headline', () => {
    const f = checkEditorial(article({ title: 'Exports From Liberia Climb 12%' }));
    expect(codes(f)).not.toContain('E2');
  });

  it('E3 flags a wire-service dateline opening the body', () => {
    const f = checkEditorial(article({ body: 'MONROVIA — The rate held steady.' }));
    expect(codes(f)).toContain('E3');
  });

  it('E4 flags a banned hype word', () => {
    const f = checkEditorial(article({ body: 'A massive jump in output followed.' }));
    expect(codes(f)).toContain('E4');
  });

  it('W1 warns on a headline over 12 words', () => {
    const f = checkEditorial(
      article({ title: 'One Two Three Four Five Six Seven Eight Nine Ten Eleven Twelve Thirteen' }),
    );
    const w1 = f.find((x) => x.code === 'W1');
    expect(w1?.severity).toBe('warning');
  });

  it('W2 warns on filler verbs', () => {
    const f = checkEditorial(article({ body: 'Output surged in March 2026.' }));
    const w2 = f.find((x) => x.code === 'W2');
    expect(w2?.severity).toBe('warning');
  });

  it('reports the paragraph a finding came from', () => {
    const f = checkEditorial(article({ body: 'Clean opening line.\n\nA massive jump followed.' }));
    expect(f.find((x) => x.code === 'E4')?.where).toBe('body ¶2');
  });
});

describe('checkPrecisionConsistency', () => {
  it('E5 flags the same value written with different precision', () => {
    const f = checkPrecisionConsistency([
      { where: 'db:a', article: article({ body: 'The rate is 4.5 percent today.' }) },
      { where: 'db:b', article: article({ body: 'The rate is 4.50 percent today.' }) },
    ]);
    expect(codes(f)).toContain('E5');
  });

  it('accepts consistent precision', () => {
    const f = checkPrecisionConsistency([
      { where: 'db:a', article: article({ body: 'The rate is 4.5 percent today.' }) },
      { where: 'db:b', article: article({ body: 'Still 4.5 percent this month.' }) },
    ]);
    expect(f).toEqual([]);
  });
});
