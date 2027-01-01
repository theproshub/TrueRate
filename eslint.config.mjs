import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import pluginReact from "eslint-plugin-react";
import pluginNext from "@next/eslint-plugin-next";
import { defineConfig } from "eslint/config";

export default defineConfig([
  // Don't lint build output / generated files (keeps lint signal on real source only).
  // .open-next/ and .wrangler/ are the Cloudflare build and local Wrangler state:
  // tens of MB of bundled JS that runs ESLint out of memory.
  { ignores: ["**/.next/**", "**/.open-next/**", "**/.wrangler/**", "**/out/**", "**/build/**", "**/dist/**", "next-env.d.ts", "**/*.min.js"] },

  { files: ["**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"], plugins: { js }, extends: ["js/recommended"], languageOptions: { globals: globals.browser } },

  // The admin social-cards design handoff: a reference prototype that assumes
  // its own runtime globals. Not app code, never bundled.
  { ignores: ["design_handoff_admin_social_cards/**"] },

  // Node scripts and root config files run in Node, not the browser.
  { files: ["scripts/**/*.{js,mjs,cjs}", "*.{js,mjs,cjs,ts}"], languageOptions: { globals: globals.node } },

  // Claude Code hooks run under `node`; their tests run under Vitest with
  // `globals: true` (vitest.config.ts), so describe/it/expect are not imported.
  { files: [".claude/hooks/**/*.mjs"], languageOptions: { globals: globals.node } },
  {
    files: [".claude/hooks/**/*.test.mjs"],
    languageOptions: {
      globals: {
        describe: "readonly", it: "readonly", test: "readonly", expect: "readonly", vi: "readonly",
        beforeAll: "readonly", afterAll: "readonly", beforeEach: "readonly", afterEach: "readonly",
      },
    },
  },
  tseslint.configs.recommended,
  pluginReact.configs.flat.recommended,

  // Next.js plugin (flat-config registration — the package still ships eslintrc presets,
  // so register manually and apply both rule sets). Resolves @next/next/* rules used in
  // inline disable directives and enables Core Web Vitals checks.
  {
    plugins: { "@next/next": pluginNext },
    rules: {
      ...pluginNext.configs.recommended.rules,
      ...pluginNext.configs["core-web-vitals"].rules,
    },
  },

  // Next.js uses the automatic JSX runtime — React need not be in scope, and TS
  // covers prop types. Without this, react/react-in-jsx-scope floods every JSX line.
  {
    settings: { react: { version: "detect" } },
    rules: {
      "react/react-in-jsx-scope": "off",
      "react/prop-types": "off",
    },
  },

  // ── Domain boundary guardrail ───────────────────────────────────────────────
  // Facts (domain/cbl, domain/markets) must never import interpretation/editorial.
  // Components should not create Supabase clients directly.
  {
    files: ["src/**/domain/cbl/**", "src/**/domain/markets/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["**/domain/interpretation*", "**/domain/editorial*"], message: "Fact core must not import interpretation/editorial — push interpretation up to the caller." },
          ],
        },
      ],
    },
  },
  {
    files: ["src/components/**"],
    rules: {
      "no-restricted-imports": [
        "warn",
        {
          patterns: [
            { group: ["@supabase/supabase-js", "@supabase/ssr"], message: "Components should not import Supabase SDK directly — use a hook or accept data via props." },
          ],
        },
      ],
    },
  },

  // ── Brand design-system guardrail ──────────────────────────────────────────
  // Locks in the accent-unification + on-brand-CTA work (see DESIGN-AUDIT.md).
  // Only patterns with ZERO current occurrences are errors, so this never breaks
  // a clean tree — it just blocks regressions. Expand as more debt is paid down
  // (e.g. add raw max-w-[1320px] once that is migrated).
  {
    files: ["src/**/*.{ts,tsx,js,jsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "Literal[value=/text-\\[\\d/]",
          message:
            "Arbitrary text sizes are banned — use the type-scale tokens (text-2xs … text-3xl) or stat-sm/md/xl for display figures. (text-[clamp(...)] is allowed for decorative type.)",
        },
        {
          selector: "TemplateElement[value.raw=/text-\\[\\d/]",
          message:
            "Arbitrary text sizes are banned — use the type-scale tokens (text-2xs … text-3xl) or stat-sm/md/xl for display figures. (text-[clamp(...)] is allowed for decorative type.)",
        },
        {
          selector: "Literal[value=/max-w-\\[1320px\\]/]",
          message:
            "Raw max-w-[1320px] is banned — use the max-w-container token (or the <Container> primitive).",
        },
        {
          selector: "TemplateElement[value.raw=/max-w-\\[1320px\\]/]",
          message:
            "Raw max-w-[1320px] is banned — use the max-w-container token (or the <Container> primitive).",
        },
        {
          selector: "Literal[value=/-lime-/]",
          message:
            "Tailwind lime-* is banned — use brand tokens: brand-accent (dark surfaces) or brand-accent-ink (light). See DESIGN-AUDIT.md.",
        },
        {
          selector: "TemplateElement[value.raw=/-lime-/]",
          message:
            "Tailwind lime-* is banned — use brand tokens: brand-accent (dark surfaces) or brand-accent-ink (light). See DESIGN-AUDIT.md.",
        },
        {
          selector: "Literal[value=/#(6001d2|490099)/i]",
          message:
            "Off-brand purple (#6001d2/#490099) is banned. Use brand-accent for primary CTAs.",
        },
        {
          selector: "TemplateElement[value.raw=/#(6001d2|490099)/i]",
          message:
            "Off-brand purple (#6001d2/#490099) is banned. Use brand-accent for primary CTAs.",
        },
      ],
    },
  },
]);
