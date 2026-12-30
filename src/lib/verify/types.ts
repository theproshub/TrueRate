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
