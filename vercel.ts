import type { VercelConfig } from '@vercel/config/v1';

export const config: VercelConfig = {
  framework: 'nextjs',

  // Legacy: production runs on Cloudflare Workers (wrangler.jsonc). No crons
  // here. The scheduled jobs run as a Cloudflare Workflow (JobWorkflow in
  // cloudflare-worker.ts); declaring them here too would run each job twice.
};
