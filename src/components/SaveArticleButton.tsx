'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { getSavedState, toggleSavedArticle } from '@/app/news/saved-actions';
import { hasSupabaseSession } from '@/lib/supabase/session-cookie';

interface Props {
  /** articles.id — the FK target for saved_articles. */
  articleId: string;
  /** Where to return after sign-in (e.g. the article path). */
  returnTo: string;
  /** False for articles that are not in the database (seed fallbacks). */
  savable?: boolean;
}

/**
 * Save / unsave toggle for a DB-backed article. Styled for LIGHT surfaces
 * (article pages) using brand-accent-ink, which meets AA on white.
 *
 * The reader's state loads in the browser, never on the server: article pages
 * are edge-cached and shared by every visitor, so server-rendered state would
 * leak one reader's session into everyone's copy. Until it loads the button
 * shows "Save" — the same for everyone. Signed-out readers (no session cookie)
 * never make the request.
 *
 * Accessibility: 44px min target, visible focus ring, aria-pressed reflects
 * saved state once known, the icon fills (outline → solid) so colour is not the
 * only signal, and an aria-live region announces the result of a click.
 */
export default function SaveArticleButton({ articleId, returnTo, savable = true }: Props) {
  const router = useRouter();
  /** null until known. */
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [saved, setSaved] = useState(false);
  const [failed, setFailed] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [pending, startTransition] = useTransition();
  /** Set once the reader clicks, so a late load cannot overwrite their choice. */
  const touched = useRef(false);

  useEffect(() => {
    let live = true;
    const signedIn = savable && hasSupabaseSession(document.cookie);
    const load: Promise<Awaited<ReturnType<typeof getSavedState>>> = signedIn
      ? getSavedState(articleId)
      : Promise.resolve({ authed: false, saved: false });

    load
      .then((state) => {
        // Unreadable: stay unknown; a click still works (the toggle decides).
        if (!live || !state) return;
        setAuthed(state.authed);
        if (!touched.current) setSaved(state.saved);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [articleId, savable]);

  function toSignIn() {
    router.push(`/sign-in?next=${encodeURIComponent(returnTo)}`);
  }

  function onClick() {
    if (authed === false) {
      toSignIn();
      return;
    }
    touched.current = true;
    const before = saved;
    // Optimistic only when we know there is a session.
    if (authed) setSaved(!before);
    setFailed(false);
    startTransition(async () => {
      const res = await toggleSavedArticle(articleId);
      if (res.ok) {
        setAuthed(true);
        setSaved(res.saved);
        setAnnouncement(res.saved ? 'Article saved to your account.' : 'Article removed from saved.');
        return;
      }
      setSaved(before); // roll back
      if (res.reason === 'unauthenticated') {
        setAuthed(false);
        toSignIn();
      } else {
        setFailed(true);
      }
    });
  }

  return (
    <div className="inline-flex flex-col items-start">
      <button
        type="button"
        onClick={onClick}
        disabled={pending}
        aria-pressed={authed ? saved : undefined}
        aria-label={saved ? 'Remove this article from your saved articles' : 'Save this article'}
        className={[
          'inline-flex items-center gap-2 rounded-lg border px-4 py-2 min-h-[44px]',
          'text-sm font-semibold transition-colors',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent-ink',
          'disabled:opacity-50 disabled:cursor-not-allowed',
          saved
            ? 'border-brand-accent-ink bg-brand-accent-ink/10 text-brand-accent-ink'
            : 'border-gray-300 text-gray-700 hover:border-gray-400 hover:text-gray-900',
        ].join(' ')}
      >
        <svg
          className="h-4 w-4"
          viewBox="0 0 24 24"
          fill={saved ? 'currentColor' : 'none'}
          stroke="currentColor"
          strokeWidth={2}
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16l-7-4-7 4V5z" />
        </svg>
        {saved ? 'Saved' : 'Save'}
      </button>

      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>

      {failed && (
        <span className="mt-1 text-xs text-red-600">Couldn’t update — please try again.</span>
      )}
    </div>
  );
}
