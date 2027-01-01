import { evaluate } from './claim-guard.mjs';

const user = (text) => ({ type: 'user', message: { content: [{ type: 'text', text }] } });
const asst = (blocks) => ({ type: 'assistant', message: { content: blocks } });
const say = (text) => ({ type: 'text', text });
const bash = (command) => ({ type: 'tool_use', name: 'Bash', input: { command } });
const fetchTool = () => ({ type: 'tool_use', name: 'WebFetch', input: {} });

describe('claim-guard evaluate', () => {
  it('warns on a success claim with no command run this turn', () => {
    const w = evaluate([user('fix it'), asst([say('Done — all tests pass now.')])]);
    expect(w.some((s) => /type 7/.test(s))).toBe(true);
  });

  it('is silent when a command was run this turn', () => {
    const w = evaluate([user('fix it'), asst([bash('npx vitest run'), say('All tests pass.')])]);
    expect(w).toEqual([]);
  });

  it('warns on an external URL introduced without a fetch this turn', () => {
    const w = evaluate([user('cite it'), asst([say('See https://data.imf.org/x for the figure.')])]);
    expect(w.some((s) => /type 3/.test(s))).toBe(true);
  });

  it('is silent when a fetch happened this turn', () => {
    const w = evaluate([user('cite it'), asst([fetchTool(), say('See https://data.imf.org/x.')])]);
    expect(w).toEqual([]);
  });

  it('ignores claims from before the last user message', () => {
    const w = evaluate([
      user('older'), asst([say('tests pass')]),
      user('newer'), asst([say('here is a plan')]),
    ]);
    expect(w).toEqual([]);
  });

  it('ignores localhost URLs', () => {
    const w = evaluate([user('go'), asst([say('open http://localhost:3000 to check')])]);
    expect(w).toEqual([]);
  });

  // The Stop hook's own feedback is recorded as attachments plus a
  // stop_hook_summary system entry, never as a user message. Without a new
  // boundary there, every continuation re-scanned the same earlier text and
  // re-flagged it, looping until the user typed something.
  const hookFeedback = () => [
    { type: 'attachment', attachment: { type: 'hook_additional_context' } },
    { type: 'system', subtype: 'stop_hook_summary' },
  ];

  it('does not re-flag text from before its own last run', () => {
    const w = evaluate([
      user('open the PR'),
      asst([say('Opened https://data.imf.org/x')]),
      ...hookFeedback(),
      asst([say('Noted — waiting for your reply.')]),
    ]);
    expect(w).toEqual([]);
  });

  it('still flags new unverified text written after its last run', () => {
    const w = evaluate([
      user('open the PR'),
      asst([say('ok')]),
      ...hookFeedback(),
      asst([say('See https://data.imf.org/x for the figure.')]),
    ]);
    expect(w.some((s) => /type 3/.test(s))).toBe(true);
  });

  it('accepts a gh command as verification for github.com links', () => {
    const w = evaluate([
      user('open the PR'),
      asst([bash('gh pr view 10 --json url'), say('PR: https://github.com/theproshub/TrueRate/pull/10')]),
    ]);
    expect(w).toEqual([]);
  });

  it('does not let gh verify a non-GitHub link', () => {
    const w = evaluate([
      user('cite it'),
      asst([bash('gh pr view 10'), say('See https://github.com/x and https://data.imf.org/x')]),
    ]);
    expect(w.some((s) => /type 3/.test(s))).toBe(true);
  });
});
