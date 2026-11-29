import { useEffect } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { useApp } from './context';

/** Sends signed-out visitors to the sign-in page, then back here. */
export function useRequireSession(): boolean {
  const { session } = useApp();
  const { route, url } = useLocation();
  useEffect(() => {
    if (!session) route(`/sign-in?next=${encodeURIComponent(url)}`, true);
  }, [session, route, url]);
  return session !== null;
}

/**
 * Where to go after signing in: only a path on this site. It is parsed the
 * way the browser will parse it, so characters a URL parser drops cannot
 * turn it into another site. Its ?lang is dropped, so a language chosen on
 * the sign-in page is kept.
 */
export function safeNext(
  value: string | undefined | null,
  origin = window.location.origin,
): string {
  const fallback = '/compose';
  if (!value || !value.startsWith('/')) return fallback;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin) return fallback;
    url.searchParams.delete('lang');
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

export function useDocumentTitle(title: string | null): void {
  const { siteName } = useApp();
  useEffect(() => {
    document.title = title ? `${title} · ${siteName}` : siteName;
  }, [title, siteName]);
}

/** How a signed-in person's name is shown: @handle for X, the plain username otherwise. */
export function displayHandle(user: { provider: string; handle: string }): string {
  return user.provider === 'x' ? `@${user.handle}` : user.handle;
}
