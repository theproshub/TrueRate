/**
 * Whether a cookie string carries a Supabase session, without a network call.
 *
 * @supabase/ssr stores the session in `sb-<project-ref>-auth-token`, split
 * into `.0`, `.1`… chunks when large, and not httpOnly (its default), so the
 * browser can read it. This is a hint, not authentication: the server still
 * verifies the session. It only lets signed-out readers skip a round trip.
 *
 * Safe in client and server code: pure, no imports.
 */
export function hasSupabaseSession(cookieHeader: string): boolean {
  return /(?:^|;\s*)sb-[^=;]+-auth-token(?:\.\d+)?=[^;\s]/.test(cookieHeader);
}
