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

/** Only allow redirects to our own app paths after sign-in. */
export function safeNext(value: string | undefined | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//')) return '/compose';
  return value;
}

export function useDocumentTitle(title: string | null): void {
  const { config } = useApp();
  useEffect(() => {
    const site = config?.siteName ?? 'Long Tweet';
    document.title = title ? `${title} | ${site}` : site;
  }, [title, config]);
}
