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
