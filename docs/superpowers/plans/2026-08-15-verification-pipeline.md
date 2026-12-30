# Verification Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop unverified articles reaching truerateliberia.com by verifying every publishing write against the CBL warehouse and the house-style rules, with a recorded override.

**Architecture:** Extract the verification rules into a pure, importable `src/lib/verify/` with no database access, then wire three consumers to it — the admin publish server action (blocks on errors), an on-demand catalog audit CLI, and the existing editorial lint (rewired to stop duplicating the rules).

**Tech Stack:** TypeScript, Next.js server actions, Supabase JS, vitest, tsx.

**Spec:** [`docs/superpowers/specs/2026-08-15-verification-pipeline-design.md`](../specs/2026-08-15-verification-pipeline-design.md)

## Global Constraints

- **The verification core is pure.** `src/lib/verify/{rules,claims,match}.ts` must not import Supabase, `next/*`, or `node:fs`. Only `index.ts` touches I/O, in `loadSeriesData`.
- **Fail closed.** If `loadSeriesData` throws during a publishing write, publication is refused with "verification unavailable". Never publish unverified.
- **Never block on warnings.** W-rules and `UNMATCHED` findings never prevent publication.
- **Override requires a non-empty reason** and does not persist: all five override columns are recomputed on every publishing write.
- **Verification runs on any write whose resulting status is `published`**, not only the first transition. Draft writes skip it.
- **E5 is catalog-scoped** — it compares numeric precision across articles, so it runs in the CLI and lint only, never in the single-article publish gate.
- **Currency:** the Liberian dollar is `L$`, never `LD$`; US dollars are `US$`, never a bare `$`. Rule E1 enforces this.
- **DDL is run manually** in the Supabase SQL editor. No migration runner exists in this repo.
- **Tests** live in `src/__tests__/*.test.ts`, use the `@/` alias, and run via `npm test` (`vitest run`).

## Correction to the spec

The spec's "plausible band (min/max)" description is superseded by the percentage-difference
algorithm ported from `supabase/functions/truerate-mcp/index.ts:1648`, which is proven in
production. Consequently the spec's example is wrong: `13.1` against a stored `13.11` is a
0.076% difference and resolves to `SUPPORTED` (passes). Precision drift of that kind is E5's
job, across the catalog. Task 4 implements the real algorithm; thresholds live in one
constant block so Task 6's audit can tune them.

## File Structure

| File | Responsibility |
|---|---|
| `supabase/migrations/2026-08-15-verify-columns.sql` | The five override/verification columns |
| `src/lib/verify/types.ts` | Shared types only — no logic |
| `src/lib/verify/rules.ts` | E1–E4, W1–W2 (single article); E5 (catalog) |
| `src/lib/verify/claims.ts` | Numeric claim extraction |
| `src/lib/verify/match.ts` | Claim → CBL matching, verdict → severity |
| `src/lib/verify/index.ts` | `verifyArticle`, `loadSeriesData`, re-exports |
| `src/__tests__/verify-*.test.ts` | Unit + fixture tests |
| `scripts/verify-catalog.ts` | Audit CLI |
| `scripts/lint-editorial.ts` | Replaces the `.mjs`, imports `rules.ts` |
| `src/app/admin/articles/_actions.ts` | Publish gate |
| `src/app/admin/articles/[id]/_components/` | Findings + override UI |

---

### Task 1: Migration

**Files:**
- Create: `supabase/migrations/2026-08-15-verify-columns.sql`

**Interfaces:**
- Consumes: nothing
- Produces: `articles.verify_override` (boolean, not null, default false), `articles.override_reason` (text), `articles.override_at` (timestamptz), `articles.last_verified_at` (timestamptz), `articles.verify_findings` (jsonb)

- [ ] **Step 1: Write the migration file**

```sql
-- Article verification pipeline. Run manually in the Supabase SQL editor.
-- Design: docs/superpowers/specs/2026-08-15-verification-pipeline-design.md
--
-- All five columns are recomputed on every publishing write. An override must
-- never persist across saves: a clean save clears it.

alter table articles
  add column if not exists verify_override  boolean not null default false,
  add column if not exists override_reason  text,
  add column if not exists override_at      timestamptz,
  add column if not exists last_verified_at timestamptz,
  add column if not exists verify_findings  jsonb;

create index if not exists articles_verify_override_idx
  on articles (verify_override) where verify_override;
```

- [ ] **Step 2: Run it in the Supabase SQL editor**

Paste the file **contents** (not the path) into the SQL editor for project
`xryhgfpudlpcxgpsytcc` and execute. Expect "Success. No rows returned" — DDL returns no rows.

- [ ] **Step 3: Verify the columns landed**

```sql
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_name = 'articles'
  and column_name in ('verify_override','override_reason','override_at',
                      'last_verified_at','verify_findings')
order by column_name;
```

Expected: 5 rows. `verify_override` shows `is_nullable = NO` and `column_default = false`.

- [ ] **Step 4: Regenerate types**

Regenerate `src/lib/supabase/types.ts` from the migrated schema so `articles.Row`,
`.Insert` and `.Update` include the five columns. Without this, Task 7 will not compile.

- [ ] **Step 5: Commit**

```bash
git add supabase/migrations/2026-08-15-verify-columns.sql src/lib/supabase/types.ts
git commit -m "feat(db): article verification and override columns"
```

---

### Task 2: Types and editorial rules

**Files:**
- Create: `src/lib/verify/types.ts`, `src/lib/verify/rules.ts`
- Test: `src/__tests__/verify-rules.test.ts`

**Interfaces:**
- Consumes: nothing
- Produces:
  - `type Severity = 'error' | 'warning'`
  - `interface Finding { code: string; severity: Severity; message: string; where: string; excerpt?: string }`
  - `interface ArticleInput { title: string; dek: string | null; body: string; macroTags: string[] }`
  - `interface VerifyReport { ok: boolean; errors: Finding[]; warnings: Finding[]; claimsChecked: number }`
  - `function bodyParagraphs(body: string): string[]`
  - `function checkEditorial(article: ArticleInput): Finding[]`
  - `function checkPrecisionConsistency(articles: { where: string; article: ArticleInput }[]): Finding[]`

- [ ] **Step 1: Write the failing test**

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/__tests__/verify-rules.test.ts`
Expected: FAIL — cannot resolve `@/lib/verify/rules`.

- [ ] **Step 3: Write types.ts**

```ts
// src/lib/verify/types.ts
// Shared types for the verification pipeline. No logic lives here.

export type Severity = 'error' | 'warning';

export interface Finding {
  /** 'E1'…'E5', 'W1', 'W2', 'MISMATCH', 'UNMATCHED', 'UNKNOWN_TAG', 'EMPTY_BODY'. */
  code: string;
  severity: Severity;
  message: string;
  /** 'title' | 'dek' | 'body ¶3' */
  where: string;
  excerpt?: string;
}

export interface ArticleInput {
  title: string;
  dek: string | null;
  body: string;
  macroTags: string[];
}

export interface VerifyReport {
  /** True when errors is empty. Warnings never affect this. */
  ok: boolean;
  errors: Finding[];
  warnings: Finding[];
  claimsChecked: number;
}

/** period_label -> value, as stored in cbl_observations. */
export interface SeriesValues {
  name: string;
  unit: string;
  values: Record<string, number>;
}

/** mnemonic -> series data. */
export type SeriesData = Record<string, SeriesValues>;

export interface Claim {
  /** The matched text, e.g. "US$2.07 billion". */
  text: string;
  /** Normalised numeric value. USD/LRD are normalised to millions. */
  value: number;
  unit: 'USD_M' | 'LRD_M' | 'rate' | 'pct' | 'index';
  where: string;
  context: string;
}
```

- [ ] **Step 4: Write rules.ts**

```ts
// src/lib/verify/rules.ts
// House-style rules from CLAUDE.md. Pure — no I/O, no Supabase, no next/*.
//
// E1–E4 and W1–W2 are single-article checks and run in the publish gate.
// E5 compares precision ACROSS articles, so it is catalog-scoped and runs only
// in the CLI and the editorial lint.

import type { ArticleInput, Finding } from './types';

const BAD_CURRENCY = /(?<!US)(?<!L)\$\d/; // flags bare "$" and "LD$" — the Liberian dollar is L$
const LIBERIA_LEAD = /^Liberia('s)?\s|^Liberian\s/;
const DATELINE = /^[A-Z]{3,}(\s[A-Z]{3,})? — /;
const BANNED =
  /\b(massive|shocking|game-changing|explosive|soaring|skyrocket(s|ed|ing)?|slam(s|med)?|crater(s|ed)?|tank(ed|ing)|it remains to be seen|only time will tell)\b/i;
const FILLER = /\b(surge[sd]?|surging|plummet(s|ed|ing)?)\b/i;
const PCT_TOKEN = /\b(\d+\.\d+)\s*(?:percent|%)/g;

/** Split a stored body into paragraphs the way the site and lint both do. */
export function bodyParagraphs(body: string): string[] {
  return (body ?? '').split(/\n\n+/).filter((p) => p.trim().length > 0);
}

function excerptAround(text: string, index: number): string {
  return `…${text.slice(Math.max(0, index - 20), index + 20)}…`;
}

function checkText(where: string, text: string | null): Finding[] {
  const out: Finding[] = [];
  if (!text) return out;

  const currency = text.match(BAD_CURRENCY);
  if (currency) {
    out.push({
      code: 'E1',
      severity: 'error',
      message: 'Bad currency prefix — use US$ or L$',
      where,
      excerpt: excerptAround(text, currency.index ?? 0),
    });
  }

  const banned = text.match(BANNED);
  if (banned) {
    out.push({
      code: 'E4',
      severity: 'error',
      message: `Banned word "${banned[0]}"`,
      where,
      excerpt: excerptAround(text, banned.index ?? 0),
    });
  }

  const filler = text.match(FILLER);
  if (filler) {
    out.push({
      code: 'W2',
      severity: 'warning',
      message: `Filler verb "${filler[0]}" — allowed only for verified extremes`,
      where,
      excerpt: excerptAround(text, filler.index ?? 0),
    });
  }

  return out;
}

/** Single-article house-style checks: E1–E4, W1, W2. */
export function checkEditorial(article: ArticleInput): Finding[] {
  const out: Finding[] = [];

  if (article.title) {
    out.push(...checkText('title', article.title));
    if (LIBERIA_LEAD.test(article.title)) {
      out.push({
        code: 'E2',
        severity: 'error',
        message: 'Headline leads with Liberia — redundant on a Liberia-focused platform',
        where: 'title',
        excerpt: article.title,
      });
    }
    const words = article.title.replace(/[—:]/g, ' ').split(/\s+/).filter(Boolean).length;
    if (words > 12) {
      out.push({
        code: 'W1',
        severity: 'warning',
        message: `Headline is ${words} words (max 12)`,
        where: 'title',
        excerpt: article.title,
      });
    }
  }

  out.push(...checkText('dek', article.dek));

  const paras = bodyParagraphs(article.body);
  if (paras.length === 0) {
    out.push({
      code: 'EMPTY_BODY',
      severity: 'error',
      message: 'Article body is empty',
      where: 'body',
    });
  }

  paras.forEach((p, i) => {
    if (i === 0 && DATELINE.test(p)) {
      out.push({
        code: 'E3',
        severity: 'error',
        message: 'Wire-service dateline opens the body',
        where: 'body ¶1',
        excerpt: p.slice(0, 40),
      });
    }
    out.push(...checkText(`body ¶${i + 1}`, p));
  });

  return out;
}

/**
 * E5 — the same numeric value written with different decimal precision across the
 * catalog ("4.5 percent" vs "4.50 percent"). Inherently cross-article, so it cannot
 * run in a single-article publish gate.
 */
export function checkPrecisionConsistency(
  articles: { where: string; article: ArticleInput }[],
): Finding[] {
  // numeric value -> written form -> locations
  const forms = new Map<string, Map<string, string[]>>();

  for (const { where, article } of articles) {
    const texts: [string, string | null][] = [
      ['title', article.title],
      ['dek', article.dek],
      ...bodyParagraphs(article.body).map(
        (p, i) => [`body ¶${i + 1}`, p] as [string, string],
      ),
    ];
    for (const [part, text] of texts) {
      if (!text) continue;
      for (const t of text.matchAll(PCT_TOKEN)) {
        const key = String(Number(t[1]));
        if (!forms.has(key)) forms.set(key, new Map());
        const byForm = forms.get(key)!;
        if (!byForm.has(t[1])) byForm.set(t[1], []);
        byForm.get(t[1])!.push(`${part} of ${where}`);
      }
    }
  }

  const out: Finding[] = [];
  for (const [value, byForm] of forms) {
    if (byForm.size <= 1) continue;
    const detail = [...byForm.entries()]
      .map(([form, locs]) => `"${form}" (${locs[0]}${locs.length > 1 ? ` +${locs.length - 1}` : ''})`)
      .join(' vs ');
    out.push({
      code: 'E5',
      severity: 'error',
      message: `Value ${value} written with inconsistent precision: ${detail}`,
      where: 'catalog',
    });
  }
  return out;
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npx vitest run src/__tests__/verify-rules.test.ts`
Expected: PASS, 13 tests.

- [ ] **Step 6: Commit**

```bash
git add src/lib/verify/types.ts src/lib/verify/rules.ts src/__tests__/verify-rules.test.ts
git commit -m "feat(verify): pure house-style rules E1-E5, W1-W2"
```

---

### Task 3: Claim extraction

**Files:**
- Create: `src/lib/verify/claims.ts`
- Test: `src/__tests__/verify-claims.test.ts`

**Interfaces:**
- Consumes: `Claim`, `ArticleInput` from Task 2
- Produces: `function extractClaims(article: ArticleInput): Claim[]`

- [ ] **Step 1: Write the failing test**

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/__tests__/verify-claims.test.ts`
Expected: FAIL — cannot resolve `@/lib/verify/claims`.

- [ ] **Step 3: Write claims.ts**

```ts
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
  return 1; // million, m, or bare — cbl_observations stores millions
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/__tests__/verify-claims.test.ts`
Expected: PASS, 12 tests.

- [ ] **Step 5: Commit**

```bash
git add src/lib/verify/claims.ts src/__tests__/verify-claims.test.ts
git commit -m "feat(verify): numeric claim extraction"
```

---

### Task 4: Claim matching and severity mapping

**Files:**
- Create: `src/lib/verify/match.ts`
- Test: `src/__tests__/verify-match.test.ts`

**Interfaces:**
- Consumes: `Claim`, `SeriesData`, `Finding` from Task 2
- Produces:
  - `const THRESHOLDS: { exact: number; supported: number; close: number; mismatch: number }`
  - `type Verdict = 'EXACT' | 'SUPPORTED' | 'UNIT_MATCH' | 'CLOSE' | 'MISMATCH' | 'UNMATCHED'`
  - `function matchClaim(claim: Claim, series: SeriesData): { verdict: Verdict; mnemonic: string | null; period: string | null; actual: number | null; pctDiff: number | null }`
  - `function matchClaims(claims: Claim[], series: SeriesData): Finding[]`

- [ ] **Step 1: Write the failing test**

```ts
// src/__tests__/verify-match.test.ts
import { describe, it, expect } from 'vitest';
import { matchClaim, matchClaims } from '@/lib/verify/match';
import type { Claim, SeriesData } from '@/lib/verify/types';

const series: SeriesData = {
  LBR_CPI_0: { name: 'CPI', unit: 'Index', values: { 'Jun-26': 822.59, 'May-26': 821.31 } },
  LBR_INR_LRL_2: { name: 'Lending rate', unit: '%', values: { 'Jun-26': 13.11 } },
};

const claim = (value: number, unit: Claim['unit'] = 'index'): Claim => ({
  text: String(value),
  value,
  unit,
  where: 'body ¶1',
  context: 'ctx',
});

describe('matchClaim', () => {
  it('EXACT on an exact hit', () => {
    const r = matchClaim(claim(822.59), series);
    expect(r.verdict).toBe('EXACT');
    expect(r.mnemonic).toBe('LBR_CPI_0');
    expect(r.period).toBe('Jun-26');
  });

  it('SUPPORTED within 1 percent', () => {
    // 13.1 vs stored 13.11 is 0.076% — precision drift is E5's job, not a mismatch.
    expect(matchClaim(claim(13.1, 'pct'), series).verdict).toBe('SUPPORTED');
  });

  it('UNIT_MATCH when the article uses billions and the store uses millions', () => {
    const s: SeriesData = { X: { name: 'X', unit: 'US$M', values: { 'Q1': 2070 } } };
    expect(matchClaim(claim(2.07, 'USD_M'), s).verdict).toBe('UNIT_MATCH');
  });

  it('CLOSE within 5 percent', () => {
    expect(matchClaim(claim(830), series).verdict).toBe('CLOSE');
  });

  it('MISMATCH within 50 percent', () => {
    expect(matchClaim(claim(700), series).verdict).toBe('MISMATCH');
  });

  it('UNMATCHED when no series is near', () => {
    const r = matchClaim(claim(4.2, 'pct'), series);
    expect(r.verdict).toBe('UNMATCHED');
    expect(r.mnemonic).toBeNull();
  });

  it('prefers an exact hit in one series over a band hit in another', () => {
    const s: SeriesData = {
      A: { name: 'A', unit: '', values: { p: 500 } },
      B: { name: 'B', unit: '', values: { p: 510 } },
    };
    expect(matchClaim(claim(500), s).verdict).toBe('EXACT');
  });
});

describe('matchClaims', () => {
  it('turns CLOSE and MISMATCH into errors', () => {
    const f = matchClaims([claim(700)], series);
    expect(f[0].severity).toBe('error');
    expect(f[0].code).toBe('MISMATCH');
  });

  it('turns UNMATCHED into a warning', () => {
    const f = matchClaims([claim(4.2, 'pct')], series);
    expect(f[0].severity).toBe('warning');
    expect(f[0].code).toBe('UNMATCHED');
  });

  it('produces no finding for a verified claim', () => {
    expect(matchClaims([claim(822.59)], series)).toEqual([]);
  });

  it('names the series and period in a mismatch message', () => {
    const f = matchClaims([claim(700)], series);
    expect(f[0].message).toContain('LBR_CPI_0');
    expect(f[0].message).toContain('822.59');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/__tests__/verify-match.test.ts`
Expected: FAIL — cannot resolve `@/lib/verify/match`.

- [ ] **Step 3: Write match.ts**

```ts
// src/lib/verify/match.ts
// Claim -> CBL matching. Percentage-difference thresholds ported from the Deno MCP
// tool (supabase/functions/truerate-mcp/index.ts:1648), which is proven in production.
// Pure — no I/O.

import type { Claim, Finding, SeriesData } from './types';

/**
 * All tuning lives here. The audit run (npm run verify:catalog) is what these
 * numbers are calibrated against — change them here, nowhere else.
 */
export const THRESHOLDS = {
  /** Below this percent difference, treat as the same number. */
  exact: 0.05,
  /** Below this, close enough to be the same figure rounded. */
  supported: 1,
  /** Below this, suspiciously near but not equal — an error. */
  close: 5,
  /** Below this, still plausibly the same figure got wrong — an error. */
  mismatch: 50,
} as const;

export type Verdict =
  | 'EXACT'
  | 'SUPPORTED'
  | 'UNIT_MATCH'
  | 'CLOSE'
  | 'MISMATCH'
  | 'UNMATCHED';

export interface MatchResult {
  verdict: Verdict;
  mnemonic: string | null;
  period: string | null;
  actual: number | null;
  pctDiff: number | null;
}

interface Candidate {
  mnemonic: string;
  period: string;
  value: number;
}

function flatten(series: SeriesData): Candidate[] {
  const out: Candidate[] = [];
  for (const [mnemonic, sd] of Object.entries(series)) {
    for (const [period, value] of Object.entries(sd.values)) {
      out.push({ mnemonic, period, value });
    }
  }
  return out;
}

/**
 * Resolve one claim against every value in every tagged series.
 *
 * Order matters: a match anywhere beats a near-miss anywhere. Checking bands first
 * would flag a figure that legitimately belongs to one series because it happens to
 * sit near another's values.
 */
export function matchClaim(claim: Claim, series: SeriesData): MatchResult {
  const candidates = flatten(series);
  if (candidates.length === 0 || claim.value === 0) {
    return { verdict: 'UNMATCHED', mnemonic: null, period: null, actual: null, pctDiff: null };
  }

  let best: (Candidate & { pctDiff: number; verdict: Verdict }) | null = null;

  const consider = (c: Candidate, pctDiff: number, verdict: Verdict) => {
    if (!best || pctDiff < best.pctDiff) best = { ...c, pctDiff, verdict };
  };

  for (const c of candidates) {
    const pctDiff = Math.abs((c.value - claim.value) / claim.value) * 100;
    if (pctDiff < THRESHOLDS.exact) {
      best = { ...c, pctDiff, verdict: 'EXACT' };
      break; // nothing can beat an exact hit
    }
    if (pctDiff < THRESHOLDS.supported) consider(c, pctDiff, 'SUPPORTED');

    // Article in billions, store in millions.
    const ratio = c.value / claim.value;
    if (ratio > 900 && ratio < 1100) {
      consider(c, Math.abs((ratio - 1000) / 1000) * 100, 'UNIT_MATCH');
    }
  }

  if (best) {
    const b = best as Candidate & { pctDiff: number; verdict: Verdict };
    return {
      verdict: b.verdict,
      mnemonic: b.mnemonic,
      period: b.period,
      actual: b.value,
      pctDiff: b.pctDiff,
    };
  }

  // No match — is anything near enough that this looks like a wrong number?
  let nearest: (Candidate & { pctDiff: number }) | null = null;
  for (const c of candidates) {
    const pctDiff = Math.abs((c.value - claim.value) / claim.value) * 100;
    if (pctDiff < THRESHOLDS.mismatch && (!nearest || pctDiff < nearest.pctDiff)) {
      nearest = { ...c, pctDiff };
    }
  }

  if (nearest) {
    const n = nearest as Candidate & { pctDiff: number };
    return {
      verdict: n.pctDiff < THRESHOLDS.close ? 'CLOSE' : 'MISMATCH',
      mnemonic: n.mnemonic,
      period: n.period,
      actual: n.value,
      pctDiff: n.pctDiff,
    };
  }

  return { verdict: 'UNMATCHED', mnemonic: null, period: null, actual: null, pctDiff: null };
}

/**
 * Findings for a set of claims. Verified claims produce nothing.
 *
 * UNMATCHED is a warning, not an error: house style requires concrete illustrative
 * figures ("a cookshop owner borrowing L$500,000") that match no series by design.
 * This is the known limit of mechanical verification — it catches wrong numbers far
 * better than invented ones.
 */
export function matchClaims(claims: Claim[], series: SeriesData): Finding[] {
  const out: Finding[] = [];

  for (const claim of claims) {
    const r = matchClaim(claim, series);
    if (r.verdict === 'EXACT' || r.verdict === 'SUPPORTED' || r.verdict === 'UNIT_MATCH') {
      continue;
    }

    if (r.verdict === 'UNMATCHED') {
      out.push({
        code: 'UNMATCHED',
        severity: 'warning',
        message: `"${claim.text}" matches no tagged series — verify it is not a data claim`,
        where: claim.where,
        excerpt: claim.context,
      });
      continue;
    }

    out.push({
      code: 'MISMATCH',
      severity: 'error',
      message:
        `"${claim.text}" does not match ${r.mnemonic} ${r.period} (${r.actual}) — ` +
        `${r.pctDiff?.toFixed(2)}% apart`,
      where: claim.where,
      excerpt: claim.context,
    });
  }

  return out;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/__tests__/verify-match.test.ts`
Expected: PASS, 11 tests.

- [ ] **Step 5: Commit**

```bash
git add src/lib/verify/match.ts src/__tests__/verify-match.test.ts
git commit -m "feat(verify): claim matching with tunable thresholds"
```

---

### Task 5: Orchestration and series loading

**Files:**
- Create: `src/lib/verify/index.ts`
- Test: `src/__tests__/verify-article.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 2–4
- Produces:
  - `function verifyArticle(article: ArticleInput, series: SeriesData): VerifyReport`
  - `function loadSeriesData(supabase: AdminClient, mnemonics: string[]): Promise<SeriesData>`
  - `type AdminClient = ReturnType<typeof createAdminClient>`
  - re-exports of all types, `checkEditorial`, `checkPrecisionConsistency`, `extractClaims`, `matchClaims`, `THRESHOLDS`

- [ ] **Step 1: Write the failing test**

```ts
// src/__tests__/verify-article.test.ts
import { describe, it, expect } from 'vitest';
import { verifyArticle } from '@/lib/verify';
import type { ArticleInput, SeriesData } from '@/lib/verify/types';

const series: SeriesData = {
  LBR_CPI_0: { name: 'CPI', unit: 'Index', values: { 'Jun-26': 822.59 } },
};

const clean: ArticleInput = {
  title: 'Consumer Prices Reach 822.59 in June',
  dek: 'The index rose in June 2026.',
  body: 'The Harmonized Consumer Price Index reached 822.59 in June 2026.',
  macroTags: ['LBR_CPI_0'],
};

describe('verifyArticle', () => {
  it('passes a clean article', () => {
    const r = verifyArticle(clean, series);
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
  });

  it('counts the claims it checked', () => {
    expect(verifyArticle(clean, series).claimsChecked).toBeGreaterThan(0);
  });

  it('fails on a wrong number', () => {
    const r = verifyArticle({ ...clean, body: 'The index reached 700.00 in June 2026.' }, series);
    expect(r.ok).toBe(false);
    expect(r.errors.some((f) => f.code === 'MISMATCH')).toBe(true);
  });

  it('fails on an editorial error', () => {
    const r = verifyArticle({ ...clean, title: "Liberia's Prices Reach 822.59" }, series);
    expect(r.ok).toBe(false);
    expect(r.errors.some((f) => f.code === 'E2')).toBe(true);
  });

  it('stays ok when only warnings fire', () => {
    const r = verifyArticle({ ...clean, body: 'The index surged to 822.59 in June 2026.' }, series);
    expect(r.ok).toBe(true);
    expect(r.warnings.some((f) => f.code === 'W2')).toBe(true);
  });

  it('warns on a tag with no series data', () => {
    const r = verifyArticle({ ...clean, macroTags: ['LBR_CPI_0', 'LBR_NOPE'] }, series);
    expect(r.warnings.some((f) => f.code === 'UNKNOWN_TAG')).toBe(true);
    expect(r.ok).toBe(true);
  });

  it('runs editorial rules when there are no tags at all', () => {
    const r = verifyArticle({ ...clean, macroTags: [], title: "Liberian Prices Rise" }, {});
    expect(r.errors.some((f) => f.code === 'E2')).toBe(true);
  });

  it('does not run E5 on a single article', () => {
    const r = verifyArticle(
      { ...clean, body: 'Rates of 4.5 percent and 4.50 percent appear here.' },
      series,
    );
    expect(r.errors.some((f) => f.code === 'E5')).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/__tests__/verify-article.test.ts`
Expected: FAIL — cannot resolve `@/lib/verify`.

- [ ] **Step 3: Write index.ts**

```ts
// src/lib/verify/index.ts
// Verification entry point. verifyArticle is PURE; loadSeriesData is the only I/O
// in this directory.
//
// Design: docs/superpowers/specs/2026-08-15-verification-pipeline-design.md

import type { createAdminClient } from '@/lib/supabase/admin';
import type { ArticleInput, Finding, SeriesData, VerifyReport } from './types';
import { checkEditorial } from './rules';
import { extractClaims } from './claims';
import { matchClaims } from './match';

export type AdminClient = ReturnType<typeof createAdminClient>;

export * from './types';
export { checkEditorial, checkPrecisionConsistency, bodyParagraphs } from './rules';
export { extractClaims } from './claims';
export { matchClaims, matchClaim, THRESHOLDS } from './match';

/**
 * Verify one article. Pure — pass in the series data it needs.
 *
 * E5 is deliberately absent: it compares precision across articles, so it belongs to
 * the catalog-wide CLI and lint, not to a single-article gate.
 */
export function verifyArticle(article: ArticleInput, series: SeriesData): VerifyReport {
  const findings: Finding[] = [...checkEditorial(article)];

  for (const tag of article.macroTags) {
    if (!series[tag]) {
      findings.push({
        code: 'UNKNOWN_TAG',
        severity: 'warning',
        message: `Tag ${tag} has no series data — check the mnemonic`,
        where: 'macro_tags',
      });
    }
  }

  const claims = extractClaims(article);
  findings.push(...matchClaims(claims, series));

  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity === 'warning');

  return { ok: errors.length === 0, errors, warnings, claimsChecked: claims.length };
}

/** Fetch the observations needed to verify the given mnemonics. */
export async function loadSeriesData(
  supabase: AdminClient,
  mnemonics: string[],
): Promise<SeriesData> {
  const out: SeriesData = {};
  const wanted = [...new Set(mnemonics.map((m) => m.toUpperCase().trim()))].filter(Boolean);
  if (wanted.length === 0) return out;

  const { data: meta, error: metaErr } = await supabase
    .from('cbl_series')
    .select('mnemonic, name_of_series, unit_of_measure')
    .in('mnemonic', wanted);
  if (metaErr) throw metaErr;

  const { data: obs, error: obsErr } = await supabase
    .from('cbl_observations')
    .select('mnemonic, period_label, value')
    .in('mnemonic', wanted)
    .not('value', 'is', null);
  if (obsErr) throw obsErr;

  for (const m of meta ?? []) {
    out[m.mnemonic] = {
      name: m.name_of_series ?? m.mnemonic,
      unit: m.unit_of_measure ?? '',
      values: {},
    };
  }
  for (const o of obs ?? []) {
    const entry = out[o.mnemonic];
    if (entry && o.value !== null) entry.values[o.period_label] = Number(o.value);
  }

  return out;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/__tests__/verify-article.test.ts && npx tsc --noEmit`
Expected: PASS, 8 tests; no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/lib/verify/index.ts src/__tests__/verify-article.test.ts
git commit -m "feat(verify): verifyArticle orchestration and series loading"
```

---

### Task 6: Audit CLI — and the calibration checkpoint

**Files:**
- Create: `scripts/verify-catalog.ts`
- Modify: `package.json` (add the `verify:catalog` script)

**Interfaces:**
- Consumes: `verifyArticle`, `loadSeriesData`, `checkPrecisionConsistency` from Task 5
- Produces: `npm run verify:catalog`, exit 0 clean / 1 on errors

- [ ] **Step 1: Write the CLI**

```ts
// scripts/verify-catalog.ts
// On-demand audit of the article catalog against the CBL warehouse and house style.
//
//   npm run verify:catalog             # published articles
//   npm run verify:catalog -- --all    # include drafts
//   npm run verify:catalog -- --json   # machine-readable
//
// Exit 1 if any article produces errors, so this can gate CI once calibrated.

import { createAdminClient } from '../src/lib/supabase/admin';
import { verifyArticle, loadSeriesData, checkPrecisionConsistency } from '../src/lib/verify';
import type { ArticleInput, Finding } from '../src/lib/verify/types';

const ALL = process.argv.includes('--all');
const JSON_OUT = process.argv.includes('--json');

interface Row {
  slug: string;
  title: string;
  dek: string | null;
  body: string;
  macro_tags: string[] | null;
  status: string;
}

async function main() {
  const supabase = createAdminClient();

  let query = supabase.from('articles').select('slug, title, dek, body, macro_tags, status');
  if (!ALL) query = query.eq('status', 'published');
  const { data, error } = await query;
  if (error) throw error;

  const rows = (data ?? []) as Row[];
  const inputs = rows.map((r) => ({
    where: `${r.status}:${r.slug}`,
    article: {
      title: r.title,
      dek: r.dek,
      body: r.body,
      macroTags: r.macro_tags ?? [],
    } satisfies ArticleInput,
  }));

  const allTags = [...new Set(inputs.flatMap((i) => i.article.macroTags))];
  const series = await loadSeriesData(supabase, allTags);

  const perArticle = inputs.map(({ where, article }) => ({
    where,
    report: verifyArticle(article, series),
  }));
  const catalogFindings = checkPrecisionConsistency(inputs);

  const tally = new Map<string, number>();
  const count = (f: Finding) => tally.set(f.code, (tally.get(f.code) ?? 0) + 1);
  for (const { report } of perArticle) {
    report.errors.forEach(count);
    report.warnings.forEach(count);
  }
  catalogFindings.forEach(count);

  const errorCount =
    perArticle.reduce((n, a) => n + a.report.errors.length, 0) + catalogFindings.length;

  if (JSON_OUT) {
    console.log(JSON.stringify({ perArticle, catalogFindings, tally: Object.fromEntries(tally) }, null, 2));
  } else {
    for (const { where, report } of perArticle) {
      if (report.errors.length === 0 && report.warnings.length === 0) continue;
      console.log(`\n${where}  (${report.claimsChecked} claims)`);
      for (const f of report.errors) console.log(`  ERROR ${f.code} ${f.where}: ${f.message}`);
      for (const f of report.warnings) console.log(`  warn  ${f.code} ${f.where}: ${f.message}`);
    }
    if (catalogFindings.length) {
      console.log('\ncatalog-wide');
      for (const f of catalogFindings) console.log(`  ERROR ${f.code}: ${f.message}`);
    }
    console.log('\n— tally —');
    for (const [code, n] of [...tally].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${code.padEnd(12)} ${n}`);
    }
    console.log(
      `\n${rows.length} articles, ${errorCount} error(s). ` +
        `Thresholds live in src/lib/verify/match.ts.`,
    );
  }

  process.exit(errorCount > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
```

- [ ] **Step 2: Add the npm script**

In `package.json`, add to `"scripts"`:

```json
"verify:catalog": "tsx --env-file=.env.local scripts/verify-catalog.ts"
```

- [ ] **Step 3: Run the audit**

Run: `npm run verify:catalog`

This is expected to exit 1. That is not a failure of this task — it is the point of it.

- [ ] **Step 4: CALIBRATION CHECKPOINT — review the output before continuing**

**Do not start Task 7 until this step is complete.** Read the tally and answer:

- Is `MISMATCH` firing on articles you know are correct? If so `THRESHOLDS.close` is too
  loose; raise it in `src/lib/verify/match.ts` and re-run.
- Is `UNMATCHED` so frequent it is noise? That is expected — house style requires
  illustrative figures. Confirm it is a warning and not blocking.
- Is `E5` firing across the catalog? Those are genuine precision inconsistencies and
  should be fixed in the articles, not the threshold.
- Does any article produce errors you would have published anyway? Each one is either a
  real defect or evidence the gate is miscalibrated. Decide which before wiring it.

Record the decision — thresholds kept or changed, and why — in the commit message.

- [ ] **Step 5: Commit**

```bash
git add scripts/verify-catalog.ts package.json src/lib/verify/match.ts
git commit -m "feat(verify): catalog audit CLI

Baseline against the live catalog: <N> articles, <M> errors.
Thresholds <kept as ported | changed: …> because <reason>."
```

---

### Task 7: Publish gate

**Files:**
- Modify: `src/app/admin/articles/_actions.ts`

**Interfaces:**
- Consumes: `verifyArticle`, `loadSeriesData` from Task 5
- Produces: `async function runVerification(supabase, id, parsed, form)` returning `{ blocked: true; message: string } | { blocked: false; columns: Record<string, unknown> }`

- [ ] **Step 1: Add the imports**

At the top of `src/app/admin/articles/_actions.ts`:

```ts
import { verifyArticle, loadSeriesData } from '@/lib/verify';
import { createAdminClient } from '@/lib/supabase/admin';
```

- [ ] **Step 2: Add the verification helper**

Add above `createArticle`:

```ts
/**
 * Verify a publishing write. Returns the columns to persist, or a block.
 *
 * Fail closed: if verification cannot run, publication is refused. The same request
 * needs the database to write the article anyway, so this costs nothing real — and
 * failing open would mean the one time verification silently skips is the time it
 * mattered most.
 *
 * All five columns are recomputed every time. An override must never persist: a save
 * that verifies clean clears it.
 */
async function runVerification(
  articleId: string | null,
  parsed: { title: string; dek: string | null; body: string; status: string },
  form: FormData,
): Promise<
  | { blocked: true; message: string }
  | { blocked: false; columns: Record<string, unknown> }
> {
  if (parsed.status !== 'published') {
    return { blocked: false, columns: {} };
  }

  const admin = createAdminClient();

  let macroTags: string[] = [];
  if (articleId) {
    const { data } = await admin.from('articles').select('macro_tags').eq('id', articleId).maybeSingle();
    macroTags = data?.macro_tags ?? [];
  }

  let report;
  try {
    const series = await loadSeriesData(admin, macroTags);
    report = verifyArticle(
      { title: parsed.title, dek: parsed.dek, body: parsed.body, macroTags },
      series,
    );
  } catch {
    return {
      blocked: true,
      message: 'Verification unavailable — not publishing. Try again shortly.',
    };
  }

  const now = new Date().toISOString();
  const base = {
    last_verified_at: now,
    verify_findings: { errors: report.errors, warnings: report.warnings } as unknown,
  };

  if (report.ok) {
    // Clean save clears any previous override.
    return {
      blocked: false,
      columns: { ...base, verify_override: false, override_reason: null, override_at: null },
    };
  }

  const wantsOverride = form.get('verify_override') === 'on';
  const reason = (form.get('override_reason') as string | null)?.trim() ?? '';

  if (!wantsOverride) {
    const summary = report.errors.map((f) => `${f.code} ${f.where}: ${f.message}`).join(' | ');
    return { blocked: true, message: `Verification failed — ${summary}` };
  }
  if (!reason) {
    return { blocked: true, message: 'Override requires a reason.' };
  }

  return {
    blocked: false,
    columns: { ...base, verify_override: true, override_reason: reason, override_at: now },
  };
}
```

- [ ] **Step 3: Wire it into `updateArticle`**

In `updateArticle`, immediately after `const supabase = await createClient();`:

```ts
  const verification = await runVerification(id, parsed, form);
  if (verification.blocked) {
    return redirect(
      `/admin/articles/${id}/edit?error=${encodeURIComponent(verification.message)}`,
    );
  }
```

and change the update call to include the columns:

```ts
  const { error } = await supabase
    .from('articles')
    .update({ ...parsed, published_at: publishedAt, ...verification.columns })
    .eq('id', id);
```

- [ ] **Step 4: Wire it into `createArticle`**

In `createArticle`, before the insert:

```ts
  const verification = await runVerification(null, parsed, form);
  if (verification.blocked) {
    return redirect(
      `/admin/articles/new?error=${encodeURIComponent(verification.message)}`,
    );
  }
```

and spread `...verification.columns` into the inserted row.

A new article has no `macro_tags` yet — tags are set afterwards by
`setArticleMacroTags` — so a create-as-published runs editorial rules only. Publishing
the article again after tagging performs the full check, which is why verification runs
on every publishing write rather than only the first.

- [ ] **Step 5: Verify it compiles and the suite passes**

Run: `npx tsc --noEmit && npm test && npx eslint src/app/admin/articles/_actions.ts`
Expected: no type errors, all tests pass, no lint errors.

- [ ] **Step 6: Manual check against the running app**

Start the app, open an article, introduce a wrong figure (change a cited value to a
clearly different number), and save with status `published`.
Expected: the edit page returns with a `Verification failed — MISMATCH …` banner and the
article is unchanged in the database. Tick the override, leave the reason blank, save:
expected `Override requires a reason.` Fill the reason, save: expected success, with
`verify_override = true` and the reason stored.

- [ ] **Step 7: Commit**

```bash
git add src/app/admin/articles/_actions.ts
git commit -m "feat(admin): block publishing articles that fail verification"
```

---

### Task 8: Findings and override UI

**Files:**
- Modify: `src/app/admin/articles/[id]/edit/page.tsx` (or the component that renders the edit form)

**Interfaces:**
- Consumes: the `?error=` message from Task 7; `articles.verify_override`, `override_reason`, `verify_findings`
- Produces: no exported API

- [ ] **Step 1: Surface the error banner and override controls**

The edit form already renders `?error=`. Add, inside the form, an override block that is
always present so it is available whenever a save is refused:

```tsx
<fieldset className="mt-4 rounded border border-amber-500/40 p-3">
  <legend className="px-1 text-sm text-amber-400">Verification override</legend>
  <label className="flex items-center gap-2 text-sm">
    <input type="checkbox" name="verify_override" className="h-4 w-4" />
    Publish despite verification errors
  </label>
  <label className="mt-2 block text-sm">
    <span className="sr-only">Override reason</span>
    <input
      type="text"
      name="override_reason"
      placeholder="Reason (required to override)"
      className="mt-1 w-full rounded border border-gray-700 bg-transparent px-2 py-1"
    />
  </label>
  <p className="mt-2 text-xs text-gray-400">
    Overrides are recorded against the article and shown on the dashboard.
  </p>
</fieldset>
```

- [ ] **Step 2: Show a badge on overridden articles**

Where the article list or edit header renders, add:

```tsx
{article.verify_override && (
  <span className="rounded bg-amber-500/15 px-2 py-0.5 text-xs text-amber-400">
    Published with overridden errors
  </span>
)}
```

- [ ] **Step 3: Accessibility and visual check**

Tab through the form: the checkbox and the reason input must both be reachable, with a
visible focus ring. The reason input has an `sr-only` label. The amber badge pairs colour
with text, so colour is not the only carrier of meaning.

- [ ] **Step 4: Verify build and lint**

Run: `npx tsc --noEmit && npx eslint src/app/admin && npm run build`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add src/app/admin/articles
git commit -m "feat(admin): verification override controls and badge"
```

---

### Task 9: Rewire the editorial lint onto the shared rules

**Files:**
- Create: `scripts/lint-editorial.ts`
- Delete: `scripts/lint-editorial.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: `checkEditorial`, `checkPrecisionConsistency`, `bodyParagraphs` from Task 5
- Produces: `npm run lint:editorial`, `npm run lint:editorial:db`

- [ ] **Step 1: Write the replacement**

```ts
// scripts/lint-editorial.ts
// Editorial lint over the article seed (src/data/news.ts) and, with --db, the live
// catalog. The rules themselves live in src/lib/verify/rules.ts — this script only
// gathers input and formats output.
//
//   npm run lint:editorial        # seed only (CI, no secrets)
//   npm run lint:editorial:db     # seed + live catalog

import { newsItems } from '../src/data/news';
import { checkEditorial, checkPrecisionConsistency } from '../src/lib/verify/rules';
import type { ArticleInput, Finding } from '../src/lib/verify/types';

const CHECK_DB = process.argv.includes('--db');

const entries: { where: string; article: ArticleInput }[] = newsItems.map((n) => ({
  where: `seed:${n.id}`,
  article: {
    title: n.title,
    dek: n.summary ?? null,
    body: (n.body ?? []).join('\n\n'),
    macroTags: n.macroTags ?? [],
  },
}));

if (CHECK_DB) {
  const { createClient } = await import('@supabase/supabase-js');
  const db = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false } },
  );
  const { data, error } = await db.from('articles').select('slug, title, dek, body, macro_tags');
  if (error) throw error;
  for (const r of data ?? []) {
    entries.push({
      where: `db:${r.slug}`,
      article: {
        title: r.title,
        dek: r.dek,
        body: r.body ?? '',
        macroTags: r.macro_tags ?? [],
      },
    });
  }
}

const findings: { where: string; finding: Finding }[] = [];
for (const { where, article } of entries) {
  for (const finding of checkEditorial(article)) findings.push({ where, finding });
}
for (const finding of checkPrecisionConsistency(entries)) {
  findings.push({ where: 'catalog', finding });
}

const errors = findings.filter((f) => f.finding.severity === 'error');
const warnings = findings.filter((f) => f.finding.severity === 'warning');

for (const { where, finding } of warnings) {
  console.log(`WARN  ${finding.code} ${finding.where} of ${where} — ${finding.message}`);
}
for (const { where, finding } of errors) {
  console.error(`ERROR ${finding.code} ${finding.where} of ${where} — ${finding.message}`);
}
console.log(
  `\neditorial lint: ${errors.length} error(s), ${warnings.length} warning(s)` +
    `${CHECK_DB ? ' (seed + live DB)' : ' (seed only)'}`,
);
process.exit(errors.length ? 1 : 0);
```

Importing `newsItems` directly replaces the old temp-file trick — the `.mjs` script had to
strip the type annotation and write a temporary module because plain Node cannot import
TypeScript. Under `tsx` that is unnecessary.

- [ ] **Step 2: Update package.json**

Replace the two script entries:

```json
"lint:editorial": "tsx scripts/lint-editorial.ts",
"lint:editorial:db": "tsx --env-file=.env.local scripts/lint-editorial.ts --db"
```

- [ ] **Step 3: Confirm behaviour is unchanged**

Run: `npm run lint:editorial`
Expected: the same error count as before this task (the seed baseline was 0 errors, 10
warnings). If the counts differ, the port changed behaviour — investigate before
proceeding rather than accepting the new number.

- [ ] **Step 4: Delete the old script**

```bash
git rm scripts/lint-editorial.mjs
```

- [ ] **Step 5: Commit**

```bash
git add scripts/lint-editorial.ts package.json
git commit -m "refactor(lint): editorial lint imports the shared rules

Removes the duplicated E1-E5 implementation and the temp-file trick the
.mjs version needed to read TypeScript."
```

---

### Task 10: Contract fixture

**Files:**
- Create: `src/__tests__/fixtures/verify-cases.json`, `src/__tests__/verify-fixture.test.ts`

**Interfaces:**
- Consumes: `verifyArticle` from Task 5
- Produces: a fixture format the Deno implementation can later be asserted against

- [ ] **Step 1: Write the fixture**

```json
{
  "series": {
    "LBR_CPI_0": { "name": "CPI", "unit": "Index", "values": { "Jun-26": 822.59, "May-26": 821.31 } },
    "LBR_INR_LRL_2": { "name": "Lending rate", "unit": "%", "values": { "Jun-26": 13.11 } }
  },
  "cases": [
    {
      "name": "clean article with an exact figure",
      "article": {
        "title": "Consumer Prices Reach 822.59 in June",
        "dek": "The index rose in June 2026.",
        "body": "The Harmonized Consumer Price Index reached 822.59 in June 2026.",
        "macroTags": ["LBR_CPI_0"]
      },
      "expect": { "ok": true, "errorCodes": [] }
    },
    {
      "name": "wrong figure is a mismatch",
      "article": {
        "title": "Consumer Prices Reach 700.00 in June",
        "dek": "The index rose in June 2026.",
        "body": "The Harmonized Consumer Price Index reached 700.00 in June 2026.",
        "macroTags": ["LBR_CPI_0"]
      },
      "expect": { "ok": false, "errorCodes": ["MISMATCH", "MISMATCH"] }
    },
    {
      "name": "rounded figure is supported, not an error",
      "article": {
        "title": "Lending Rate Holds at 13.1%",
        "dek": "Unchanged in June 2026.",
        "body": "The lending rate held at 13.1 percent in June 2026.",
        "macroTags": ["LBR_INR_LRL_2"]
      },
      "expect": { "ok": true, "errorCodes": [] }
    },
    {
      "name": "bare dollar sign is an error",
      "article": {
        "title": "Revenue Reaches Record Level",
        "dek": "Collections rose.",
        "body": "Revenue reached $304 million in March 2026.",
        "macroTags": []
      },
      "expect": { "ok": false, "errorCodes": ["E1"] }
    },
    {
      "name": "illustrative figure warns but does not block",
      "article": {
        "title": "Cost of Credit Bites Small Traders",
        "dek": "Borrowing costs stay high.",
        "body": "For a trader borrowing L$500,000, the annual interest is substantial.",
        "macroTags": ["LBR_INR_LRL_2"]
      },
      "expect": { "ok": true, "errorCodes": [] }
    }
  ]
}
```

- [ ] **Step 2: Write the test**

```ts
// src/__tests__/verify-fixture.test.ts
// Contract fixture. Asserted against src/lib/verify today; the same file is the
// input the Deno MCP implementation would be checked against once a Deno test
// runner exists in CI. Keep it implementation-agnostic — plain data only.

import { describe, it, expect } from 'vitest';
import cases from './fixtures/verify-cases.json';
import { verifyArticle } from '@/lib/verify';
import type { ArticleInput, SeriesData } from '@/lib/verify/types';

const series = cases.series as SeriesData;

describe('verification contract fixture', () => {
  for (const c of cases.cases) {
    it(c.name, () => {
      const report = verifyArticle(c.article as ArticleInput, series);
      expect(report.ok).toBe(c.expect.ok);
      expect(report.errors.map((f) => f.code).sort()).toEqual([...c.expect.errorCodes].sort());
    });
  }
});
```

- [ ] **Step 3: Run the fixture**

Run: `npx vitest run src/__tests__/verify-fixture.test.ts`
Expected: PASS, 5 cases. If "wrong figure is a mismatch" reports a different number of
`MISMATCH` codes, the figure appears in both the title and the body — adjust the expected
array to match rather than weakening the assertion.

- [ ] **Step 4: Full suite and commit**

Run: `npm test && npx tsc --noEmit && npm run lint:editorial`

```bash
git add src/__tests__/fixtures/verify-cases.json src/__tests__/verify-fixture.test.ts
git commit -m "test(verify): implementation-agnostic contract fixture"
```

---

## Self-Review

**Spec coverage:**

| Spec section | Task |
|---|---|
| Module layout, pure core | 2, 3, 4, 5 |
| Severity calibration | 4 (thresholds), 6 (checkpoint) |
| Multi-series evaluation order | 4 |
| Publish gate, any publishing write | 7 |
| Fail closed | 7 |
| Override, non-persisting, reason required | 1, 7, 8 |
| CLI with `--all` / `--json`, exit 1 | 6 |
| Lint rewire onto shared rules | 9 |
| E5 catalog-scoped only | 2, 5 (absent from `verifyArticle`), 9 |
| Contract fixture | 10 |
| Rollout order (audit before gate) | 6 Step 4 gates Task 7 |
| Error-handling table | 5 (`UNKNOWN_TAG`), 7 (fail closed, blank reason), 2 (`EMPTY_BODY`) |

**Corrections applied:** the spec's min/max "plausible band" is superseded by the ported
percentage-difference thresholds (documented at the top of this plan), and the spec's
`13.1` vs `13.11` example is wrong — that case is `SUPPORTED` and passes, as Task 10's
third fixture case asserts. The spec should be amended to match.

**Type consistency:** `Finding`, `ArticleInput`, `VerifyReport`, `SeriesData`, `Claim`
are defined once in Task 2 and imported everywhere after. `verifyArticle` and
`loadSeriesData` keep the same signatures in Tasks 5, 6, and 7. `THRESHOLDS` is defined
in Task 4 and referenced by name in Task 6's checkpoint.

**Known gap:** Task 8 gives file paths for the admin edit form that depend on the current
component layout. The implementer should locate the form that posts to `updateArticle`
and place the fieldset inside it; the exact filename may differ from the guess above.
