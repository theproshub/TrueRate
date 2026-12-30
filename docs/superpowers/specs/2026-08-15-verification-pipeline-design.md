# Verification pipeline — design

**Date:** 2026-08-15
**Status:** Approved design, pending implementation plan
**Builds on:** [`2026-07-17-anti-hallucination-system-design.md`](2026-07-17-anti-hallucination-system-design.md)

## Problem

Nothing verifies an article on its way to the public site.

`updateArticle` and `createArticle` (`src/app/admin/articles/_actions.ts:133`, `:102`)
write `status = 'published'` straight to the database. No number is checked against the
CBL warehouse, no house-style rule is applied. A human clicking Publish can put a
fabricated or mistyped figure live, and `getNewsItems` (`src/lib/news-source.ts:68`)
serves it immediately.

The gates that exist do not cover this path:

| Gate | Fires when | Covers |
|------|-----------|--------|
| `npm run lint:editorial` | CI / manual | Mechanical style (E1–E5, W1–W2) |
| `verify_article_data` (MCP) | Only when Claude invokes it | Numbers against CBL |
| Anti-hallucination hooks | Claude's own tool calls | Claude's actions only |
| **Publish button** | **A human clicks it** | **Nothing** |

The July 2026 anti-hallucination spec named this gap and deferred it explicitly:

> **Out of scope: the admin-UI publish path.** … guarding the UI button belongs in the
> app, not here. A future app-side task may add a server-action-level lock; this spec
> does not.

This is that task.

A second, structural problem blocks the obvious fix. The two verification engines live
in runtimes that cannot share code:

- `scripts/lint-editorial.mjs` — a 111-line Node script that executes at top level and
  exports nothing.
- `verify_article_data` — embedded in a ~1500-line **Deno** edge function
  (`supabase/functions/truerate-mcp/index.ts:1536`), deployed separately to Supabase and
  reachable only over MCP.

Neither can be called from a Next.js server action or a Node CLI. Any fix begins by
extracting the logic into importable TypeScript.

## Scope

**In:** a shared verification library; a blocking publish gate with a recorded override;
an on-demand catalog audit CLI; rewiring the editorial lint onto the shared rules.

**Out, deliberately:**

- **A recurring droplet job.** Considered and rejected (2026-08-15). Post-publish drift
  — CBL revising or superseding a cited figure — is already covered by release
  monitoring, which sets `needs_refresh`. A nightly re-verification sweep would mostly
  re-report what that already flags. What a sweep uniquely catches is an article whose
  numbers never matched, and once the publish gate exists that is a one-time backfill,
  not a standing need. The CLI covers it on demand.
- **Reconciling the Deno MCP tool.** `verify_article_data` keeps its own implementation
  for now. See "Known duplication" below.
- **Blocking on warnings.** W-rules never prevent publication.
- **Changing what `status` means or how the site reads it.** Untouched.

## Architecture

### Module layout

```
src/lib/verify/
  rules.ts    E1–E5, W1–W2 as pure functions over article text
  claims.ts   numeric claim extraction from title/dek/body
  match.ts    claims -> CBL observations, with unit conversion
  index.ts    verifyArticle() orchestration and re-exports
```

The core is **pure — no database access**:

```ts
verifyArticle(article: ArticleInput, series: SeriesData): VerifyReport
loadSeriesData(supabase, mnemonics: string[]): Promise<SeriesData>   // the only I/O
```

Separating the two is what lets the publish action, the CLI, and the unit tests run
identical logic with no mocking and no fixtures beyond plain objects.

```ts
interface ArticleInput {
  title: string;
  dek: string | null;
  body: string;
  macroTags: string[];
}

interface Finding {
  code: string;                     // 'E1' | 'E5' | 'MISMATCH' | 'UNMATCHED' | ...
  severity: 'error' | 'warning';
  message: string;
  where: string;                    // 'title' | 'dek' | 'body ¶3'
  excerpt?: string;
}

interface VerifyReport {
  ok: boolean;                      // true when errors.length === 0
  errors: Finding[];
  warnings: Finding[];
  claimsChecked: number;
}
```

### Severity calibration

This is the part most likely to be wrong in practice, and the reason rollout puts the
audit before the gate.

Regex extraction pulls out every number in the text, including figures that were never
claims about CBL data. House style *requires* concrete illustrative examples — "a
cookshop owner borrowing L$500,000" — and that figure matches no series by design.

Matching uses **percentage difference** against every stored value in every tagged
series, with the thresholds ported from the production MCP tool
(`supabase/functions/truerate-mcp/index.ts:1648`) rather than invented here:

| Verdict | Condition | Severity |
|---------|-----------|----------|
| `EXACT` | < 0.05% from a stored value | pass |
| `SUPPORTED` | < 1% | pass |
| `UNIT_MATCH` | ×1000 ratio (article in billions, store in millions) | pass |
| `CLOSE` | < 5% | **error** (`MISMATCH`) |
| `MISMATCH` | < 50% | **error** (`MISMATCH`) |
| `UNMATCHED` | nothing within 50% | **warning** |
| `UNKNOWN_TAG` | mnemonic absent from `cbl_series` | **warning** |

A claim near a stored value but not equal to it is the signature of a wrong number and
blocks. A claim far from everything is treated as prose, not data.

**Note on precision drift.** `13.1` against a stored `13.11` is a 0.076% difference and
resolves to `SUPPORTED` — it passes. That is deliberate: claim matching is not the right
instrument for precision drift, because a single article has nothing to compare against.
E5 catches it across the catalog, which is where "4.5 percent" versus "4.50 percent"
actually becomes visible.

All thresholds live in one exported constant so the audit run can tune them in one place.

**Evaluation order across multiple tagged series.** An article may tag several series,
so a claim is resolved against all of them before a verdict is assigned, in this order:

1. If the claim equals a known value in **any** tagged series → pass. A match anywhere
   wins, and is checked first.
2. Otherwise, if the claim falls inside the band of **any** tagged series → `MISMATCH`.
3. Otherwise → `UNMATCHED`.

Checking for an exact match across all series before testing bands is what stops a
figure that legitimately belongs to one series from being flagged because it happens to
fall inside another's range.

**Stated limitation.** A fabricated number that resembles nothing in the warehouse lands
in `UNMATCHED`, not `MISMATCH`. This gate catches *wrong* numbers far better than
*invented* ones. It is a mechanical check, not a substitute for the editorial rule that
every figure comes from a data sheet.

### Publish gate

In `createArticle` and `updateArticle`, on **any write whose resulting status is
`published`** — not only the first transition. Re-saving an already-published article
re-verifies it, because the body may have changed since it went live. Writes that leave
the article as a draft skip verification entirely:

```
loadSeriesData(macro_tags) -> verifyArticle()

  errors > 0, no override            -> refuse; article stays at its current status;
                                        findings rendered inline on the edit form
  errors > 0, override + reason      -> write, and record the override
  errors == 0                        -> write; warnings shown as a banner
```

Articles with empty `macro_tags` — 22 of the 67 currently published — run editorial
rules only. No tags means no claims about CBL data, which is a legitimate state, not a
failure.

**Fail closed.** If `loadSeriesData` throws, publication is refused with a
"verification unavailable" error. This costs nothing in practice: the same request needs
the database to write the article, so a database outage blocks publishing regardless.
Failing open would mean the one occasion verification silently does not run is the
occasion it was most needed.

### Override

Blocking without an escape hatch makes a regex false positive an outage. Blocking with a
frictionless one makes the gate decorative. The override therefore requires a typed
reason and leaves a permanent record.

```sql
alter table articles
  add column if not exists verify_override  boolean not null default false,
  add column if not exists override_reason  text,
  add column if not exists override_at      timestamptz,
  add column if not exists last_verified_at timestamptz,
  add column if not exists verify_findings  jsonb;
```

The server action rejects an override submitted without a non-empty reason. `/admin`
shows a badge on any article with `verify_override = true`, and `verify_findings`
records what was bypassed so the badge can name it.

**The override does not persist across saves.** All five columns are recomputed on every
publishing write: a save that verifies clean sets `verify_override = false` and clears
`override_reason` / `override_at`. Otherwise one override would silently exempt an
article for the rest of its life, which is precisely the failure a recorded override is
meant to prevent. `last_verified_at` and `verify_findings` are written on every
verification, clean or not.

Repeated overrides of the same `code` are the signal that the verifier is wrong rather
than the article. That is the intended feedback loop, and the reason the code is stored
rather than just a count.

### CLI

`npm run verify:catalog` → `scripts/verify-catalog.ts` (run under `tsx`).

- Default: every article with `status = 'published'`.
- `--all`: includes drafts.
- `--json`: machine-readable output.
- Exit 1 if any article produces errors, so it can gate CI later.

Output groups by article, then by severity, and ends with a per-code tally — the tally
is what calibration decisions are made from.

### Rewiring the editorial lint

`scripts/lint-editorial.mjs` duplicates E1–E5 today. It becomes `scripts/lint-editorial.ts`,
run under `tsx`, importing `rules.ts`. One implementation, not two.

`tsx` is already a devDependency. CI keeps running the seed-only path with no secrets:
`npm run lint:editorial` stays seed-only, `lint:editorial:db` keeps the `--db` flag.

### Known duplication

The Deno MCP `verify_article_data` keeps its own claim extraction. It cannot import from
`src/lib/` — different runtime, different deploy unit — and the alternatives were worse:

- Having the MCP tool call a new `/api/verify` endpoint removes drift but couples
  authoring tooling to production uptime, to solve a problem that has not yet occurred.
- A build step copying sources into the function directory adds a deploy mechanism to
  maintain.

The accepted mitigation is a **fixture-based contract test**: a file of article inputs
with expected verdicts, asserted against the shared library. It is built as part of this
work and runs against `src/lib/verify/` only. Pointing it at the Deno implementation
later requires a Deno test runner in CI and is deliberately deferred; the fixture is
designed so that is the only missing piece.

## Rollout order

The order is load-bearing.

1. Run the migration in the Supabase SQL editor.
2. Build `src/lib/verify/` with its unit tests.
3. **Run `npm run verify:catalog` against the live catalog. Review the output and
   calibrate the plausible-band logic and severity split.**
4. Wire the publish gate.
5. Rewire the editorial lint.

Step 3 must precede step 4. Enabling a blocking gate before seeing its verdicts on 67
real articles risks either locking the sole admin out of the CMS or shipping a gate
calibrated so loosely it passes everything. The audit output is the evidence that
decides which.

## Error handling

| Failure | Behaviour |
|---------|-----------|
| `loadSeriesData` throws during publish | Refuse; "verification unavailable" |
| `loadSeriesData` throws in the CLI | Abort with a non-zero exit and the error |
| Mnemonic absent from `cbl_series` | `UNKNOWN_TAG` warning; does not block |
| Article body empty or unparseable | `error` — an empty published article is a bug |
| Override submitted with a blank reason | Refuse; the gate is not satisfied |

## Testing

- **Unit, per rule.** E1–E5 and W1–W2 against real strings drawn from the catalog,
  including the `L$` / `US$` cases that rule E1 exists to enforce.
- **Claim extraction.** Known article text with hand-checked expected claims, covering
  `US$`/`L$` with million and billion multipliers, bare percentages, exchange rates, and
  index values.
- **Matching.** Band logic: a value inside the band that matches nothing is `MISMATCH`;
  a value outside every band is `UNMATCHED`; an exact hit passes.
- **Contract fixture.** Articles plus expected verdicts, as described above.
- **Publish gate.** The transition matrix: errors block, errors plus valid override
  write, blank-reason override refuses, warnings pass.

`npm test` must pass. `npm run verify:catalog` is not wired into CI by this spec — it is
run on demand until step 3 establishes that its output is clean enough to gate on.

## Open questions

- **CI gating for the audit.** Once calibrated, `verify:catalog` could run in CI against
  the live catalog. That needs secrets in CI, which the current seed-only lint
  deliberately avoids. Deferred until the audit output is stable.
- **Reconciling the Deno tool.** Deferred as above; revisit if the two implementations
  are observed to disagree.
